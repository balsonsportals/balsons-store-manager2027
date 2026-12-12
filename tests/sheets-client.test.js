import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { makeSheetsClient } from '../src/sheets.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const sa = { client_email: 'store-sync@balsons-test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };

function fakeGoogle() {
  const calls = [];
  let tokens = 0;
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method, auth: opts.headers && opts.headers.Authorization, body: opts.body });
    if (url === 'https://oauth2.googleapis.com/token') {
      const assertion = new URLSearchParams(String(opts.body)).get('assertion');
      const [h, c, sig] = assertion.split('.');
      const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${c}`), publicKey, Buffer.from(sig, 'base64url'));
      const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
      if (!ok || claims.iss !== sa.client_email || claims.scope !== 'https://www.googleapis.com/auth/spreadsheets' || claims.aud !== url) return new Response('{"error":"invalid_grant"}', { status: 400 });
      tokens++;
      return new Response(JSON.stringify({ access_token: `tok-${tokens}`, expires_in: 3600 }), { status: 200 });
    }
    if (url.includes(':append')) return new Response('{"updates":{}}', { status: 200 });
    if (url.includes('/values/')) return new Response('{"values":[["seq"],[1]]}', { status: 200 });
    if (url.includes('fields=')) return new Response('{"properties":{"title":"BALSONS Store"},"sheets":[{"properties":{"sheetId":0,"title":"Journal"}}]}', { status: 200 });
    if (url.endsWith(':batchUpdate')) return new Response('{}', { status: 200 });
    return new Response('{"error":"unknown"}', { status: 404 });
  };
  return { calls, fetchImpl, tokens: () => tokens };
}

test('service-account JWT is RS256-signed with the right claims; token is reused', async () => {
  const g = fakeGoogle();
  const c = makeSheetsClient({ serviceAccount: sa, sheetId: 'SHEET123', fetchImpl: g.fetchImpl });
  const t = await c.tabs();
  assert.equal(t.title, 'BALSONS Store');
  await c.get('Journal!A2:F5001');
  assert.equal(g.tokens(), 1, 'one token for several calls');
  assert.ok(g.calls.slice(1).every((x) => x.auth === 'Bearer tok-1'));
});

test('append uses RAW + INSERT_ROWS and encodes the A1 range', async () => {
  const g = fakeGoogle();
  const c = makeSheetsClient({ serviceAccount: sa, sheetId: 'SHEET123', fetchImpl: g.fetchImpl });
  await c.append('Journal!A:F', [[1, 'e1', 'ts', 'items', 'id1', '{}']]);
  const call = g.calls.find((x) => x.url.includes(':append'));
  assert.equal(call.url, 'https://sheets.googleapis.com/v4/spreadsheets/SHEET123/values/Journal!A%3AF:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS');
  assert.deepEqual(JSON.parse(call.body), { values: [[1, 'e1', 'ts', 'items', 'id1', '{}']] });
});

test('Google errors: 429/5xx are retryable, 403 is not', async () => {
  for (const [status, retry] of [[429, true], [503, true], [403, false]]) {
    const c = makeSheetsClient({ serviceAccount: sa, sheetId: 'S', fetchImpl: async (url) => (url.includes('oauth2') ? new Response('{"access_token":"t","expires_in":3600}') : new Response('{"error":{"message":"x"}}', { status })) });
    await assert.rejects(c.get('Journal!A1'), (e) => e.retryable === retry && e.status === status);
  }
});
