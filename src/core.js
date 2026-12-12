// Shared business helpers: errors, validation, audit history, settings,
// financial-year slip numbering and the single stock-movement function.
import { newId, nowIso } from './db.js';

export class AppError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}
export const bad = (msg, details) => new AppError(400, 'VALIDATION', msg, details);
export const notFound = (what) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = (msg = 'You do not have permission for this') => new AppError(403, 'FORBIDDEN', msg);
export const conflict = (msg, details) => new AppError(409, 'CONFLICT', msg, details);

// ---------- validation ----------
export function text(v, field, { required = false, max = 200 } = {}) {
  const s = v === undefined || v === null ? '' : String(v).trim();
  if (required && !s) throw bad(`${field} is required`, { field });
  if (s.length > max) throw bad(`${field} is too long (max ${max})`, { field });
  return s;
}

export function qty(v, field, { allowZero = false } = {}) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) throw bad(`${field} must be ${allowZero ? 'zero or more' : 'more than zero'}`, { field });
  if (Math.round(n * 1000) !== n * 1000) throw bad(`${field}: at most 3 decimal places`, { field });
  if (n > 1e9) throw bad(`${field} is too large`, { field });
  return n;
}

export function date(v, field) {
  const s = String(v || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw bad(`${field} must be a date (YYYY-MM-DD)`, { field });
  const today = nowIso().slice(0, 10);
  if (s > today) throw bad(`${field} cannot be in the future`, { field });
  return s;
}

export const round3 = (n) => Math.round(n * 1000) / 1000;

// ---------- audit history ----------
export function audit(store, user, action, entity, entityId = '', refNo = '', details = '') {
  store.put('audit_log', {
    id: newId(), ts: nowIso(), user_id: user ? user.id : 'SYSTEM', username: user ? user.username : 'system',
    action, entity, entity_id: String(entityId), ref_no: refNo || '', details: (typeof details === 'string' ? details : JSON.stringify(details)).slice(0, 4000),
  });
}

// ---------- settings ----------
export const DEFAULT_SETTINGS = {
  company_name: 'BALSONS',
  company_tagline: '',
  company_address: '',
  company_phone: '',
  company_email: '',
  company_gstin: '',
  store_name: 'Main Store',
};

export function getSettings(store) {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of store.all('SELECT id, value FROM settings')) {
    if (!(r.id in DEFAULT_SETTINGS)) continue; // e.g. slip formats saved by an older version
    try { out[r.id] = JSON.parse(r.value); } catch { out[r.id] = r.value; }
  }
  return out;
}

export function saveSettings(store, user, patch) {
  const allowed = Object.keys(DEFAULT_SETTINGS);
  const changes = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (!allowed.includes(k)) throw bad(`Unknown setting ${k}`);
    changes[k] = text(v, k, { max: k === 'company_address' ? 300 : 120 });
  }
  store.tx(() => {
    for (const [k, v] of Object.entries(changes)) store.put('settings', { id: k, value: JSON.stringify(v), updated_at: nowIso() });
    if (Object.keys(changes).length) audit(store, user, 'SETTINGS_UPDATE', 'settings', '', '', changes);
  });
  return getSettings(store);
}

// ---------- BHLS ID standard (fixed, not a setting) ----------
// Documents: BHLS-[TYPE]-[FY]-[SERIAL], e.g. BHLS-GRN-26-27-0001. Financial year April–March,
// a separate sequence per document type per year, issued inside the saving transaction.
// Items: BHLS-[CATEGORY]-[SERIAL], one permanent sequence per category, never reused.
// Gate entries keep GE/2026-27/0001.
export const DOC_TYPES = { grn: 'GRN', mis: 'ISS', rtn: 'RET', audit: 'AUD', challan: 'CHL' };
export const ITEM_CATEGORIES = {
  LF: 'Lifting & Rigging Equipment',
  PT: 'Power Tools & Equipment',
  MT: 'Measuring & Testing Instruments',
  HF: 'Hardware & Fasteners',
  CC: 'Consumables & Chemicals',
  ELE: 'Electrical – Cables & Connectivity',
  SF: 'Safety & Consumables',
};

export function financialYear(isoDate) {
  const y = Number(isoDate.slice(0, 4));
  const start = Number(isoDate.slice(5, 7)) >= 4 ? y : y - 1;
  return { label: `${start}-${String(start + 1).slice(2)}`, short: `${String(start).slice(2)}-${String(start + 1).slice(2)}` };
}

function takeSerial(store, key) {
  const cur = store.get('SELECT value FROM counters WHERE id = ?', key);
  const seq = (cur ? cur.value : 0) + 1;
  store.put('counters', { id: key, value: seq, updated_at: nowIso() });
  return String(seq).padStart(4, '0');
}

export function nextNumber(store, series, isoDate) {
  const fy = financialYear(isoDate);
  const serial = takeSerial(store, `${series}:${fy.label}`);
  if (series === 'gate') return `GE/${fy.label}/${serial}`;
  if (!DOC_TYPES[series]) throw new Error(`Unknown number series ${series}`);
  return `BHLS-${DOC_TYPES[series]}-${fy.short}-${serial}`;
}

export function nextItemCode(store, category) {
  if (!ITEM_CATEGORIES[category]) throw bad('Choose an item category', { field: 'category' });
  return `BHLS-${category}-${takeSerial(store, `item:${category}`)}`;
}

// ---------- stock movement (the only place stock changes) ----------
export function moveStock(store, user, { itemId, txnType, refId = '', refNo = '', txnDate, goodIn = 0, goodOut = 0, damagedIn = 0, damagedOut = 0, lost = 0, note = '' }) {
  const item = store.get('SELECT id, code, name, uom FROM items WHERE id = ?', itemId);
  if (!item) throw notFound(`Item ${itemId}`);
  const st = store.get('SELECT * FROM stock WHERE id = ?', itemId) || { id: itemId, good_qty: 0, damaged_qty: 0 };
  const good = round3(st.good_qty + goodIn - goodOut);
  const damaged = round3(st.damaged_qty + damagedIn - damagedOut);
  if (good < 0) throw conflict(`Not enough stock of ${item.code} ${item.name}: available ${st.good_qty} ${item.uom}, needed ${goodOut}`, { itemId, available: st.good_qty, needed: goodOut });
  if (damaged < 0) throw conflict(`Not enough damaged stock of ${item.code} ${item.name}: available ${st.damaged_qty}`, { itemId });
  store.put('stock', { id: itemId, good_qty: good, damaged_qty: damaged, updated_at: nowIso() });
  store.put('ledger', {
    id: newId(), ts: nowIso(), txn_date: txnDate || nowIso().slice(0, 10), item_id: itemId, txn_type: txnType, ref_id: refId, ref_no: refNo,
    good_in: goodIn, good_out: goodOut, damaged_in: damagedIn, damaged_out: damagedOut, lost,
    good_balance: good, damaged_balance: damaged, user_id: user.id, note,
  });
  return { good, damaged };
}

export function stockLevel(row) {
  if (row.good_qty <= 0) return 'OUT';
  if (row.min_level > 0 && row.good_qty <= row.min_level) return 'LOW';
  return 'OK';
}
