// Reports and exports: CSV, Excel (.xlsx via exceljs) and PDF (pdfkit).
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { listItems } from './inventory.js';
import { getSettings, notFound, bad } from './core.js';
import { nowIso } from './db.js';
import { fileURLToPath } from 'node:url';

const LOGO = fileURLToPath(new URL('../public/brand/logo.png', import.meta.url));
const TEAL = '#0097B2';
const RED = '#E64646';

const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
function range(p) {
  const to = dateOk(p.to) ? p.to : nowIso().slice(0, 10);
  const from = dateOk(p.from) ? p.from : `${to.slice(0, 8)}01`;
  if (from > to) throw bad('From date is after To date');
  return { from, to };
}

export const REPORTS = {
  stock: {
    title: 'Stock Balance', landscape: true,
    columns: [['code', 'Code', 12], ['name', 'Item', 34], ['category', 'Category', 14], ['uom', 'Unit', 7], ['location', 'Location', 12],
      ['goodQty', 'Good stock', 11, 'right'], ['damagedQty', 'Damaged', 9, 'right'], ['outWithPeople', 'Out (returnable)', 12, 'right'], ['minLevel', 'Min level', 9, 'right'], ['level', 'Status', 8]],
    rows: (store) => listItems(store),
  },
  alerts: {
    title: 'Low & Out-of-Stock Alerts', landscape: true,
    columns: [['level', 'Alert', 8], ['code', 'Code', 12], ['name', 'Item', 36], ['uom', 'Unit', 7], ['goodQty', 'Good stock', 11, 'right'], ['minLevel', 'Min level', 10, 'right'], ['location', 'Location', 14]],
    rows: (store) => listItems(store).filter((i) => i.level !== 'OK').sort((a, b) => (a.level === b.level ? a.code.localeCompare(b.code) : a.level === 'OUT' ? -1 : 1)),
  },
  items: {
    title: 'Item Master', landscape: true,
    columns: [['code', 'Code', 12], ['name', 'Item', 36], ['category', 'Category', 16], ['uom', 'Unit', 7], ['minLevel', 'Min level', 10, 'right'], ['location', 'Location', 14], ['returnable', 'Returnable', 10], ['active', 'Active', 8]],
    rows: (store) => listItems(store, { includeInactive: true }).map((i) => ({ ...i, returnable: i.returnable ? 'Yes' : 'No', active: i.active ? 'Yes' : 'No' })),
  },
  ledger: {
    title: 'Stock Ledger', landscape: true, ranged: true,
    columns: [['txn_date', 'Date', 10], ['item_code', 'Code', 11], ['item_name', 'Item', 26], ['txn_type', 'Type', 14], ['ref_no', 'Ref no.', 16],
      ['good_in', 'In', 8, 'right'], ['good_out', 'Out', 8, 'right'], ['damaged_in', 'Dmg in', 8, 'right'], ['lost', 'Lost', 7, 'right'], ['good_balance', 'Balance', 9, 'right'], ['user', 'User', 10]],
    rows: (store, p) => { const { from, to } = range(p); return store.all(`SELECT l.*, i.code AS item_code, i.name AS item_name, u.username AS user FROM ledger l JOIN items i ON i.id = l.item_id LEFT JOIN users u ON u.id = l.user_id
      WHERE l.txn_date BETWEEN ? AND ? ${p.itemId ? 'AND l.item_id = ?' : ''} ORDER BY l.ts`, ...[from, to, p.itemId].filter(Boolean)); },
  },
  grn: {
    title: 'GRN Register (Inward)', landscape: true, ranged: true,
    columns: [['grn_no', 'GRN no.', 16], ['grn_date', 'Date', 10], ['supplier', 'Supplier', 22], ['invoice_no', 'Invoice/DC', 13], ['item_code', 'Code', 11], ['item_name', 'Item', 26], ['qty', 'Qty', 8, 'right'], ['uom', 'Unit', 6], ['status', 'Status', 10]],
    rows: (store, p) => { const { from, to } = range(p); return store.all(`SELECT g.grn_no, g.grn_date, g.supplier, g.invoice_no, i.code AS item_code, i.name AS item_name, l.qty, i.uom, g.status
      FROM grn g JOIN grn_lines l ON l.grn_id = g.id JOIN items i ON i.id = l.item_id WHERE g.grn_date BETWEEN ? AND ? ORDER BY g.grn_date, g.grn_no, l.line_no`, from, to); },
  },
  mis: {
    title: 'Material Issue Register (MIS)', landscape: true, ranged: true,
    columns: [['mis_no', 'MIS no.', 16], ['mis_date', 'Date', 10], ['issued_to', 'Issued to', 18], ['site', 'Site', 14], ['item_code', 'Code', 11], ['item_name', 'Item', 24], ['qty', 'Qty', 7, 'right'], ['uom', 'Unit', 6], ['outstanding', 'Pending', 8, 'right'], ['status', 'Status', 10]],
    rows: (store, p) => { const { from, to } = range(p); return store.all(`SELECT m.mis_no, m.mis_date, m.issued_to, m.site, i.code AS item_code, i.name AS item_name, l.qty, i.uom,
      CASE WHEN l.returnable = 1 THEN l.qty - l.ret_good - l.ret_damaged - l.ret_lost ELSE '' END AS outstanding, m.status
      FROM mis m JOIN mis_lines l ON l.mis_id = m.id JOIN items i ON i.id = l.item_id WHERE m.mis_date BETWEEN ? AND ? ORDER BY m.mis_date, m.mis_no, l.line_no`, from, to); },
  },
  returns: {
    title: 'Material Return Register', landscape: true, ranged: true,
    columns: [['rtn_no', 'Return no.', 16], ['rtn_date', 'Date', 10], ['mis_no', 'Against MIS', 16], ['returned_by', 'Returned by', 18], ['item_code', 'Code', 11], ['item_name', 'Item', 22], ['qty_good', 'Good', 7, 'right'], ['qty_damaged', 'Damaged', 8, 'right'], ['qty_lost', 'Lost', 7, 'right'], ['return_type', 'Type', 8], ['status', 'Status', 10]],
    rows: (store, p) => { const { from, to } = range(p); return store.all(`SELECT r.rtn_no, r.rtn_date, m.mis_no, r.returned_by, i.code AS item_code, i.name AS item_name, rl.qty_good, rl.qty_damaged, rl.qty_lost, r.return_type, r.status
      FROM returns r JOIN mis m ON m.id = r.mis_id JOIN return_lines rl ON rl.return_id = r.id JOIN items i ON i.id = rl.item_id WHERE r.rtn_date BETWEEN ? AND ? ORDER BY r.rtn_date, r.rtn_no`, from, to); },
  },
  outstanding: {
    title: 'Outstanding Returnable Material', landscape: true,
    columns: [['mis_no', 'MIS no.', 16], ['mis_date', 'Issued on', 10], ['issued_to', 'With', 20], ['site', 'Site', 14], ['item_code', 'Code', 11], ['item_name', 'Item', 26], ['qty', 'Issued', 8, 'right'], ['returned', 'Returned', 9, 'right'], ['outstanding', 'Pending', 8, 'right'], ['days', 'Days out', 8, 'right']],
    rows: (store) => store.all(`SELECT m.mis_no, m.mis_date, m.issued_to, m.site, i.code AS item_code, i.name AS item_name, l.qty, (l.ret_good + l.ret_damaged + l.ret_lost) AS returned,
      (l.qty - l.ret_good - l.ret_damaged - l.ret_lost) AS outstanding FROM mis m JOIN mis_lines l ON l.mis_id = m.id JOIN items i ON i.id = l.item_id
      WHERE m.status = 'POSTED' AND l.returnable = 1 AND (l.qty - l.ret_good - l.ret_damaged - l.ret_lost) > 0 ORDER BY m.mis_date`)
      .map((r) => ({ ...r, days: Math.max(0, Math.floor((Date.parse(nowIso().slice(0, 10)) - Date.parse(r.mis_date)) / 86400000)) })),
  },
  'audit-log': {
    title: 'Audit History', landscape: true, ranged: true,
    columns: [['ts', 'When', 20], ['username', 'User', 12], ['action', 'Action', 18], ['entity', 'Record', 10], ['ref_no', 'Ref no.', 16], ['details', 'Details', 50]],
    rows: (store, p) => { const { from, to } = range(p); return store.all('SELECT ts, username, action, entity, ref_no, details FROM audit_log WHERE substr(ts,1,10) BETWEEN ? AND ? ORDER BY ts', from, to)
      .map((r) => ({ ...r, ts: r.ts.slice(0, 19).replace('T', ' ') })); },
  },
  'stock-audit': {
    title: 'Stock Audit Sheet', landscape: false,
    columns: [['code', 'Code', 12], ['name', 'Item', 34], ['uom', 'Unit', 7], ['system_qty', 'System', 9, 'right'], ['physical_qty', 'Physical', 9, 'right'], ['variance', 'Variance', 9, 'right'], ['remarks', 'Remarks', 20]],
    rows: (store, p) => {
      const a = store.get('SELECT * FROM audits WHERE id = ?', p.id || '');
      if (!a) throw notFound('Stock audit');
      return store.all(`SELECT i.code, i.name, i.uom, l.system_qty, l.physical_qty, CASE WHEN l.physical_qty IS NULL THEN '' ELSE l.physical_qty - l.system_qty END AS variance, l.remarks
        FROM audit_lines l JOIN items i ON i.id = l.item_id WHERE l.audit_id = ? ORDER BY i.code`, a.id);
    },
    subtitle: (store, p) => { const a = store.get('SELECT audit_no, audit_date, status FROM audits WHERE id = ?', p.id || ''); return a ? `${a.audit_no} · ${a.audit_date} · ${a.status}` : ''; },
  },
};

