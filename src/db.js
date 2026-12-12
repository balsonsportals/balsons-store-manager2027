// Main portal database (SQLite via Node's built-in node:sqlite) + the journal.
//
// Every business write goes through `put()` inside `tx()`. `put()` upserts the
// full row AND appends a journal event (seq, event_id, table, data) in the same
// SQLite transaction. The journal is what is pushed to Google Sheets and what is
// replayed to rebuild the database after a restart on a cloud host.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('ADMIN','STORE_KEEPER','GATE_OPERATOR')),
  pass_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, must_change INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0, locked_until TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS counters (id TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', uom TEXT NOT NULL,
  min_level REAL NOT NULL DEFAULT 0, location TEXT NOT NULL DEFAULT '', returnable INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1, remarks TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS stock (id TEXT PRIMARY KEY, good_qty REAL NOT NULL DEFAULT 0, damaged_qty REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ledger (
  id TEXT PRIMARY KEY, ts TEXT NOT NULL, txn_date TEXT NOT NULL, item_id TEXT NOT NULL, txn_type TEXT NOT NULL,
  ref_id TEXT NOT NULL DEFAULT '', ref_no TEXT NOT NULL DEFAULT '',
  good_in REAL NOT NULL DEFAULT 0, good_out REAL NOT NULL DEFAULT 0, damaged_in REAL NOT NULL DEFAULT 0, damaged_out REAL NOT NULL DEFAULT 0,
  lost REAL NOT NULL DEFAULT 0, good_balance REAL NOT NULL, damaged_balance REAL NOT NULL, user_id TEXT NOT NULL, note TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS ledger_item ON ledger(item_id, ts);
CREATE TABLE IF NOT EXISTS grn (
  id TEXT PRIMARY KEY, grn_no TEXT NOT NULL UNIQUE, grn_date TEXT NOT NULL, supplier TEXT NOT NULL, invoice_no TEXT NOT NULL DEFAULT '',
  invoice_date TEXT NOT NULL DEFAULT '', po_no TEXT NOT NULL DEFAULT '', vehicle_no TEXT NOT NULL DEFAULT '', remarks TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'POSTED', created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  cancelled_by TEXT, cancelled_at TEXT, cancel_reason TEXT);
CREATE TABLE IF NOT EXISTS grn_lines (id TEXT PRIMARY KEY, grn_id TEXT NOT NULL, line_no INTEGER NOT NULL, item_id TEXT NOT NULL, qty REAL NOT NULL, rate REAL, remarks TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS mis (
  id TEXT PRIMARY KEY, mis_no TEXT NOT NULL UNIQUE, mis_date TEXT NOT NULL, issued_to TEXT NOT NULL, emp_code TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '', site TEXT NOT NULL DEFAULT '', purpose TEXT NOT NULL DEFAULT '', remarks TEXT NOT NULL DEFAULT '',
  return_status TEXT NOT NULL DEFAULT 'NOT_RETURNABLE', status TEXT NOT NULL DEFAULT 'POSTED', created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  cancelled_by TEXT, cancelled_at TEXT, cancel_reason TEXT);
CREATE TABLE IF NOT EXISTS mis_lines (
  id TEXT PRIMARY KEY, mis_id TEXT NOT NULL, line_no INTEGER NOT NULL, item_id TEXT NOT NULL, qty REAL NOT NULL, returnable INTEGER NOT NULL,
  ret_good REAL NOT NULL DEFAULT 0, ret_damaged REAL NOT NULL DEFAULT 0, ret_lost REAL NOT NULL DEFAULT 0, remarks TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS returns (
  id TEXT PRIMARY KEY, rtn_no TEXT NOT NULL UNIQUE, rtn_date TEXT NOT NULL, mis_id TEXT NOT NULL, returned_by TEXT NOT NULL,
  return_type TEXT NOT NULL, remarks TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'POSTED', created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  cancelled_by TEXT, cancelled_at TEXT, cancel_reason TEXT);
CREATE TABLE IF NOT EXISTS return_lines (
  id TEXT PRIMARY KEY, return_id TEXT NOT NULL, mis_line_id TEXT NOT NULL, item_id TEXT NOT NULL,
  qty_good REAL NOT NULL DEFAULT 0, qty_damaged REAL NOT NULL DEFAULT 0, qty_lost REAL NOT NULL DEFAULT 0, remarks TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS audits (
  id TEXT PRIMARY KEY, audit_no TEXT NOT NULL UNIQUE, audit_date TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
  remarks TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, created_by TEXT NOT NULL, posted_by TEXT, posted_at TEXT);
CREATE TABLE IF NOT EXISTS audit_lines (
  id TEXT PRIMARY KEY, audit_id TEXT NOT NULL, item_id TEXT NOT NULL, system_qty REAL NOT NULL, physical_qty REAL, remarks TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY, ts TEXT NOT NULL, user_id TEXT NOT NULL, username TEXT NOT NULL, action TEXT NOT NULL,
  entity TEXT NOT NULL, entity_id TEXT NOT NULL DEFAULT '', ref_no TEXT NOT NULL DEFAULT '', details TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS audit_log_ts ON audit_log(ts);
CREATE TABLE IF NOT EXISTS gate_entries (
  id TEXT PRIMARY KEY, entry_no TEXT NOT NULL UNIQUE, entry_date TEXT NOT NULL, entry_type TEXT NOT NULL CHECK (entry_type IN ('VISITOR','VEHICLE','MATERIAL')),
  name TEXT NOT NULL DEFAULT '', mobile TEXT NOT NULL DEFAULT '', company TEXT NOT NULL DEFAULT '', purpose TEXT NOT NULL DEFAULT '', to_meet TEXT NOT NULL DEFAULT '',
  vehicle_no TEXT NOT NULL DEFAULT '', vehicle_type TEXT NOT NULL DEFAULT '', challan_no TEXT NOT NULL DEFAULT '', challan_date TEXT NOT NULL DEFAULT '',
  material_direction TEXT NOT NULL DEFAULT '', remarks TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK (status IN ('INSIDE','OUT')),
  in_at TEXT NOT NULL, in_by TEXT NOT NULL, out_at TEXT, out_by TEXT, out_remarks TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS gate_entries_date ON gate_entries(entry_date);
CREATE TABLE IF NOT EXISTS gate_lines (id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, line_no INTEGER NOT NULL, description TEXT NOT NULL, qty REAL NOT NULL, uom TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, file_name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
  drive_file_id TEXT, drive_link TEXT, upload_status TEXT NOT NULL, last_error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS challans (
  id TEXT PRIMARY KEY, challan_no TEXT NOT NULL UNIQUE, challan_date TEXT NOT NULL, vehicle_no TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS challan_lines (id TEXT PRIMARY KEY, challan_id TEXT NOT NULL, line_no INTEGER NOT NULL, description TEXT NOT NULL, qty REAL NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);

-- Not journaled:
CREATE TABLE IF NOT EXISTS journal (
  seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, ts TEXT NOT NULL, tbl TEXT NOT NULL, row_id TEXT NOT NULL, data TEXT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS journal_unsynced ON journal(synced, seq);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

// Tables whose rows are journaled and therefore recoverable from Google Sheets.
export const JOURNALED = ['settings', 'users', 'counters', 'items', 'stock', 'ledger', 'grn', 'grn_lines', 'mis', 'mis_lines',
  'returns', 'return_lines', 'audits', 'audit_lines', 'gate_entries', 'gate_lines', 'evidence', 'challans', 'challan_lines', 'audit_log', 'idempotency'];

export function nowIso() {
  // ISO in IST (+05:30) so dates in Sheets and slips read naturally in India.
  const d = new Date(Date.now() + 330 * 60000);
  return d.toISOString().replace('Z', '+05:30');
}

export function newId() {
  return crypto.randomUUID();
}

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const columns = {};
  for (const t of JOURNALED) columns[t] = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  const store = makeStore(db, columns);
  return store;
}

function makeStore(db, columns) {
  let depth = 0;
  let changed = new Set();
  const listeners = [];
  const stmtCache = new Map();
  const st = (sql) => { if (!stmtCache.has(sql)) stmtCache.set(sql, db.prepare(sql)); return stmtCache.get(sql); };

  function upsertRaw(table, row) {
    const cols = columns[table];
    if (!cols) throw new Error(`Not a journaled table: ${table}`);
    const keys = Object.keys(row).filter((k) => cols.includes(k));
    if (!keys.includes('id')) throw new Error(`${table}: id required`);
    const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')}) ` +
      `ON CONFLICT(id) DO UPDATE SET ${keys.filter((k) => k !== 'id').map((k) => `${k}=excluded.${k}`).join(',') || 'id=id'}`;
    st(sql).run(...keys.map((k) => (row[k] === undefined ? null : row[k])));
  }

  const store = {
    db,
    columns,
    get: (sql, ...p) => st(sql).get(...p),
    all: (sql, ...p) => st(sql).all(...p),
    run: (sql, ...p) => st(sql).run(...p),
    onCommit(fn) { listeners.push(fn); },

    // Upsert a full row and journal it. Must be called inside tx().
    put(table, row) {
      if (depth === 0) throw new Error('put() outside a transaction');
      const current = st(`SELECT * FROM ${table} WHERE id = ?`).get(row.id);
      const full = { ...(current || {}), ...row };
      upsertRaw(table, full);
      const saved = st(`SELECT * FROM ${table} WHERE id = ?`).get(full.id);
      st('INSERT INTO journal (event_id, ts, tbl, row_id, data) VALUES (?, ?, ?, ?, ?)')
        .run(newId(), nowIso(), table, String(saved.id), JSON.stringify(saved));
      changed.add(table);
      return saved;
    },

    // Run fn inside one SQLite transaction (all-or-nothing). Nested calls join the outer one.
    tx(fn) {
      if (depth > 0) { depth++; try { return fn(); } finally { depth--; } }
      db.exec('BEGIN IMMEDIATE');
      depth = 1;
      changed = new Set();
      try {
        const out = fn();
        db.exec('COMMIT');
        depth = 0;
        const tables = [...changed];
        if (tables.length) for (const l of listeners) { try { l(tables); } catch (e) { console.error(e); } }
        return out;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
        depth = 0;
        throw e;
      }
    },

    // ---- journal helpers (used by sync / recovery) ----
    maxSeq: () => st('SELECT COALESCE(MAX(seq), 0) AS s FROM journal').get().s,
    unsynced: (limit) => st('SELECT * FROM journal WHERE synced = 0 ORDER BY seq LIMIT ?').all(limit),
    markSynced(maxSeq) { st('UPDATE journal SET synced = 1 WHERE seq <= ? AND synced = 0').run(maxSeq); },
    pendingCount: () => st('SELECT COUNT(*) AS n FROM journal WHERE synced = 0').get().n,
    isEmpty: () => st('SELECT COUNT(*) AS n FROM journal').get().n === 0,

    // Apply events (from Sheets) in seq order. Idempotent: an event already present
    // (same seq) is skipped, so duplicates in the sheet are harmless.
    replay(events) {
      const sorted = events.slice().sort((a, b) => a.seq - b.seq);
      let applied = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const ev of sorted) {
          if (st('SELECT 1 AS x FROM journal WHERE seq = ? OR event_id = ?').get(ev.seq, ev.event_id)) continue;
          if (!columns[ev.tbl]) throw new Error(`Unknown table in journal: ${ev.tbl}`);
          upsertRaw(ev.tbl, JSON.parse(ev.data));
          st('INSERT INTO journal (seq, event_id, ts, tbl, row_id, data, synced) VALUES (?, ?, ?, ?, ?, ?, 1)')
            .run(ev.seq, ev.event_id, ev.ts, ev.tbl, ev.row_id, ev.data);
          applied++;
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return applied;
    },

    meta: {
      get: (k) => { const r = st('SELECT v FROM meta WHERE k = ?').get(k); return r ? r.v : null; },
      set: (k, v) => st('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v)),
    },
    close: () => db.close(),
  };
  return store;
}
