// HTTP API + static web app.
import express from 'express';
import path from 'node:path';
import { AppError, bad, getSettings, saveSettings, ITEM_CATEGORIES } from './core.js';
import * as inv from './inventory.js';
import * as auth from './auth.js';
import { buildReport, toCsv, toXlsx, toPdf, REPORTS } from './reports.js';
import { renderSlip } from './print.js';
import { renderChallan } from './challan-print.js';
import * as gate from './gate.js';
import * as challan from './challan.js';
import { evidencePath } from './drive.js';
import fs from 'node:fs';
import { newId, nowIso } from './db.js';

const COOKIE = 'bsm_sid';
const KEY_RE = /^[A-Za-z0-9_-]{8,80}$/;

export function createApp({ config, store, sync, publicDir, version = '1.0.0', evidence = null }) {
  const app = express();
  if (config.trustProxy) app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '12mb' })); // gate entries carry up to 3 photos / documents
  app.use((req, res, next) => { if (!req.body || typeof req.body !== 'object') req.body = {}; next(); });

  // ---- security headers ----
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
    });
    next();
  });

  // ---- live updates (Server-Sent Events) ----
  const clients = new Set();
  const broadcast = (event, data) => { const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(msg); };
  store.onCommit((tables) => broadcast('change', { tables, at: nowIso() }));
  const hb = setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000);
  if (hb.unref) hb.unref();
  app.locals.broadcast = broadcast;

  // ---- session ----
  const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
  app.use((req, res, next) => { req.token = cookies(req)[COOKIE]; req.user = auth.sessionUser(store, req.token); next(); });
  const setCookie = (req, res, token, expires) => {
    const secure = req.secure ? '; Secure' : '';
    res.set('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/${secure}${expires ? `; Expires=${new Date(expires).toUTCString()}` : '; Max-Age=0'}`);
  };

  // Writes need the app's own header (blocks cross-site form posts) and must not run
  // while a fresh cloud instance is still restoring its data from Google Sheets.
  const writesAllowed = () => !config.sheetsEnabled || sync.status().ready || !store.isEmpty();
  app.use('/api', (req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      if (req.get('X-Requested-With') !== 'bsm') return next(new AppError(403, 'CSRF', 'Request blocked'));
      if (!writesAllowed()) return next(new AppError(503, 'RESTORING', 'The store database is being restored from Google Sheets. Please try again in a moment.'));
    }
    next();
  });

  const ok = (res, data, status = 200) => res.status(status).json({ ok: true, data });
  const need = (...roles) => (req, res, next) => { auth.requireRole(req.user, ...roles); next(); };
  const ANY = need();
  const ADMIN = need('ADMIN');
  const STORE = need('ADMIN', 'STORE_KEEPER');   // store pages; Gate Operators see only Gate Entry

  // Mutations: one transaction including the idempotency record, so a retried
  // request with the same Idempotency-Key returns the first result, never a duplicate.
  const cmd = (fn, status = 200) => async (req, res) => {
    const key = req.get('Idempotency-Key');
    if (key && !KEY_RE.test(key)) throw bad('Bad Idempotency-Key');
    const id = key ? `${req.user ? req.user.id : 'anon'}:${key}` : null;
    if (id) {
      const prev = store.get('SELECT * FROM idempotency WHERE id = ?', id);
      if (prev) { res.set('Idempotent-Replay', 'true'); return res.status(prev.status).json(JSON.parse(prev.body)); }
    }
    const body = store.tx(() => {
      const data = fn(req);
      const out = { ok: true, data };
      if (id) {
        const brief = JSON.stringify(out).length > 20000 ? { ok: true, data: { id: data && data.id, replayed: true } } : out;
        store.put('idempotency', { id, user_id: req.user ? req.user.id : 'anon', status, body: JSON.stringify(brief), created_at: nowIso() });
      }
      return out;
    });
    if (config.waitForGoogle) await waitForGoogle();
    res.status(status).json(body);
  };
  // Cloud Run: reply only after the change is in the Sheet (and gate files in Drive), max ~10 s.
  // If Google is slow or down, the change is still saved here and retried in the background.
  const waitForGoogle = () => Promise.race([
    Promise.all([sync.flush(10000), evidence ? evidence.kick() : null]).catch(() => {}),
    new Promise((r) => setTimeout(r, 10500)),
  ]);

  // ---------- public ----------
  app.get('/api/health', (req, res) => {
    const s = sync.status();
    ok(res, { status: 'up', version, time: nowIso(), sheets: { enabled: s.enabled, ready: s.ready, pending: s.pending, lastError: s.lastError ? 'sync error' : null }, writable: writesAllowed() });
  });
  app.get('/api/setup-needed', (req, res) => ok(res, { needed: !store.get('SELECT 1 AS x FROM users LIMIT 1'), restoring: !writesAllowed(), company: getSettings(store).company_name }));
  app.post('/api/setup', (req, res) => {
    if (store.get('SELECT 1 AS x FROM users LIMIT 1')) throw new AppError(409, 'DONE', 'Setup already completed');
    // Online, the first Admin comes from ADMIN_USERNAME / ADMIN_PASSWORD; this page only works on the server computer itself.
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.get('x-forwarded-for');
    if (!local) throw new AppError(403, 'SETUP_LOCAL_ONLY', 'First-time setup works only on the server computer. Online, set ADMIN_USERNAME and ADMIN_PASSWORD on the host.');
    const u = auth.createUser(store, { id: 'SYSTEM', username: 'setup' }, { ...req.body, role: 'ADMIN', mustChange: false });
    ok(res, u, 201);
  });

  const attempts = new Map();
  app.post('/api/login', (req, res) => {
    const ip = req.ip || 'x';
    const now = Date.now();
    const a = (attempts.get(ip) || []).filter((t) => now - t < 60000);
    if (a.length >= 20) throw new AppError(429, 'RATE_LIMIT', 'Too many sign-in attempts. Wait a minute.');
    a.push(now); attempts.set(ip, a);
    const r = auth.login(store, req.body || {}, config.sessionHours);
    setCookie(req, res, r.token, r.expires);
    ok(res, { user: r.user });
  });
  app.post('/api/logout', (req, res) => { if (req.token) auth.logout(store, req.token); setCookie(req, res, '', null); ok(res, {}); });

  // ---------- signed in ----------
  app.get('/api/me', ANY, (req, res) => ok(res, { user: req.user, settings: getSettings(store), uoms: inv.UOMS, categories: ITEM_CATEGORIES, reports: Object.fromEntries(Object.entries(REPORTS).map(([k, v]) => [k, { title: v.title, ranged: !!v.ranged }])) }));
  app.post('/api/me/password', ANY, cmd((req) => {
    const u = store.get('SELECT * FROM users WHERE id = ?', req.user.id);
    if (!auth.verifyPassword(req.body.oldPassword || '', u.pass_hash)) throw new AppError(400, 'WRONG_PASSWORD', 'Current password is wrong');
    auth.resetPassword(store, req.user, req.user.id, req.body.newPassword);
    return { changed: true };
  }));

  app.get('/api/dashboard', STORE, (req, res) => ok(res, inv.dashboard(store)));
  app.get('/api/alerts', STORE, (req, res) => ok(res, inv.alerts(store)));

  app.get('/api/items', STORE, (req, res) => ok(res, inv.listItems(store, { q: req.query.q, level: req.query.level, includeInactive: req.query.all === '1' })));
  app.get('/api/items/:id', STORE, (req, res) => ok(res, inv.getItem(store, req.params.id)));
  app.get('/api/items/:id/ledger', STORE, (req, res) => ok(res, inv.itemLedger(store, req.params.id, req.query)));
  app.post('/api/items', STORE, cmd((req) => inv.createItem(store, req.user, req.body), 201));
  app.put('/api/items/:id', STORE, cmd((req) => inv.updateItem(store, req.user, req.params.id, req.body)));
  app.post('/api/stock/damaged', ADMIN, cmd((req) => inv.damagedAction(store, req.user, req.body)));

  app.get('/api/grn', STORE, (req, res) => ok(res, inv.listDocs(store, 'grn', req.query)));
  app.get('/api/grn/:id', STORE, (req, res) => ok(res, inv.getGrn(store, req.params.id)));
  app.post('/api/grn', STORE, cmd((req) => inv.createGrn(store, req.user, req.body), 201));
  app.get('/api/mis', STORE, (req, res) => ok(res, inv.listDocs(store, 'mis', req.query)));
  app.get('/api/mis/:id', STORE, (req, res) => ok(res, inv.getMis(store, req.params.id)));
  app.post('/api/mis', STORE, cmd((req) => inv.createMis(store, req.user, req.body), 201));
  app.get('/api/returns', STORE, (req, res) => ok(res, inv.listDocs(store, 'returns', req.query)));
  app.get('/api/returns/:id', STORE, (req, res) => ok(res, inv.getReturn(store, req.params.id)));
  app.post('/api/returns', STORE, cmd((req) => inv.createReturn(store, req.user, req.body), 201));
  for (const kind of ['grn', 'mis', 'returns']) {
    app.post(`/api/${kind}/:id/cancel`, ADMIN, cmd((req) => inv.cancelDoc(store, req.user, kind, req.params.id, (req.body || {}).reason)));
  }

  app.get('/api/audits', STORE, (req, res) => ok(res, inv.listDocs(store, 'audits', req.query)));
  app.get('/api/audits/:id', STORE, (req, res) => ok(res, inv.getAudit(store, req.params.id)));
  app.post('/api/audits', STORE, cmd((req) => inv.createAudit(store, req.user, req.body), 201));
  app.put('/api/audits/:id/counts', STORE, cmd((req) => inv.saveAuditCounts(store, req.user, req.params.id, req.body)));
  app.post('/api/audits/:id/post', ADMIN, cmd((req) => inv.postAudit(store, req.user, req.params.id)));
  app.post('/api/audits/:id/discard', ADMIN, cmd((req) => inv.discardAudit(store, req.user, req.params.id)));

  app.get('/api/audit-log', STORE, (req, res) => {
    const from = req.query.from || '0000';
    const to = (req.query.to || '9999') + 'Z';
    let rows = store.all('SELECT * FROM audit_log WHERE ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 1000', from, to);
    const q = String(req.query.q || '').toLowerCase();
    if (q) rows = rows.filter((r) => [r.username, r.action, r.ref_no, r.details].some((v) => String(v).toLowerCase().includes(q)));
    ok(res, rows);
  });

  app.get('/api/users', ADMIN, (req, res) => ok(res, auth.listUsers(store)));
  app.post('/api/users', ADMIN, cmd((req) => auth.createUser(store, req.user, req.body), 201));
  app.put('/api/users/:id', ADMIN, cmd((req) => auth.updateUser(store, req.user, req.params.id, req.body)));
  app.post('/api/users/:id/password', ADMIN, cmd((req) => { auth.resetPassword(store, req.user, req.params.id, req.body.password); return { reset: true }; }));

  app.get('/api/settings', STORE, (req, res) => ok(res, getSettings(store)));
  app.put('/api/settings', ADMIN, cmd((req) => saveSettings(store, req.user, req.body)));

  // ---------- gate entry ----------
  app.get('/api/gate', ANY, (req, res) => ok(res, gate.listEntries(store, { view: req.query.view, day: req.query.day, q: req.query.q })));
  app.get('/api/gate/:id', ANY, (req, res) => ok(res, gate.getEntry(store, req.params.id)));
  app.post('/api/gate', ANY, cmd((req) => gate.createEntry(store, req.user, req.body, { dataDir: config.dataDir, driveEnabled: !!evidence }), 201));
  app.post('/api/gate/:id/out', ANY, cmd((req) => gate.markOut(store, req.user, req.params.id, req.body)));
  app.get('/api/gate/evidence/:id', ANY, (req, res) => {
    const ev = store.get('SELECT * FROM evidence WHERE id = ?', req.params.id);
    if (!ev) throw new AppError(404, 'NOT_FOUND', 'File not found');
    const file = evidencePath(config.dataDir, ev.sha256, ev.mime);
    if (fs.existsSync(file)) return res.set({ 'Content-Type': ev.mime, 'Content-Disposition': `inline; filename="${ev.file_name}"` }).sendFile(file);
    if (ev.drive_link) return res.redirect(ev.drive_link);
    throw new AppError(404, 'NOT_FOUND', 'File is not on this server and was not uploaded to Drive');
  });
  if (evidence) store.onCommit((tables) => { if (tables.includes('evidence')) evidence.kick(); });

  app.get('/api/sync/status', ANY, (req, res) => ok(res, { ...sync.status(), sheetsEnabled: config.sheetsEnabled, sheetUrl: config.sheetId ? `https://docs.google.com/spreadsheets/d/${config.sheetId}` : null }));
  app.post('/api/sync/push', ADMIN, async (req, res) => { await sync.push(); ok(res, sync.status()); });

  // ---------- returnable material challans (BHLS template) ----------
  app.get('/api/challans', STORE, (req, res) => ok(res, challan.listChallans(store, { q: req.query.q })));
  app.get('/api/challans/:id', STORE, (req, res) => ok(res, challan.getChallan(store, req.params.id)));
  app.post('/api/challans', STORE, cmd((req) => challan.createChallan(store, req.user, req.body), 201));

  // ---------- exports & print ----------
  app.get('/api/export/:report', STORE, async (req, res) => {
    const rep = buildReport(store, req.params.report, req.query);
    const fmt = String(req.query.format || 'csv');
    const base = `${rep.settings.company_name}-${req.params.report}-${nowIso().slice(0, 10)}`.replace(/[^A-Za-z0-9_-]+/g, '-');
    const send = (buf, type, ext) => { res.set({ 'Content-Type': type, 'Content-Disposition': `attachment; filename="${base}.${ext}"` }); res.send(buf); };
    if (fmt === 'csv') return send(toCsv(rep), 'text/csv; charset=utf-8', 'csv');
    if (fmt === 'xlsx') return send(await toXlsx(rep), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx');
    if (fmt === 'pdf') return send(await toPdf(rep), 'application/pdf', 'pdf');
    throw bad('Format must be csv, xlsx or pdf');
  });

  app.get('/print/challan/:id', (req, res) => {
    if (!req.user) return res.redirect('/#/login');
    auth.requireRole(req.user, 'ADMIN', 'STORE_KEEPER');
    res.set('Content-Type', 'text/html; charset=utf-8').send(renderChallan(store, req.params.id));
  });

  app.get('/print/:kind/:id', (req, res) => {
    if (!['grn', 'mis', 'returns', 'audits'].includes(req.params.kind)) throw new AppError(404, 'NOT_FOUND', 'Unknown slip type');
    if (!req.user) return res.redirect('/#/login');
    auth.requireRole(req.user, 'ADMIN', 'STORE_KEEPER');
    res.set('Content-Type', 'text/html; charset=utf-8').send(renderSlip(store, req.params.kind, req.params.id));
  });

  app.get('/api/stream', ANY, (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write(`event: sync\ndata: ${JSON.stringify(sync.status())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });

  // ---------- static ----------
  app.use(express.static(publicDir, { index: 'index.html', setHeaders: (res, p) => { if (/sw\.js$|index\.html$/.test(p)) res.set('Cache-Control', 'no-cache'); } }));
  app.use('/api', (req, res) => res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Unknown API route' } }));

  // ---------- errors ----------
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof AppError) return res.status(err.status).json({ ok: false, error: { code: err.code, message: err.message, details: err.details || null } });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: { code: 'BAD_JSON', message: 'Invalid request' } });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ ok: false, error: { code: 'TOO_LARGE', message: 'Too much data in one save (limit 12 MB). Attach fewer or smaller files.' } });
    if (err && /UNIQUE constraint failed/.test(err.message)) return res.status(409).json({ ok: false, error: { code: 'DUPLICATE', message: 'That record already exists' } });
    const ref = newId().slice(0, 8);
    console.error(`[error ${ref}]`, err);
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: `Something went wrong (ref ${ref})` } });
  });

  return app;
}
