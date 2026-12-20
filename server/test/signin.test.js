// AoN Sign-In Spec 2.0.1 in Card-Hub (1.0.x rules): upgrading an existing install, trusted proxies and "local",
// and the reset-password command. Spawns real servers on temp data folders.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const { startServer, claim, newPassword } = require('./helpers');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ---- An install made by Card-Hub 2.2.0: bcrypt hashes, admin/admin, a plain-text API token ----------

let s;
const legacyPw = newPassword();
const legacyToken = crypto.randomBytes(24).toString('hex'); // the old token format
let dbPath;

test.before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cardhub-legacy-'));
  dbPath = path.join(dir, 'cardhub.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member', must_change_password INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE api_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE, label TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), last_used_at TEXT);
  `);
  const ins = db.prepare('INSERT INTO users (username, password_hash, role, must_change_password) VALUES (?, ?, ?, ?)');
  ins.run('admin', bcrypt.hashSync('admin', 10), 'admin', 1);
  const legacy = ins.run('legacy', bcrypt.hashSync(legacyPw, 10), 'member', 0);
  db.prepare('INSERT INTO api_tokens (user_id, token, label) VALUES (?, ?, ?)').run(legacy.lastInsertRowid, legacyToken, 'old');
  db.close();
  s = await startServer({ portBase: 20080, dataDir: dir });
});
test.after(() => { s.stop(); });

const hashOf = (username) => {
  const db = new Database(dbPath, { readonly: true });
  try { return db.prepare('SELECT password_hash FROM users WHERE username = ?').get(username).password_hash; } finally { db.close(); }
};

test('upgrade: an account still on admin/admin is cleared and needs a setup code', async () => {
  assert.match(s.log, /account "admin" still had the old default password "admin"\. It was cleared/);
  assert.equal(hashOf('admin'), '');
  assert.equal((await s.req('POST', '/api/auth/login', { body: { username: 'admin', password: 'admin' } })).status, 401);
  const st = (await s.req('GET', '/api/auth/status')).json;
  assert.equal(st.setup_pending, true);
  assert.equal(st.first_run, false, 'other accounts have passwords: the page stays on sign-in');
  assert.doesNotMatch(s.log, /created the first account/, 'existing users are kept, no new account');
  await s.waitForCode();
});

test('upgrade: an existing bcrypt user signs in and is re-hashed to argon2id (S-PASS-2, 3)', async () => {
  assert.match(hashOf('legacy'), /^\$2[ab]\$10\$/);
  assert.equal((await s.req('POST', '/api/auth/login', { body: { username: 'legacy', password: 'wrong-password-x' } })).status, 401);
  assert.match(hashOf('legacy'), /^\$2/, 'a failed sign-in changes nothing');
  const l = await s.req('POST', '/api/auth/login', { body: { username: 'legacy', password: legacyPw } });
  assert.equal(l.status, 200);
  assert.match(hashOf('legacy'), /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.equal((await s.req('POST', '/api/auth/login', { body: { username: 'legacy', password: legacyPw } })).status, 200);
});

test('upgrade: the old plain API token keeps working and is now stored hashed (S-TOK-1)', async () => {
  const db = new Database(dbPath, { readonly: true });
  const cols = db.prepare('PRAGMA table_info(api_tokens)').all().map((c) => c.name);
  const row = db.prepare('SELECT token_hash, hint FROM api_tokens').get();
  db.close();
  assert.equal(cols.includes('token'), false);
  assert.equal(row.token_hash, sha256(legacyToken));
  assert.equal(row.hint, legacyToken.slice(-4));
  assert.equal((await s.req('GET', '/api/v1/cards', { headers: { authorization: `Bearer ${legacyToken}` } })).status, 200);
  assert.equal((await s.req('GET', '/api/v1/cards', { headers: { authorization: `Bearer ${sha256(legacyToken)}` } })).status, 401, 'the stored hash is not a token');
});

test('a cloudflared request (loopback peer plus Cf-Connecting-IP) is not local (S-NET-4, S-SETUP-6)', async () => {
  const before = s.codes.length;
  const code = await s.waitForCode();
  const pw = newPassword();
  for (const headers of [{ 'cf-connecting-ip': '203.0.113.7' }, { 'x-forwarded-for': '192.168.1.20' }, { 'x-real-ip': '10.0.0.5' }]) {
    assert.equal((await s.req('GET', '/api/auth/status', { headers })).json.setup_local, false, JSON.stringify(headers));
    const r = await s.req('POST', '/api/auth/setup', { headers, body: { username: 'admin', code, password: pw, repeat: pw } });
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  assert.equal((await s.req('GET', '/api/auth/status')).json.setup_local, true);
  assert.equal(s.codes.length, before, 'refused tries did not use up the code');
  // From the local network the same code still works.
  assert.equal((await s.req('POST', '/api/auth/setup', { body: { username: 'admin', code, password: pw, repeat: pw } })).status, 200);
  assert.equal((await s.req('POST', '/api/auth/login', { body: { username: 'admin', password: pw } })).status, 200);
});

test('Secure cookie only from TLS or a trusted proxy (S-SESS-2)', async () => {
  const l = await s.req('POST', '/api/auth/login', { body: { username: 'legacy', password: legacyPw }, headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(l.status, 200);
  assert.doesNotMatch(l.setCookie, /Secure/, 'X-Forwarded-Proto from an untrusted peer is ignored');
});

test('setup codes: five wrong tries make a new code; tries are rate limited (S-SETUP-5, S-RATE-1)', async () => {
  // Clear a password with the CLI so a code is waiting again.
  const out = spawnSync(process.execPath, [CLI, 'reset-password', 'admin'], { env: { ...process.env, DATA_DIR: s.dataDir }, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const n = s.codes.length;
  await s.req('GET', '/api/health');
  const first = await s.waitForCode(n);
  for (let i = 0; i < 5; i++) {
    assert.equal((await s.req('POST', '/api/auth/setup', { body: { username: 'admin', code: 'AAAA-AAAA-AAAA-AAAA', password: 'x', repeat: 'x' } })).status, 401);
  }
  const second = await s.waitForCode(n + 1);
  assert.notEqual(second, first);
  for (let i = 0; i < 5; i++) await s.req('POST', '/api/auth/setup', { body: { username: 'admin', code: 'AAAA-AAAA-AAAA-AAAA', password: 'x', repeat: 'x' } });
  const pw = newPassword();
  const latest = await s.waitForCode(n + 2);
  assert.equal((await s.req('POST', '/api/auth/setup', { body: { username: 'admin', code: latest, password: pw, repeat: pw } })).status, 429);
});

test('reset-password clears the password, ends its sessions, and the server logs a new code (S-SETUP-7)', async () => {
  const l = await s.req('POST', '/api/auth/login', { body: { username: 'legacy', password: legacyPw } });
  assert.equal(l.status, 200);
  const n = s.codes.length;
  const out = spawnSync(process.execPath, [CLI, 'reset-password', 'legacy'], { env: { ...process.env, DATA_DIR: s.dataDir }, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /"legacy" is cleared/);
  assert.match(out.stdout, /server log shows a new setup code/);
  assert.doesNotMatch(out.stdout, /[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/, 'the command prints no code');
  assert.equal((await s.req('GET', '/api/auth/me', { cookie: l.cookie })).status, 401, 'sessions ended');
  assert.equal((await s.req('POST', '/api/auth/login', { body: { username: 'legacy', password: legacyPw } })).status, 401);
  // A code made before the reset (for "admin") may still be waiting; either way one is in the log now.
  await s.req('GET', '/api/health');
  const code = s.codes[s.codes.length - 1];
  assert.ok(s.codes.length >= n && code);
  const pw = newPassword();
  const c = await s.req('POST', '/api/auth/setup', { body: { username: 'legacy', code, password: pw, repeat: pw } });
  assert.equal(c.status, 200, c.text);
  assert.equal((await s.req('GET', '/api/auth/me', { cookie: c.cookie })).json.username, 'legacy');
  assert.equal(spawnSync(process.execPath, [CLI, 'reset-password', 'nobody'], { env: { ...process.env, DATA_DIR: s.dataDir } }).status, 1);
});

// ---- A new install behind a trusted reverse proxy -----------------------------------------------------

test('trusted proxy: client address, local, Secure cookie and X-Forwarded-Host (S-NET-*, S-CSRF-5)', async () => {
  const p = await startServer({ portBase: 20600, env: { TRUSTED_PROXIES: '127.0.0.1, not-an-ip', AUTH_USERNAME: 'joe' } });
  try {
    assert.match(p.log, /created the first account "joe"/);
    assert.match(p.log, /TRUSTED_PROXIES entries ignored \(not an IP or CIDR\): not-an-ip/);
    const internet = { 'x-forwarded-for': '203.0.113.9', 'cf-connecting-ip': '203.0.113.9' };
    const lan = { 'x-forwarded-for': '192.168.1.50' };
    assert.equal((await p.req('GET', '/api/auth/status', { headers: internet })).json.setup_local, false);
    assert.equal((await p.req('GET', '/api/auth/status', { headers: lan })).json.setup_local, true);
    const code = await p.waitForCode();
    const pw = newPassword();
    assert.equal((await p.req('POST', '/api/auth/setup', { headers: internet, body: { username: 'joe', code, password: pw, repeat: pw } })).status, 403);
    const c = await p.req('POST', '/api/auth/setup', { headers: { ...lan, 'x-forwarded-proto': 'https' }, body: { username: 'joe', code, password: pw, repeat: pw } });
    assert.equal(c.status, 200);
    assert.match(c.setCookie, /; Secure/);
    // The proxy keeps the public name in X-Forwarded-Host: a same-origin write passes.
    const proxied = { origin: 'https://cards.example.com', 'x-forwarded-host': 'cards.example.com', 'sec-fetch-site': 'same-origin' };
    assert.equal((await p.req('PUT', '/api/settings', { cookie: c.cookie, body: { site_title: 'P' }, headers: proxied })).status, 204);
    // The rate limit counts the forwarded client, not the proxy: another client is not blocked.
    for (let i = 0; i < 10; i++) await p.req('POST', '/api/auth/login', { headers: internet, body: { username: 'joe', password: 'wrong-password-x' } });
    assert.equal((await p.req('POST', '/api/auth/login', { headers: internet, body: { username: 'joe', password: pw } })).status, 429);
    assert.equal((await p.req('POST', '/api/auth/login', { headers: lan, body: { username: 'joe', password: pw } })).status, 200);
    assert.match(p.log, /sign-in failed user="joe" client=203\.0\.113\.9 reason=wrong password/);
  } finally {
    p.stop();
  }
});

test('claim helper: AUTH_USERNAME too short falls back to aon0829', async () => {
  const p = await startServer({ portBase: 21200, env: { AUTH_USERNAME: 'x' } });
  try {
    assert.match(p.log, /AUTH_USERNAME must be 3 to 64 characters; using aon0829/);
    const cookie = await claim(p, 'aon0829', newPassword());
    assert.equal((await p.req('GET', '/api/auth/me', { cookie })).json.username, 'aon0829');
  } finally {
    p.stop();
  }
});
