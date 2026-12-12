// BALSONS Store Manager 2027 — entry point.
// Local:  npm start  -> http://localhost:3000
// Cloud:  see docs/DEPLOY-CLOUD-RUN.md (Google Cloud Run, deployed from GitHub).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/config.js';
import { openDb } from './src/db.js';
import { makeSheetsClient } from './src/sheets.js';
import { makeSync } from './src/sync.js';
import { createApp } from './src/app.js';
import { createUser } from './src/auth.js';
import { makeDriveClient, makeEvidenceUploader } from './src/drive.js';
import fs from 'node:fs';
import { METADATA } from './src/sheets.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const config = loadConfig(root);
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const store = openDb(path.join(config.dataDir, 'store.db'));

// Cloud Run without a key file: use the server's own Google identity.
if (!config.serviceAccount && config.onCloudRun && (config.sheetsEnabled || config.driveFolderId)) {
  const email = await fetch(`${METADATA}/email`, { headers: { 'Metadata-Flavor': 'Google' } }).then((r) => r.text()).catch(() => '');
  config.serviceAccount = { client_email: email.trim(), metadata: true };
}

let broadcast = () => {};
const client = config.sheetsEnabled ? makeSheetsClient({ serviceAccount: config.serviceAccount, sheetId: config.sheetId }) : null;
const sync = makeSync({ store, client, mirrorTabs: config.mirrorTabs, log: console, onStatus: (s) => broadcast('sync', s) });
const drive = config.serviceAccount && config.driveFolderId ? makeDriveClient({ serviceAccount: config.serviceAccount, folderId: config.driveFolderId }) : null;
const evidence = drive ? makeEvidenceUploader({ store, dataDir: config.dataDir, drive }) : null;
const app = createApp({ config, store, sync, publicDir: path.join(root, 'public'), version: pkg.version, evidence });
broadcast = app.locals.broadcast;

console.log(`BALSONS Store Manager ${pkg.version}`);
console.log(`Database: ${path.join(config.dataDir, 'store.db')}`);
console.log(drive ? `Gate evidence: Google Drive folder ${config.driveFolderId}` : `Gate evidence: kept on this server only (${path.join(config.dataDir, 'evidence')}); set GOOGLE_DRIVE_FOLDER_ID to copy it to Google Drive`);
console.log(config.sheetsEnabled ? `Google Sheets sync: ON (sheet ${config.sheetId}, account ${config.serviceAccount.client_email})` : 'Google Sheets sync: OFF (set GOOGLE_SHEET_ID and GOOGLE_SERVICE_ACCOUNT_JSON to enable)');

// 1) Restore from Google Sheets first (fresh cloud container = empty database),
// 2) then seed the first Admin from environment variables if there are still no users.
await sync.start();
if (!store.get('SELECT 1 AS x FROM users LIMIT 1') && config.adminUsername && config.adminPassword) {
  if (!config.sheetsEnabled || sync.status().ready) {
    createUser(store, { id: 'SYSTEM', username: 'system' }, { username: config.adminUsername, name: 'Administrator', role: 'ADMIN', password: config.adminPassword, mustChange: true });
    console.log(`Created first Admin "${config.adminUsername}" from ADMIN_USERNAME / ADMIN_PASSWORD (must change password at first sign-in).`);
  }
}

if (evidence) evidence.kick(); // uploads left pending before a restart

const server = app.listen(config.port, () => console.log(`Open http://localhost:${config.port}`));

// Cloud hosts send SIGTERM before stopping: push anything still pending to Sheets first.
async function shutdown(sig) {
  console.log(`${sig}: flushing pending changes to Google Sheets…`);
  server.close();
  try { await Promise.race([Promise.all([sync.flush(8000), evidence ? evidence.kick() : null]), new Promise((r) => setTimeout(r, 8500))]); } catch (e) { console.error(e.message); }
  sync.stop();
  store.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
