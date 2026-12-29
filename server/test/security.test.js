// Spawns the real server on a temp data folder and checks the security rules end to end.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { isPrivateIp } = require('../src/lib/safeFetch');
const { startServer, newPassword } = require('./helpers');

let s;
test.before(async () => { s = await startServer({ portBase: 18080 }); });
test.after(() => { s.stop(); });

test('private and loopback addresses are recognised', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.144', '169.254.169.254', '172.16.0.1', '::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:c0a8:101', '0.0.0.0']) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '93.184.216.34']) assert.equal(isPrivateIp(ip), false, ip);
});

let adminCookie, memberCookie;
const adminPw = newPassword();

test('a new install has no admin/admin account, only aon0829 waiting for its setup code', async () => {
  const code = await s.waitForCode();
  assert.equal((await s.req('POST', '/api/auth/login', { body: { username: 'admin', password: 'admin' } })).status, 401);
  const st = await s.req('GET', '/api/auth/status');
  assert.equal(st.status, 200);
  assert.equal(st.json.setup_pending, true);
  assert.equal(st.json.first_run, true);
  assert.equal(st.json.registration_enabled, false);
  assert.equal(JSON.stringify(st.json).includes(code), false, 'the code is never in an HTTP answer');
  assert.match(s.log, /created the first account "aon0829"/);
  // An account with no password cannot sign in, whatever is sent.
  assert.equal((await s.req('POST', '/api/auth/login', { body: { username: 'aon0829', password: '' } })).status, 400);
  assert.equal((await s.req('POST', '/api/auth/login', { body: { username: 'aon0829', password: 'anything-at-all' } })).status, 401);
});

