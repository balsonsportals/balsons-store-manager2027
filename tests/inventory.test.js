import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshStore, d } from './helpers.js';
import * as inv from '../src/inventory.js';
import { financialYear, saveSettings, nextNumber } from '../src/core.js';

function setup() {
  const ctx = freshStore();
  const { store, keeper } = ctx;
  const sling = inv.createItem(store, keeper, { name: 'Wire rope sling 2T x 3m', uom: 'NOS', category: 'LF', minLevel: 3, returnable: true, openingQty: 10 });
  const gloves = inv.createItem(store, keeper, { name: 'Cotton gloves', uom: 'PAIR', category: 'SF', minLevel: 20, openingQty: 50 });
  return { ...ctx, sling, gloves };
}

test('item codes: BHLS-[CATEGORY]-[SERIAL], one sequence per category, automatic and permanent', () => {
  const { store, keeper, sling, gloves } = setup();
  assert.equal(sling.code, 'BHLS-LF-0001');
  assert.equal(gloves.code, 'BHLS-SF-0001');
  assert.equal(sling.goodQty, 10);
  const cable = inv.createItem(store, keeper, { name: 'Copper cable 4 sq mm', uom: 'MTR', category: 'ele' });
  const shackle = inv.createItem(store, keeper, { name: 'D-shackle 8.5T', uom: 'NOS', category: 'LF', code: 'MY-OWN-CODE' });
  assert.equal(cable.code, 'BHLS-ELE-0001');
  assert.equal(shackle.code, 'BHLS-LF-0002'); // a typed code is ignored: generation is automatic
  assert.throws(() => inv.createItem(store, keeper, { name: 'Wire rope sling 2T x 3m', uom: 'NOS', category: 'LF' }), /already exists/);
  assert.throws(() => inv.createItem(store, keeper, { name: 'No category', uom: 'NOS' }), /item category/);
  assert.throws(() => inv.createItem(store, keeper, { name: 'Hand tool', uom: 'NOS', category: 'HT' }), /item category/);
  assert.throws(() => inv.createItem(store, keeper, { name: 'No unit', category: 'LF' }), /Unit is required/);
  // the category (and so the code) cannot be changed later
  inv.updateItem(store, keeper, sling.id, { name: 'Wire rope sling 2T x 3m (EN 13414)', category: 'SF' });
  assert.equal(inv.getItem(store, sling.id).category, 'LF');
  assert.equal(inv.getItem(store, sling.id).code, 'BHLS-LF-0001');
});

test('GRN adds stock; slip number in financial-year format', () => {
  const { store, keeper, sling } = setup();
  const g = inv.createGrn(store, keeper, { date: d(), supplier: 'Acme Rigging', invoiceNo: 'INV-77', lines: [{ itemId: sling.id, qty: 5, rate: 1250 }] });
  assert.match(g.grn_no, /^BHLS-GRN-\d{2}-\d{2}-0001$/);
  assert.equal(inv.getItem(store, sling.id).goodQty, 15);
  const g2 = inv.createGrn(store, keeper, { date: d(), supplier: 'Acme Rigging', lines: [{ itemId: sling.id, qty: 1 }] });
  assert.match(g2.grn_no, /-0002$/);
});

test('financial year: April start, numbers restart each year', () => {
  assert.equal(financialYear('2027-03-31').label, '2026-27');
  assert.equal(financialYear('2027-04-01').label, '2027-28');
  assert.equal(financialYear('2026-12-12').short, '26-27');
});

test('BHLS document IDs: separate yearly sequence per type, restart at 0001 each April', () => {
  const { store } = freshStore();
  const n = (series, date) => store.tx(() => nextNumber(store, series, date));
  assert.equal(n('grn', '2026-12-12'), 'BHLS-GRN-26-27-0001');
  assert.equal(n('grn', '2027-03-31'), 'BHLS-GRN-26-27-0002');
  assert.equal(n('mis', '2026-12-12'), 'BHLS-ISS-26-27-0001');
  assert.equal(n('rtn', '2026-12-12'), 'BHLS-RET-26-27-0001');
  assert.equal(n('audit', '2026-12-12'), 'BHLS-AUD-26-27-0001');
  assert.equal(n('challan', '2026-12-12'), 'BHLS-CHL-26-27-0001');
  assert.equal(n('grn', '2027-04-01'), 'BHLS-GRN-27-28-0001');
  assert.equal(n('gate', '2026-12-12'), 'GE/2026-27/0001');
});

test('ID formats are fixed: Settings cannot change them', () => {
  const { store, admin, keeper, sling } = setup();
  assert.throws(() => saveSettings(store, admin, { fmt_grn: 'X/{SEQ:4}' }), /Unknown setting/);
  assert.throws(() => saveSettings(store, admin, { fy_start_month: 1 }), /Unknown setting/);
  store.tx(() => store.put('settings', { id: 'fmt_grn', value: JSON.stringify('OLD/{SEQ:4}'), updated_at: '' })); // left by an older version
  const g = inv.createGrn(store, keeper, { date: d(), supplier: 'X', lines: [{ itemId: sling.id, qty: 1 }] });
  assert.match(g.grn_no, /^BHLS-GRN-/);
});

