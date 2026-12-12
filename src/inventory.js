// Item master, stock balance, GRN (inward), MIS (issue), returns, stock audits,
// and cancellation. Every function runs in one transaction.
import { newId, nowIso } from './db.js';
import { AppError, bad, notFound, conflict, forbidden, text, qty, date, round3, audit, nextNumber, nextItemCode, moveStock, stockLevel, ITEM_CATEGORIES } from './core.js';

// ======================= ITEMS =======================
const UOMS = ['NOS', 'SET', 'PAIR', 'KG', 'LTR', 'MTR', 'BOX', 'ROLL', 'PKT', 'BAG', 'CAN', 'DRUM', 'SQM', 'TON'];
export { UOMS };

function itemFields(d, partial) {
  const f = {};
  if (!partial || d.name !== undefined) f.name = text(d.name, 'Item name', { required: true, max: 120 });
  if (!partial || d.uom !== undefined) { f.uom = text(d.uom, 'Unit', { required: true, max: 10 }).toUpperCase(); }
  if (!partial) f.category = String(d.category || '').toUpperCase();
  if (d.location !== undefined) f.location = text(d.location, 'Location', { max: 60 });
  if (d.remarks !== undefined) f.remarks = text(d.remarks, 'Remarks', { max: 300 });
  if (d.minLevel !== undefined) f.min_level = qty(d.minLevel, 'Minimum level', { allowZero: true });
  if (d.returnable !== undefined) f.returnable = d.returnable ? 1 : 0;
  return f;
}

export function createItem(store, user, d) {
  const f = itemFields(d, false);
  const opening = d.openingQty ? qty(d.openingQty, 'Opening stock') : 0;
  return store.tx(() => {
    if (!ITEM_CATEGORIES[f.category]) throw bad('Choose an item category', { field: 'category' });
    const code = nextItemCode(store, f.category); // automatic and permanent; the category cannot change later
    if (store.get('SELECT 1 AS x FROM items WHERE code = ?', code)) throw new AppError(409, 'DUPLICATE', `Item code ${code} already exists`, { field: 'code' });
    const dupName = store.get('SELECT code FROM items WHERE lower(name) = lower(?) AND active = 1', f.name);
    if (dupName) throw new AppError(409, 'DUPLICATE', `An active item with this name already exists (${dupName.code})`, { field: 'name' });
    const item = store.put('items', { id: newId(), code, category: '', location: '', remarks: '', min_level: 0, returnable: 0, ...f, active: 1, created_at: nowIso(), created_by: user.id, updated_at: nowIso(), updated_by: user.id });
    store.put('stock', { id: item.id, good_qty: 0, damaged_qty: 0, updated_at: nowIso() });
    if (opening) moveStock(store, user, { itemId: item.id, txnType: 'OPENING', refId: item.id, refNo: code, goodIn: opening, note: 'Opening stock' });
    audit(store, user, 'ITEM_CREATE', 'item', item.id, code, { ...f, opening });
    return getItem(store, item.id);
  });
}

export function updateItem(store, user, id, d) {
  const cur = store.get('SELECT * FROM items WHERE id = ?', id);
  if (!cur) throw notFound('Item');
  const f = itemFields(d, true);
  if (d.active !== undefined) {
    if (user.role !== 'ADMIN') throw forbidden('Only Admin can activate or deactivate items');
    f.active = d.active ? 1 : 0;
    const st = store.get('SELECT * FROM stock WHERE id = ?', id);
    if (!f.active && st && (st.good_qty > 0 || st.damaged_qty > 0)) throw conflict('Item still has stock; it cannot be deactivated');
  }
  return store.tx(() => {
    store.put('items', { id, ...f, updated_at: nowIso(), updated_by: user.id });
    audit(store, user, 'ITEM_UPDATE', 'item', id, cur.code, f);
    return getItem(store, id);
  });
}

const ITEM_SQL = `SELECT i.*, COALESCE(s.good_qty,0) AS good_qty, COALESCE(s.damaged_qty,0) AS damaged_qty,
  (SELECT COALESCE(SUM(l.qty - l.ret_good - l.ret_damaged - l.ret_lost),0) FROM mis_lines l JOIN mis m ON m.id = l.mis_id
     WHERE l.item_id = i.id AND l.returnable = 1 AND m.status = 'POSTED') AS out_with_people
  FROM items i LEFT JOIN stock s ON s.id = i.id`;