test('first login: a too-short password keeps the setup code valid', async () => {
  const code = await s.waitForCode();
  const short = await s.req('POST', '/api/auth/setup', { body: { username: 'aon0829', code, password: 'short', repeat: 'short' } });
  assert.equal(short.status, 400);
  const mismatch = await s.req('POST', '/api/auth/setup', { body: { username: 'aon0829', code, password: adminPw, repeat: adminPw + 'x' } });
  assert.equal(mismatch.status, 400);
  const wrongUser = await s.req('POST', '/api/auth/setup', { body: { username: 'nobody', code, password: adminPw, repeat: adminPw } });
  assert.equal(wrongUser.status, 401);
  // Same code, lower case and without dashes (S-SETUP-4), now with a good password.
  const ok = await s.req('POST', '/api/auth/setup', { body: { username: 'aon0829', code: code.replaceAll('-', '').toLowerCase(), password: adminPw, repeat: adminPw } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.role, 'admin');
  assert.match(ok.setCookie, /HttpOnly/);
  assert.match(ok.setCookie, /SameSite=Lax/);
  adminCookie = ok.cookie;
  // Used up: the same code does not work again, and nothing is waiting any more.
  assert.equal((await s.req('POST', '/api/auth/setup', { body: { username: 'aon0829', code, password: adminPw, repeat: adminPw } })).status, 404);
  assert.equal((await s.req('GET', '/api/auth/status')).json.setup_pending, false);
  assert.equal((await s.req('GET', '/api/cards', { cookie: adminCookie })).status, 200);
  const l = await s.req('POST', '/api/auth/login', { body: { username: 'aon0829', password: adminPw } });
  assert.equal(l.status, 200);
  assert.equal(l.json.must_change_password, false);
});

test('registration is off by default; an admin can turn it on', async () => {
  const pw = newPassword();
  assert.equal((await s.req('POST', '/api/auth/register', { body: { username: 'bob', password: pw } })).status, 403);
  assert.equal((await s.req('GET', '/api/settings', { cookie: adminCookie })).json.registration_enabled, null);
  assert.equal((await s.req('PUT', '/api/settings', { cookie: adminCookie, body: { registration_enabled: true } })).status, 204);
  assert.equal((await s.req('GET', '/api/auth/status')).json.registration_enabled, true);
  assert.equal((await s.req('POST', '/api/auth/register', { body: { username: 'bob', password: 'eleven-char' } })).status, 400);
  const r = await s.req('POST', '/api/auth/register', { body: { username: 'bob', password: pw } });
  assert.equal(r.status, 201);
  assert.equal(r.json.role, 'member');
  memberCookie = r.cookie;
});

test('a member cannot read or change admin settings, audit log, webhook or digest', async () => {
  const g = await s.req('GET', '/api/settings', { cookie: memberCookie });
  assert.equal(g.status, 200);
  assert.equal('notify_webhook_url' in g.json, false);
  assert.equal('ebay_client_secret' in g.json, false);
  for (const [m, u] of [['PUT', '/api/settings'], ['GET', '/api/settings/audit-log'], ['POST', '/api/settings/test-webhook'], ['POST', '/api/settings/send-digest-now']]) {
    assert.equal((await s.req(m, u, { cookie: memberCookie, body: m === 'PUT' ? { notify_webhook_url: 'http://x' } : undefined })).status, 403, u);
  }
  assert.equal((await s.req('GET', '/api/oauth/ebay/connect', { cookie: memberCookie })).status, 403);
  assert.equal((await s.req('GET', '/api/oauth/ebay/connect')).status, 401);
});

test('an admin still can', async () => {
  assert.equal((await s.req('PUT', '/api/settings', { cookie: adminCookie, body: { site_title: 'Test' } })).status, 204);
  assert.equal((await s.req('GET', '/api/settings/audit-log', { cookie: adminCookie })).status, 200);
  assert.equal((await s.req('GET', '/api/settings', { cookie: adminCookie })).json.notify_webhook_url !== undefined, true);
});

test('an admin-made account needs 12+ characters and a change at first sign-in', async () => {
  assert.equal((await s.req('POST', '/api/auth/users', { cookie: adminCookie, body: { username: 'carol', password: 'too-short' } })).status, 400);
  const temp = newPassword();
  assert.equal((await s.req('POST', '/api/auth/users', { cookie: adminCookie, body: { username: 'carol', password: temp } })).status, 201);
  const l = await s.req('POST', '/api/auth/login', { body: { username: 'carol', password: temp } });
  assert.equal(l.json.must_change_password, true);
  assert.equal((await s.req('GET', '/api/cards', { cookie: l.cookie })).status, 403);
  assert.equal((await s.req('POST', '/api/auth/change-password', { cookie: l.cookie, body: { currentPassword: temp, newPassword: 'short' } })).status, 400);
  assert.equal((await s.req('POST', '/api/auth/change-password', { cookie: l.cookie, body: { currentPassword: temp, newPassword: newPassword() } })).status, 204);
  assert.equal((await s.req('GET', '/api/cards', { cookie: l.cookie })).status, 200);
});

test('a password change ends the other sessions of that user (S-SESS-4)', async () => {
  const pw = newPassword();
  assert.equal((await s.req('POST', '/api/auth/users', { cookie: adminCookie, body: { username: 'dave', password: pw } })).status, 201);
  const a = await s.req('POST', '/api/auth/login', { body: { username: 'dave', password: pw } });
  const b = await s.req('POST', '/api/auth/login', { body: { username: 'dave', password: pw } });
  assert.equal((await s.req('POST', '/api/auth/change-password', { cookie: a.cookie, body: { currentPassword: pw, newPassword: newPassword() } })).status, 204);
  assert.equal((await s.req('GET', '/api/auth/me', { cookie: a.cookie })).status, 200);
  assert.equal((await s.req('GET', '/api/auth/me', { cookie: b.cookie })).status, 401);
});

test('import-image refuses internal addresses', async () => {
  const c = await s.req('POST', '/api/cards', { cookie: memberCookie, body: { player_or_character: 'x', category: 'sports' } });
  const id = c.json && c.json.id;
  assert.ok(id, 'card created: ' + c.text);
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:' + s.port + '/api/auth/me', 'file:///etc/passwd']) {
    const r = await s.req('POST', `/api/cards/${id}/import-image`, { cookie: memberCookie, body: { url } });
    assert.equal(r.status, 502, url);
    assert.match(r.json.error, /public|allowed|invalid|resolved/, url);
  }
});

test('trade match refuses internal addresses and never asks them', async () => {
  let asked = 0;
  const lan = http.createServer((req, res) => { asked++; res.end('{"cards":[]}'); });
  await new Promise((r) => lan.listen(0, '127.0.0.1', r));
  try {
    for (const host of ['127.0.0.1', 'localhost', '[::ffff:127.0.0.1]']) {
      const r = await s.req('POST', '/api/trade-match', { cookie: memberCookie, body: { url: `http://${host}:${lan.address().port}/share/abc` } });
      assert.equal(r.status, 502, host);
      assert.match(r.json.error, /not a public internet address/, host);
    }
    assert.equal(asked, 0);
  } finally {
    lan.close();
  }
});

