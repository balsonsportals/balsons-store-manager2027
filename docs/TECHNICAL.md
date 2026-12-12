# Technical notes — BALSONS Store Manager 2027

## Stack
- **Node.js ≥ 22.13** (24 / 26 LTS recommended), **Express 5**, built-in **`node:sqlite`** (no native build step on Windows or in containers).
- Front end: one HTML page, plain JavaScript and CSS, no build step. A service worker keeps the app shell available offline.
- Exports: **exceljs** (xlsx), **pdfkit** (PDF), CSV built in.
- Google Sheets API v4 over HTTPS with a service-account JWT signed by `node:crypto`. No Google SDK.

## Data flow for every transaction
1. The request arrives (with an `Idempotency-Key` when it comes from a form or the offline queue).
2. **One SQLite transaction** checks and writes everything: the document, its lines, stock, ledger, slip counter, audit history entry, the idempotency record **and one journal event per changed row**. If anything fails (for example, not enough stock on line 3), nothing is written, including the slip number.
3. After commit, the journal events are **pushed to the Google Sheet "Journal" tab** at once (write-through), then the live screens are notified (Server-Sent Events).
4. If Google is unreachable, events stay marked "unsynced" and are retried with backoff (5 s → 5 min). Saving in the portal is never blocked by Google.

## Recovery from Google Sheets
On start-up the app reads the sheet's **Meta** tab:
- **Local database empty** (fresh cloud container) or **behind the sheet**: read the Journal and replay the missing events in `seq` order. Every event is a full row, so replay is an upsert. The result is byte-for-byte the same database (tested).
- Writes stay blocked with `503 RESTORING` until the restore has finished, so a fresh container can never start a new history that would clash with the sheet.
- **Lineage check**: the sheet stores the database's identity. A different database will not sync into it.

## No duplicates (three layers)
| Risk | Guard |
|---|---|
| Phone sends the same entry twice (offline queue, retry, double tap) | `Idempotency-Key` per form, stored in the same transaction as the entry; a repeat returns the first result (`Idempotent-Replay: true`) |
| The push to the sheet succeeded but the reply was lost, so it is retried | The Journal may get repeated rows; replay skips any `seq` / `event_id` it already has (tested) |
| Readable tabs | Rebuilt from the database each time, never appended |

Slip numbers are issued only by the server, inside the transaction, so two devices can never get the same number. The BHLS ID standard is fixed in `src/core.js` (`DOC_TYPES`, `ITEM_CATEGORIES`, `nextNumber`, `nextItemCode`): documents `BHLS-<GRN|ISS|RET|AUD|CHL>-<26-27>-<0001>` with counter key `<series>:<2026-27>`; items `BHLS-<category>-<0001>` with counter key `item:<category>`. An item's category is set once, at creation, so its code never changes. Numbers already issued under older formats stay as they are; old `fmt_*` settings rows are ignored.

## Roles
- **Store Keeper**: items, GRN, issue, returns, stock-audit counting and submission, reports, history.
- **Admin**: all of the above, plus cancellation, posting/discarding stock audits, damaged repair/scrap, item deactivation, users and settings.
- At least one active Admin must always remain.

