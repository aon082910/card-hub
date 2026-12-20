// AoN Sign-In 2.0.1 in Card-Hub: the second step with an authenticator app (S-2FA-*), single sign-on with a
// fake OpenID Connect provider (S-OIDC-*), the admin's hand bind and OIDC_PROVIDER_2FA, Referrer-Policy and
// a write posted like a plain-HTTP LAN browser (S-CSRF-6). Spawns real servers on temp data folders.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const Database = require('better-sqlite3');
const { startServer, claim, newPassword } = require('./helpers');
const { startFakeProvider } = require('./oidcFake');
const { totpCode } = require('../lib/aon-signin/index.js');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
// Three codes per secret with rising steps (the app accepts one step before and after the current one, and
// never a step it has seen, S-2FA-1). Each secret's steps count from the time it was set up, so a test that
// crosses a 30-second boundary still has three usable codes.
const bases = new Map();
const codeAt = (secret, k) => {
  if (!bases.has(secret)) bases.set(secret, Math.floor(Date.now() / 1000));
  return totpCode(secret, bases.get(secret) + 30 * k);
};

let fake;
let s;
const adminPw = newPassword();
let admin; // session cookie of the claimed admin aon0829

test.before(async () => {
  fake = await startFakeProvider();
  s = await startServer({
    portBase: 21800,
    env: { OIDC_ISSUER: fake.base, OIDC_CLIENT_ID: 'card-hub', OIDC_CLIENT_SECRET: 'test-only-secret', OIDC_REDIRECT_URL: 'http://cardhub.test/api/auth/oidc/callback' },
  });
  admin = await claim(s, 'aon0829', adminPw);
});
test.after(() => { s.stop(); fake.close(); });

const row = (username) => {
  const db = new Database(path.join(s.dataDir, 'cardhub.db'), { readonly: true });
  try { return db.prepare('SELECT * FROM users WHERE username = ?').get(username); } finally { db.close(); }
};

// Makes a member with a password (admin-made: must change it, which the sign-in routes do not block).
async function member(name) {
  const pw = newPassword();
  const r = await s.req('POST', '/api/auth/users', { cookie: admin, body: { username: name, password: pw, role: 'member' } });
  assert.equal(r.status, 201, r.text);
  const login = await s.req('POST', '/api/auth/login', { body: { username: name, password: pw } });
  assert.equal(login.status, 200);
  return { pw, cookie: login.cookie };
}

// Turns the second step on for a signed-in account; returns { secret, backup }. Uses step -1.
async function enrol(cookie) {
  const begin = await s.req('POST', '/api/auth/2fa/begin', { cookie });
  assert.equal(begin.status, 200, begin.text);
  assert.match(begin.json.uri, /^otpauth:\/\/totp\/Card-Hub:/);
  assert.match(begin.json.qr || '', /<svg/);
  const wrong = await s.req('POST', '/api/auth/2fa/enable', { cookie, body: { code: '000000' } });
  assert.equal(wrong.status, 400);
  const on = await s.req('POST', '/api/auth/2fa/enable', { cookie, body: { code: codeAt(begin.json.secret, -1) } });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.json.backup_codes.length, 10);
  return { secret: begin.json.secret, backup: on.json.backup_codes };
}

const passwordStep = (username, password) => s.req('POST', '/api/auth/login', { body: { username, password } });
const codeStep = (stepCookie, code) => s.req('POST', '/api/auth/login/code', { cookie: stepCookie, body: { code } });