test('10 wrong current passwords block the password change, also with the right one', async () => {
  const pw = newPassword();
  assert.equal((await s.req('POST', '/api/auth/users', { cookie: adminCookie, body: { username: 'frank', password: pw } })).status, 201);
  const { cookie } = await s.req('POST', '/api/auth/login', { body: { username: 'frank', password: pw } });
  const change = (currentPassword) => s.req('POST', '/api/auth/change-password', { cookie, body: { currentPassword, newPassword: newPassword() } });
  for (let i = 0; i < 10; i++) assert.equal((await change('wrong-' + i)).status, 401);
  assert.equal((await change(pw)).status, 429);
});

test('non-image uploads are refused', async () => {
  const c = await s.req('POST', '/api/cards', { cookie: memberCookie, body: { player_or_character: 'y', category: 'sports' } });
  const form = new FormData();
  form.append('image', new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), 'x.html');
  // X-AoN-Request, as the web app sends it, so this reaches the image check and not the write check.
  const r = await fetch(`${s.base}/api/cards/${c.json.id}/images`, { method: 'POST', headers: { cookie: memberCookie, 'x-aon-request': '1' }, body: form });
  const text = await r.text();
  assert.ok(r.status >= 400 && r.status < 500, String(r.status));
  assert.doesNotMatch(text, /cross-origin/);
});

test('cross-site writes are refused (S-CSRF-1, 2, 4)', async () => {
  const body = { site_title: 'Evil' };
  const cases = [
    { origin: 'http://evil.example' },
    { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site', origin: 'https://other.aonserver.com' },
    { origin: 'null' },
    { origin: 'null', 'sec-fetch-site': 'cross-site' },
  ];
  for (const headers of cases) {
    const r = await s.req('PUT', '/api/settings', { cookie: adminCookie, body, headers });
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  // A plain HTML form post from another site: no Origin, no Sec-Fetch-Site (old browser), form encoded.
  const form = await s.req('POST', '/api/auth/logout', { cookie: adminCookie, raw: true, body: 'x=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.status, 403);
  // X-Forwarded-Host only counts from a trusted proxy (S-CSRF-5); TRUSTED_PROXIES is empty here.
  const proxied = { origin: 'https://cards.example.com', 'x-forwarded-host': 'cards.example.com' };
  assert.equal((await s.req('PUT', '/api/settings', { cookie: adminCookie, body, headers: proxied })).status, 403);
  assert.notEqual((await s.req('GET', '/api/settings', { cookie: adminCookie })).json.site_title, 'Evil');
});

test('same-origin writes pass: JSON, HTML form, fetch metadata, no-referrer pages', async () => {
  const body = { site_title: 'A' };
  const ok = [
    { origin: `http://${s.host}` },
    { origin: `http://${s.host}`, 'sec-fetch-site': 'same-origin' },
    { 'sec-fetch-site': 'same-origin' },
    { origin: 'null', 'sec-fetch-site': 'same-origin' }, // S-CSRF-6
    {},
  ];
  for (const headers of ok) {
    assert.equal((await s.req('PUT', '/api/settings', { cookie: adminCookie, body, headers })).status, 204, JSON.stringify(headers));
  }
  // A same-origin HTML form (urlencoded, matching Origin) passes the write check.
  const l = await s.req('POST', '/api/auth/login', { body: { username: 'aon0829', password: adminPw } });
  const form = await s.req('POST', '/api/auth/logout', {
    cookie: l.cookie, raw: true, body: 'x=1',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: `http://${s.host}`, 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(form.status, 204);
  assert.equal((await s.req('GET', '/api/auth/me', { cookie: l.cookie })).status, 401);
});

test('sign-in is rate limited per client and username (S-RATE-1, 2)', async () => {
  let last;
  for (let i = 0; i < 11; i++) last = await s.req('POST', '/api/auth/login', { body: { username: 'ghost', password: 'nope-nope-nope' } });
  assert.equal(last.status, 429);
  // Blocked even with the right password, for that username only.
  for (let i = 0; i < 10; i++) await s.req('POST', '/api/auth/login', { body: { username: 'aon0829', password: 'wrong-password-x' } });
  assert.equal((await s.req('POST', '/api/auth/login', { body: { username: 'aon0829', password: adminPw } })).status, 429);
  const pw = newPassword();
  assert.equal((await s.req('POST', '/api/auth/register', { body: { username: 'erin', password: pw } })).status, 201);
  assert.equal((await s.req('POST', '/api/auth/login', { body: { username: 'erin', password: pw } })).status, 200);
  assert.match(s.log, /sign-in failed user="ghost" client=127\.0\.0\.1 reason=unknown user/);
  assert.doesNotMatch(s.log, new RegExp(adminPw));
});
