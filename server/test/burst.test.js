// AoN Sign-In 2.2.0 in Card-Hub: a try is counted before the slow check (S-RATE-5), so requests that arrive
// together get 10 guesses, not one each. Also: a try that says nothing about the password or code is given back.
// Every test uses its own client address, so the address cap (S-RATE-4) never decides the result.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, claim, newPassword } = require('./helpers');
const { startFakeProvider } = require('./oidcFake');
const { totpCode } = require('../lib/aon-signin/index.js');

const BURST = 30;
const WRONG_CODE = 'AAAA-AAAA-AAAA-AAAA';

let fake;
let s;
let admin;

// A request from one client address, sent through the trusted proxy the server is set up with.
const from = (client) => (method, url, opts = {}) => s.req(method, url, { ...opts, headers: { origin: s.base, 'x-forwarded-for': client } });
const burst = (send) => Promise.all(Array.from({ length: BURST }, (_, i) => send(i)));
const count = (results, status) => results.filter((r) => r.status === status).length;

// At most `max` answers "wrong", at least one, and every other answer "too many tries".
function assertLimited(results, max = 10) {
  const wrong = count(results, 401);
  assert.ok(wrong > 0 && wrong <= max, `${wrong} of ${results.length} tries were checked, at most ${max} may be`);
  assert.equal(count(results, 429), results.length - wrong, results.map((r) => r.status).join(','));
}

async function member(req, name) {
  const pw = newPassword();
  const made = await s.req('POST', '/api/auth/users', { cookie: admin, body: { username: name, password: pw } });
  assert.equal(made.status, 201, made.text);
  const login = await req('POST', '/api/auth/login', { body: { username: name, password: pw } });
  assert.equal(login.status, 200, login.text);
  return { pw, cookie: login.cookie };
}

async function enrol(req, cookie) {
  const begin = await req('POST', '/api/auth/2fa/begin', { cookie });
  const on = await req('POST', '/api/auth/2fa/enable', { cookie, body: { code: totpCode(begin.json.secret, Math.floor(Date.now() / 1000)) } });
  assert.equal(on.status, 200, on.text);
  return on.json.backup_codes;
}

test.before(async () => {
  fake = await startFakeProvider();
  s = await startServer({
    portBase: 27000,
    env: {
      TRUSTED_PROXIES: '127.0.0.1', OIDC_ISSUER: fake.base, OIDC_CLIENT_ID: 'card-hub', OIDC_CLIENT_SECRET: 'test-only-secret',
      OIDC_REDIRECT_URL: 'http://cardhub.test/api/auth/oidc/callback',
    },
  });
  // First login. The account waits for its setup code, so these two checks run before it is claimed.
  const req = from('192.168.50.1');
  const tries = await burst(() => req('POST', '/api/auth/setup', { body: { username: 'aon0829', code: WRONG_CODE, password: 'x', repeat: 'x' } }));
  assertLimited(tries);
  const code = s.codes[s.codes.length - 1];
  const other = from('192.168.50.2');
  for (let i = 0; i < 12; i++) {
    const r = await other('POST', '/api/auth/setup', { body: { username: 'aon0829', code, password: 'short', repeat: 'short' } });
    assert.equal(r.status, 400, `a refused new password is not a wrong try (try ${i + 1}): ${r.text}`);
  }
  admin = await claim(s, 'aon0829', newPassword());
});
test.after(() => { if (s) s.stop(); if (fake) fake.close(); });

test('30 wrong passwords at once: at most 10 are checked (S-RATE-5)', async () => {
  const req = from('203.0.113.1');
  const { pw } = await member(req, 'burst-login');
  assertLimited(await burst((i) => req('POST', '/api/auth/login', { body: { username: 'burst-login', password: `wrong-password-${i}` } })));
  assert.equal((await req('POST', '/api/auth/login', { body: { username: 'burst-login', password: pw } })).status, 429);
});

test('30 wrong current passwords at once on the password change: at most 10 are checked (S-RATE-5)', async () => {
  const req = from('203.0.113.2');
  const { cookie } = await member(req, 'burst-change');
  assertLimited(await burst((i) => req('POST', '/api/auth/change-password', { cookie, body: { currentPassword: `wrong-password-${i}`, newPassword: newPassword() } })));
});

test('12 right password changes in a row do not use up the tries (S-RATE-5)', async () => {
  const req = from('203.0.113.3');
  let { pw, cookie } = await member(req, 'many-changes');
  for (let i = 0; i < 12; i++) {
    const next = newPassword();
    const r = await req('POST', '/api/auth/change-password', { cookie, body: { currentPassword: pw, newPassword: next } });
    assert.equal(r.status, 204, `change ${i + 1}: ${r.text}`);
    pw = next;
  }
});

test('second step: 30 wrong tries at once to turn it off, and 30 wrong codes at once (S-RATE-5)', async () => {
  const req = from('203.0.113.4');
  const { pw, cookie } = await member(req, 'burst-code');
  await enrol(req, cookie);
  assertLimited(await burst(() => req('POST', '/api/auth/2fa/disable', { cookie, body: { password: 'wrong-password-1', code: '000000' } })));

  const again = from('203.0.113.5');
  const steps = [];
  for (let i = 0; i < 4; i++) steps.push((await again('POST', '/api/auth/login', { body: { username: 'burst-code', password: pw } })).cookies.cardhub_2fa);
  assertLimited(await burst((i) => again('POST', '/api/auth/login/code', { cookie: steps[i % 4], body: { code: 'not-a-code' } })), 6);
});

test('single sign-on: 30 refused callbacks at once, at most 10 are checked; starts that work are not counted (S-RATE-5)', async () => {
  const req = from('203.0.113.6');
  const ready = [];
  for (let i = 0; i < BURST; i++) {
    const start = await req('GET', '/api/auth/oidc/start', { raw: true });
    assert.ok(start.location.startsWith(`${fake.base}/authorize?`), `start ${i + 1}: ${start.location}`);
    ready.push({ ...fake.issue(start.location, { sub: `nobody-${i}`, name: `nobody-${i}` }), cookie: start.cookies.cardhub_oidc });
  }
  const results = await burst((i) => req('GET', `/api/auth/oidc/callback?code=${ready[i].code}&state=${ready[i].state}`, { cookie: ready[i].cookie, raw: true }));
  const said = results.map((r) => decodeURIComponent(r.location));
  const refused = said.filter((l) => l.includes('There is no Card-Hub account')).length;
  assert.ok(refused > 0 && refused <= 10, `${refused} callbacks were checked, at most 10 may be`);
  assert.equal(said.filter((l) => l.includes('Too many failed sign-ins')).length, BURST - refused);
});
