// Google Sheets sync and recovery.
//
//  - "Journal" tab: one row per database change (seq, event_id, ts, table, row_id, data JSON).
//    Pushed in seq order right after every commit; retried with backoff when offline.
//    This tab is the recovery source: replaying it rebuilds the database exactly.
//  - "Meta" tab: last pushed seq and the database lineage id.
//  - Mirror tabs (Items, Stock, GRN, ...): human-readable copies rebuilt from the
//    database after changes. They are for viewing only; recovery never reads them.
//
// No duplicates: if a push succeeds but the reply is lost, the retry appends the
// same events again; replay skips any seq/event_id it already has, and mirror tabs
// are rebuilt from the database, so duplicates never reach the data.
const JOURNAL = 'Journal';
const META = 'Meta';
const HEADER = ['seq', 'event_id', 'ts', 'table', 'row_id', 'data'];
const PAGE = 5000;
const BATCH = 400;
const BACKOFF_SEC = [5, 15, 30, 60, 120, 300];

export const MIRRORS = {
  Items: { sql: `SELECT i.code, i.name, i.category, i.uom, i.min_level, i.location, i.returnable, i.active, COALESCE(s.good_qty,0) AS good_qty, COALESCE(s.damaged_qty,0) AS damaged_qty, i.updated_at FROM items i LEFT JOIN stock s ON s.id = i.id ORDER BY i.code` },
  GRN: { sql: `SELECT g.grn_no, g.grn_date, g.supplier, g.invoice_no, g.invoice_date, g.po_no, g.vehicle_no, i.code AS item_code, i.name AS item_name, l.qty, i.uom, l.rate, g.status, cu.username AS prepared_by, g.remarks
      FROM grn g JOIN grn_lines l ON l.grn_id = g.id JOIN items i ON i.id = l.item_id LEFT JOIN users cu ON cu.id = g.created_by ORDER BY g.grn_date, g.grn_no, l.line_no` },
  Issues: { sql: `SELECT m.mis_no, m.mis_date, m.issued_to, m.emp_code, m.department, m.site, m.purpose, i.code AS item_code, i.name AS item_name, l.qty, i.uom, l.returnable, l.ret_good, l.ret_damaged, l.ret_lost,
      (l.qty - l.ret_good - l.ret_damaged - l.ret_lost) AS outstanding, m.return_status, m.status, cu.username AS prepared_by
      FROM mis m JOIN mis_lines l ON l.mis_id = m.id JOIN items i ON i.id = l.item_id LEFT JOIN users cu ON cu.id = m.created_by ORDER BY m.mis_date, m.mis_no, l.line_no` },
  Returns: { sql: `SELECT r.rtn_no, r.rtn_date, m.mis_no, r.returned_by, r.return_type, i.code AS item_code, i.name AS item_name, rl.qty_good, rl.qty_damaged, rl.qty_lost, i.uom, r.status, cu.username AS prepared_by
      FROM returns r JOIN mis m ON m.id = r.mis_id JOIN return_lines rl ON rl.return_id = r.id JOIN items i ON i.id = rl.item_id LEFT JOIN users cu ON cu.id = r.created_by ORDER BY r.rtn_date, r.rtn_no` },
  StockAudits: { sql: `SELECT a.audit_no, a.audit_date, a.status, i.code AS item_code, i.name AS item_name, l.system_qty, l.physical_qty, (l.physical_qty - l.system_qty) AS variance, pu.username AS posted_by, a.posted_at
      FROM audits a JOIN audit_lines l ON l.audit_id = a.id JOIN items i ON i.id = l.item_id LEFT JOIN users pu ON pu.id = a.posted_by ORDER BY a.audit_date, a.audit_no, i.code` },
  Ledger: { sql: `SELECT l.ts, l.txn_date, i.code AS item_code, i.name AS item_name, l.txn_type, l.ref_no, l.good_in, l.good_out, l.damaged_in, l.damaged_out, l.lost, l.good_balance, l.damaged_balance, u.username AS user, l.note
      FROM ledger l JOIN items i ON i.id = l.item_id LEFT JOIN users u ON u.id = l.user_id ORDER BY l.ts` },
  GateRegister: { sql: `SELECT g.entry_no, g.entry_date, g.entry_type, g.name, g.mobile, g.company, g.purpose, g.to_meet, g.vehicle_no, g.vehicle_type,
      g.challan_no, g.challan_date, g.material_direction, (SELECT GROUP_CONCAT(l.description || ' x ' || printf('%g', l.qty) || ' ' || l.uom, '; ') FROM gate_lines l WHERE l.entry_id = g.id) AS materials,
      g.status, g.in_at, iu.username AS in_by, g.out_at, ou.username AS out_by, g.remarks,
      (SELECT GROUP_CONCAT(COALESCE(NULLIF(e.drive_link, ''), e.file_name || ' (' || e.upload_status || ')'), ' | ') FROM evidence e WHERE e.entry_id = g.id) AS evidence
      FROM gate_entries g LEFT JOIN users iu ON iu.id = g.in_by LEFT JOIN users ou ON ou.id = g.out_by ORDER BY g.in_at` },
  Challans: { sql: `SELECT c.challan_no, c.challan_date, c.vehicle_no, l.line_no, l.description, l.qty, u.username AS prepared_by, c.created_at
      FROM challans c JOIN challan_lines l ON l.challan_id = c.id LEFT JOIN users u ON u.id = c.created_by ORDER BY c.created_at, l.line_no` },
  AuditHistory: { sql: `SELECT ts, username, action, entity, ref_no, details FROM audit_log ORDER BY ts` },
};