function shapeItem(r) {
  return { id: r.id, code: r.code, name: r.name, category: r.category, uom: r.uom, minLevel: r.min_level, location: r.location,
    returnable: !!r.returnable, active: !!r.active, remarks: r.remarks, goodQty: r.good_qty, damagedQty: r.damaged_qty,
    outWithPeople: round3(r.out_with_people), level: stockLevel(r), updatedAt: r.updated_at };
}

export function getItem(store, id) {
  const r = store.get(`${ITEM_SQL} WHERE i.id = ?`, id);
  if (!r) throw notFound('Item');
  return shapeItem(r);
}

export function listItems(store, { q = '', level = '', includeInactive = false } = {}) {
  let rows = store.all(`${ITEM_SQL} ${includeInactive ? '' : 'WHERE i.active = 1'} ORDER BY i.code`).map(shapeItem);
  const s = String(q).trim().toLowerCase();
  if (s) rows = rows.filter((r) => r.code.toLowerCase().includes(s) || r.name.toLowerCase().includes(s) || r.category.toLowerCase().includes(s));
  if (level) rows = rows.filter((r) => r.level === level);
  return rows;
}

export function alerts(store) {
  const items = listItems(store);
  return { low: items.filter((i) => i.level === 'LOW'), out: items.filter((i) => i.level === 'OUT') };
}

export function itemLedger(store, itemId, { from, to } = {}) {
  return store.all(`SELECT l.*, u.username FROM ledger l LEFT JOIN users u ON u.id = l.user_id WHERE l.item_id = ?
    ${from ? 'AND l.txn_date >= ?' : ''} ${to ? 'AND l.txn_date <= ?' : ''} ORDER BY l.ts`, ...[itemId, from, to].filter(Boolean));
}

// Admin: move damaged stock back to good (repaired) or write it off (scrapped).
export function damagedAction(store, user, { itemId, action, quantity, note }) {
  if (user.role !== 'ADMIN') throw forbidden('Only Admin can repair or scrap damaged stock');
  const q = qty(quantity, 'Quantity');
  const n = text(note, 'Note', { required: true, max: 200 });
  if (!['REPAIRED', 'SCRAPPED'].includes(action)) throw bad('Action must be REPAIRED or SCRAPPED');
  return store.tx(() => {
    const item = store.get('SELECT code FROM items WHERE id = ?', itemId);
    if (!item) throw notFound('Item');
    moveStock(store, user, { itemId, txnType: action === 'REPAIRED' ? 'DAMAGED_REPAIRED' : 'DAMAGED_SCRAPPED', refId: itemId, refNo: item.code,
      damagedOut: q, goodIn: action === 'REPAIRED' ? q : 0, note: n });
    audit(store, user, `DAMAGED_${action}`, 'item', itemId, item.code, { quantity: q, note: n });
    return getItem(store, itemId);
  });
}

// ======================= helpers for documents =======================
function linesInput(lines, min = 1, max = 100) {
  if (!Array.isArray(lines) || lines.length < min) throw bad('Add at least one item line');
  if (lines.length > max) throw bad(`At most ${max} lines per slip`);
  return lines;
}

function activeItem(store, id, label) {
  const it = store.get('SELECT * FROM items WHERE id = ?', id);
  if (!it) throw bad(`${label}: unknown item`);
  if (!it.active) throw bad(`${label}: item ${it.code} is inactive`);
  return it;
}

function noDuplicateItems(lines, key = 'itemId') {
  const seen = new Set();
  for (const l of lines) { if (seen.has(l[key])) throw bad('The same item appears twice — combine the quantities on one line'); seen.add(l[key]); }
}