test('second step: setup, sign-in with a code, no replay, backup codes (S-2FA-1, 2, 4, 5)', async () => {
  const bob = await member('bob');
  const { secret, backup } = await enrol(bob.cookie);
  const stored = row('bob');
  assert.ok(stored.totp_secret && !stored.totp_secret.includes(secret), 'the secret is stored sealed, never as text');
  assert.equal(stored.totp_pending, null);

  const p1 = await passwordStep('bob', bob.pw);
  assert.equal(p1.status, 200);
  assert.deepEqual(p1.json, { second_step: true }, 'a right password makes no session yet');
  assert.ok(p1.cookies.cardhub_2fa && !p1.cookies.cardhub_session);
  const c1 = await codeStep(p1.cookies.cardhub_2fa, codeAt(secret, 0));
  assert.equal(c1.status, 200, c1.text);
  assert.ok(c1.cookies.cardhub_session);
  const me = await s.req('GET', '/api/auth/me', { cookie: c1.cookie });
  assert.equal(me.json.totp, true);
  assert.equal(me.json.backup_codes_left, 10);
  assert.equal(me.json.session_kind, 'password');

  const p2 = await passwordStep('bob', bob.pw);
  const replay = await codeStep(p2.cookies.cardhub_2fa, codeAt(secret, 0));
  assert.equal(replay.status, 401, 'a code from a used step is refused');
  const viaBackup = await codeStep(p2.cookies.cardhub_2fa, backup[3].toLowerCase().replace(/-/g, ' '));
  assert.equal(viaBackup.status, 200, 'a backup code works once, typed loosely');
  assert.equal((await s.req('GET', '/api/auth/me', { cookie: viaBackup.cookie })).json.backup_codes_left, 9);
  const p3 = await passwordStep('bob', bob.pw);
  assert.equal((await codeStep(p3.cookies.cardhub_2fa, backup[3])).status, 401, 'a used backup code is gone');
});

test('second step: 8 pending steps racing with one code give exactly one session (S-2FA-1)', async () => {
  const racer = await member('racer');
  const { secret } = await enrol(racer.cookie);
  const pending = [];
  for (let i = 0; i < 8; i++) pending.push((await passwordStep('racer', racer.pw)).cookies.cardhub_2fa);
  const code = codeAt(secret, 0);
  const results = await Promise.all(pending.map((c) => codeStep(c, code)));
  assert.equal(results.filter((r) => r.status === 200).length, 1, results.map((r) => r.status).join(','));
});

test('second step: 5 wrong codes end the step; the password step counts in the limiter (S-2FA-5)', async () => {
  const carol = await member('carol');
  await enrol(carol.cookie);
  const p = await passwordStep('carol', carol.pw);
  const statuses = [];
  let last;
  for (let i = 0; i < 5; i++) {
    last = await codeStep(p.cookies.cardhub_2fa, '123456');
    statuses.push(last.status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 401]);
  assert.equal(last.json.step_ended, true);
  assert.equal((await codeStep(p.cookies.cardhub_2fa, '123456')).json.step_ended, true);

  // 1 password step + 5 wrong codes = 6 tries; 4 more right passwords make 10, then the key is blocked,
  // although every password was right: only a right code clears the counter.
  for (let i = 0; i < 4; i++) assert.equal((await passwordStep('carol', carol.pw)).status, 200);
  assert.equal((await passwordStep('carol', carol.pw)).status, 429);
});

test('second step: turning it off needs the password and a code; an admin can turn it off for another (S-2FA-3)', async () => {
  const dave = await member('dave');
  const { secret, backup } = await enrol(dave.cookie);
  assert.equal((await s.req('POST', '/api/auth/2fa/disable', { cookie: dave.cookie, body: { password: 'wrong-password-123', code: codeAt(secret, 0) } })).status, 401);
  assert.equal((await s.req('POST', '/api/auth/2fa/disable', { cookie: dave.cookie, body: { password: dave.pw, code: '000000' } })).status, 401);
  const fresh = await s.req('POST', '/api/auth/2fa/backup-codes', { cookie: dave.cookie, body: { password: dave.pw, code: backup[0] } });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.json.backup_codes.length, 10);
  assert.equal((await s.req('POST', '/api/auth/2fa/disable', { cookie: dave.cookie, body: { password: dave.pw, code: backup[1] } })).status, 401, 'the old set is replaced');
  assert.equal((await s.req('POST', '/api/auth/2fa/disable', { cookie: dave.cookie, body: { password: dave.pw, code: codeAt(secret, 0) } })).status, 204);
  assert.equal(row('dave').totp_secret, null);

  const { cookie: eveCookie, pw: evePw } = await member('eve');
  await enrol(eveCookie);
  const eve = row('eve');
  assert.equal((await s.req('POST', `/api/auth/users/${eve.id}/second-step-off`, { cookie: eveCookie })).status, 403, 'members cannot');
  assert.equal((await s.req('POST', `/api/auth/users/${eve.id}/second-step-off`, { cookie: admin })).status, 204);
  assert.deepEqual((await passwordStep('eve', evePw)).json.second_step, undefined);
  assert.match(s.log, /second step turned off for "eve" by admin "aon0829"/);
});

