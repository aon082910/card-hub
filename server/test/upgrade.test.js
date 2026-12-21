// AoN Sign-In 2.1.0 in Card-Hub: what the release before it stored still works after the update. The second
// step's sealed secret, the backup codes and the single sign-on link of an account are written here the way
// Card-Hub 3.1.0 wrote them (its own sealing code, copied below, and a key file made earlier), then a server
// that runs the 2.1.0 module starts on that data folder. Also the address cap of the limiter (S-RATE-4) seen
// through a trusted proxy. Spawns real servers on temp data folders. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { startServer, claim, newPassword } = require('./helpers');
const { startFakeProvider } = require('./oidcFake');
const { totpCode, newTOTPSecret } = require('../lib/aon-signin/index.js');

// ---- Card-Hub 3.1.0's sealing, copied from its secondStep.js ------------------------------------------------
const legacyAad = (userId) => Buffer.from(`user:${userId}`, 'utf8');
function legacySeal(key, userId, secret) {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(legacyAad(userId));
  const body = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
  return Buffer.concat([nonce, body, c.getAuthTag()]).toString('base64');
}
// 3.1.0 stored backup codes as SHA-256 (hex) of the code in upper case without dashes, as a JSON list.
const legacyBackupHash = (code) => crypto.createHash('sha256').update(code.replace(/-/g, '').toUpperCase()).digest('hex');

const stopped = (s) => new Promise((resolve) => {
  if (s.proc.exitCode !== null) return resolve();
  s.proc.once('exit', resolve);
  s.proc.kill();
});

const origin = (s) => ({ origin: s.base });

test('data written by Card-Hub 3.1.0 (sealed secret, backup codes, SSO links, key file) works under 2.1.0', async () => {
  const fake = await startFakeProvider();
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cardhub-upgrade-'));
  const key = crypto.randomBytes(32);
  const keyFile = path.join(dir, 'totp.key');
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  const env = { OIDC_ISSUER: fake.base, OIDC_CLIENT_ID: 'card-hub', OIDC_REDIRECT_URL: 'http://cardhub.test/api/auth/oidc/callback' };
  const adminPw = newPassword();
  let s = await startServer({ portBase: 23000, dataDir: dir, env });
  try {
    await claim(s, 'aon0829', adminPw);
    await stopped(s);

    // The state 3.1.0 leaves: the admin has the second step on and an SSO key bound by hand, and a member
    // that an admin made for single sign-on is bound.
    const secret = newTOTPSecret();
    const backup = ['ABCD-EFGH-JKMN-PQRS', 'TVWX-YZ23-4567-8901', 'ZZZZ-2222-3333-4444'];
    const db = new Database(path.join(dir, 'cardhub.db'));
    const admin = db.prepare('SELECT id FROM users WHERE username = ?').get('aon0829');
    db.prepare('UPDATE users SET totp_secret = ?, totp_last_step = 0, backup_codes = ?, oidc_key = ? WHERE id = ?')
      .run(legacySeal(key, admin.id, secret), JSON.stringify(backup.map(legacyBackupHash)), `${fake.base}|sub-joseph`, admin.id);
    db.prepare(`INSERT INTO users (username, password_hash, role, must_change_password, source, oidc_key, oidc_name)
                VALUES ('alice', '!sso', 'member', 0, 'sso', ?, 'alice.p')`).run(`${fake.base}|sub-alice`);
    db.close();

    s = await startServer({ portBase: 23000, dataDir: dir, env });
    assert.deepEqual(fs.readFileSync(keyFile), key, 'the key file is the one 3.1.0 made, untouched');
    assert.doesNotMatch(s.log, /made the key file/);

    // Password, then the authenticator code of the sealed secret.
    const step = async () => {
      const p = await s.req('POST', '/api/auth/login', { body: { username: 'aon0829', password: adminPw }, headers: origin(s) });
      assert.equal(p.status, 200, p.text);
      assert.deepEqual(p.json, { second_step: true });
      return p.cookies.cardhub_2fa;
    };
    const now = Math.floor(Date.now() / 1000);
    const viaCode = await s.req('POST', '/api/auth/login/code', { cookie: await step(), body: { code: totpCode(secret, now) }, headers: origin(s) });
    assert.equal(viaCode.status, 200, viaCode.text);
    const me = await s.req('GET', '/api/auth/me', { cookie: viaCode.cookie });
    assert.equal(me.json.totp, true);
    assert.equal(me.json.backup_codes_left, 3);
    assert.equal(me.json.sso_bound, true);
    const replay = await s.req('POST', '/api/auth/login/code', { cookie: await step(), body: { code: totpCode(secret, now) }, headers: origin(s) });
    assert.equal(replay.status, 401, 'the step 3.1.0 had seen is not accepted twice');

    // A backup code, typed loosely, works once.
    const viaBackup = await s.req('POST', '/api/auth/login/code', { cookie: await step(), body: { code: backup[1].toLowerCase().replace(/-/g, ' ') }, headers: origin(s) });
    assert.equal(viaBackup.status, 200, viaBackup.text);
    assert.equal((await s.req('GET', '/api/auth/me', { cookie: viaBackup.cookie })).json.backup_codes_left, 2);
    const used = await s.req('POST', '/api/auth/login/code', { cookie: await step(), body: { code: backup[1] }, headers: origin(s) });
    assert.equal(used.status, 401);

    // Single sign-on: the bound member signs in by the key; the hand-bound admin still gets the second step.
    const sso = async (who) => {
      const start = await s.req('GET', '/api/auth/oidc/start', { raw: true });
      assert.equal(start.status, 302, start.text);
      assert.ok(start.cookies.cardhub_oidc, 'the binding cookie keeps its name');
      const { code, state } = fake.issue(start.location, who);
      return s.req('GET', `/api/auth/oidc/callback?code=${code}&state=${state}`, { cookie: start.cookies.cardhub_oidc, raw: true });
    };
    const member = await sso({ sub: 'sub-alice', name: 'renamed' });
    assert.equal(member.location, '/');
    assert.equal((await s.req('GET', '/api/auth/me', { cookie: member.cookie })).json.username, 'alice');
    const adminSso = await sso({ sub: 'sub-joseph', name: 'aon0829' });
    assert.equal(adminSso.location, '/login?second_step=1');
    const done = await s.req('POST', '/api/auth/login/code', { cookie: adminSso.cookies.cardhub_2fa, body: { code: backup[2] }, headers: origin(s) });
    assert.equal(done.status, 200, done.text);
    assert.equal((await s.req('GET', '/api/auth/me', { cookie: done.cookie })).json.session_kind, 'sso');
  } finally {
    await stopped(s);
    fake.close();
  }
});

