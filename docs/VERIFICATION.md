# Verification report — 12-12-2026

Run on an exact copy of this folder (all 49 source files compared byte for byte; images pixel-identical), installed clean with `npm ci`.

| Check | Result |
|---|---|
| Automated tests (`npm test`) | **53 / 53 pass**, 3 runs in a row |
| Browser walkthrough: all pages, Admin / Store Keeper / Gate Operator, offline, prints, exports, phone | **33 / 33 pass**, no browser console errors |
| Engineering checks (security, roles, input, concurrency) | **19 / 19 pass** |
| Restart on the same data | data identical; numbering continues (no gap, no reuse); clean shutdown |
| Cloud set-up (Dockerfile steps: production install, non-root user, health check) | starts, creates first Admin, health check OK |
| Offline app files (service worker list) | all 12 files served |
| Syntax / unused code | all files valid; no unused code in the app |

## What the engineering checks cover
- All 47 API routes refuse anonymous users; print pages send them to sign-in.
- Store Keeper is refused every Admin-only action; Gate Operator is refused all 38 store and admin routes and print pages.
- Writes without the app's own header are blocked (cross-site protection); session cookie is HttpOnly + SameSite=Lax.
- Security headers: strict Content-Security-Policy, no framing, no content sniffing, no `X-Powered-By`.
- 5 wrong passwords lock the account; the correct password is refused while locked.
- `.env`, the database and source files cannot be downloaded; path tricks (`..%2f`) don't work.
- Spreadsheet formulas typed into names are neutralised in CSV exports; HTML typed into fields is shown as text on slips.
- Malformed requests get a plain 400 message, never a stack trace.
- 30 GRNs saved at the same instant get 30 different numbers with no gaps.
- 25 issues of 2 racing for 40 in stock: exactly 20 succeed, stock ends at 0, never negative; the ledger has exactly one row per movement.

## Found and fixed during this check
1. A save larger than 12 MB returned a generic server error (500). It now returns a clear message (413): "Too much data in one save (limit 12 MB)…". Covered by a new test.
2. Tidy-up: an unused setting (`APP_TIMEZONE`), an unused import in a test, and an out-of-date package description.

## Not verifiable here
- Real Google Sheets and Google Drive: covered by tests against a simulated Google service, including a full rebuild of an empty database from the sheet. Needs one real run with your service account.
- Building the actual Docker image (this workspace cannot download the Node base image); the same steps were run directly instead.
- `start-windows.bat` on your Windows PC.

## On your PC
- `.env` was made from an older template: `SETUP_TOKEN` is no longer used (ignored); `GOOGLE_DRIVE_FOLDER_ID` is missing (optional).
- Delete `data\store.db` before real use, so numbering and item codes start at 0001.
- Two old files can be deleted: `public\manifest.webmanifest`, `public\icons\icon-512.png` (unused).