// ---- Single sign-on ---------------------------------------------------------------------------------------

async function ssoSignIn(who, cookie = '') {
  const start = await s.req('GET', '/api/auth/oidc/start', { cookie, raw: true });
  assert.equal(start.status, 302, start.text);
  assert.ok(start.location.startsWith(`${fake.base}/authorize?`));
  const q = new URL(start.location).searchParams;
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.equal(q.get('redirect_uri'), 'http://cardhub.test/api/auth/oidc/callback');
  const { code, state } = fake.issue(start.location, who);
  const jar = [cookie, start.cookies.cardhub_oidc].filter(Boolean).join('; ');
  return s.req('GET', `/api/auth/oidc/callback?code=${code}&state=${state}`, { cookie: jar, raw: true });
}

test('single sign-on: status, the client secret, an unknown person is refused (S-OIDC-4, S-OIDC-8)', async () => {
  assert.equal((await s.req('GET', '/api/auth/status')).json.sso_enabled, true);
  const r = await ssoSignIn({ sub: 'sub-nobody', name: 'nobody' });
  assert.equal(r.status, 302);
  assert.match(r.location, /^\/login\?sso_error=/);
  assert.ok(!r.cookies.cardhub_session);
  assert.equal(fake.tokenForms.at(-1).client_secret, 'test-only-secret');
  assert.ok(fake.tokenForms.at(-1).code_verifier);
  assert.doesNotMatch(s.log, /test-only-secret/);
});

test('single sign-on: an account an admin linked by name binds at its first sign-in (S-OIDC-7)', async () => {
  const made = await s.req('POST', '/api/auth/users', { cookie: admin, body: { username: 'alice', sso: true, sso_name: 'alice.p' } });
  assert.equal(made.status, 201, made.text);
  assert.equal((await s.req('POST', '/api/auth/users', { cookie: admin, body: { username: 'boss2', sso: true, role: 'admin' } })).status, 400);
  assert.equal((await passwordStep('alice', '!sso')).status, 401, 'no password works for a single sign-on account');
  assert.equal((await s.req('GET', '/api/auth/status')).json.setup_pending, false, 'the setup code cannot claim it');

  const r = await ssoSignIn({ sub: 'sub-alice', name: 'alice.p' });
  assert.equal(r.status, 302);
  assert.equal(r.location, '/');
  const me = await s.req('GET', '/api/auth/me', { cookie: r.cookie });
  assert.equal(me.json.username, 'alice');
  assert.equal(me.json.source, 'sso');
  assert.equal(me.json.session_kind, 'sso');
  assert.equal(row('alice').oidc_key, `${fake.base}|sub-alice`);

  const again = await ssoSignIn({ sub: 'sub-alice', name: 'renamed' });
  assert.equal(again.location, '/', 'the key, not the name, finds the account');
  const other = await ssoSignIn({ sub: 'sub-mallory', name: 'alice.p' });
  assert.match(other.location, /sso_error/, 'another person with the same name is refused');
  assert.equal((await s.req('POST', '/api/auth/2fa/begin', { cookie: r.cookie })).status, 400, 'SSO accounts have no second step here');
});

test('single sign-on: making accounts is an admin setting; never a taken name, never the admin (S-OIDC-8)', async () => {
  assert.match((await ssoSignIn({ sub: 'sub-frank', name: 'frank' })).location, /sso_error/);
  assert.equal((await s.req('PUT', '/api/settings', { cookie: admin, body: { sso_create_accounts: true } })).status, 204);
  const made = await ssoSignIn({ sub: 'sub-frank', name: 'frank' });
  assert.equal(made.location, '/');
  const f = row('frank');
  assert.equal(f.role, 'member');
  assert.equal(f.source, 'sso');
  assert.equal(f.password_hash, '!sso');
  assert.match((await ssoSignIn({ sub: 'sub-imposter', name: 'aon0829' })).location, /sso_error/, "the admin's name is refused");
  assert.match((await ssoSignIn({ sub: 'sub-bob2', name: 'bob' })).location, /sso_error/, 'a password account is never taken over');
  assert.equal((await s.req('PUT', '/api/settings', { cookie: admin, body: { sso_create_accounts: false } })).status, 204);
});

