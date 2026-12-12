// Returnable material challan (BALSONS Heavy Lift & Shift → JTRWFPL), printed on the
// owner's template. A challan is a document only: it never changes store stock.
import { newId, nowIso } from './db.js';
import { bad, notFound, text, qty, date, audit, nextNumber } from './core.js';

export const MAX_LINES = 12; // rows on the printed template

export function createChallan(store, user, d) {
  const challanDate = d.challanDate ? date(d.challanDate, 'Date') : nowIso().slice(0, 10);
  const vehicleNo = text(d.vehicleNo, 'Vehicle', { max: 20 }).toUpperCase().replace(/\s+/g, '');
  const ls = (Array.isArray(d.lines) ? d.lines : []).filter((l) => l && (l.description || (l.qty !== '' && l.qty != null)));
  if (!ls.length) throw bad('Add at least one material line');
  if (ls.length > MAX_LINES) throw bad(`At most ${MAX_LINES} lines fit on one challan`);
  const lines = ls.map((l, i) => ({
    description: text(l.description, `Line ${i + 1} description`, { required: true, max: 80 }),
    qty: qty(l.qty, `Line ${i + 1} quantity`),
  }));
  return store.tx(() => {
    const id = newId();
    const no = nextNumber(store, 'challan', challanDate);
    store.put('challans', { id, challan_no: no, challan_date: challanDate, vehicle_no: vehicleNo, created_at: nowIso(), created_by: user.id });
    lines.forEach((l, i) => store.put('challan_lines', { id: newId(), challan_id: id, line_no: i + 1, ...l }));
    audit(store, user, 'CHALLAN_CREATE', 'challan', id, no, { vehicle: vehicleNo, lines: lines.length });
    return getChallan(store, id);
  });
}

export function getChallan(store, id) {
  const c = store.get('SELECT c.*, u.name AS created_name FROM challans c LEFT JOIN users u ON u.id = c.created_by WHERE c.id = ?', id);
  if (!c) throw notFound('Challan');
  const lines = store.all('SELECT line_no, description, qty FROM challan_lines WHERE challan_id = ? ORDER BY line_no', id);
  return { ...c, lines, total: Math.round(lines.reduce((t, l) => t + l.qty, 0) * 1000) / 1000 };
}

export function listChallans(store, { q = '' } = {}) {
  const rows = store.all(`SELECT c.*, (SELECT COUNT(*) FROM challan_lines l WHERE l.challan_id = c.id) AS line_count,
    (SELECT GROUP_CONCAT(l.description, ', ') FROM challan_lines l WHERE l.challan_id = c.id) AS materials
    FROM challans c ORDER BY c.created_at DESC LIMIT 500`);
  const s = String(q).trim().toLowerCase();
  return s ? rows.filter((r) => [r.challan_no, r.vehicle_no, r.materials].some((v) => String(v || '').toLowerCase().includes(s))) : rows;
}
