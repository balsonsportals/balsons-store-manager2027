import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshStore, d } from './helpers.js';
import { makeSync } from '../src/sync.js';
import { makeFakeSheets } from '../src/sheets.js';
import { createApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { toCsv } from '../src/reports.js';

const PUBLIC = new URL('../public', import.meta.url).pathname;
let server, base, ctx;

async function start(appCtx) {
  const app = createApp({ config: { sheetsEnabled: false, sessionHours: 12 }, publicDir: PUBLIC, ...appCtx });
  return new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
}

before(async () => {
  ctx = freshStore();
  const sync = makeSync({ store: ctx.store, client: null });
  server = await start({ store: ctx.store, sync });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'bsm' };
async function login(username, password) {
  const r = await fetch(base + '/api/login', { method: 'POST', headers: H, body: JSON.stringify({ username, password }) });
  assert.equal(r.status, 200);
  return r.headers.get('set-cookie').split(';')[0];
}
async function api(cookie, method, path, body, extra = {}) {
  const r = await fetch(base + path, { method, headers: { ...H, cookie, ...extra }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  return { status: r.status, ...j, headers: r.headers };
}

test('session cookie is HttpOnly + SameSite; unauthenticated API is refused', async () => {
  const r = await fetch(base + '/api/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'keeper1', password: 'Strong-pass-3' }) });
  assert.match(r.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
  assert.equal((await fetch(base + '/api/items')).status, 401);
});

test('writes without the app header are blocked (cross-site protection)', async () => {
  const c = await login('keeper1', 'Strong-pass-3');
  const r = await fetch(base + '/api/items', { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: c }, body: JSON.stringify({ name: 'X', uom: 'NOS', category: 'LF' }) });
  assert.equal(r.status, 403);
});

test('a save larger than 12 MB gets a clear 413 message, not a server error', async () => {
  const c = await login('keeper1', 'Strong-pass-3');
  const r = await fetch(base + '/api/gate', { method: 'POST', headers: { ...H, cookie: c }, body: JSON.stringify({ entryType: 'VISITOR', name: 'x', purpose: 'y', pad: 'a'.repeat(13 * 1024 * 1024) }) });
  assert.equal(r.status, 413);
  assert.match((await r.json()).error.message, /12 MB/);
});

test('IDEMPOTENCY: the same offline entry sent twice creates ONE GRN and one stock movement', async () => {
  const c = await login('keeper1', 'Strong-pass-3');
  const item = (await api(c, 'POST', '/api/items', { name: 'D-shackle 12T', uom: 'NOS', category: 'LF', openingQty: 1 })).data;
  const body = { date: d(), supplier: 'Offline Supplier', lines: [{ itemId: item.id, qty: 3 }] };
  const key = 'offline-entry-000123';
  const r1 = await api(c, 'POST', '/api/grn', body, { 'Idempotency-Key': key });
  const r2 = await api(c, 'POST', '/api/grn', body, { 'Idempotency-Key': key });
  assert.equal(r1.status, 201); assert.equal(r2.status, 201);
  assert.equal(r2.headers.get('idempotent-replay'), 'true');
  assert.equal(r1.data.grn_no, r2.data.grn_no);
  assert.equal(ctx.store.all("SELECT * FROM grn WHERE supplier = 'Offline Supplier'").length, 1);
  assert.equal((await api(c, 'GET', `/api/items/${item.id}`)).data.goodQty, 4);
});

test('roles: Store Keeper cannot cancel, post a stock audit, manage users or settings', async () => {
  const c = await login('keeper1', 'Strong-pass-3');
  const g = ctx.store.get('SELECT id FROM grn LIMIT 1');
  assert.equal((await api(c, 'POST', `/api/grn/${g.id}/cancel`, { reason: 'x' })).status, 403);
  assert.equal((await api(c, 'GET', '/api/users')).status, 403);
  assert.equal((await api(c, 'PUT', '/api/settings', { company_name: 'X' })).status, 403);
  const a = (await api(c, 'POST', '/api/audits', { date: d() })).data;
  assert.equal((await api(c, 'POST', `/api/audits/${a.id}/post`)).status, 403);
  const adm = await login('admin1', 'Strong-pass-1');
  assert.equal((await api(adm, 'POST', `/api/audits/${a.id}/discard`)).status, 200);
});

test('validation errors come back as readable messages with status 400/409', async () => {
  const c = await login('keeper1', 'Strong-pass-3');
  const r = await api(c, 'POST', '/api/mis', { date: d(), issuedTo: '', lines: [] });
  assert.equal(r.status, 400);
  assert.match(r.error.message, /Issued to is required/);
  const item = ctx.store.get('SELECT id FROM items LIMIT 1');
  const r2 = await api(c, 'POST', '/api/mis', { date: d(), issuedTo: 'Ravi', lines: [{ itemId: item.id, qty: 9999 }] });
  assert.equal(r2.status, 409);
  assert.match(r2.error.message, /Not enough stock/);
});

test('exports: CSV, Excel and PDF download with the right type', async () => {
  const c = await login('keeper1', 'Strong-pass-3');
  for (const [fmt, type, magic] of [['csv', 'text/csv', '﻿Code'], ['xlsx', 'spreadsheetml', 'PK'], ['pdf', 'application/pdf', '%PDF']]) {
    const r = await fetch(`${base}/api/export/stock?format=${fmt}`, { headers: { cookie: c } });
    assert.equal(r.status, 200, fmt);
    assert.match(r.headers.get('content-type'), new RegExp(type));
    assert.match(r.headers.get('content-disposition'), /attachment; filename="BALSONS-stock-/);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.ok(buf.toString('utf8', 0, magic.length + 3).startsWith(magic), fmt);
  }
  for (const rep of ['ledger', 'grn', 'mis', 'returns', 'outstanding', 'alerts', 'items', 'audit-log']) {
    const r = await fetch(`${base}/api/export/${rep}?format=pdf`, { headers: { cookie: c } });
    assert.equal(r.status, 200, rep);
  }
});

test('CSV export neutralises spreadsheet formulas (CSV injection)', () => {
  const csv = toCsv({ def: { columns: [['a', 'A'], ['b', 'B']] }, rows: [{ a: '=HYPERLINK("http://x")', b: '-12.5' }] });
  assert.match(csv, /'=HYPERLINK/);
  assert.match(csv, /,-12\.5/);
});

test('printable slips: GRN / MIS / Return render with branding; need sign-in', async () => {
  const c = await login('keeper1', 'Strong-pass-3');
  const item = (await api(c, 'POST', '/api/items', { name: 'Webbing sling 1T', uom: 'NOS', category: 'LF', returnable: true, openingQty: 5 })).data;
  const m = (await api(c, 'POST', '/api/mis', { date: d(), issuedTo: 'Suresh <b>', site: 'Yard 2', lines: [{ itemId: item.id, qty: 2 }] })).data;
  const rt = (await api(c, 'POST', '/api/returns', { misId: m.id, date: d(), returnedBy: 'Suresh', lines: [{ misLineId: m.lines[0].id, good: 1, lost: 1 }] })).data;
  const page = await (await fetch(`${base}/print/mis/${m.id}`, { headers: { cookie: c } })).text();
  assert.match(page, /Material Issue Slip/);
  assert.match(page, new RegExp(m.mis_no.replace(/\//g, '\\/')));
  assert.match(page, /Suresh &lt;b&gt;/, 'HTML escaped');
  assert.match(page, /BALSONS/);
  const rp = await (await fetch(`${base}/print/returns/${rt.id}`, { headers: { cookie: c } })).text();
  assert.match(rp, /Material Return Slip/);
  assert.match(rp, /Full return/);
  const anon = await fetch(`${base}/print/mis/${m.id}`, { redirect: 'manual' });
  assert.equal(anon.status, 302);
});

test('login lockout after 5 wrong passwords', async () => {
  let r;
  for (let i = 0; i < 5; i++) r = await fetch(base + '/api/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'admin2', password: 'wrong-pass-9' }) });
  assert.equal(r.status, 423);
  r = await fetch(base + '/api/login', { method: 'POST', headers: H, body: JSON.stringify({ username: 'admin2', password: 'Strong-pass-2' }) });
  assert.equal(r.status, 423);
});

test('RESTORE GATE: a fresh cloud instance refuses writes until data is restored from Sheets', async () => {
  const empty = openDb(':memory:');
  const sheets = makeFakeSheets();
  sheets.stats.failNext = 1000; // Google not reachable yet
  const sync = makeSync({ store: empty, client: sheets, mirrorTabs: false, log: { info() {}, warn() {} } });
  await sync.start();
  const s2 = await (async () => { const app = createApp({ config: { sheetsEnabled: true, sessionHours: 12 }, store: empty, sync, publicDir: PUBLIC }); return new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); }); })();
  const b2 = `http://127.0.0.1:${s2.address().port}`;
  const r = await fetch(b2 + '/api/setup', { method: 'POST', headers: H, body: JSON.stringify({ username: 'x1', name: 'X', password: 'Pass-word-1' }) });
  assert.equal(r.status, 503);
  assert.match((await r.json()).error.message, /being restored/);
  const h = await (await fetch(b2 + '/api/health')).json();
  assert.equal(h.data.writable, false);
  sync.stop();
  s2.close();
});

test('first-time setup is only possible once', async () => {
  const r = await fetch(base + '/api/setup', { method: 'POST', headers: H, body: JSON.stringify({ username: 'late', name: 'Late', password: 'Pass-word-1' }) });
  assert.equal(r.status, 409);
});
