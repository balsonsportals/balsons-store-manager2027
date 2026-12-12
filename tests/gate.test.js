import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { freshStore, snapshot } from './helpers.js';
import { createUser } from '../src/auth.js';
import * as gate from '../src/gate.js';
import { createApp } from '../src/app.js';
import { makeSync } from '../src/sync.js';
import { makeFakeSheets } from '../src/sheets.js';
import { makeDriveClient, makeEvidenceUploader, evidencePath } from '../src/drive.js';
import { openDb } from '../src/db.js';

const PUBLIC = new URL('../public', import.meta.url).pathname;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bsm-gate-'));
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), crypto.randomBytes(500)]).toString('base64');
const visitor = { entryType: 'VISITOR', name: 'Anil Kulkarni', mobile: '98220 11223', company: 'L&T', toMeet: 'Site manager', purpose: 'Crane inspection' };
const vehicle = { entryType: 'VEHICLE', vehicleNo: 'mh 12 ab 4521', vehicleType: 'Truck', name: 'Raju', purpose: 'Delivery' };
const material = { entryType: 'MATERIAL', materialDirection: 'INWARD', challanNo: 'DC-778', company: 'Shree Ganesh Lifting Tools', vehicleNo: 'MH14XY9', lines: [{ description: 'Wire rope 16mm', qty: 200, uom: 'mtr' }, { description: 'Shackles 8.5T', qty: 6, uom: 'nos' }] };

function setup() {
  const ctx = freshStore();
  ctx.guard = createUser(ctx.store, ctx.admin, { username: 'guard1', name: 'Gate Guard', role: 'GATE_OPERATOR', password: 'Gate-pass-11', mustChange: false });
  ctx.dir = tmp();
  return ctx;
}

test('entry IDs: GE/<financial year>/0001, 0002 … issued by the server', () => {
  const { store, guard, dir } = setup();
  const a = gate.createEntry(store, guard, visitor, { dataDir: dir });
  const b = gate.createEntry(store, guard, vehicle, { dataDir: dir });
  assert.match(a.entry_no, /^GE\/\d{4}-\d{2}\/0001$/);
  assert.match(b.entry_no, /^GE\/\d{4}-\d{2}\/0002$/);
  assert.equal(b.vehicle_no, 'MH12AB4521');
  assert.equal(a.status, 'INSIDE');
});

test('material challan: lines saved; gate record only — store stock untouched', () => {
  const { store, guard, dir } = setup();
  const before = store.all('SELECT * FROM ledger').length;
  const m = gate.createEntry(store, guard, material, { dataDir: dir });
  assert.equal(m.lines.length, 2);
  assert.equal(m.lines[0].uom, 'MTR');
  assert.equal(m.material_direction, 'INWARD');
  assert.equal(store.all('SELECT * FROM ledger').length, before);
  assert.equal(store.all('SELECT * FROM grn').length, 0);
});

test('validation per entry type', () => {
  const { store, guard, dir } = setup();
  assert.throws(() => gate.createEntry(store, guard, { entryType: 'VISITOR', name: 'X' }, { dataDir: dir }), /Purpose is required/);
  assert.throws(() => gate.createEntry(store, guard, { entryType: 'VEHICLE', name: 'X' }, { dataDir: dir }), /Vehicle no. is required/);
  assert.throws(() => gate.createEntry(store, guard, { ...material, lines: [] }, { dataDir: dir }), /at least one material line/);
  assert.throws(() => gate.createEntry(store, guard, { ...material, materialDirection: '' }, { dataDir: dir }), /Inward or Outward/);
  assert.throws(() => gate.createEntry(store, guard, { ...visitor, files: [{ name: 'a.exe', mime: 'application/x-msdownload', dataBase64: 'AAAA' }] }, { dataDir: dir }), /only JPG, PNG or PDF/);
  assert.equal(store.all('SELECT * FROM gate_entries').length, 0, 'nothing saved, no number used');
  assert.equal(store.get("SELECT 1 AS x FROM counters WHERE id LIKE 'gate:%'"), undefined);
});

