import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshStore, snapshot, d } from './helpers.js';
import { createUser } from '../src/auth.js';
import * as challan from '../src/challan.js';
import { renderChallan } from '../src/challan-print.js';
import { createApp } from '../src/app.js';
import { makeSync } from '../src/sync.js';
import { makeFakeSheets } from '../src/sheets.js';
import { openDb } from '../src/db.js';

const PUBLIC = new URL('../public', import.meta.url).pathname;
const body = { vehicleNo: 'mh 14 xy 0909', lines: [{ description: 'Hydraulic jack 100T', qty: 2 }, { description: 'Skate set', qty: 4 }, { description: 'Wire rope 16mm', qty: 1.5 }] };

test('Ref numbers: BHLS-CHL-<FY>-0001, 0002 …; total = sum of quantities', () => {
  const { store, keeper } = freshStore();
  const a = challan.createChallan(store, keeper, body);
  const b = challan.createChallan(store, keeper, { lines: [{ description: 'Chain block', qty: 1 }] });
  assert.match(a.challan_no, /^BHLS-CHL-\d{2}-\d{2}-0001$/);
  assert.match(b.challan_no, /^BHLS-CHL-\d{2}-\d{2}-0002$/);
  assert.equal(a.vehicle_no, 'MH14XY0909');
  assert.equal(a.challan_date, d(0));
  assert.equal(a.total, 7.5);
});

test('a challan never changes store stock', () => {
  const { store, keeper } = freshStore();
  challan.createChallan(store, keeper, body);
  assert.equal(store.all('SELECT * FROM ledger').length, 0);
  assert.equal(store.all('SELECT * FROM stock').length, 0);
});

test('validation: 1–12 lines, description and quantity required, no future date', () => {
  const { store, keeper } = freshStore();
  assert.throws(() => challan.createChallan(store, keeper, { lines: [] }), /at least one/);
  assert.throws(() => challan.createChallan(store, keeper, { lines: Array.from({ length: 13 }, () => ({ description: 'x', qty: 1 })) }), /At most 12/);
  assert.throws(() => challan.createChallan(store, keeper, { lines: [{ description: '', qty: 1 }] }), /description is required/);
  assert.throws(() => challan.createChallan(store, keeper, { lines: [{ description: 'x', qty: 0 }] }), /more than zero/);
  assert.throws(() => challan.createChallan(store, keeper, { challanDate: '2999-01-01', lines: [{ description: 'x', qty: 1 }] }), /future/);
  assert.equal(store.all('SELECT * FROM challans').length, 0);
});

test('printed challan: template text fixed, Ref / vehicle / date / lines filled, 12 rows + total', () => {
  const { store, keeper } = freshStore();
  const a = challan.createChallan(store, keeper, { ...body, challanDate: '2026-12-10' });
  const html = renderChallan(store, a.id);
  for (const t of ['Jupiter Tatravagonka Railwheel Factory Private Limited', 'GSTIN - 21AAFCB3592A1Z9', 'GSTIN – 27AOZPM9947H2ZS', 'RETURNABLE MATERIAL',
    'DESCRIPTION', 'QTY.', 'Will be returned after completing work.', 'AUTHORISED SIGNATORY', 'PRASHANT', 'Not for sale - Returnable Material', 'Checked By']) assert.ok(html.includes(t), t);
  assert.ok(html.includes(`Ref: <span>${a.challan_no}</span>`));
  assert.ok(html.includes('VEHICLE: <span>MH14XY0909</span>'));
  assert.ok(html.includes('Date: <span>10-12-2026</span>'));
  assert.equal((html.match(/<tr><td>\d\d<\/td>/g) || []).length, 12);
  assert.ok(html.includes('<td>03</td><td>Wire rope 16mm</td><td class="q">1.5</td>'));
  assert.ok(html.includes('<td>TOTAL</td><td class="q">7.5</td>'));
  assert.ok(!/DISCRIPTION|<td>20<\/td>/.test(html));
});

test('HTTP: the same challan sent again (same key) is saved once; Gate Operator has no access', async () => {
  const ctx = freshStore();
  const guard = createUser(ctx.store, ctx.admin, { username: 'guard1', name: 'Gate Guard', role: 'GATE_OPERATOR', password: 'Gate-pass-11', mustChange: false });
  const app = createApp({ config: { sheetsEnabled: false, sessionHours: 12, dataDir: '/tmp' }, store: ctx.store, sync: makeSync({ store: ctx.store, client: null }), publicDir: PUBLIC });
  const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const base = `http://127.0.0.1:${s.address().port}`;
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'bsm' };
  const login = async (u, p) => (await fetch(base + '/api/login', { method: 'POST', headers: H, body: JSON.stringify({ username: u, password: p }) })).headers.get('set-cookie').split(';')[0];
  try {
    const k = await login('keeper1', 'Strong-pass-3');
    const post = () => fetch(base + '/api/challans', { method: 'POST', headers: { ...H, cookie: k, 'Idempotency-Key': 'challan-form-01' }, body: JSON.stringify(body) }).then((r) => r.json());
    const rs = await Promise.all([post(), post(), post()]);
    assert.equal(new Set(rs.map((r) => r.data.challan_no)).size, 1);
    assert.equal(ctx.store.all('SELECT * FROM challans').length, 1);
    const print = await fetch(`${base}/print/challan/${rs[0].data.id}`, { headers: { cookie: k } });
    assert.equal(print.status, 200);
    assert.match(await print.text(), /RETURNABLE MATERIAL/);
    const g = await login('guard1', 'Gate-pass-11');
    assert.equal((await fetch(base + '/api/challans', { headers: { cookie: g } })).status, 403);
    assert.equal((await fetch(base + '/api/challans', { method: 'POST', headers: { ...H, cookie: g }, body: JSON.stringify(body) })).status, 403);
  } finally { s.close(); }
});

test('challans are in the Google Sheet (Challans tab) and restored after a cloud restart', async () => {
  const { store, keeper } = freshStore();
  const sheets = makeFakeSheets();
  const sync = makeSync({ store, client: sheets, log: { info() {}, warn() {} } });
  await sync.start();
  const a = challan.createChallan(store, keeper, body);
  await sync.push();
  await sync.refreshMirrors();
  sync.stop();
  const tab = sheets._tabs.get('Challans');
  assert.equal(tab[1][0], a.challan_no);
  assert.equal(tab.length, 4);
  const fresh = openDb(':memory:');
  const s2 = makeSync({ store: fresh, client: sheets, mirrorTabs: false, log: { info() {}, warn() {} } });
  await s2.start();
  assert.deepEqual(snapshot(fresh), snapshot(store));
  assert.equal(challan.getChallan(fresh, a.id).total, 7.5);
});
