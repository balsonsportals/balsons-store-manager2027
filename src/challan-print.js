// Returnable material challan printed on the owner's BALSONS Heavy Lift & Shift
// template (MATERIAL_CHALLAN.pdf): fixed header, addresses, note and signatory.
// Only Ref, Vehicle, Date and the material lines change.
import { getChallan, MAX_LINES } from './challan.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dmy = (d) => `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`;
const num = (n) => Number(n).toLocaleString('en-IN', { maximumFractionDigits: 3 });

export function renderChallan(store, id) {
  const c = getChallan(store, id);
  const rows = Array.from({ length: MAX_LINES }, (_, i) => {
    const l = c.lines[i];
    return `<tr><td>${String(i + 1).padStart(2, '0')}</td><td>${l ? esc(l.description) : ''}</td><td class="q">${l ? num(l.qty) : ''}</td></tr>`;
  }).join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(c.challan_no)} — Returnable Material Challan</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  @page { size: A4; margin: 10mm; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #e9edf2; font: 14px/1.45 Calibri, Carlito, "Segoe UI", Arial, sans-serif; color: #000; }
  .bar { display: flex; gap: 8px; justify-content: center; padding: 10px; font-family: "Segoe UI", Arial, sans-serif; }
  .bar button { font: inherit; padding: 9px 18px; border: 0; border-radius: 6px; background: #0097b2; color: #fff; cursor: pointer; }
  .bar button.alt { background: #e3f3f6; color: #00788e; }
  .sheet { background: #fff; width: 210mm; height: 297mm; margin: 12px auto; padding: 10mm; }
  .frame { border: 1px solid #000; height: 100%; padding: 2mm 0 0; position: relative; }
  .top { display: flex; justify-content: space-between; padding: 0 0 0 2mm; }
  .spec { font-size: 13px; } .spec b { display: block; margin-left: 4mm; }
  .spec ul { margin: 2px 0 10px; padding-left: 9mm; list-style: disc; } .spec li { line-height: 1.5; padding-left: 2mm; }
  .sectors { font-weight: 700; font-size: 13px; }
  .reg { text-align: right; font-size: 13px; line-height: 1.5; padding-top: 4mm; }
  .reg img { width: 74mm; display: block; margin: 0 0 6px auto; }
  .reg u { color: #000; }
  .rule { position: absolute; top: 59mm; left: 1mm; right: 1mm; display: flex; align-items: flex-start; }
  .rule i { height: 3px; box-shadow: 0 2px 3px rgba(0,0,0,.3); } .rule .t { width: 101mm; background: #2ab3c8; } .rule .r { flex: 1; background: #e8302a; margin-top: -1px; }
  .refs, .parties, h2, table, .note, .signs, .auth { position: absolute; }
  .refs { top: 66mm; left: 4mm; right: 4mm; display: grid; grid-template-columns: 56mm 83mm 1fr; font-weight: 700; }
  .refs span { font-weight: 400; }
  .parties { top: 81mm; left: 6mm; right: 4mm; display: grid; grid-template-columns: 1fr 74mm; gap: 6mm; font-weight: 700; line-height: 1.45; }
  .parties .gst { margin-top: 0; } .from .gst { margin-top: 1.5em; }
  h2 { top: 114mm; left: 0; right: 0; font-size: 14px; text-align: center; text-decoration: underline; margin: 0; }
  table { top: 121mm; left: 44mm; border-collapse: collapse; width: 104mm; line-height: 1.25; }
  th, td { border: 1px solid #000; padding: 0 6mm 0 6mm; height: 5.3mm; font-weight: 700; font-style: italic; text-align: left; vertical-align: top; }
  th { height: auto; padding-top: 1px; padding-bottom: 1px; }
  th:first-child, td:first-child { width: 25mm; } th:last-child, td:last-child { width: 22mm; }
  td:nth-child(2) { font-style: normal; font-weight: 400; padding-left: 2mm; padding-right: 2mm; }
  td.q { font-style: normal; font-weight: 400; text-align: right; padding-right: 3mm; }
  tr.total td { font-style: normal; } tr.total td:nth-child(2) { font-weight: 700; font-style: italic; padding-left: 6mm; } tr.total td.q { font-weight: 700; }
  .note { top: 207mm; left: 9mm; } .note b { font-style: italic; }
  .signs { top: 222mm; left: 4mm; right: 4mm; display: grid; grid-template-columns: 1fr 86mm; font-weight: 700; }
  .signs .line { margin: 10mm 0 0 -12mm; width: 60mm; border-bottom: 1.5px solid #000; }
  .auth { top: 242mm; left: 9mm; } .auth i { display: block; font-weight: 400; margin-left: 8mm; }
  .nfs { position: absolute; left: 105mm; top: 252mm; font: 700 15px Arial, sans-serif; color: #e00; text-decoration: underline; }
  .foot { position: absolute; left: 0; right: 0; bottom: 2mm; padding: 0 2mm; }
  .foot .ln { border-top: 2px solid #222; box-shadow: 0 2px 3px rgba(0,0,0,.25); margin-bottom: 3px; }
  .foot .row { display: flex; align-items: center; }
  .foot .pg { font-size: 10px; font-weight: 700; width: 60mm; padding-left: 6mm; }
  .foot .tag { font: italic 15px "Monotype Corsiva", "Lucida Calligraphy", "Brush Script MT", cursive; color: #2f5fb3; text-decoration: underline; }
  @media print { body { background: #fff; } .bar { display: none; } .sheet { margin: 0; width: auto; height: 276mm; padding: 0; } }
</style></head><body>
<div class="bar"><button id="doPrint">Print / Save as PDF</button><button class="alt" id="doClose">Close</button></div><script src="/print-bar.js"></script>
<div class="sheet"><div class="frame">
  <div class="top">
    <div class="spec"><b>Specialized in….</b><ul>
      <li>Heavy Cargo Lifters, Movers &amp; Erectors</li><li>Loading, Unloading, Internal Shifting of Cargo</li><li>Dismantling, Erection, Assembly &amp; Commissioning</li>
      <li>Plant Relocation on Turnkey Basis.</li><li>Project Logistics, Project Engineering</li><li>Heavy Project handling</li><li>Heavy Crane &amp; Gantry Supplier</li></ul>
      <div class="sectors">Automobile, Forging, Stamping, Petrochemical, Ports,<br>Steel, Railways, Power, Off-Shore Services, Civil Sectors.</div></div>
    <div class="reg"><img src="/brand/challan/bhls-logo.jpg" alt="BALSONS Heavy Lift &amp; Shift">
      <b>Reg. Off:</b> Shop no. 4, Creative Paradise,<br>Near Shani Mandir, Plot 13, CDC Purna Nagar,<br>Chinchwad Pune Maharashtra India 411019<br>
      <b>Ph:</b> +91 9860099326/+91 9527399199<br><b>Email :</b> <u>info@balsonsheavylift.com</u><br><b>Website:</b> www.balsonsheavylift.com</div>
  </div>
  <div class="rule"><i class="t"></i><i class="r"></i></div>
  <div class="refs"><div>Ref: <span>${esc(c.challan_no)}</span></div><div>VEHICLE: <span>${esc(c.vehicle_no)}</span></div><div>Date: <span>${dmy(c.challan_date)}</span></div></div>
  <div class="parties">
    <div>&nbsp;To,<br>Jupiter Tatravagonka Railwheel Factory Private Limited<br>(JTRWFPL)<br>Haladiapada (Haldiapada), Khordha Tahasil,<br>District Khurda, Odisha 752056 India<br>GSTIN - 21AAFCB3592A1Z9</div>
    <div class="from">From,<br>Balsons Heavy Lift &amp; Shift (BHLS)<br>At- Manjarwadi, Post- Narayan gaon,<br>Tal- Junner Dist-pune- 410504<br><div class="gst">GSTIN – 27AOZPM9947H2ZS</div></div>
  </div>
  <h2>RETURNABLE MATERIAL</h2>
  <table><thead><tr><th>SR.<br>NO</th><th>DESCRIPTION</th><th>QTY.</th></tr></thead>
    <tbody>${rows}<tr class="total"><td></td><td>TOTAL</td><td class="q">${num(c.total)}</td></tr></tbody></table>
  <div class="note"><b>Note : the above material is for job work handling of heavy machines , equipment.</b><br>Will be returned after completing work.</div>
  <div class="signs"><div>For (BALSONS HEAVY LIFT &amp; SHIFT)</div><div>Checked By<div class="line"></div></div></div>
  <div class="auth"><b>AUTHORISED SIGNATORY</b><i>PRASHANT</i></div>
  <div class="nfs">Not for sale - Returnable Material</div>
  <div class="foot"><div class="ln"></div><div class="row"><span class="pg">Page | 1</span><span class="tag">Difficult we do easily impossible takes little time…!</span></div></div>
</div></div></body></html>`;
}