// ======================= GRN (inward) =======================
export function createGrn(store, user, d) {
  const g = {
    grn_date: date(d.date, 'GRN date'), supplier: text(d.supplier, 'Supplier', { required: true, max: 120 }),
    invoice_no: text(d.invoiceNo, 'Invoice / DC no.', { max: 60 }), invoice_date: d.invoiceDate ? date(d.invoiceDate, 'Invoice date') : '',
    po_no: text(d.poNo, 'PO no.', { max: 60 }), vehicle_no: text(d.vehicleNo, 'Vehicle no.', { max: 30 }).toUpperCase(), remarks: text(d.remarks, 'Remarks', { max: 300 }),
  };
  const lines = linesInput(d.lines);
  noDuplicateItems(lines);
  return store.tx(() => {
    const id = newId();
    const no = nextNumber(store, 'grn', g.grn_date);
    store.put('grn', { id, grn_no: no, ...g, status: 'POSTED', created_at: nowIso(), created_by: user.id });
    lines.forEach((l, i) => {
      const it = activeItem(store, l.itemId, `Line ${i + 1}`);
      const q = qty(l.qty, `Line ${i + 1} quantity`);
      const rate = l.rate === undefined || l.rate === '' || l.rate === null ? null : qty(l.rate, `Line ${i + 1} rate`, { allowZero: true });
      store.put('grn_lines', { id: newId(), grn_id: id, line_no: i + 1, item_id: it.id, qty: q, rate, remarks: text(l.remarks, 'Line remarks', { max: 120 }) });
      moveStock(store, user, { itemId: it.id, txnType: 'GRN', refId: id, refNo: no, txnDate: g.grn_date, goodIn: q });
    });
    audit(store, user, 'GRN_CREATE', 'grn', id, no, { supplier: g.supplier, lines: lines.length });
    return getGrn(store, id);
  });
}

export function getGrn(store, id) {
  const h = store.get('SELECT g.*, cu.name AS created_name FROM grn g LEFT JOIN users cu ON cu.id = g.created_by WHERE g.id = ?', id);
  if (!h) throw notFound('GRN');
  const lines = store.all('SELECT l.*, i.code, i.name, i.uom FROM grn_lines l JOIN items i ON i.id = l.item_id WHERE l.grn_id = ? ORDER BY l.line_no', id);
  return { ...h, lines };
}

// ======================= MIS (issue) =======================
export function createMis(store, user, d) {
  const m = {
    mis_date: date(d.date, 'Issue date'), issued_to: text(d.issuedTo, 'Issued to', { required: true, max: 100 }),
    emp_code: text(d.empCode, 'Employee code', { max: 30 }), department: text(d.department, 'Department', { max: 60 }),
    site: text(d.site, 'Site / location', { max: 80 }), purpose: text(d.purpose, 'Purpose', { max: 200 }), remarks: text(d.remarks, 'Remarks', { max: 300 }),
  };
  const lines = linesInput(d.lines);
  noDuplicateItems(lines);
  return store.tx(() => {
    const id = newId();
    const no = nextNumber(store, 'mis', m.mis_date);
    let anyReturnable = false;
    store.put('mis', { id, mis_no: no, ...m, return_status: 'NOT_RETURNABLE', status: 'POSTED', created_at: nowIso(), created_by: user.id });
    lines.forEach((l, i) => {
      const it = activeItem(store, l.itemId, `Line ${i + 1}`);
      const q = qty(l.qty, `Line ${i + 1} quantity`);
      const returnable = l.returnable === undefined ? !!it.returnable : !!l.returnable;
      anyReturnable = anyReturnable || returnable;
      store.put('mis_lines', { id: newId(), mis_id: id, line_no: i + 1, item_id: it.id, qty: q, returnable: returnable ? 1 : 0, ret_good: 0, ret_damaged: 0, ret_lost: 0, remarks: text(l.remarks, 'Line remarks', { max: 120 }) });
      moveStock(store, user, { itemId: it.id, txnType: 'MIS', refId: id, refNo: no, txnDate: m.mis_date, goodOut: q, note: `Issued to ${m.issued_to}` });
    });
    store.put('mis', { id, return_status: anyReturnable ? 'PENDING' : 'NOT_RETURNABLE' });
    audit(store, user, 'MIS_CREATE', 'mis', id, no, { issuedTo: m.issued_to, lines: lines.length });
    return getMis(store, id);
  });
}

export function getMis(store, id) {
  const h = store.get('SELECT m.*, cu.name AS created_name FROM mis m LEFT JOIN users cu ON cu.id = m.created_by WHERE m.id = ?', id);
  if (!h) throw notFound('Issue slip');
  const lines = store.all('SELECT l.*, i.code, i.name, i.uom FROM mis_lines l JOIN items i ON i.id = l.item_id WHERE l.mis_id = ? ORDER BY l.line_no', id)
    .map((l) => ({ ...l, outstanding: round3(l.qty - l.ret_good - l.ret_damaged - l.ret_lost) }));
  const returns = store.all("SELECT id, rtn_no, rtn_date, return_type, status FROM returns WHERE mis_id = ? ORDER BY created_at", id);
  return { ...h, lines, returns };
}