test('a key file that is lost: the sealed secret does not open, a backup code still signs in, no new key hides it (S-2FA-9)', async () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cardhub-lostkey-'));
  const key = crypto.randomBytes(32);
  fs.writeFileSync(path.join(dir, 'totp.key'), key, { mode: 0o600 });
  const adminPw = newPassword();
  let s = await startServer({ portBase: 23600, dataDir: dir });
  try {
    await claim(s, 'aon0829', adminPw);
    await stopped(s);
    const secret = newTOTPSecret();
    const db = new Database(path.join(dir, 'cardhub.db'));
    const admin = db.prepare('SELECT id FROM users WHERE username = ?').get('aon0829');
    db.prepare('UPDATE users SET totp_secret = ?, backup_codes = ? WHERE id = ?')
      .run(legacySeal(key, admin.id, secret), JSON.stringify([legacyBackupHash('ABCD-EFGH-JKMN-PQRS')]), admin.id);
    db.close();
    fs.rmSync(path.join(dir, 'totp.key'));
    s = await startServer({ portBase: 23600, dataDir: dir });
    assert.match(s.log, /made the key file/);
    assert.match(s.log, /old key file is missing/);
    const p = await s.req('POST', '/api/auth/login', { body: { username: 'aon0829', password: adminPw }, headers: origin(s) });
    assert.deepEqual(p.json, { second_step: true }, 'a secret that does not open is never "second step off"');
    const wrong = await s.req('POST', '/api/auth/login/code', { cookie: p.cookies.cardhub_2fa, body: { code: totpCode(secret, Math.floor(Date.now() / 1000)) }, headers: origin(s) });
    assert.equal(wrong.status, 401);
    const viaBackup = await s.req('POST', '/api/auth/login/code', { cookie: p.cookies.cardhub_2fa, body: { code: 'ABCD-EFGH-JKMN-PQRS' }, headers: origin(s) });
    assert.equal(viaBackup.status, 200, viaBackup.text);
  } finally {
    await stopped(s);
  }
});

test('address cap behind a trusted proxy: 50 failures from one client block it for every name, not another client (S-RATE-4)', async () => {
  const s = await startServer({ portBase: 24200, env: { TRUSTED_PROXIES: '127.0.0.1' } });
  try {
    await claim(s, 'aon0829', newPassword());
    const attempt = (name, client) => s.req('POST', '/api/auth/login', {
      body: { username: name, password: 'not-the-password-0' },
      headers: { origin: s.base, 'x-forwarded-for': client },
    });
    for (let i = 0; i < 50; i++) {
      const r = await attempt(`spray${i % 5}`, '203.0.113.7'); // five names, ten tries each: no per-name limit blocks first
      assert.equal(r.status, 401, `try ${i}: ${r.text}`);
    }
    const blocked = await attempt('never-tried-before', '203.0.113.7');
    assert.equal(blocked.status, 429, blocked.text);
    const other = await attempt('never-tried-before', '203.0.113.8');
    assert.equal(other.status, 401, 'another client address is not blocked');
  } finally {
    s.stop();
  }
});