export function makeSync({ store, client, mirrorTabs = true, log = console, onStatus = () => {}, now = () => Date.now() }) {
  const status = {
    enabled: !!client, ready: false, pushing: false, pending: 0, lastPushAt: null, lastError: null, lastErrorAt: null,
    remoteSeq: null, nextRetryAt: null, recovery: null, lineageOk: true, mirrorAt: null, sheetTitle: null, serviceEmail: client ? client.serviceEmail : null,
  };
  let failures = 0;
  let timer = null;
  let current = null;
  let mirrorTimer = null;
  let mirrorDirty = false;

  const emit = () => { status.pending = store.pendingCount(); onStatus({ ...status }); };

  async function ensureTabs() {
    const { title, tabs } = await client.tabs();
    status.sheetTitle = title;
    const want = [JOURNAL, META, ...(mirrorTabs ? Object.keys(MIRRORS) : [])];
    const missing = want.filter((t) => !tabs.includes(t));
    await client.addTabs(missing);
    if (missing.includes(JOURNAL)) await client.update(`${JOURNAL}!A1:F1`, [HEADER]);
    if (missing.includes(META)) await client.update(`${META}!A1:B1`, [['key', 'value']]);
  }

  async function readMeta() {
    const rows = await client.get(`${META}!A2:B20`);
    return Object.fromEntries(rows.filter((r) => r[0]).map((r) => [String(r[0]), String(r[1] ?? '')]));
  }

  async function writeMeta(lastSeq) {
    await client.update(`${META}!A2:B5`, [
      ['last_seq', String(lastSeq)], ['lineage', store.meta.get('lineage') || ''],
      ['updated_at', new Date(now()).toISOString()], ['app', 'BALSONS Store Manager 2027'],
    ]);
  }

  async function readJournal() {
    const events = [];
    for (let start = 2; ; start += PAGE) {
      const rows = await client.get(`${JOURNAL}!A${start}:F${start + PAGE - 1}`);
      for (const r of rows) {
        if (!r[0] && r[0] !== 0) continue;
        const seq = Number(r[0]);
        if (!Number.isInteger(seq) || seq < 1) continue;
        events.push({ seq, event_id: String(r[1]), ts: String(r[2]), tbl: String(r[3]), row_id: String(r[4]), data: String(r[5]) });
      }
      if (rows.length < PAGE) break;
    }
    return events;
  }

  // Startup: make sure the database matches the sheet; rebuild from the sheet if the
  // local database is empty (fresh cloud container) or behind it.
  async function start() {
    if (!client) { emit(); return status; }
    try {
      await ensureTabs();
      const meta = await readMeta();
      const remoteSeq = Number(meta.last_seq || 0);
      status.remoteSeq = remoteSeq;
      const localSeq = store.maxSeq();
      const localEmpty = store.isEmpty();
      if (meta.lineage && store.meta.get('lineage') && meta.lineage !== store.meta.get('lineage')) {
        status.lineageOk = false;
        throw new Error('This Google Sheet belongs to a different BALSONS store database. Sync is paused to protect both. Use a new sheet or restore from this one into an empty database.');
      }
      if (localEmpty || remoteSeq > localSeq) {
        const events = await readJournal();
        const applied = store.replay(events.filter((e) => e.seq > localSeq));
        if (meta.lineage) store.meta.set('lineage', meta.lineage);
        status.recovery = { at: new Date(now()).toISOString(), applied, fromSeq: localSeq, toSeq: store.maxSeq(), source: 'Google Sheets Journal' };
        log.info && log.info(`[sync] recovered ${applied} change(s) from Google Sheets (local seq ${localSeq} -> ${store.maxSeq()})`);
      }
      if (!store.meta.get('lineage')) {
        // First run against this sheet: this database's identity.
        const first = store.get('SELECT event_id FROM journal ORDER BY seq LIMIT 1');
        store.meta.set('lineage', meta.lineage || (first ? first.event_id : `db-${Date.now()}`));
      }
      status.ready = true;
      status.lastError = null;
      emit();
      await push();
      scheduleMirror();
    } catch (e) {
      fail(e);
    }
    return status;
  }

  function fail(e) {
    failures++;
    status.lastError = e.message;
    status.lastErrorAt = new Date(now()).toISOString();
    const wait = BACKOFF_SEC[Math.min(failures - 1, BACKOFF_SEC.length - 1)];
    status.nextRetryAt = new Date(now() + wait * 1000).toISOString();
    log.warn && log.warn(`[sync] ${e.message} — retry in ${wait}s`);
    emit();
    if (status.lineageOk) schedule(wait * 1000, () => (status.ready ? push() : start()));
  }

  function schedule(ms, fn) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(); }, ms);
    if (timer.unref) timer.unref();
  }

  // Push all unsynced journal events in seq order. Safe to call concurrently.
  function push() {
    if (!client || !status.ready || !status.lineageOk) { emit(); return Promise.resolve(status); }
    if (current) return current;
    current = (async () => {
      status.pushing = true;
      emit();
      try {
        for (;;) {
          const batch = store.unsynced(BATCH);
          if (!batch.length) break;
          await client.append(`${JOURNAL}!A:F`, batch.map((e) => [e.seq, e.event_id, e.ts, e.tbl, e.row_id, e.data]));
          const last = batch[batch.length - 1].seq;
          store.markSynced(last);
          await writeMeta(last);
          status.remoteSeq = last;
          mirrorDirty = true;
        }
        failures = 0;
        status.lastError = null;
        status.nextRetryAt = null;
        status.lastPushAt = new Date(now()).toISOString();
        if (mirrorDirty) scheduleMirror();
      } catch (e) {
        fail(e);
      } finally {
        status.pushing = false;
        current = null;
        emit();
      }
      return status;
    })();
    return current;
  }

  function scheduleMirror(delay = 15000) {
    if (!client || !mirrorTabs) return;
    if (mirrorTimer) return;
    mirrorTimer = setTimeout(async () => { mirrorTimer = null; await refreshMirrors().catch((e) => log.warn && log.warn('[sync] mirror: ' + e.message)); }, delay);
    if (mirrorTimer.unref) mirrorTimer.unref();
  }

  async function refreshMirrors() {
    if (!client || !mirrorTabs || !status.ready) return;
    mirrorDirty = false;
    for (const [tab, def] of Object.entries(MIRRORS)) {
      const rows = store.all(def.sql);
      const cols = rows.length ? Object.keys(rows[0]) : (store.db.prepare(def.sql).columns().map((c) => c.name));
      await client.clear(`${tab}!A:Z`);
      const values = [cols, ...rows.map((r) => cols.map((c) => (r[c] === null || r[c] === undefined ? '' : r[c])))];
      for (let i = 0; i < values.length; i += 2000) await client.update(`${tab}!A${i + 1}`, values.slice(i, i + 2000));
    }
    status.mirrorAt = new Date(now()).toISOString();
    emit();
  }

  // Called after every commit: push straight away (write-through).
  store.onCommit(() => { if (client && status.ready) push(); else emit(); });

  return {
    status: () => ({ ...status, pending: store.pendingCount(), localSeq: store.maxSeq() }),
    start,
    push,
    refreshMirrors,
    async flush(timeoutMs = 8000) {
      if (!client) return status;
      return Promise.race([push(), new Promise((r) => setTimeout(() => r(status), timeoutMs))]);
    },
    stop() { if (timer) clearTimeout(timer); if (mirrorTimer) clearTimeout(mirrorTimer); },
  };
}