function refreshMisReturnStatus(store, misId) {
  const lines = store.all('SELECT * FROM mis_lines WHERE mis_id = ?', misId);
  const ret = lines.filter((l) => l.returnable);
  let status = 'NOT_RETURNABLE';
  if (ret.length) {
    const outstanding = ret.reduce((s, l) => s + (l.qty - l.ret_good - l.ret_damaged - l.ret_lost), 0);
    const anyBack = lines.some((l) => l.ret_good + l.ret_damaged + l.ret_lost > 0);
    status = round3(outstanding) <= 0 ? 'CLOSED' : anyBack ? 'PARTIAL' : 'PENDING';
  }
  store.put('mis', { id: misId, return_status: status });
  return status;
}

// ======================= RETURNS (partial / full; good / damaged / lost) =======================
export function createReturn(store, user, d) {
  const misId = text(d.misId, 'Issue slip', { required: true, max: 64 });
  const r = { rtn_date: date(d.date, 'Return date'), returned_by: text(d.returnedBy, 'Returned by', { required: true, max: 100 }), remarks: text(d.remarks, 'Remarks', { max: 300 }) };
  const lines = linesInput(d.lines);
  noDuplicateItems(lines, 'misLineId');
  return store.tx(() => {
    const mis = store.get('SELECT * FROM mis WHERE id = ?', misId);
    if (!mis) throw notFound('Issue slip');
    if (mis.status !== 'POSTED') throw conflict('This issue slip is cancelled');
    if (r.rtn_date < mis.mis_date) throw bad('Return date cannot be before the issue date');
    const id = newId();
    const no = nextNumber(store, 'rtn', r.rtn_date);
    store.put('returns', { id, rtn_no: no, ...r, mis_id: misId, return_type: 'PARTIAL', status: 'POSTED', created_at: nowIso(), created_by: user.id });
    let any = 0;
    lines.forEach((l, i) => {
      const ml = store.get('SELECT * FROM mis_lines WHERE id = ? AND mis_id = ?', l.misLineId, misId);
      if (!ml) throw bad(`Line ${i + 1}: not on this issue slip`);
      const good = qty(l.good || 0, `Line ${i + 1} good`, { allowZero: true });
      const damaged = qty(l.damaged || 0, `Line ${i + 1} damaged`, { allowZero: true });
      const lost = qty(l.lost || 0, `Line ${i + 1} lost`, { allowZero: true });
      const total = round3(good + damaged + lost);
      if (total === 0) return;
      const outstanding = round3(ml.qty - ml.ret_good - ml.ret_damaged - ml.ret_lost);
      if (total > outstanding) throw conflict(`Line ${i + 1}: returning ${total} but only ${outstanding} is outstanding`);
      any++;
      store.put('return_lines', { id: newId(), return_id: id, mis_line_id: ml.id, item_id: ml.item_id, qty_good: good, qty_damaged: damaged, qty_lost: lost, remarks: text(l.remarks, 'Line remarks', { max: 120 }) });
      store.put('mis_lines', { id: ml.id, ret_good: round3(ml.ret_good + good), ret_damaged: round3(ml.ret_damaged + damaged), ret_lost: round3(ml.ret_lost + lost) });
      moveStock(store, user, { itemId: ml.item_id, txnType: 'RETURN', refId: id, refNo: no, txnDate: r.rtn_date, goodIn: good, damagedIn: damaged, lost,
        note: `Against ${mis.mis_no}${lost ? `; ${lost} lost` : ''}` });
    });
    if (!any) throw bad('Enter a returned quantity (good, damaged or lost) on at least one line');
    const status = refreshMisReturnStatus(store, misId);
    const allOut = store.get('SELECT COALESCE(SUM(qty - ret_good - ret_damaged - ret_lost),0) AS o FROM mis_lines WHERE mis_id = ?', misId).o;
    store.put('returns', { id, return_type: round3(allOut) <= 0 ? 'FULL' : 'PARTIAL' });
    audit(store, user, 'RETURN_CREATE', 'return', id, no, { mis: mis.mis_no, misReturnStatus: status });
    return getReturn(store, id);
  });
}