test('single sign-on: a callback without the binding cookie or with a used state fails (S-OIDC-2, S-OIDC-3)', async () => {
  const start = await s.req('GET', '/api/auth/oidc/start', { raw: true });
  const { code, state } = fake.issue(start.location, { sub: 'sub-alice', name: 'alice.p' });
  const noBinding = await s.req('GET', `/api/auth/oidc/callback?code=${code}&state=${state}`, { raw: true });
  assert.match(noBinding.location, /sso_error=That%20sign-in%20was%20started%20in%20another%20browser/);
  const used = await s.req('GET', `/api/auth/oidc/callback?code=${code}&state=${state}`, { cookie: start.cookies.cardhub_oidc, raw: true });
  assert.match(used.location, /sso_error=That%20sign-in%20took%20too%20long/);
  assert.match(s.log, /single sign-on failed .*reason=binding/);
});

test('hand bind of the admin: password + current code, its own session only; then SSO asks for the second step (S-OIDC-8)', async () => {
  const { secret, backup } = await enrol(admin);
  const link = (code, cookie = admin) => s.req('POST', '/api/auth/oidc/link', { cookie, body: { password: adminPw, code } });
  assert.equal((await link(backup[0])).status, 401, 'a backup code is not enough');
  assert.match((await ssoSignIn({ sub: 'sub-joseph', name: 'aon0829' })).location, /sso_error/, 'no SSO as the admin before the bind');

  const first = await link(codeAt(secret, 0));
  assert.equal(first.status, 200, first.text);
  const { code: c1, state: st1 } = fake.issue(first.json.url, { sub: 'sub-joseph', name: 'aon0829' });
  const elsewhere = await s.req('GET', `/api/auth/oidc/callback?code=${c1}&state=${st1}`, { cookie: first.cookies.cardhub_oidc, raw: true });
  assert.match(elsewhere.location, /^\/settings\?sso_link=Single%20sign-on%20was%20not%20linked/, 'a callback in another session never binds');
  assert.equal(row('aon0829').oidc_key, null);

  const second = await link(codeAt(secret, 1));
  assert.equal(second.status, 200, second.text);
  const { code: c2, state: st2 } = fake.issue(second.json.url, { sub: 'sub-joseph', name: 'aon0829' });
  const bound = await s.req('GET', `/api/auth/oidc/callback?code=${c2}&state=${st2}`, { cookie: `${admin}; ${second.cookies.cardhub_oidc}`, raw: true });
  assert.equal(bound.location, `/settings?sso_link=${encodeURIComponent('Single sign-on is linked to this account.')}`);
  assert.ok(!bound.cookies.cardhub_session, 'the link round-trip makes no session');
  assert.equal(row('aon0829').oidc_key, `${fake.base}|sub-joseph`);
  assert.match(s.log, /single sign-on bound by hand user="aon0829"/);

  const viaSso = await ssoSignIn({ sub: 'sub-joseph', name: 'aon0829' });
  assert.equal(viaSso.location, '/login?second_step=1', 'OIDC_PROVIDER_2FA is off: Card-Hub asks for its own second step');
  assert.ok(viaSso.cookies.cardhub_2fa && !viaSso.cookies.cardhub_session);
  const done = await codeStep(viaSso.cookies.cardhub_2fa, backup[5]);
  assert.equal(done.status, 200, done.text);
  const me = await s.req('GET', '/api/auth/me', { cookie: done.cookie });
  assert.equal(me.json.session_kind, 'sso');
  assert.equal(me.json.sso_bound, true);
  assert.equal((await link(backup[6], done.cookie)).status, 403, 'an SSO session cannot change the bind');
  assert.equal((await s.req('POST', '/api/auth/oidc/unlink', { cookie: done.cookie, body: { password: adminPw, code: '000000' } })).status, 403);
  assert.equal((await s.req('POST', '/api/auth/oidc/unlink', { cookie: admin, body: { password: adminPw, code: backup[7] } })).status, 401, 'unlink needs a current code');
  assert.equal((await s.req('POST', '/api/auth/2fa/disable', { cookie: admin, body: { password: adminPw, code: backup[7] } })).status, 409, 'unlink before turning the second step off');
});

