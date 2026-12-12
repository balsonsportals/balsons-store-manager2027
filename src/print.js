// Printable slips (GRN, MIS, Return, Stock Audit) — BALSONS branded A4 layouts.
// Rendered on the server as plain HTML + print CSS; "Print" or "Save as PDF" from the browser.
import { getGrn, getMis, getReturn, getAudit } from './inventory.js';
import { getSettings, notFound } from './core.js';
import { nowIso } from './db.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (d) => (d ? `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}` : '');
const fmtTs = (t) => (t ? `${fmtDate(t.slice(0, 10))} ${t.slice(11, 16)}` : '');
const num = (n) => (n === null || n === undefined || n === '' ? '' : Number(n).toLocaleString('en-IN', { maximumFractionDigits: 3 }));

function page({ s, title, no, status, meta, head, body, foot, signs, note }) {
  const cancelled = status === 'CANCELLED';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(no)} — ${esc(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font: 11.5px/1.4 "Segoe UI", Roboto, Arial, sans-serif; color: #111; margin: 0; background: #e9edf2; }
  .sheet { background: #fff; width: 210mm; min-height: 297mm; margin: 12px auto; padding: 12mm; position: relative; }
  .bar { display: flex; gap: 8px; justify-content: center; padding: 10px; }
  .bar button { font: inherit; padding: 9px 18px; border: 0; border-radius: 6px; background: #0097b2; color: #fff; cursor: pointer; }
  .bar button.alt { background: #e3f3f6; color: #00788e; }
  header { display: flex; align-items: center; gap: 16px; padding-bottom: 10px; border-bottom: 3px solid #0097b2; position: relative; }
  header::after { content: ''; position: absolute; right: 0; bottom: -3px; width: 28%; height: 3px; background: #e64646; }
  .logo { height: 62px; width: auto; }
  .co { flex: 1; border-left: 1px solid #cfe7ec; padding-left: 14px; }
  .co .sub { color: #3c4a55; font-size: 10.5px; }
  .doc { text-align: right; }
  .doc .t { font-size: 15px; font-weight: 800; text-transform: uppercase; letter-spacing: .6px; color: #1d2b36; }
  .doc .n { font-size: 14px; font-weight: 700; color: #e64646; }
  .meta { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px 16px; margin: 10px 0; padding: 8px 10px; background: #f0f8fa; border: 1px solid #cfe7ec; border-left: 4px solid #0097b2; border-radius: 4px; }
  .meta b { display: block; font-size: 9.5px; color: #5b6573; font-weight: 600; text-transform: uppercase; letter-spacing: .3px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th { background: #0097b2; color: #fff; font-size: 10px; text-align: left; padding: 5px 6px; }
  td { border-bottom: 1px solid #d9e6ea; padding: 5px 6px; vertical-align: top; }
  td.r, th.r { text-align: right; } td.c, th.c { text-align: center; }
  tfoot td { font-weight: 700; border-top: 2px solid #0097b2; }
  .note { margin-top: 8px; font-size: 10.5px; } .note b { color: #5b6573; }
  .signs { display: grid; grid-template-columns: repeat(${signs.length}, 1fr); gap: 22px; margin-top: 64px; }
  .sign { border-top: 1px solid #333; padding-top: 5px; font-size: 10.5px; color: #333; }
  footer { position: absolute; left: 12mm; right: 12mm; bottom: 8mm; font-size: 9px; color: #6b7480; display: flex; justify-content: space-between; border-top: 1px solid #cfe7ec; padding-top: 4px; }
  .stamp { position: absolute; top: 45%; left: 50%; transform: translate(-50%, -50%) rotate(-24deg); font-size: 88px; font-weight: 800; color: rgba(179,38,30,.16); border: 8px solid rgba(179,38,30,.16); padding: 0 24px; pointer-events: none; }
  .tag { display: inline-block; padding: 1px 6px; border-radius: 3px; font-size: 9.5px; font-weight: 700; }
  .good { background: #e6f4ea; color: #1e7b34; } .dmg { background: #fff3e0; color: #a15c00; } .lost { background: #fdecea; color: #b3261e; }
  @media print { body { background: #fff; } .bar { display: none; } .sheet { margin: 0; width: auto; min-height: 0; padding: 0; } footer { position: fixed; left: 0; right: 0; bottom: 0; } }
</style></head><body>
<div class="bar"><button id="doPrint">Print / Save as PDF</button><button class="alt" id="doClose">Close</button></div><script src="/print-bar.js"></script>
<div class="sheet">
  ${cancelled ? '<div class="stamp">CANCELLED</div>' : ''}
  <header><img class="logo" src="/brand/logo.png" alt="${esc(s.company_name)}">
    <div class="co">
      <div class="sub">${[s.company_tagline, s.company_address].filter(Boolean).map(esc).join('<br>')}</div>
      <div class="sub">${[s.company_phone && 'Ph: ' + s.company_phone, s.company_email, s.company_gstin && 'GSTIN: ' + s.company_gstin].filter(Boolean).map(esc).join(' · ')}</div></div>
    <div class="doc"><div class="t">${esc(title)}</div><div class="n">${esc(no)}</div><div class="sub">${esc(s.store_name)}</div></div>
  </header>
  <div class="meta">${meta.map(([k, v]) => `<div><b>${esc(k)}</b>${esc(v) || '—'}</div>`).join('')}</div>
  <table><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${foot ? `<tfoot>${foot}</tfoot>` : ''}</table>
  ${note || ''}
  <div class="signs">${signs.map((label) => `<div class="sign">${esc(label)}</div>`).join('')}</div>
  <footer><span>Computer-generated slip · ${esc(s.company_name)} Store Manager</span><span>Printed ${esc(fmtTs(nowIso()))} IST${cancelled ? ' · CANCELLED' : ''}</span></footer>
</div></body></html>`;
}

export function renderSlip(store, kind, id) {
  const s = getSettings(store);
  if (kind === 'grn') {
    const g = getGrn(store, id);
    const total = g.lines.reduce((t, l) => t + l.qty, 0);
    return page({ s, title: 'Goods Received Note', no: g.grn_no, status: g.status,
      meta: [['GRN date', fmtDate(g.grn_date)], ['Supplier', g.supplier], ['Invoice / DC no.', g.invoice_no], ['Invoice date', fmtDate(g.invoice_date)], ['PO no.', g.po_no], ['Vehicle no.', g.vehicle_no]],
      head: '<th class="c">#</th><th>Code</th><th>Item description</th><th class="c">Unit</th><th class="r">Qty received</th><th class="r">Rate</th><th>Remarks</th>',
      body: g.lines.map((l) => `<tr><td class="c">${l.line_no}</td><td>${esc(l.code)}</td><td>${esc(l.name)}</td><td class="c">${esc(l.uom)}</td><td class="r">${num(l.qty)}</td><td class="r">${num(l.rate)}</td><td>${esc(l.remarks)}</td></tr>`).join(''),
      foot: `<tr><td colspan="4">Total quantity (${g.lines.length} line${g.lines.length > 1 ? 's' : ''})</td><td class="r">${num(total)}</td><td colspan="2"></td></tr>`,
      note: g.remarks || g.cancel_reason ? `<div class="note">${g.remarks ? `<b>Remarks:</b> ${esc(g.remarks)}` : ''}${g.cancel_reason ? `<br><b>Cancelled:</b> ${esc(g.cancel_reason)}` : ''}</div>` : '',
      signs: ['Delivered by (Supplier)', 'Received by (Store Keeper)', 'Authorised signatory'] });
  }
  if (kind === 'mis') {
    const m = getMis(store, id);
    return page({ s, title: 'Material Issue Slip', no: m.mis_no, status: m.status,
      meta: [['Issue date', fmtDate(m.mis_date)], ['Issued to', m.issued_to], ['Employee code', m.emp_code], ['Department', m.department], ['Site / location', m.site], ['Purpose', m.purpose]],
      head: '<th class="c">#</th><th>Code</th><th>Item description</th><th class="c">Unit</th><th class="r">Qty issued</th><th class="c">Returnable</th><th>Remarks</th>',
      body: m.lines.map((l) => `<tr><td class="c">${l.line_no}</td><td>${esc(l.code)}</td><td>${esc(l.name)}</td><td class="c">${esc(l.uom)}</td><td class="r">${num(l.qty)}</td><td class="c">${l.returnable ? 'Yes' : 'No'}</td><td>${esc(l.remarks)}</td></tr>`).join(''),
      foot: `<tr><td colspan="4">Total quantity (${m.lines.length} line${m.lines.length > 1 ? 's' : ''})</td><td class="r">${num(m.lines.reduce((t, l) => t + l.qty, 0))}</td><td colspan="2"></td></tr>`,
      note: `<div class="note">${m.lines.some((l) => l.returnable) ? '<b>Returnable items</b> must be returned to the store in good condition. Damaged or lost items are recorded against this slip.' : ''}${m.remarks ? `<br><b>Remarks:</b> ${esc(m.remarks)}` : ''}${m.cancel_reason ? `<br><b>Cancelled:</b> ${esc(m.cancel_reason)}` : ''}</div>`,
      signs: ['Issued by (Store Keeper)', 'Received by', 'Authorised signatory'] });
  }
  if (kind === 'returns') {
    const r = getReturn(store, id);
    const t = r.lines.reduce((a, l) => ({ g: a.g + l.qty_good, d: a.d + l.qty_damaged, x: a.x + l.qty_lost }), { g: 0, d: 0, x: 0 });
    return page({ s, title: 'Material Return Slip', no: r.rtn_no, status: r.status,
      meta: [['Return date', fmtDate(r.rtn_date)], ['Against MIS', r.mis_no], ['MIS date', fmtDate(r.mis_date)], ['Returned by', r.returned_by], ['Site / location', r.site], ['Return type', r.return_type === 'FULL' ? 'Full return (slip closed)' : 'Partial return']],
      head: '<th class="c">#</th><th>Code</th><th>Item description</th><th class="c">Unit</th><th class="r">Issued</th><th class="r">Good</th><th class="r">Damaged</th><th class="r">Lost</th><th>Remarks</th>',
      body: r.lines.map((l) => `<tr><td class="c">${l.line_no}</td><td>${esc(l.code)}</td><td>${esc(l.name)}</td><td class="c">${esc(l.uom)}</td><td class="r">${num(l.issued_qty)}</td><td class="r">${l.qty_good ? `<span class="tag good">${num(l.qty_good)}</span>` : ''}</td><td class="r">${l.qty_damaged ? `<span class="tag dmg">${num(l.qty_damaged)}</span>` : ''}</td><td class="r">${l.qty_lost ? `<span class="tag lost">${num(l.qty_lost)}</span>` : ''}</td><td>${esc(l.remarks)}</td></tr>`).join(''),
      foot: `<tr><td colspan="5">Totals</td><td class="r">${num(t.g)}</td><td class="r">${num(t.d)}</td><td class="r">${num(t.x)}</td><td></td></tr>`,
      note: `<div class="note">Good items are back in usable stock. Damaged items are held in damaged stock for repair or scrap. Lost items are recorded against the issue slip.${r.remarks ? `<br><b>Remarks:</b> ${esc(r.remarks)}` : ''}${r.cancel_reason ? `<br><b>Cancelled:</b> ${esc(r.cancel_reason)}` : ''}</div>`,
      signs: ['Returned by', 'Received by (Store Keeper)', 'Authorised signatory'] });
  }
  if (kind === 'audits') {
    const a = getAudit(store, id);
    return page({ s, title: 'Stock Audit Sheet', no: a.audit_no, status: a.status === 'DISCARDED' ? 'CANCELLED' : a.status,
      meta: [['Audit date', fmtDate(a.audit_date)], ['Title', a.title], ['Status', a.status], ['Items', String(a.lines.length)], ['Posted', fmtTs(a.posted_at)], ['Posted by', a.posted_name || '']],
      head: '<th>Code</th><th>Item description</th><th class="c">Unit</th><th class="r">System qty</th><th class="r">Physical qty</th><th class="r">Variance</th><th>Remarks</th>',
      body: a.lines.map((l) => `<tr><td>${esc(l.code)}</td><td>${esc(l.name)}</td><td class="c">${esc(l.uom)}</td><td class="r">${num(l.system_qty)}</td><td class="r">${l.physical_qty === null ? '______' : num(l.physical_qty)}</td><td class="r">${l.variance === null ? '' : (l.variance > 0 ? '+' : '') + num(l.variance)}</td><td>${esc(l.remarks)}</td></tr>`).join(''),
      foot: '', note: a.remarks ? `<div class="note"><b>Remarks:</b> ${esc(a.remarks)}</div>` : '',
      signs: ['Counted by (Store Keeper)', 'Checked by', 'Authorised signatory'] });
  }
  throw notFound('Slip type');
}
