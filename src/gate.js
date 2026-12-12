// Gate Entry: visitors, vehicles and material challans (gate record only — never
// changes store stock). Daily workflow: an entry is IN (INSIDE) when saved and is
// marked OUT when the person / vehicle leaves.
import { newId, nowIso } from './db.js';
import { bad, notFound, text, qty, date, audit, nextNumber } from './core.js';
import { storeEvidenceFile, EVIDENCE_TYPES, MAX_EVIDENCE_BYTES } from './drive.js';

export const ENTRY_TYPES = ['VISITOR', 'VEHICLE', 'MATERIAL'];
const MAX_FILES = 3;

function fields(d) {
  const type = d.entryType;
  if (!ENTRY_TYPES.includes(type)) throw bad('Choose Visitor, Vehicle or Material challan', { field: 'entryType' });
  const f = {
    entry_type: type,
    name: text(d.name, type === 'VEHICLE' ? 'Driver name' : type === 'MATERIAL' ? 'Brought by' : 'Visitor name', { required: type !== 'MATERIAL', max: 100 }),
    mobile: text(d.mobile, 'Mobile', { max: 20 }),
    company: text(d.company, type === 'MATERIAL' ? 'Party / supplier' : 'Company', { required: type === 'MATERIAL', max: 120 }),
    purpose: text(d.purpose, 'Purpose', { required: type === 'VISITOR', max: 200 }),
    to_meet: text(d.toMeet, 'To meet', { max: 100 }),
    vehicle_no: text(d.vehicleNo, 'Vehicle no.', { required: type === 'VEHICLE', max: 20 }).toUpperCase().replace(/\s+/g, ''),
    vehicle_type: text(d.vehicleType, 'Vehicle type', { max: 40 }),
    remarks: text(d.remarks, 'Remarks', { max: 300 }),
    challan_no: '', challan_date: '', material_direction: '',
  };
  if (f.mobile && !/^\+?[0-9 -]{7,20}$/.test(f.mobile)) throw bad('Mobile number looks wrong', { field: 'mobile' });
  if (type === 'MATERIAL') {
    f.challan_no = text(d.challanNo, 'Challan no.', { required: true, max: 60 });
    f.challan_date = d.challanDate ? date(d.challanDate, 'Challan date') : '';
    if (!['INWARD', 'OUTWARD'].includes(d.materialDirection)) throw bad('Choose Inward or Outward material', { field: 'materialDirection' });
    f.material_direction = d.materialDirection;
  }
  return f;
}

function lines(d) {
  if (d.entryType !== 'MATERIAL') return [];
  const ls = Array.isArray(d.lines) ? d.lines.filter((l) => l && (l.description || l.qty)) : [];
  if (!ls.length) throw bad('Add at least one material line');
  if (ls.length > 50) throw bad('At most 50 material lines');
  return ls.map((l, i) => ({
    description: text(l.description, `Line ${i + 1} description`, { required: true, max: 120 }),
    qty: qty(l.qty, `Line ${i + 1} quantity`),
    uom: text(l.uom, `Line ${i + 1} unit`, { required: true, max: 10 }).toUpperCase(),
  }));
}

function files(d) {
  const fs = Array.isArray(d.files) ? d.files : [];
  if (fs.length > MAX_FILES) throw bad(`At most ${MAX_FILES} photos / documents per entry`);
  return fs.map((f, i) => {
    if (!EVIDENCE_TYPES[f.mime]) throw bad(`File ${i + 1}: only JPG, PNG or PDF`);
    const size = Math.floor((String(f.dataBase64 || '').length * 3) / 4);
    if (!size) throw bad(`File ${i + 1} is empty`);
    if (size > MAX_EVIDENCE_BYTES) throw bad(`File ${i + 1} is larger than 3 MB`);
    return { ...f, file_name: text(f.name, 'File name', { max: 120 }).replace(/[^\w.\- ]+/g, '_') || `file-${i + 1}` };
  });
}