test('reset-password removes the second step and the single sign-on link; SSO accounts are refused (S-SETUP-7)', async () => {
  const out = spawnSync(process.execPath, [CLI, 'reset-password', 'aon0829'], { env: { ...process.env, DATA_DIR: s.dataDir }, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const a = row('aon0829');
  assert.equal(a.password_hash, '');
  assert.equal(a.totp_secret, null);
  assert.equal(a.backup_codes, null);
  assert.equal(a.oidc_key, null);
  const sso = spawnSync(process.execPath, [CLI, 'reset-password', 'alice'], { env: { ...process.env, DATA_DIR: s.dataDir }, encoding: 'utf8' });
  assert.equal(sso.status, 1);
  assert.match(sso.stderr, /single sign-on/);
  assert.equal(row('alice').password_hash, '!sso');
});

test('Referrer-Policy is same-origin and a write posted like a plain-HTTP LAN browser passes (S-CSRF-6)', async () => {
  const page = await fetch(`${s.base}/login`);
  assert.equal(page.headers.get('referrer-policy'), 'same-origin');
  const api = await s.req('GET', '/api/auth/status');
  assert.equal(api.headers.get('referrer-policy'), 'same-origin');
  // A browser on http://<LAN host>:<port> sends a real Origin and no Sec-Fetch-Site.
  const lan = await s.req('POST', '/api/auth/logout', { raw: true, headers: { origin: `http://${s.host}` } });
  assert.equal(lan.status, 204);
  const nul = await s.req('POST', '/api/auth/logout', { raw: true, headers: { origin: 'null' } });
  assert.equal(nul.status, 403, 'Origin: null without Sec-Fetch-Site is refused, so no page may send no-referrer');
});

// ---- OIDC_PROVIDER_2FA and single sign-on off -------------------------------------------------------------

test('OIDC_PROVIDER_2FA on: a hand-bound admin signs in by SSO without Card-Hub\'s second step', async () => {
  const p = await startServer({
    portBase: 22400,
    env: { OIDC_ISSUER: fake.base, OIDC_CLIENT_ID: 'card-hub', OIDC_REDIRECT_URL: 'http://cardhub.test/cb', OIDC_PROVIDER_2FA: 'on' },
  });
  try {
    const pw = newPassword();
    const cookie = await claim(p, 'aon0829', pw);
    const begin = await p.req('POST', '/api/auth/2fa/begin', { cookie });
    await p.req('POST', '/api/auth/2fa/enable', { cookie, body: { code: codeAt(begin.json.secret, -1) } });
    const link = await p.req('POST', '/api/auth/oidc/link', { cookie, body: { password: pw, code: codeAt(begin.json.secret, 0) } });
    assert.equal(link.status, 200, link.text);
    const l = fake.issue(link.json.url, { sub: 'sub-p', name: 'aon0829' });
    await p.req('GET', `/api/auth/oidc/callback?code=${l.code}&state=${l.state}`, { cookie: `${cookie}; ${link.cookies.cardhub_oidc}`, raw: true });
    const start = await p.req('GET', '/api/auth/oidc/start', { raw: true });
    const c = fake.issue(start.location, { sub: 'sub-p', name: 'aon0829' });
    const r = await p.req('GET', `/api/auth/oidc/callback?code=${c.code}&state=${c.state}`, { cookie: start.cookies.cardhub_oidc, raw: true });
    assert.equal(r.location, '/');
    assert.ok(r.cookies.cardhub_session);
  } finally {
    p.stop();
  }
});

test('single sign-on off: no button, routes answer 404', async () => {
  const p = await startServer({ portBase: 23000 });
  try {
    assert.equal((await p.req('GET', '/api/auth/status')).json.sso_enabled, false);
    assert.equal((await p.req('GET', '/api/auth/oidc/start', { raw: true })).status, 404);
    assert.equal((await p.req('GET', '/api/auth/oidc/callback?state=x&code=y', { raw: true })).status, 404);
    assert.match(p.log, /single sign-on is off/);
  } finally {
    p.stop();
  }
});
