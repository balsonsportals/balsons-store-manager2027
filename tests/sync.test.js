import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshStore, snapshot, d } from './helpers.js';
import { openDb } from '../src/db.js';
import { makeSync } from '../src/sync.js';
import { makeFakeSheets } from '../src/sheets.js';
import * as inv from '../src/inventory.js';

const quiet = { info() {}, warn() {} };

async function busyDay() {
  const ctx = freshStore();
  const sheets = makeFakeSheets();
  const sync = makeSync({ store: ctx.store, client: sheets, mirrorTabs: true, log: quiet });
  await sync.start();
  const { store, keeper, admin } = ctx;
  const a = inv.createItem(store, keeper, { name: 'Shackle 8.5T', uom: 'NOS', category: 'LF', minLevel: 2, returnable: true, openingQty: 6 });
  const b = inv.createItem(store, keeper, { name: 'Safety helmet', uom: 'NOS', category: 'LF', minLevel: 5, openingQty: 30 });
  inv.createGrn(store, keeper, { date: d(), supplier: 'Acme', lines: [{ itemId: a.id, qty: 4 }, { itemId: b.id, qty: 10 }] });
  const m = inv.createMis(store, keeper, { date: d(), issuedTo: 'Ravi', lines: [{ itemId: a.id, qty: 3 }, { itemId: b.id, qty: 2 }] });
  inv.createReturn(store, keeper, { misId: m.id, date: d(), returnedBy: 'Ravi', lines: [{ misLineId: m.lines[0].id, good: 1, damaged: 1 }] });
  inv.cancelDoc(store, admin, 'returns', store.get('SELECT id FROM returns').id, 'entered twice');
  await sync.push();
  return { ...ctx, sheets, sync };
}

test('every committed change is pushed to the Journal tab in order; Meta records the last seq', async () => {
  const { store, sheets, sync } = await busyDay();
  const journal = sheets._tabs.get('Journal');
  assert.deepEqual(journal[0], ['seq', 'event_id', 'ts', 'table', 'row_id', 'data']);
  const seqs = journal.slice(1).map((r) => r[0]);
  assert.equal(seqs.length, store.maxSeq());
  assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y));
  assert.equal(store.pendingCount(), 0);
  const meta = Object.fromEntries(sheets._tabs.get('Meta').slice(1).map((r) => [r[0], r[1]]));
  assert.equal(Number(meta.last_seq), store.maxSeq());
  assert.ok(meta.lineage);
  assert.equal(sync.status().lastError, null);
});

test('RECOVERY: a fresh empty database (cloud restart) is rebuilt from the sheet exactly', async () => {
  const { store, sheets } = await busyDay();
  const before = snapshot(store);
  const fresh = openDb(':memory:');
  const sync2 = makeSync({ store: fresh, client: sheets, mirrorTabs: false, log: quiet });
  const st = await sync2.start();
  assert.equal(st.recovery.applied, store.maxSeq());
  assert.deepEqual(snapshot(fresh), before);
  assert.equal(fresh.pendingCount(), 0, 'restored changes are not pushed again');
  assert.equal(inv.listItems(fresh).find((i) => i.name === 'Shackle 8.5T').goodQty, 7);
  // Sign-in still works after recovery (users and password hashes restored)
  const { login } = await import('../src/auth.js');
  assert.ok(login(fresh, { username: 'keeper1', password: 'Strong-pass-3' }, 1).token);
});

test('RECOVERY continues the numbering: next slip after restore does not reuse a number', async () => {
  const { store, sheets, keeper } = await busyDay();
  const last = store.get('SELECT grn_no FROM grn').grn_no;
  const fresh = openDb(':memory:');
  await makeSync({ store: fresh, client: sheets, mirrorTabs: false, log: quiet }).start();
  const item = fresh.get('SELECT id FROM items LIMIT 1');
  const g = inv.createGrn(fresh, keeper, { date: d(), supplier: 'After restart', lines: [{ itemId: item.id, qty: 1 }] });
  assert.notEqual(g.grn_no, last);
  assert.match(g.grn_no, /-0002$/);
});

test('NO DUPLICATES: reply lost after a successful append -> rows repeated in sheet, but restore applies each change once', async () => {
  const ctx = freshStore();
  const sheets = makeFakeSheets();
  const sync = makeSync({ store: ctx.store, client: sheets, mirrorTabs: false, log: quiet });
  await sync.start();
  const it = inv.createItem(ctx.store, ctx.keeper, { name: 'Chain block 3T', uom: 'NOS', category: 'LF', openingQty: 2 });
  sheets.stats.failAfterAppend = 1;   // the append lands, but the app never hears back
  inv.createGrn(ctx.store, ctx.keeper, { date: d(), supplier: 'S', lines: [{ itemId: it.id, qty: 5 }] });
  await sync.push();
  assert.ok(ctx.store.pendingCount() > 0, 'app does not know it was saved');
  sync.stop();
  await sync.push().catch(() => {});
  // force immediate retry
  const sync2 = makeSync({ store: ctx.store, client: sheets, mirrorTabs: false, log: quiet });
  await sync2.start();
  assert.equal(ctx.store.pendingCount(), 0);
  const rows = sheets._tabs.get('Journal').slice(1);
  const unique = new Set(rows.map((r) => r[0]));
  assert.ok(rows.length > unique.size, 'sheet has repeated rows');
  const fresh = openDb(':memory:');
  await makeSync({ store: fresh, client: sheets, mirrorTabs: false, log: quiet }).start();
  assert.deepEqual(snapshot(fresh), snapshot(ctx.store));
  assert.equal(inv.getItem(fresh, it.id).goodQty, 7, 'stock counted once');
});