export function buildReport(store, name, params = {}) {
  const def = REPORTS[name];
  if (!def) throw notFound('Report');
  const rows = def.rows(store, params);
  const sub = def.subtitle ? def.subtitle(store, params) : def.ranged ? (() => { const r = range(params); return `${r.from} to ${r.to}`; })() : `As on ${nowIso().slice(0, 16).replace('T', ' ')}`;
  return { def, rows, subtitle: sub, settings: getSettings(store) };
}

// CSV with a BOM so Excel opens UTF-8 correctly; cells starting with = + - @ are
// prefixed with ' to stop formula injection when the file is opened in a spreadsheet.
export function toCsv({ def, rows }) {
  const esc = (v) => {
    let s = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [def.columns.map((c) => esc(c[1])).join(',')];
  for (const r of rows) lines.push(def.columns.map((c) => esc(r[c[0]])).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

export async function toXlsx({ def, rows, subtitle, settings }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = `${settings.company_name} Store Manager`;
  wb.created = new Date();
  const ws = wb.addWorksheet(def.title.slice(0, 31), { views: [{ state: 'frozen', ySplit: 4 }], pageSetup: { orientation: def.landscape ? 'landscape' : 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 } });
  const n = def.columns.length;
  ws.mergeCells(1, 1, 1, n);
  ws.getCell(1, 1).value = `${settings.company_name} — ${settings.store_name}`;
  ws.getCell(1, 1).font = { bold: true, size: 14, color: { argb: 'FF0097B2' } };
  ws.mergeCells(2, 1, 2, n);
  ws.getCell(2, 1).value = `${def.title} · ${subtitle}`;
  ws.getCell(2, 1).font = { size: 11, color: { argb: 'FF555555' } };
  const header = ws.getRow(4);
  def.columns.forEach((c, i) => {
    const cell = header.getCell(i + 1);
    cell.value = c[1];
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0097B2' } };
    cell.alignment = { horizontal: c[3] === 'right' ? 'right' : 'left', vertical: 'middle' };
    ws.getColumn(i + 1).width = Math.max(8, c[2] + 2);
  });
  rows.forEach((r) => {
    const row = ws.addRow(def.columns.map((c) => { const v = r[c[0]]; return v === null || v === undefined ? '' : v; }));
    def.columns.forEach((c, i) => { if (c[3] === 'right') row.getCell(i + 1).alignment = { horizontal: 'right' }; });
  });
  ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: n } };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function toPdf({ def, rows, subtitle, settings }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: def.landscape ? 'landscape' : 'portrait', margins: { top: 40, bottom: 40, left: 32, right: 32 }, bufferPages: true, info: { Title: def.title, Author: settings.company_name } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const W = doc.page.width - 64;
    const total = def.columns.reduce((s, c) => s + c[2], 0);
    const widths = def.columns.map((c) => (c[2] / total) * W);
    const drawHead = () => {
      doc.image(LOGO, 32, 26, { height: 34 });
      doc.font('Helvetica-Bold').fontSize(12).fillColor('#1d2b36').text(def.title, 32, 30, { width: W, align: 'right' });
      doc.font('Helvetica').fontSize(8.5).fillColor('#555').text([settings.store_name, subtitle].filter(Boolean).join(' · '), 32, 46, { width: W, align: 'right' });
      doc.rect(32, 66, W * 0.72, 2.5).fill(TEAL);
      doc.rect(32 + W * 0.72, 66, W * 0.28, 2.5).fill(RED);
      const y = 76;
      doc.rect(32, y, W, 16).fill(TEAL);
      let x = 32;
      doc.fillColor('#fff').font('Helvetica-Bold').fontSize(7.5);
      def.columns.forEach((c, i) => { doc.text(c[1], x + 3, y + 4.5, { width: widths[i] - 6, align: c[3] === 'right' ? 'right' : 'left', lineBreak: false, ellipsis: true }); x += widths[i]; });
      doc.y = y + 18;
    };
    drawHead();
    doc.font('Helvetica').fontSize(7.5).fillColor('#111');
    rows.forEach((r, idx) => {
      const cells = def.columns.map((c) => { const v = r[c[0]]; return v === null || v === undefined ? '' : String(v); });
      const h = Math.max(13, ...cells.map((s, i) => doc.heightOfString(s, { width: widths[i] - 6 }) + 5));
      if (doc.y + h > doc.page.height - 50) { doc.addPage(); drawHead(); doc.font('Helvetica').fontSize(7.5).fillColor('#111'); }
      const y = doc.y;
      if (idx % 2) doc.rect(32, y, W, h).fill('#EEF7F9').fillColor('#111');
      let x = 32;
      cells.forEach((s, i) => { doc.text(s, x + 3, y + 3, { width: widths[i] - 6, align: def.columns[i][3] === 'right' ? 'right' : 'left' }); x += widths[i]; });
      doc.y = y + h;
    });
    if (!rows.length) doc.moveDown().fillColor('#777').text('No records for this selection.');
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(i);
      doc.font('Helvetica').fontSize(7).fillColor('#777').text(`Generated ${nowIso().slice(0, 16).replace('T', ' ')} IST · Page ${i + 1} of ${range.count}`, 32, doc.page.height - 30, { width: W, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}
