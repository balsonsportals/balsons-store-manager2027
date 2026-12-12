// Runtime configuration from environment variables (see .env.example).
import fs from 'node:fs';
import path from 'node:path';

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

export function loadConfig(root = process.cwd(), env = process.env) {
  loadDotEnv(path.join(root, '.env'));
  let serviceAccount = null;
  const raw = env.GOOGLE_SERVICE_ACCOUNT_JSON || '';
  const file = env.GOOGLE_SERVICE_ACCOUNT_FILE || '';
  try {
    if (raw) serviceAccount = JSON.parse(raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    else if (file && fs.existsSync(path.resolve(root, file))) serviceAccount = JSON.parse(fs.readFileSync(path.resolve(root, file), 'utf8'));
  } catch (e) {
    console.error('[config] GOOGLE_SERVICE_ACCOUNT_JSON / _FILE could not be read:', e.message);
  }
  const onCloudRun = !!env.K_SERVICE; // set by Google Cloud Run
  return {
    port: Number(env.PORT || 3000),
    dataDir: path.resolve(root, env.DATA_DIR || 'data'),
    sheetId: (env.GOOGLE_SHEET_ID || '').trim(),
    serviceAccount,
    sheetsEnabled: !!((env.GOOGLE_SHEET_ID || '').trim() && (serviceAccount || onCloudRun)),
    onCloudRun,
    // Cloud Run gives CPU only while answering a request, so each save waits until it is in the Sheet / Drive.
    waitForGoogle: onCloudRun,
    mirrorTabs: (env.SHEETS_MIRROR_TABS || 'on') !== 'off',
    driveFolderId: (env.GOOGLE_DRIVE_FOLDER_ID || '').trim(),
    adminUsername: env.ADMIN_USERNAME || '',
    adminPassword: env.ADMIN_PASSWORD || '',
    trustProxy: env.TRUST_PROXY === '1' || !!env.RENDER || !!env.FLY_APP_NAME || onCloudRun,
    sessionHours: Number(env.SESSION_HOURS || 12),
  };
}