export function getReturn(store, id) {
  const h = store.get(`SELECT r.*, m.mis_no, m.issued_to, m.mis_date, m.site, m.department, cu.name AS created_name
    FROM returns r JOIN mis m ON m.id = r.mis_id LEFT JOIN users cu ON cu.id = r.created_by WHERE r.id = ?`, id);
  if (!h) throw notFound('Return slip');
  const lines = store.all(`SELECT rl.*, i.code, i.name, i.uom, ml.qty AS issued_qty, ml.line_no FROM return_lines rl JOIN items i ON i.id = rl.item_id
    JOIN mis_lines ml ON ml.id = rl.mis_line_id WHERE rl.return_id = ? ORDER BY ml.line_no`, id);
  return { ...h, lines };
}

// ======================= lists =======================
export function listDocs(store, kind, { q = '', from = '', to = '', status = '' } = {}) {
  const map = {
    grn: { sql: 'SELECT g.id, g.grn_no AS no, g.grn_date AS date, g.supplier AS party, g.status, (SELECT COUNT(*) FROM grn_lines WHERE grn_id = g.id) AS lines FROM grn g', d: 'g.grn_date' },
    mis: { sql: 'SELECT m.id, m.mis_no AS no, m.mis_date AS date, m.issued_to AS party, m.site, m.status, m.return_status, (SELECT COUNT(*) FROM mis_lines WHERE mis_id = m.id) AS lines FROM mis m', d: 'm.mis_date' },
    returns: { sql: 'SELECT r.id, r.rtn_no AS no, r.rtn_date AS date, r.returned_by AS party, r.return_type, r.status, m.mis_no FROM returns r JOIN mis m ON m.id = r.mis_id', d: 'r.rtn_date' },
    audits: { sql: 'SELECT a.id, a.audit_no AS no, a.audit_date AS date, a.title AS party, a.status, (SELECT COUNT(*) FROM audit_lines WHERE audit_id = a.id) AS lines FROM audits a', d: 'a.audit_date' },
  }[kind];
  if (!map) throw notFound('List');
  const where = [];
  const p = [];
  if (from) { where.push(`${map.d} >= ?`); p.push(from); }
  if (to) { where.push(`${map.d} <= ?`); p.push(to); }
  let rows = store.all(`${map.sql} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${map.d} DESC, no DESC LIMIT 2000`, ...p);
  const s = String(q).trim().toLowerCase();
  if (s) rows = rows.filter((r) => String(r.no).toLowerCase().includes(s) || String(r.party || '').toLowerCase().includes(s) || String(r.mis_no || '').toLowerCase().includes(s));
  if (status) rows = rows.filter((r) => r.status === status || r.return_status === status);
  return rows;
}

// ======================= cancellation (Admin; reverses stock) =======================
export function cancelDoc(store, user, kind, id, reason) {
  if (user.role !== 'ADMIN') throw forbidden('Only Admin can cancel a slip');
  const why = text(reason, 'Reason', { required: true, max: 200 });
  return store.tx(() => {
    if (kind === 'grn') {
      const g = store.get('SELECT * FROM grn WHERE id = ?', id);
      if (!g) throw notFound('GRN');
      if (g.status !== 'POSTED') throw conflict('Already cancelled');
      for (const l of store.all('SELECT * FROM grn_lines WHERE grn_id = ?', id)) {
        moveStock(store, user, { itemId: l.item_id, txnType: 'GRN_CANCEL', refId: id, refNo: g.grn_no, goodOut: l.qty, note: why });
      }
      store.put('grn', { id, status: 'CANCELLED', cancelled_by: user.id, cancelled_at: nowIso(), cancel_reason: why });
      audit(store, user, 'GRN_CANCEL', 'grn', id, g.grn_no, { reason: why });
    } else if (kind === 'mis') {
      const m = store.get('SELECT * FROM mis WHERE id = ?', id);
      if (!m) throw notFound('Issue slip');
      if (m.status !== 'POSTED') throw conflict('Already cancelled');
      if (store.get("SELECT 1 AS x FROM returns WHERE mis_id = ? AND status = 'POSTED'", id)) throw conflict('Cancel its return slips first');
      for (const l of store.all('SELECT * FROM mis_lines WHERE mis_id = ?', id)) {
        moveStock(store, user, { itemId: l.item_id, txnType: 'MIS_CANCEL', refId: id, refNo: m.mis_no, goodIn: l.qty, note: why });
      }
      store.put('mis', { id, status: 'CANCELLED', cancelled_by: user.id, cancelled_at: nowIso(), cancel_reason: why });
      audit(store, user, 'MIS_CANCEL', 'mis', id, m.mis_no, { reason: why });
    } else if (kind === 'returns') {
      const r = store.get('SELECT * FROM returns WHERE id = ?', id);
      if (!r) throw notFound('Return slip');
      if (r.status !== 'POSTED') throw conflict('Already cancelled');
      for (const l of store.all('SELECT * FROM return_lines WHERE return_id = ?', id)) {
        const ml = store.get('SELECT * FROM mis_lines WHERE id = ?', l.mis_line_id);
        store.put('mis_lines', { id: ml.id, ret_good: round3(ml.ret_good - l.qty_good), ret_damaged: round3(ml.ret_damaged - l.qty_damaged), ret_lost: round3(ml.ret_lost - l.qty_lost) });
        moveStock(store, user, { itemId: l.item_id, txnType: 'RETURN_CANCEL', refId: id, refNo: r.rtn_no, goodOut: l.qty_good, damagedOut: l.qty_damaged, lost: -l.qty_lost, note: why });
      }
      store.put('returns', { id, status: 'CANCELLED', cancelled_by: user.id, cancelled_at: nowIso(), cancel_reason: why });
      refreshMisReturnStatus(store, r.mis_id);
      audit(store, user, 'RETURN_CANCEL', 'return', id, r.rtn_no, { reason: why });
    } else throw notFound('Document');
    return { id, status: 'CANCELLED' };
  });
}