// driveEnabled: evidence is queued for Drive upload; otherwise it stays on the server only.
export function createEntry(store, user, d, { dataDir, driveEnabled }) {
  const f = fields(d);
  const ls = lines(d);
  const fl = files(d);
  // Files are written before the transaction; same content always maps to the same file.
  const saved = fl.map((x) => ({ ...x, ...storeEvidenceFile(dataDir, x) }));
  return store.tx(() => {
    const now = nowIso();
    const id = newId();
    const entryNo = nextNumber(store, 'gate', now.slice(0, 10));
    store.put('gate_entries', { id, entry_no: entryNo, entry_date: now.slice(0, 10), ...f, status: 'INSIDE', in_at: now, in_by: user.id, out_remarks: '' });
    ls.forEach((l, i) => store.put('gate_lines', { id: newId(), entry_id: id, line_no: i + 1, ...l }));
    for (const x of saved) {
      store.put('evidence', { id: newId(), entry_id: id, file_name: x.file_name, mime: x.mime, size: x.size, sha256: x.sha256,
        upload_status: driveEnabled ? 'PENDING' : 'LOCAL_ONLY', last_error: '', created_at: now, created_by: user.id });
    }
    audit(store, user, 'GATE_IN', 'gate', id, entryNo, { type: f.entry_type, name: f.name, vehicle: f.vehicle_no, challan: f.challan_no });
    return getEntry(store, id);
  });
}

// Marking OUT twice is harmless: the second call returns the entry unchanged.
export function markOut(store, user, id, { remarks } = {}) {
  const r = text(remarks, 'Remarks', { max: 200 });
  return store.tx(() => {
    const e = store.get('SELECT * FROM gate_entries WHERE id = ?', id);
    if (!e) throw notFound('Gate entry');
    if (e.status === 'OUT') return getEntry(store, id);
    store.put('gate_entries', { id, status: 'OUT', out_at: nowIso(), out_by: user.id, out_remarks: r });
    audit(store, user, 'GATE_OUT', 'gate', id, e.entry_no);
    return getEntry(store, id);
  });
}

export function getEntry(store, id) {
  const e = store.get(`SELECT g.*, iu.name AS in_name, ou.name AS out_name FROM gate_entries g
    LEFT JOIN users iu ON iu.id = g.in_by LEFT JOIN users ou ON ou.id = g.out_by WHERE g.id = ?`, id);
  if (!e) throw notFound('Gate entry');
  return {
    ...e,
    lines: store.all('SELECT line_no, description, qty, uom FROM gate_lines WHERE entry_id = ? ORDER BY line_no', id),
    evidence: store.all('SELECT id, file_name, mime, size, upload_status, drive_link FROM evidence WHERE entry_id = ? ORDER BY created_at', id),
  };
}

// view: INSIDE (everyone still in, any day) | DAY (one date, default today)
export function listEntries(store, { view = 'DAY', day = '', q = '' } = {}) {
  const today = nowIso().slice(0, 10);
  const rows = view === 'INSIDE'
    ? store.all("SELECT * FROM gate_entries WHERE status = 'INSIDE' ORDER BY in_at DESC LIMIT 500")
    : store.all('SELECT * FROM gate_entries WHERE entry_date = ? ORDER BY in_at DESC LIMIT 500', /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : today);
  const s = String(q).trim().toLowerCase();
  const out = s ? rows.filter((r) => [r.entry_no, r.name, r.company, r.vehicle_no, r.challan_no, r.mobile].some((v) => String(v).toLowerCase().includes(s))) : rows;
  return {
    rows: out,
    counts: {
      inside: store.get("SELECT COUNT(*) AS n FROM gate_entries WHERE status = 'INSIDE'").n,
      today: store.get('SELECT COUNT(*) AS n FROM gate_entries WHERE entry_date = ?', today).n,
    },
  };
}