test('daily workflow: IN on save, Mark OUT once (a second OUT changes nothing); inside / today lists', () => {
  const { store, guard, dir } = setup();
  const a = gate.createEntry(store, guard, visitor, { dataDir: dir });
  gate.createEntry(store, guard, vehicle, { dataDir: dir });
  let l = gate.listEntries(store, { view: 'INSIDE' });
  assert.equal(l.counts.inside, 2); assert.equal(l.counts.today, 2);
  const o1 = gate.markOut(store, guard, a.id);
  const o2 = gate.markOut(store, guard, a.id);
  assert.equal(o1.status, 'OUT'); assert.equal(o2.out_at, o1.out_at);
  l = gate.listEntries(store, { view: 'INSIDE' });
  assert.equal(l.rows.length, 1);
  assert.equal(gate.listEntries(store, { view: 'DAY', q: 'anil' }).rows.length, 1);
  assert.equal(store.all("SELECT * FROM audit_log WHERE action = 'GATE_OUT'").length, 1);
});

test('evidence without Drive: kept on the server; same photo twice = one file', () => {
  const { store, guard, dir } = setup();
  const e = gate.createEntry(store, guard, { ...visitor, files: [{ name: 'id card.jpg', mime: 'image/jpeg', dataBase64: JPEG }, { name: 'copy.jpg', mime: 'image/jpeg', dataBase64: JPEG }] }, { dataDir: dir, driveEnabled: false });
  assert.equal(e.evidence.length, 2);
  assert.equal(e.evidence[0].upload_status, 'LOCAL_ONLY');
  assert.equal(fs.readdirSync(path.join(dir, 'evidence')).length, 1);
});

// ---------------- HTTP ----------------
async function server(ctx, evidence = null) {
  const sync = makeSync({ store: ctx.store, client: null });
  const app = createApp({ config: { sheetsEnabled: false, sessionHours: 12, dataDir: ctx.dir }, store: ctx.store, sync, publicDir: PUBLIC, evidence });
  const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  return { s, base: `http://127.0.0.1:${s.address().port}` };
}
const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'bsm' };
async function login(base, username, password) {
  const r = await fetch(base + '/api/login', { method: 'POST', headers: H, body: JSON.stringify({ username, password }) });
  return r.headers.get('set-cookie').split(';')[0];
}

test('HTTP: the same entry submitted again (same key) does not create a second record', async () => {
  const ctx = setup();
  const { s, base } = await server(ctx);
  const c = await login(base, 'guard1', 'Gate-pass-11');
  const body = JSON.stringify({ ...visitor, files: [{ name: 'photo.jpg', mime: 'image/jpeg', dataBase64: JPEG }] });
  const send = () => fetch(base + '/api/gate', { method: 'POST', headers: { ...H, cookie: c, 'Idempotency-Key': 'gate-form-0001' }, body }).then((r) => r.json());
  const [r1, r2, r3] = await Promise.all([send(), send(), send()]);
  assert.equal(r1.data.entry_no, r2.data.entry_no); assert.equal(r2.data.entry_no, r3.data.entry_no);
  assert.equal(ctx.store.all('SELECT * FROM gate_entries').length, 1);
  assert.equal(ctx.store.all('SELECT * FROM evidence').length, 1);
  s.close();
});

test('HTTP: 40 operators saving at the same moment get 40 different entry IDs', async () => {
  const ctx = setup();
  const { s, base } = await server(ctx);
  const c = await login(base, 'guard1', 'Gate-pass-11');
  const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => fetch(base + '/api/gate', { method: 'POST', headers: { ...H, cookie: c, 'Idempotency-Key': `parallel-entry-${i}` }, body: JSON.stringify({ ...vehicle, vehicleNo: `MH12AA${1000 + i}` }) }).then((r) => r.json())));
  const nos = rs.map((r) => r.data.entry_no);
  assert.equal(new Set(nos).size, 40);
  assert.ok(nos.every((n) => /^GE\/\d{4}-\d{2}\/00\d\d$/.test(n)));
  s.close();
});

test('HTTP: Gate Operator can use Gate Entry only; Store Keeper can use it too', async () => {
  const ctx = setup();
  const { s, base } = await server(ctx);
  const g = await login(base, 'guard1', 'Gate-pass-11');
  for (const p of ['/api/items', '/api/dashboard', '/api/grn', '/api/export/stock?format=csv', '/api/audit-log']) assert.equal((await fetch(base + p, { headers: { cookie: g } })).status, 403, p);
  const ok = await fetch(base + '/api/gate', { method: 'POST', headers: { ...H, cookie: g }, body: JSON.stringify(material) });
  assert.equal(ok.status, 201);
  const k = await login(base, 'keeper1', 'Strong-pass-3');
  assert.equal((await fetch(base + '/api/gate?view=INSIDE', { headers: { cookie: k } })).status, 200);
  const ev = await fetch(base + '/api/gate', { method: 'POST', headers: { ...H, cookie: g }, body: JSON.stringify({ ...visitor, files: [{ name: 'p.jpg', mime: 'image/jpeg', dataBase64: JPEG }] }) }).then((r) => r.json());
  const file = await fetch(`${base}/api/gate/evidence/${ev.data.evidence[0].id}`, { headers: { cookie: g } });
  assert.equal(file.headers.get('content-type'), 'image/jpeg');
  assert.equal((await fetch(`${base}/api/gate/evidence/${ev.data.evidence[0].id}`)).status, 401);
  s.close();
});

