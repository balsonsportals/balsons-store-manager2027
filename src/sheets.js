// Minimal Google Sheets API v4 client using a service account (JWT bearer flow,
// RS256 signed with node:crypto) — no Google SDK dependency.
// Docs: https://developers.google.com/workspace/sheets/api/reference/rest
import crypto from 'node:crypto';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://sheets.googleapis.com/v4/spreadsheets';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

// On Google Cloud Run the server signs in as its own service identity (no key file):
// https://cloud.google.com/run/docs/securing/service-identity
export const METADATA = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default';

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

// Authenticated JSON calls to Google APIs with a service-account token for `scope`.
// Shared by the Sheets client (below) and the Drive client (drive.js).
export function makeGoogleCaller({ serviceAccount, scope, fetchImpl = globalThis.fetch, timeoutMs = 20000 }) {
  let token = null;
  let tokenExp = 0;

  async function accessToken() {
    if (token && Date.now() < tokenExp - 60000) return token;
    if (serviceAccount.metadata) {
      const res = await call(`${METADATA}/token?scopes=${encodeURIComponent(scope)}`, { method: 'GET', headers: { 'Metadata-Flavor': 'Google' } }, false);
      token = res.access_token;
      tokenExp = Date.now() + (res.expires_in || 3600) * 1000;
      return token;
    }
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ iss: serviceAccount.client_email, scope, aud: TOKEN_URL, iat: now, exp: now + 3600 }));
    const signature = b64url(crypto.createSign('RSA-SHA256').update(`${header}.${claims}`).sign(serviceAccount.private_key));
    const res = await call(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${signature}` }) }, false);
    token = res.access_token;
    tokenExp = Date.now() + (res.expires_in || 3600) * 1000;
    return token;
  }

  async function call(url, opts, auth = true) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers = { ...(opts.headers || {}) };
      if (auth) headers.Authorization = `Bearer ${await accessToken()}`;
      const res = await fetchImpl(url, { ...opts, headers, signal: ctrl.signal });
      const body = await res.text();
      if (!res.ok) {
        const err = new Error(`Google API ${res.status}: ${body.slice(0, 300)}`);
        err.status = res.status;
        err.retryable = res.status === 429 || res.status >= 500;
        throw err;
      }
      return body ? JSON.parse(body) : {};
    } catch (e) {
      if (e.name === 'AbortError') { const err = new Error('Google API timeout'); err.retryable = true; throw err; }
      if (e.retryable === undefined) e.retryable = true; // network errors
      throw e;
    } finally { clearTimeout(t); }
  }
  return call;
}

export function makeSheetsClient({ serviceAccount, sheetId, fetchImpl = globalThis.fetch, timeoutMs = 20000 }) {
  const call = makeGoogleCaller({ serviceAccount, scope: SCOPE, fetchImpl, timeoutMs });

  const q = (range) => encodeURIComponent(range);

  return {
    sheetId,
    serviceEmail: serviceAccount.client_email,
    async tabs() {
      const r = await call(`${API}/${sheetId}?fields=properties.title,sheets.properties(sheetId,title)`, { method: 'GET' });
      return { title: r.properties && r.properties.title, tabs: (r.sheets || []).map((s) => s.properties.title) };
    },
    async addTabs(titles) {
      if (!titles.length) return;
      await call(`${API}/${sheetId}:batchUpdate`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requests: titles.map((title) => ({ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } })) }) });
    },
    async get(range) {
      const r = await call(`${API}/${sheetId}/values/${q(range)}?valueRenderOption=UNFORMATTED_VALUE`, { method: 'GET' });
      return r.values || [];
    },
    // RAW: values are stored exactly as sent (no date/number parsing). INSERT_ROWS: new rows are inserted.
    async append(range, rows) {
      return call(`${API}/${sheetId}/values/${q(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: rows }) });
    },
    async update(range, rows) {
      return call(`${API}/${sheetId}/values/${q(range)}?valueInputOption=RAW`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: rows }) });
    },
    async clear(range) {
      return call(`${API}/${sheetId}/values/${q(range)}:clear`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    },
  };
}

// In-memory stand-in with the same interface, used by tests and by "offline demo" mode.
export function makeFakeSheets() {
  const tabs = new Map();
  const stats = { appends: 0, failNext: 0, failAfterAppend: 0 };
  const parse = (range) => { const [tab, cells = 'A1'] = range.split('!'); const m = cells.match(/^([A-Z]+)(\d*)/); return { tab: tab.replace(/'/g, ''), row: Number(m[2] || 1) }; };
  const maybeFail = () => { if (stats.failNext > 0) { stats.failNext--; const e = new Error('simulated network failure'); e.retryable = true; throw e; } };
  return {
    sheetId: 'FAKE', serviceEmail: 'fake@example.iam.gserviceaccount.com', stats, _tabs: tabs,
    async tabs() { maybeFail(); return { title: 'Fake', tabs: [...tabs.keys()] }; },
    async addTabs(titles) { maybeFail(); for (const t of titles) if (!tabs.has(t)) tabs.set(t, []); },
    async get(range) { maybeFail(); const { tab, row } = parse(range); const all = tabs.get(tab) || []; return all.slice(row - 1).map((r) => r.slice()); },
    async append(range, rows) {
      maybeFail();
      const { tab } = parse(range);
      if (!tabs.has(tab)) throw new Error(`no tab ${tab}`);
      tabs.get(tab).push(...rows.map((r) => r.map((v) => (v === null || v === undefined ? '' : v))));
      stats.appends++;
      if (stats.failAfterAppend > 0) { stats.failAfterAppend--; const e = new Error('response lost after append'); e.retryable = true; throw e; }
      return {};
    },
    async update(range, rows) {
      maybeFail();
      const { tab, row } = parse(range);
      if (!tabs.has(tab)) tabs.set(tab, []);
      const t = tabs.get(tab);
      rows.forEach((r, i) => { t[row - 1 + i] = r.map((v) => (v === null || v === undefined ? '' : v)); });
      return {};
    },
    async clear(range) { maybeFail(); const { tab } = parse(range); tabs.set(tab, []); return {}; },
  };
}