// ======================= STOCK AUDIT =======================
// DRAFT (anyone counts) -> POSTED (Admin posts the differences as adjustments) | DISCARDED
export function createAudit(store, user, d) {
  const a = { audit_date: date(d.date, 'Audit date'), title: text(d.title, 'Title', { max: 100 }), remarks: text(d.remarks, 'Remarks', { max: 300 }) };
  return store.tx(() => {
    if (store.get("SELECT 1 AS x FROM audits WHERE status = 'DRAFT'")) throw conflict('Another stock audit is still open. Post or discard it first.');
    const rows = store.all('SELECT * FROM items WHERE active = 1 ORDER BY code');
    if (!rows.length) throw bad('There are no items to audit');
    const id = newId();
    const no = nextNumber(store, 'audit', a.audit_date);
    store.put('audits', { id, audit_no: no, ...a, status: 'DRAFT', created_at: nowIso(), created_by: user.id });
    for (const it of rows) {
      const s = store.get('SELECT good_qty FROM stock WHERE id = ?', it.id);
      store.put('audit_lines', { id: newId(), audit_id: id, item_id: it.id, system_qty: s ? s.good_qty : 0, physical_qty: null, remarks: '' });
    }
    audit(store, user, 'AUDIT_CREATE', 'audit', id, no, { items: rows.length });
    return getAudit(store, id);
  });
}

export function getAudit(store, id) {
  const h = store.get('SELECT a.*, cu.name AS created_name, pu.name AS posted_name FROM audits a LEFT JOIN users cu ON cu.id = a.created_by LEFT JOIN users pu ON pu.id = a.posted_by WHERE a.id = ?', id);
  if (!h) throw notFound('Stock audit');
  const lines = store.all('SELECT l.*, i.code, i.name, i.uom FROM audit_lines l JOIN items i ON i.id = l.item_id WHERE l.audit_id = ? ORDER BY i.code', id)
    .map((l) => ({ ...l, variance: l.physical_qty === null ? null : round3(l.physical_qty - l.system_qty) }));
  return { ...h, lines };
}

function openDraft(store, id) {
  const a = store.get('SELECT * FROM audits WHERE id = ?', id);
  if (!a) throw notFound('Stock audit');
  if (a.status !== 'DRAFT') throw conflict('This stock audit is already closed');
  return a;
}

