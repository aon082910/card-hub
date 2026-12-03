// Spawns the real server on a temp data folder and checks the security rules end to end.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isPrivateIp } = require('../src/lib/safeFetch');

const PORT = 18080 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
let proc, dataDir;

async function req(method, url, { body, cookie, headers = {} } = {}) {
  const r = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text, cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cardhub-'));
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, SESSION_SECRET: 'change-this-to-a-random-string' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE + '/api/auth/me'); return; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  throw new Error('server did not start');
});
test.after(() => { proc.kill(); });

test('placeholder SESSION_SECRET is replaced by a generated private one', () => {
  const s = fs.readFileSync(path.join(dataDir, 'session-secret'), 'utf8');
  assert.ok(s.length >= 32 && s !== 'change-this-to-a-random-string');
});

test('private and loopback addresses are recognised', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.144', '169.254.169.254', '172.16.0.1', '::1', 'fd00::1', '::ffff:127.0.0.1', '0.0.0.0']) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '93.184.216.34']) assert.equal(isPrivateIp(ip), false, ip);
});

let adminCookie, memberCookie;

test('seeded admin must change the password before using the API', async () => {
  const l = await req('POST', '/api/auth/login', { body: { username: 'admin', password: 'admin' } });
  assert.equal(l.status, 200);
  assert.equal(l.json.must_change_password, true);
  adminCookie = l.cookie;
  assert.equal((await req('GET', '/api/cards', { cookie: adminCookie })).status, 403);
  assert.equal((await req('POST', '/api/auth/change-password', { cookie: adminCookie, body: { currentPassword: 'admin', newPassword: 'admin' } })).status, 400);
  assert.equal((await req('POST', '/api/auth/change-password', { cookie: adminCookie, body: { currentPassword: 'admin', newPassword: 'short' } })).status, 400);
  assert.equal((await req('POST', '/api/auth/change-password', { cookie: adminCookie, body: { currentPassword: 'admin', newPassword: 'a-long-new-pass' } })).status, 204);
  assert.equal((await req('GET', '/api/cards', { cookie: adminCookie })).status, 200);
});

test('registration needs 8+ characters and gives a normal member', async () => {
  assert.equal((await req('POST', '/api/auth/register', { body: { username: 'bob', password: '1234' } })).status, 400);
  const r = await req('POST', '/api/auth/register', { body: { username: 'bob', password: 'bobs-password' } });
  assert.equal(r.status, 201);
  memberCookie = r.cookie;
});

test('a member cannot read or change admin settings, audit log, webhook or digest', async () => {
  const g = await req('GET', '/api/settings', { cookie: memberCookie });
  assert.equal(g.status, 200);
  assert.equal('notify_webhook_url' in g.json, false);
  assert.equal('ebay_client_secret' in g.json, false);
  for (const [m, u] of [['PUT', '/api/settings'], ['GET', '/api/settings/audit-log'], ['POST', '/api/settings/test-webhook'], ['POST', '/api/settings/send-digest-now']]) {
    assert.equal((await req(m, u, { cookie: memberCookie, body: m === 'PUT' ? { notify_webhook_url: 'http://x' } : undefined })).status, 403, u);
  }
  assert.equal((await req('GET', '/api/oauth/ebay/connect', { cookie: memberCookie })).status, 403);
  assert.equal((await req('GET', '/api/oauth/ebay/connect')).status, 401);
});

test('an admin still can', async () => {
  assert.equal((await req('PUT', '/api/settings', { cookie: adminCookie, body: { site_title: 'Test' } })).status, 204);
  assert.equal((await req('GET', '/api/settings/audit-log', { cookie: adminCookie })).status, 200);
  assert.equal((await req('GET', '/api/settings', { cookie: adminCookie })).json.notify_webhook_url !== undefined, true);
});

test('import-image refuses internal addresses', async () => {
  const c = await req('POST', '/api/cards', { cookie: memberCookie, body: { player_or_character: 'x', category: 'sports' } });
  const id = c.json && c.json.id;
  assert.ok(id, 'card created: ' + c.text);
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:' + PORT + '/api/auth/me', 'file:///etc/passwd']) {
    const r = await req('POST', `/api/cards/${id}/import-image`, { cookie: memberCookie, body: { url } });
    assert.equal(r.status, 502, url);
    assert.match(r.json.error, /public|allowed|invalid|resolved/, url);
  }
});

test('non-image uploads are refused', async () => {
  const c = await req('POST', '/api/cards', { cookie: memberCookie, body: { player_or_character: 'y', category: 'sports' } });
  const form = new FormData();
  form.append('image', new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), 'x.html');
  const r = await fetch(`${BASE}/api/cards/${c.json.id}/images`, { method: 'POST', headers: { cookie: memberCookie }, body: form });
  assert.ok(r.status >= 400 && r.status < 500, String(r.status));
});

test('cross-origin writes are refused', async () => {
  const r = await req('PUT', '/api/settings', { cookie: adminCookie, body: { site_title: 'Evil' }, headers: { origin: 'http://evil.example' } });
  assert.equal(r.status, 403);
});

test('same-origin writes pass, also behind a proxy that rewrites Host', async () => {
  const host = `127.0.0.1:${PORT}`;
  assert.equal((await req('PUT', '/api/settings', { cookie: adminCookie, body: { site_title: 'A' }, headers: { origin: `http://${host}` } })).status, 204);
  const proxied = { origin: 'https://cards.example.com', 'x-forwarded-host': 'cards.example.com' };
  assert.equal((await req('PUT', '/api/settings', { cookie: adminCookie, body: { site_title: 'B' }, headers: proxied })).status, 204);
});

test('login is rate limited', async () => {
  let last;
  for (let i = 0; i < 12; i++) last = await req('POST', '/api/auth/login', { body: { username: 'ghost', password: 'nope-nope' } });
  assert.equal(last.status, 429);
});