// ---------------- Google Drive ----------------
test('Drive: evidence is uploaded to the Shared Drive folder (supportsAllDrives) and the link saved; failures retry; lost server copies are flagged', async () => {
  const ctx = setup();
  const calls = [];
  let fail = true;
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sa = { client_email: 'sync@x.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  const fetchImpl = async (url, opts) => {
    if (url.includes('oauth2')) return new Response('{"access_token":"t","expires_in":3600}');
    calls.push({ url, body: Buffer.from(opts.body).toString('latin1') });
    if (fail) return new Response('{"error":"backend"}', { status: 503 });
    return new Response('{"id":"drive-file-1","webViewLink":"https://drive.google.com/file/d/drive-file-1/view"}');
  };
  const drive = makeDriveClient({ serviceAccount: sa, folderId: 'FOLDER123', fetchImpl });
  const up = makeEvidenceUploader({ store: ctx.store, dataDir: ctx.dir, drive, log: { warn() {} } });
  const e = gate.createEntry(ctx.store, ctx.guard, { ...visitor, files: [{ name: 'id.jpg', mime: 'image/jpeg', dataBase64: JPEG }] }, { dataDir: ctx.dir, driveEnabled: true });
  await up.kick();
  let ev = ctx.store.get('SELECT * FROM evidence');
  assert.equal(ev.upload_status, 'PENDING');
  assert.match(ev.last_error, /503/);
  fail = false;
  await up.kick();
  up.stop();
  ev = ctx.store.get('SELECT * FROM evidence');
  assert.equal(ev.upload_status, 'UPLOADED');
  assert.equal(ev.drive_file_id, 'drive-file-1');
  const last = calls[calls.length - 1];
  assert.match(last.url, /upload\/drive\/v3\/files\?uploadType=multipart&supportsAllDrives=true/);
  assert.match(last.body, /"parents":\["FOLDER123"\]/);
  assert.match(last.body, new RegExp(e.entry_no.replace(/\//g, '-')));
  // A cloud restart wiped the server copy before upload:
  const e2 = gate.createEntry(ctx.store, ctx.guard, { ...vehicle, files: [{ name: 'rc.pdf', mime: 'application/pdf', dataBase64: Buffer.from('%PDF-1.4 test').toString('base64') }] }, { dataDir: ctx.dir, driveEnabled: true });
  fs.unlinkSync(evidencePath(ctx.dir, e2.evidence.length && ctx.store.get('SELECT sha256 FROM evidence WHERE entry_id = ?', e2.id).sha256, 'application/pdf'));
  await up.kick();
  assert.equal(ctx.store.get('SELECT upload_status FROM evidence WHERE entry_id = ?', e2.id).upload_status, 'FILE_MISSING');
});

test('gate register is in the Google Sheet (readable tab) and is restored after a cloud restart', async () => {
  const ctx = setup();
  const sheets = makeFakeSheets();
  const sync = makeSync({ store: ctx.store, client: sheets, log: { info() {}, warn() {} } });
  await sync.start();
  const a = gate.createEntry(ctx.store, ctx.guard, material, { dataDir: ctx.dir });
  gate.markOut(ctx.store, ctx.guard, a.id);
  await sync.push();
  await sync.refreshMirrors();
  sync.stop();
  const reg = sheets._tabs.get('GateRegister');
  assert.equal(reg[0][0], 'entry_no');
  assert.equal(reg[1][0], a.entry_no);
  assert.match(reg[1][reg[0].indexOf('materials')], /Wire rope 16mm x 200 MTR/);
  const fresh = openDb(':memory:');
  const s2 = makeSync({ store: fresh, client: sheets, mirrorTabs: false, log: { info() {}, warn() {} } });
  await s2.start();
  assert.deepEqual(snapshot(fresh), snapshot(ctx.store));
  assert.equal(gate.getEntry(fresh, a.id).status, 'OUT');
});