test('MIS reduces stock; not enough stock rejects the WHOLE slip (no partial write)', () => {
  const { store, keeper, sling, gloves } = setup();
  assert.throws(() => inv.createMis(store, keeper, { date: d(), issuedTo: 'Ravi', lines: [{ itemId: gloves.id, qty: 5 }, { itemId: sling.id, qty: 99 }] }), /Not enough stock/);
  assert.equal(inv.getItem(store, gloves.id).goodQty, 50, 'first line rolled back');
  assert.equal(store.all('SELECT * FROM mis').length, 0);
  assert.equal(store.get("SELECT value FROM counters WHERE id LIKE 'mis:%'"), undefined, 'no slip number consumed');
  const m = inv.createMis(store, keeper, { date: d(), issuedTo: 'Ravi', site: 'Plant A', lines: [{ itemId: sling.id, qty: 4 }, { itemId: gloves.id, qty: 10 }] });
  assert.equal(m.return_status, 'PENDING');
  assert.equal(inv.getItem(store, sling.id).goodQty, 6);
  assert.equal(inv.getItem(store, sling.id).outWithPeople, 4);
  assert.equal(m.lines.find((l) => l.item_id === gloves.id).returnable, 0, 'gloves default not returnable');
});

test('returns: partial with good/damaged/lost, then full; stock and MIS status follow', () => {
  const { store, keeper, sling } = setup();
  const m = inv.createMis(store, keeper, { date: d(1), issuedTo: 'Ravi', lines: [{ itemId: sling.id, qty: 4 }] });
  const line = m.lines[0];
  const r1 = inv.createReturn(store, keeper, { misId: m.id, date: d(), returnedBy: 'Ravi', lines: [{ misLineId: line.id, good: 1, damaged: 1 }] });
  assert.equal(r1.return_type, 'PARTIAL');
  assert.equal(inv.getMis(store, m.id).return_status, 'PARTIAL');
  let it = inv.getItem(store, sling.id);
  assert.equal(it.goodQty, 7); assert.equal(it.damagedQty, 1); assert.equal(it.outWithPeople, 2);
  assert.throws(() => inv.createReturn(store, keeper, { misId: m.id, date: d(), returnedBy: 'Ravi', lines: [{ misLineId: line.id, good: 3 }] }), /only 2 is outstanding/);
  const r2 = inv.createReturn(store, keeper, { misId: m.id, date: d(), returnedBy: 'Ravi', lines: [{ misLineId: line.id, good: 1, lost: 1 }] });
  assert.equal(r2.return_type, 'FULL');
  assert.equal(inv.getMis(store, m.id).return_status, 'CLOSED');
  it = inv.getItem(store, sling.id);
  assert.equal(it.goodQty, 8); assert.equal(it.damagedQty, 1); assert.equal(it.outWithPeople, 0);
  const lostRow = store.get("SELECT * FROM ledger WHERE ref_id = ? AND lost > 0", r2.id);
  assert.equal(lostRow.lost, 1);
  assert.match(r2.rtn_no, /^BHLS-RET-/);
});

test('return date before issue date rejected; zero-quantity return rejected', () => {
  const { store, keeper, sling } = setup();
  const m = inv.createMis(store, keeper, { date: d(), issuedTo: 'Ravi', lines: [{ itemId: sling.id, qty: 1 }] });
  assert.throws(() => inv.createReturn(store, keeper, { misId: m.id, date: d(3), returnedBy: 'Ravi', lines: [{ misLineId: m.lines[0].id, good: 1 }] }), /before the issue date/);
  assert.throws(() => inv.createReturn(store, keeper, { misId: m.id, date: d(), returnedBy: 'Ravi', lines: [{ misLineId: m.lines[0].id, good: 0 }] }), /at least one line/);
});

test('alerts: low and out of stock', () => {
  const { store, keeper, sling, gloves } = setup();
  inv.createMis(store, keeper, { date: d(), issuedTo: 'A', lines: [{ itemId: sling.id, qty: 8 }, { itemId: gloves.id, qty: 50 }] });
  const a = inv.alerts(store);
  assert.deepEqual(a.low.map((i) => i.id), [sling.id]);
  assert.deepEqual(a.out.map((i) => i.id), [gloves.id]);
});

test('cancel reverses stock; MIS with returns must have returns cancelled first; cannot cancel GRN if stock already issued', () => {
  const { store, keeper, admin, sling } = setup();
  const g = inv.createGrn(store, keeper, { date: d(), supplier: 'S', lines: [{ itemId: sling.id, qty: 5 }] });
  const m = inv.createMis(store, keeper, { date: d(), issuedTo: 'R', lines: [{ itemId: sling.id, qty: 14 }] });
  assert.throws(() => inv.cancelDoc(store, admin, 'grn', g.id, 'wrong supplier'), /Not enough stock/);
  const r = inv.createReturn(store, keeper, { misId: m.id, date: d(), returnedBy: 'R', lines: [{ misLineId: m.lines[0].id, good: 2 }] });
  assert.throws(() => inv.cancelDoc(store, admin, 'mis', m.id, 'x'), /Cancel its return slips first/);
  inv.cancelDoc(store, admin, 'returns', r.id, 'entered twice');
  assert.equal(inv.getMis(store, m.id).return_status, 'PENDING');
  inv.cancelDoc(store, admin, 'mis', m.id, 'wrong person');
  assert.equal(inv.getItem(store, sling.id).goodQty, 15);
  inv.cancelDoc(store, admin, 'grn', g.id, 'wrong supplier');
  assert.equal(inv.getItem(store, sling.id).goodQty, 10);
  assert.throws(() => inv.cancelDoc(store, keeper, 'grn', g.id, 'x'), /Only Admin/);
});

