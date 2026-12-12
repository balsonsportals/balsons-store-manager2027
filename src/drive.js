// Gate evidence (photos / documents) -> Google Drive.
//
// Files are first saved on the server (data/evidence/<sha256>.<ext>) inside the
// same flow as the gate entry, so an entry never waits for, or fails because of,
// Google. A background uploader then copies each file into the Drive folder and
// records the Drive link.
//
// Service accounts created after 15 April 2025 cannot own files in "My Drive",
// so the folder must be inside a Shared Drive (supportsAllDrives=true).
// https://developers.google.com/workspace/drive/api/guides/about-shareddrives
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { makeGoogleCaller } from './sheets.js';
import { nowIso } from './db.js';

export const EVIDENCE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' };
export const MAX_EVIDENCE_BYTES = 3 * 1024 * 1024;
const RETRY_MS = 60000;

export function evidencePath(dataDir, sha256, mime) {
  return path.join(dataDir, 'evidence', `${sha256}.${EVIDENCE_TYPES[mime]}`);
}

// Save base64 file content on the server. Same content -> same file name, so a
// repeated submission does not create a second copy.
export function storeEvidenceFile(dataDir, { mime, dataBase64 }) {
  const buf = Buffer.from(String(dataBase64 || ''), 'base64');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const file = evidencePath(dataDir, sha256, mime);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
  return { sha256, size: buf.length };
}

export function makeDriveClient({ serviceAccount, folderId, fetchImpl = globalThis.fetch }) {
  const call = makeGoogleCaller({ serviceAccount, scope: 'https://www.googleapis.com/auth/drive', fetchImpl, timeoutMs: 60000 });
  return {
    folderId,
    async upload({ name, mime, buffer }) {
      const boundary = `bsm${crypto.randomBytes(8).toString('hex')}`;
      const meta = JSON.stringify({ name, parents: [folderId] });
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`),
        buffer,
        Buffer.from(`\r\n--${boundary}--`),
      ]);
      return call('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink',
        { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
    },
  };
}

// Background uploader: uploads every PENDING evidence row, retrying failures.
export function makeEvidenceUploader({ store, dataDir, drive, log = console }) {
  let running = null;
  let timer = null;

  async function run() {
    const rows = store.all("SELECT e.*, g.entry_no FROM evidence e JOIN gate_entries g ON g.id = e.entry_id WHERE e.upload_status = 'PENDING' ORDER BY e.created_at");
    let failed = false;
    for (const ev of rows) {
      const file = evidencePath(dataDir, ev.sha256, ev.mime);
      if (!fs.existsSync(file)) {
        // e.g. a cloud restart wiped the server copy before it reached Drive
        store.tx(() => store.put('evidence', { id: ev.id, upload_status: 'FILE_MISSING', last_error: 'Server copy not found' }));
        continue;
      }
      try {
        const r = await drive.upload({ name: `${ev.entry_no.replace(/\//g, '-')}_${ev.file_name}`, mime: ev.mime, buffer: fs.readFileSync(file) });
        store.tx(() => store.put('evidence', { id: ev.id, drive_file_id: r.id, drive_link: r.webViewLink || '', upload_status: 'UPLOADED', last_error: '' }));
      } catch (e) {
        failed = true;
        store.tx(() => store.put('evidence', { id: ev.id, last_error: `${nowIso().slice(0, 16)} ${e.message}`.slice(0, 300) }));
        log.warn && log.warn(`[drive] ${e.message}`);
        if (!e.retryable) break;
      }
    }
    if (failed) schedule(RETRY_MS);
  }

  function schedule(ms) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; kick(); }, ms);
    if (timer.unref) timer.unref();
  }

  function kick() {
    if (!drive) return Promise.resolve();
    if (!running) running = run().finally(() => { running = null; });
    return running;
  }

  return { kick, stop: () => timer && clearTimeout(timer) };
}