test('OFFLINE SHEETS: changes keep saving locally, queue up, then push when Google is reachable again', async () => {
  const ctx = freshStore();
  const sheets = makeFakeSheets();
  const sync = makeSync({ store: ctx.store, client: sheets, mirrorTabs: false, log: quiet });
  await sync.start();
  sheets.stats.failNext = 1000;
  const it = inv.createItem(ctx.store, ctx.keeper, { name: 'Tarpaulin', uom: 'NOS', category: 'LF', openingQty: 5 });
  await sync.push();
  assert.ok(sync.status().lastError);
  assert.ok(sync.status().nextRetryAt);
  assert.ok(ctx.store.pendingCount() > 0);
  assert.equal(inv.getItem(ctx.store, it.id).goodQty, 5, 'database saved regardless');
  sheets.stats.failNext = 0;
  sync.stop();
  const again = makeSync({ store: ctx.store, client: sheets, mirrorTabs: false, log: quiet });
  await again.start();
  assert.equal(ctx.store.pendingCount(), 0);
  assert.equal(again.status().lastError, null);
});

test('LINEAGE: a database never syncs into a sheet that belongs to another database', async () => {
  const { sheets } = await busyDay();
  const other = freshStore();
  other.store.meta.set('lineage', 'some-other-db');
  const s = makeSync({ store: other.store, client: sheets, mirrorTabs: false, log: quiet });
  await s.start();
  assert.equal(s.status().lineageOk, false);
  assert.match(s.status().lastError, /different BALSONS store database/);
  s.stop();
});

test('readable mirror tabs are rebuilt from the database (no duplicates)', async () => {
  const { sync, sheets } = await busyDay();
  await sync.refreshMirrors();
  await sync.refreshMirrors();
  const items = sheets._tabs.get('Items');
  assert.equal(items[0][0], 'code');
  assert.equal(items.length, 3);
  const grn = sheets._tabs.get('GRN');
  assert.equal(grn.length, 3);
  assert.ok(sheets._tabs.get('AuditHistory').length > 5);
});

test('local database ahead of an empty sheet: everything is pushed (first connection of an existing install)', async () => {
  const ctx = freshStore();
  inv.createItem(ctx.store, ctx.keeper, { name: 'Pre-existing', uom: 'NOS', category: 'LF', openingQty: 1 });
  const sheets = makeFakeSheets();
  const s = makeSync({ store: ctx.store, client: sheets, mirrorTabs: false, log: quiet });
  await s.start();
  assert.equal(sheets._tabs.get('Journal').length - 1, ctx.store.maxSeq());
});

test('CLOUD RUN mode: "Saved" is only answered after the change is in the Sheet', async () => {
  const { createApp } = await import('../src/app.js');
  const ctx = freshStore();
  const sheets = makeFakeSheets();
  const slowAppend = sheets.append;
  sheets.append = async (...a) => { await new Promise((r) => setTimeout(r, 300)); return slowAppend(...a); }; // a slow Google
  const sync = makeSync({ store: ctx.store, client: sheets, mirrorTabs: false, log: quiet });
  await sync.start();
  const app = createApp({ config: { sheetsEnabled: true, waitForGoogle: true, sessionHours: 12 }, store: ctx.store, sync, publicDir: new URL('../public', import.meta.url).pathname });
  const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  const base = `http://127.0.0.1:${s.address().port}`;
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'bsm' };
  try {
    const login = await fetch(base + '/api/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'keeper1', password: 'Strong-pass-3' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    await sync.flush(); // the login itself is a change
    const r = await fetch(base + '/api/items', { method: 'POST', headers: { ...H, cookie }, body: JSON.stringify({ name: 'Wire rope 16mm', uom: 'MTR', category: 'LF', openingQty: 100 }) });
    assert.equal(r.status, 201);
    assert.equal(ctx.store.pendingCount(), 0, 'nothing left waiting when the reply arrives');
    const journal = sheets._tabs.get('Journal').slice(1).map((row) => row[3]);
    assert.ok(journal.includes('items') && journal.includes('ledger'), 'item and opening stock are in the sheet');
  } finally { s.close(); sync.stop(); }
});
