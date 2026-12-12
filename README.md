# BALSONS Store Manager 2027

The BALSONS store portal for **item master and stock balance, GRN inward, material issue (MIS), partial and full returns (good / damaged / lost), stock audits and branded printable slips**. It runs **on one computer in the store** or **online on a cloud host**. Every transaction is saved in the portal's own database **and** copied to a **Google Sheet**, which is also the backup the app restores itself from.

| What | How |
|---|---|
| Real-time stock | Every screen updates live (server push) when anyone saves |
| Alerts | Low stock (at or below the item's minimum) and out of stock, on the dashboard and in reports |
| Returns | Partial or full, each line split into **good** (back to stock), **damaged** (held in damaged stock for repair/scrap) and **lost** |
| ID standard (fixed) | BHLS-[TYPE]-[FY]-[SERIAL]: `BHLS-GRN-26-27-0001`, `BHLS-ISS-26-27-0001`, `BHLS-RET-26-27-0001`, `BHLS-AUD-26-27-0001`, `BHLS-CHL-26-27-0001`. Financial year April–March; each type restarts at 0001 every year. Item codes BHLS-[CATEGORY]-[SERIAL], e.g. `BHLS-ELE-0001`, one permanent sequence per category (LF, PT, MT, HF, CC, ELE, SF). Automatic, never duplicated, not editable. Gate entries keep `GE/2026-27/0001` |
| Gate Entry | Visitors, vehicles and material challans (inward/outward) at the gate. Entry IDs `GE/2026-27/0001`; marked IN on save and OUT on leaving; up to 3 photos/documents per entry, copied to Google Drive. A challan is a gate record only and never changes store stock |
| Returnable material challan | **Challans** page: Date, Vehicle and up to 12 lines (description, qty). Ref numbers `BHLS-CHL-26-27-0001`. Prints on the BALSONS Heavy Lift & Shift template with the fixed To (JTRWFPL) and From (BHLS) addresses, note and signatory. A document only: it never changes store stock |
| Roles | **Store Keeper**, **Admin** (also cancels slips, posts stock audits, handles damaged stock, users and settings) and **Gate Operator** (sees Gate Entry only). Slips have blank signature lines |
| Audit history | Every change and sign-in is recorded and also copied to the sheet |
| Exports | CSV, Excel (.xlsx) and PDF for stock, alerts, ledger, GRN/MIS/return registers, outstanding returnables, audit history |
| Print | A4 BALSONS-branded GRN, Material Issue, Return and Stock Audit slips (Print or Save as PDF) |
| Offline | No internet? GRN, issue and return entries are kept on the device and sent automatically later, never twice |

---

## 1. Run it on the store computer (Windows)

1. Install **Node.js LTS** from https://nodejs.org (version 22.13 or newer; 24 or 26 recommended).
2. Copy this folder to the computer, e.g. `D:\BALSONS JUPITER PROJECT\balsons store manager 2027`.
3. Double-click **`start-windows.bat`**. The first time, it installs what it needs.
4. Open **http://localhost:3000** and create the first **Admin** account.
5. Admin → **Users** → add the Store Keepers.

Other computers or phones on the same network can open `http://<store-computer-ip>:3000`.

The database is the file `data\store.db`. Without Google Sheets, back this file up yourself (copy it while the app is stopped).

## 2. Connect Google Sheets (recommended, and needed for cloud hosting)

1. In **Google Cloud Console**: create a project → **APIs & Services → Enable APIs** → enable **Google Sheets API**.
2. **IAM & Admin → Service Accounts** → create one (e.g. `balsons-store-sync`) → **Keys → Add key → JSON**. A `.json` file downloads. Keep it secret.
3. Create a new, **empty** Google Sheet (e.g. "BALSONS Store 2027 – Data"). **Share** it with the service account's email (it ends in `iam.gserviceaccount.com`) as **Editor**. Do not share it more widely than needed: it holds the full store record, including password hashes.
4. Put the key file in this folder and fill in `.env`:
   ```
   GOOGLE_SHEET_ID=<the long id from the sheet URL>
   GOOGLE_SERVICE_ACCOUNT_FILE=balsons-store-sync.json
   ```
5. Restart. The app creates the tabs itself:
   - **Journal**: every change, in order. This is the recovery copy, so **never edit or sort it**.
   - **Meta**: sync bookkeeping.
   - **Items, GRN, Issues, Returns, StockAudits, Ledger, GateRegister, Challans, AuditHistory**: readable copies, rebuilt from the database. Use them for viewing and your own pivot tables.

Settings & Sync (Admin) shows the sync state and has a **Sync now** button.

**Gate photos and documents in Google Drive (optional).** Google no longer gives service accounts their own Drive storage, so the folder must be inside a **Shared Drive** (Google Workspace):
1. Create a Shared Drive (e.g. "BALSONS Gate Evidence") and a folder in it.
2. Add the service account's email to the Shared Drive as **Content manager**.
3. Put the folder's ID (the part after `/folders/` in its URL) in `.env` as `GOOGLE_DRIVE_FOLDER_ID`.

Each file is saved on the server first and then copied to Drive, so an entry never waits for Google. Without a Shared Drive (for example on a personal Gmail account), leave `GOOGLE_DRIVE_FOLDER_ID` empty: files then stay on the server only, so back up `data\evidence` along with the database. On a free cloud host, that folder is wiped on restart.

> **One sheet = one store database.** Do not point two running copies of the app at the same sheet. The app refuses to sync into a sheet that belongs to a different database.

## 3. Put it online

Any host that runs Node.js or Docker works. Example with **Render** (`render.yaml` included):

1. Put this folder in a **private** GitHub repository (the `.gitignore` already keeps `.env`, keys and the database out).
2. Render → **New → Blueprint** → pick the repo.
3. Set the environment variables:
   - `GOOGLE_SHEET_ID`
   - `GOOGLE_SERVICE_ACCOUNT_JSON`: paste the whole key file content, or its base64.
   - `ADMIN_PASSWORD`: the first Admin's temporary password (changed at first sign-in).

**What happens on restart:** Render's free plan wipes local files whenever the service restarts, redeploys or sleeps after 15 minutes idle. On start-up the app sees an empty database and **rebuilds it from the sheet's Journal tab** before accepting any new entry. While it rebuilds, saving is paused with the message "being restored". Every change is pushed to the sheet immediately after it is saved, and again on shutdown. So the risk is limited to a change saved in the few seconds before a crash that also blocked the shutdown push.

For more safety, use a paid plan with a **persistent disk** mounted at `/app/data`. The sheet then stays as the second copy.

## 4. Daily use

- **GRN inward**: supplier, invoice/DC, PO, vehicle, then the items received. Stock goes up immediately.
- **Material issue**: who, site, purpose, then the items. The app will not issue more than is in stock. Returnable lines (tools, rigging) are tracked until they come back.
- **Returns**: open the issue slip → *Record return* → enter good / damaged / lost per line. Leaving lines at 0 makes a partial return, and the slip shows *Partial* until everything is back. *Everything back in good condition* fills the form in one click.
- **Stock audit**: *Start stock audit* → enter the physical counts → *Save counts*. An Admin then *Posts adjustments* (differences go to stock) or *Discards* it. Posting is blocked if stock moved after an item was counted (count it again).
- **Damaged stock**: Admin can mark it repaired (back to good) or scrapped from the item page.
- **Cancel**: Admin only, with a reason. It reverses the stock and is recorded in the audit history.

### Offline
When the connection drops, a red **Offline** label appears. New GRN, issue and return entries are saved on the device and listed under **Offline Queue**. They are sent automatically when the connection returns. Each entry carries a unique key, so sending it again (or the server having already received it) never creates a duplicate. Slip numbers are issued by the server when the entry arrives. If the server rejects an entry (for example, the stock was issued from another device in the meantime), it shows as *Not accepted* with the reason. Nothing is lost silently.

### Gate Entry
**Gate Entry** → choose **Visitor**, **Vehicle** or **Material challan** → fill in the form → **Save entry (IN)**. The entry number appears in large print. The right-hand list shows who is **inside now** and **today's** entries (or any date); press **Mark OUT** when they leave. Saving twice, double-clicking or sending again from the offline queue never creates a second entry.

### Returnable material challan
**Challans** → date, vehicle and the material lines → **Save challan** → **Print challan**. Every challan stays in the list on the right, with a **Print** button for reprints.

## 5. Branding
- The BALSONS logo (`public/brand/logo.png`) and colours (teal #0097B2, red #E64646) are used in the app, on every slip and in PDF/Excel exports. To change the logo, replace that file.
- Company name, address, GSTIN, phone and store name: Admin → **Settings & Sync**.

## 6. For maintainers
```bash
npm install
npm test          # 53 automated tests: business rules, sync/recovery, HTTP, Sheets client
npm start
```
Technical notes: `docs/TECHNICAL.md`. Staff guide: `docs/USER-GUIDE.md`.