## Security
- Passwords hashed with **scrypt**. Accounts lock for 15 minutes after 5 wrong attempts, and sign-in attempts are also rate-limited per IP address.
- Session cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` behind HTTPS (`TRUST_PROXY=1`).
- Every write needs the app's own `X-Requested-With` header, which blocks cross-site form posts. A strict Content-Security-Policy is set, with no inline scripts.
- All output is HTML-escaped. CSV exports neutralise formula injection.
- First-time setup works only from the server computer itself; online, the first Admin comes from `ADMIN_USERNAME` / `ADMIN_PASSWORD`.

## Tables
`items`, `stock` (good and damaged quantity per item), `ledger` (every movement, with running balances), `grn` + `grn_lines`, `mis` + `mis_lines` (returned good/damaged/lost per line), `returns` + `return_lines`, `audits` + `audit_lines`, `counters` (slip numbers per series and financial year), `settings`, `users`, `audit_log`, `idempotency`.
All of these are journaled to the sheet. `journal`, `sessions` and `meta` are local only: sessions are deliberately not copied, so users sign in again after a cloud restart.

## Gate Entry
- Tables `gate_entries`, `gate_lines` (challan materials) and `evidence` are journaled like the rest, so they sync to the Sheet and are restored after a restart. The Sheet also gets a readable `GateRegister` tab.
- Entry IDs come from the same server-side counter as slips (fixed `GE/2026-27/0001`), inside the save transaction. 40 simultaneous saves were tested: 40 different IDs.
- Each form carries one Idempotency-Key, and Mark OUT uses the fixed key `out-<entry id>`, so double clicks, retries and offline replays never duplicate anything.
- Evidence is checked (JPG, PNG or PDF; max 3 files of 3 MB each; photos shrunk to 1600 px in the browser), saved as `data/evidence/<sha256>.<ext>`, and then uploaded by a background job to the Drive folder (`supportsAllDrives=true`; it must be in a Shared Drive). Status: `PENDING`, `UPLOADED` (with the Drive link), `LOCAL_ONLY` (no Drive configured) or `FILE_MISSING` (the server copy was lost before upload).
- Gate Operators can reach only the gate, account and sync-status routes; every store route needs Admin or Store Keeper.

## Returnable material challan
- Tables `challans` and `challan_lines` (journaled; readable `Challans` tab in the Sheet). The Ref (`BHLS-CHL-26-27-0001`) comes from the server counter inside the save transaction; the form carries one Idempotency-Key, so repeats save once.
- `src/challan-print.js` reproduces the owner's MATERIAL_CHALLAN.pdf on A4. The header, addresses, GSTINs, note and signatory (PRASHANT) are fixed in that file; only Ref, Vehicle, Date and up to 12 lines are filled in. Spelling corrected from the original: DESCRIPTION, QTY., rows 01–12. Logo: `public/brand/challan/bhls-logo.jpg`, taken from the original PDF.
- Admin and Store Keeper only. It does not touch stock.

## Dependencies and `npm audit`
`npm audit` lists 8 advisories (2 high), all inside `exceljs` 4.4.0 (the newest release) and its sub-packages: `unzipper` (Zip Slip), `uuid` (v3/v5/v6 buffer check), `glob`/`archiver`. This app only **writes** Excel files (`wb.xlsx.writeBuffer()`); it never opens a zip or xlsx file, never calls uuid v3/v5/v6 and never passes user input to glob, so none of them can be reached. Forcing newer sub-packages would risk breaking Excel export. Check again when `exceljs` publishes a new release.

## Tests (`npm test`, 53)
- **Business rules**: stock in/out, insufficient stock rolls back the whole slip, partial/full returns with good/damaged/lost, alerts, financial-year numbering and rollover, BHLS IDs per type and year, item codes per category, formats not changeable from Settings, cancellation reversals, stock audit posting (Admin only) and stale-count block, damaged repair/scrap, validation.
- **Sync/recovery**: ordered push; exact rebuild of an empty database; numbering continues after a restore; lost-reply duplicates are harmless; local saving while Sheets is down, then catch-up; lineage protection; readable tabs without duplicates.
- **HTTP**: cookie flags, cross-site block, idempotent replay, role checks, readable errors, all exports, CSV injection, slip printing and HTML escaping, login lockout, restore gate, one-time setup.
- **Gate**: ID format and sequence, challan lines without touching stock, per-type validation, IN/OUT once, the same photo stored once, the same form sent 3 times at once giving one entry, 40 parallel saves giving 40 unique IDs, Gate Operator limits, Drive upload (Shared Drive flag, parent folder, retry, missing file), register in the Sheet and restored after a restart.
- **Challan**: Ref format and sequence, total, no stock change, validation (1–12 lines, no future date), printed text and filled fields, the same form sent 3 times at once saved once, no access for Gate Operators, Sheet tab and restore.
- **Sheets client**: RS256 JWT claims and signature checked against a fake Google, the exact append URL (RAW, INSERT_ROWS), retryable vs. non-retryable errors.

A scripted browser run (headless Chrome) also covered the full flow, including going offline mid-entry: the queued GRN arrived exactly once, and stock was correct.

## Known limits
- One running server per sheet (single writer).
- The Journal grows with every change. A sheet can hold 10 million cells, which is about 1.6 million changes at 6 columns. A very busy store should start a new sheet each financial year (export, then point a fresh install at a new sheet).
- Restoring a large history on a cold start takes longer (about 5,000 rows per read).