// Saving a count also records the system stock at that moment, so the variance compares like with like.
export function saveAuditCounts(store, user, id, { counts }) {
  return store.tx(() => {
    const a = openDraft(store, id);
    for (const c of counts || []) {
      const l = store.get('SELECT * FROM audit_lines WHERE id = ? AND audit_id = ?', c.lineId, id);
      if (!l) throw bad('Unknown audit line');
      const pq = c.physicalQty === '' || c.physicalQty === null || c.physicalQty === undefined ? null : qty(c.physicalQty, 'Physical quantity', { allowZero: true });
      const s = store.get('SELECT good_qty FROM stock WHERE id = ?', l.item_id);
      store.put('audit_lines', { id: l.id, physical_qty: pq, system_qty: s ? s.good_qty : 0, remarks: text(c.remarks, 'Remarks', { max: 120 }) });
    }
    audit(store, user, 'AUDIT_COUNTS', 'audit', id, a.audit_no, { lines: (counts || []).length });
    return getAudit(store, id);
  });
}

export function postAudit(store, user, id) {
  if (user.role !== 'ADMIN') throw forbidden('Only Admin can post a stock audit');
  return store.tx(() => {
    const a = openDraft(store, id);
    const lines = store.all('SELECT l.*, i.code FROM audit_lines l JOIN items i ON i.id = l.item_id WHERE l.audit_id = ?', id);
    const missing = lines.filter((l) => l.physical_qty === null).length;
    if (missing) throw bad(`${missing} item(s) have no physical count yet`);
    const moved = lines.filter((l) => { const s = store.get('SELECT good_qty FROM stock WHERE id = ?', l.item_id); return round3(s ? s.good_qty : 0) !== round3(l.system_qty); });
    if (moved.length) throw conflict(`Stock changed after counting: ${moved.map((l) => l.code).join(', ')}. Count these again and save.`);
    let adjusted = 0;
    for (const l of lines) {
      const v = round3(l.physical_qty - l.system_qty);
      if (v === 0) continue;
      adjusted++;
      moveStock(store, user, { itemId: l.item_id, txnType: 'AUDIT_ADJUST', refId: id, refNo: a.audit_no, txnDate: a.audit_date, goodIn: v > 0 ? v : 0, goodOut: v < 0 ? -v : 0, note: 'Stock audit adjustment' });
    }
    store.put('audits', { id, status: 'POSTED', posted_by: user.id, posted_at: nowIso() });
    audit(store, user, 'AUDIT_POST', 'audit', id, a.audit_no, { adjusted });
    return getAudit(store, id);
  });
}

export function discardAudit(store, user, id) {
  if (user.role !== 'ADMIN') throw forbidden('Only Admin can discard a stock audit');
  return store.tx(() => {
    const a = openDraft(store, id);
    store.put('audits', { id, status: 'DISCARDED' });
    audit(store, user, 'AUDIT_DISCARD', 'audit', id, a.audit_no);
    return getAudit(store, id);
  });
}

// ======================= dashboard =======================
export function dashboard(store) {
  const items = listItems(store);
  const today = nowIso().slice(0, 10);
  const monthStart = today.slice(0, 8) + '01';
  return {
    itemCount: items.length,
    lowCount: items.filter((i) => i.level === 'LOW').length,
    outCount: items.filter((i) => i.level === 'OUT').length,
    damagedItems: items.filter((i) => i.damagedQty > 0).length,
    pendingReturns: store.get("SELECT COUNT(*) AS n FROM mis WHERE status = 'POSTED' AND return_status IN ('PENDING','PARTIAL')").n,
    openAudit: store.get("SELECT id, audit_no, status FROM audits WHERE status = 'DRAFT' LIMIT 1") || null,
    month: {
      grn: store.get('SELECT COUNT(*) AS n FROM grn WHERE status = ? AND grn_date >= ?', 'POSTED', monthStart).n,
      mis: store.get('SELECT COUNT(*) AS n FROM mis WHERE status = ? AND mis_date >= ?', 'POSTED', monthStart).n,
      returns: store.get('SELECT COUNT(*) AS n FROM returns WHERE status = ? AND rtn_date >= ?', 'POSTED', monthStart).n,
    },
    alerts: { low: items.filter((i) => i.level === 'LOW').slice(0, 20), out: items.filter((i) => i.level === 'OUT').slice(0, 20) },
    recent: store.all(`SELECT * FROM (
        SELECT 'grn' AS kind, id, grn_no AS no, grn_date AS date, supplier AS party, status, created_at FROM grn
        UNION ALL SELECT 'mis', id, mis_no, mis_date, issued_to, status, created_at FROM mis
        UNION ALL SELECT 'returns', id, rtn_no, rtn_date, returned_by, status, created_at FROM returns)
      ORDER BY created_at DESC LIMIT 10`),
  };
}