test('stock audit: anyone counts, only Admin posts; differences become adjustments; stale counts blocked', () => {
  const { store, keeper, admin, sling, gloves } = setup();
  const a = inv.createAudit(store, keeper, { date: d(), title: 'Dec count' });
  assert.throws(() => inv.createAudit(store, keeper, { date: d() }), /still open/);
  const lines = inv.getAudit(store, a.id).lines;
  inv.saveAuditCounts(store, keeper, a.id, { counts: [{ lineId: lines.find((l) => l.item_id === sling.id).id, physicalQty: 9 }] });
  assert.throws(() => inv.postAudit(store, admin, a.id), /no physical count/);
  inv.saveAuditCounts(store, keeper, a.id, { counts: lines.map((l) => ({ lineId: l.id, physicalQty: l.item_id === sling.id ? 9 : 52 })) });
  assert.throws(() => inv.postAudit(store, keeper, a.id), /Only Admin/);
  inv.createGrn(store, keeper, { date: d(), supplier: 'S', lines: [{ itemId: gloves.id, qty: 1 }] });
  assert.throws(() => inv.postAudit(store, admin, a.id), /Stock changed after counting: BHLS-SF-0001/);
  inv.saveAuditCounts(store, keeper, a.id, { counts: [{ lineId: lines.find((l) => l.item_id === gloves.id).id, physicalQty: 52 }] });
  const out = inv.postAudit(store, admin, a.id);
  assert.equal(out.status, 'POSTED');
  assert.equal(inv.getItem(store, sling.id).goodQty, 9);
  assert.equal(inv.getItem(store, gloves.id).goodQty, 52);
  assert.throws(() => inv.saveAuditCounts(store, keeper, a.id, { counts: [] }), /already closed/);
  const b2 = inv.createAudit(store, keeper, { date: d() });
  assert.throws(() => inv.discardAudit(store, keeper, b2.id), /Only Admin/);
  assert.equal(inv.discardAudit(store, admin, b2.id).status, 'DISCARDED');
  assert.equal(inv.getItem(store, sling.id).goodQty, 9);
});

test('damaged stock: Admin can repair back to good or scrap', () => {
  const { store, keeper, admin, sling } = setup();
  const m = inv.createMis(store, keeper, { date: d(), issuedTo: 'R', lines: [{ itemId: sling.id, qty: 3 }] });
  inv.createReturn(store, keeper, { misId: m.id, date: d(), returnedBy: 'R', lines: [{ misLineId: m.lines[0].id, damaged: 3 }] });
  assert.throws(() => inv.damagedAction(store, keeper, { itemId: sling.id, action: 'REPAIRED', quantity: 1, note: 'x' }), /Only Admin/);
  inv.damagedAction(store, admin, { itemId: sling.id, action: 'REPAIRED', quantity: 2, note: 'Re-spliced' });
  inv.damagedAction(store, admin, { itemId: sling.id, action: 'SCRAPPED', quantity: 1, note: 'Broken strands' });
  const it = inv.getItem(store, sling.id);
  assert.equal(it.goodQty, 9); assert.equal(it.damagedQty, 0);
});

test('every change is in the audit history', () => {
  const { store, keeper, sling } = setup();
  inv.createGrn(store, keeper, { date: d(), supplier: 'S', lines: [{ itemId: sling.id, qty: 1 }] });
  const actions = store.all('SELECT action FROM audit_log').map((r) => r.action);
  for (const a of ['USER_CREATE', 'ITEM_CREATE', 'GRN_CREATE']) assert.ok(actions.includes(a), a);
});

test('future dates and bad quantities rejected', () => {
  const { store, keeper, sling } = setup();
  assert.throws(() => inv.createGrn(store, keeper, { date: '2999-01-01', supplier: 'S', lines: [{ itemId: sling.id, qty: 1 }] }), /future/);
  assert.throws(() => inv.createGrn(store, keeper, { date: d(), supplier: 'S', lines: [{ itemId: sling.id, qty: -1 }] }), /more than zero/);
  assert.throws(() => inv.createGrn(store, keeper, { date: d(), supplier: 'S', lines: [{ itemId: sling.id, qty: 1.23456 }] }), /3 decimal/);
  assert.throws(() => inv.createGrn(store, keeper, { date: d(), supplier: 'S', lines: [{ itemId: sling.id, qty: 1 }, { itemId: sling.id, qty: 2 }] }), /appears twice/);
});
