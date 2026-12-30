const express = require('express');
const { db, getSetting, logAudit } = require('../db');
const {
  signin, setup, limiter, limitKey, unclaimedCount, ensureSetupCode, clientOf,
  startSession, endSession, endOtherSessions, logSignin,
} = require('../signin');
const { requireAdmin } = require('../middleware/auth');
const second = require('../secondStep');
const sso = require('../sso');

const { checkPolicy, hashPassword, verify, verifyDummy, SetupBusyError, StepBusyError, StepEndedError, PendingFullError } = signin;
const ROLES = new Set(['admin', 'member']);
// Open sign-up: at most 5 new accounts per client address per hour.
const signups = new signin.Limiter({ max: 5, windowMs: 60 * 60 * 1000, maxPerClient: -1 });

// Express 4 does not catch a rejected promise: pass it to the error handler instead of crashing.
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

const router = express.Router();

// While an account waits for its setup code, every sign-in page request re-reads that state from the
// database and makes a code if none is waiting (S-SETUP-7).
router.use((req, res, next) => {
  ensureSetupCode();
  next();
});

// The server's message for a refused new password (S-PASS-4), or null when it is allowed.
function policyError(pw) {
  if (typeof pw !== 'string') return 'password required';
  const err = checkPolicy(pw);
  return err ? `password: ${err.message}` : null;
}

// What the sign-in page needs to know. Never includes the setup code (S-SETUP-3).
// first_run: no account has a password yet (a new install), so the page opens on the setup form.
// setup_pending alone (after a reset) only adds a link: other users still see the normal sign-in.
router.get('/status', (req, res) => {
  res.json({
    first_run: db.prepare("SELECT COUNT(*) AS n FROM users WHERE password_hash != ''").get().n === 0,
    setup_pending: unclaimedCount() > 0,
    setup_local: clientOf(req).local,
    registration_enabled: getSetting('registration_enabled', false) === true,
    sso_enabled: sso.enabled(), // S-OIDC: no button while single sign-on is not set up
  });
});

// Self-registration is off unless an admin turns it on (S-ACCT-4). Every account gets its own private
// collection (Card-Hub is multi-tenant).
router.post('/register', wrap(async (req, res) => {
  if (getSetting('registration_enabled', false) !== true) {
    return res.status(403).json({ error: 'Registration is currently disabled on this server.' });
  }
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || username.trim().length < 3) return res.status(400).json({ error: 'username must be at least 3 characters' });
  const bad = policyError(password);
  if (bad) return res.status(400).json({ error: bad });
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username.trim())) {
    return res.status(400).json({ error: 'That username is already taken.' });
  }
  // Counted before the hash, so requests sent at the same time cannot slip past the limit.
  const { client } = clientOf(req);
  if (signups.blocked(client)) {
    return res.status(429).json({ error: 'Too many new accounts from this address. Try again in an hour.' });
  }
  signups.fail(client);
  const hash = await hashPassword(password);
  let info;
  try {
    info = db.prepare('INSERT INTO users (username, password_hash, role, must_change_password) VALUES (?, ?, ?, 0)')
      .run(username.trim(), hash, 'member');
  } catch {
    return res.status(400).json({ error: 'That username is already taken.' });
  }
  const id = Number(info.lastInsertRowid);
  startSession(req, res, id);
  logAudit({ userId: id, username: username.trim(), action: 'create', entityType: 'user', entityId: id, details: 'self-registered' });
  res.status(201).json({ id, username: username.trim(), role: 'member', must_change_password: false });
}));

router.post('/login', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return res.status(400).json({ error: 'username and password required' });
  }
  const { client } = clientOf(req);
  const key = limitKey(client, username);
  if (limiter.blocked(key)) {
    logSignin('sign-in refused', username, client, 'rate-limited');
    return res.status(429).json({ error: 'Too many failed logins. Try again in 15 minutes.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  let result = { ok: false, needsRehash: false };
  // S-PASS-5: an unknown user, one with no password yet, or a single sign-on account (no password at all)
  // costs the same time as a real check.
  const hasPassword = user && user.password_hash && user.source !== 'sso';
  if (hasPassword) result = await verify(password, user.password_hash);
  else await verifyDummy(password);
  if (!result.ok) {
    limiter.fail(key);
    const why = !user ? 'unknown user' : user.source === 'sso' ? 'single sign-on account' : user.password_hash ? 'wrong password' : 'no password yet';
    logSignin('sign-in failed', username, client, why);
    return res.status(401).json({ error: 'invalid credentials' }); // S-RATE-3: same answer for every case
  }
  // S-PASS-3: move bcrypt (and weaker argon2id) hashes to the current argon2id settings.
  if (result.needsRehash) {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?')
      .run(await hashPassword(password), user.id, user.password_hash);
  }
  // S-2FA-5: with the second step on, a right password makes no session yet but a pending step (5 minutes,
  // token in an HttpOnly cookie). The right password counts as a try and the counter is cleared only after a
  // right code, so knowing the password does not give unlimited code guesses.
  if (second.isOn(user)) {
    limiter.fail(key);
    try {
      second.beginStep(req, res, user);
    } catch (err) {
      if (err instanceof PendingFullError) return res.status(503).json({ error: 'Too many sign-ins are waiting. Try again in a few minutes.' });
      throw err;
    }
    logSignin('sign-in password ok, waiting for the second step', user.username, client);
    return res.json({ second_step: true });
  }
  limiter.success(key);
  startSession(req, res, user.id);
  logSignin('sign-in ok', user.username, client);
  logAudit({ userId: user.id, username: user.username, action: 'login', entityType: 'user', entityId: user.id });
  res.json({ id: user.id, username: user.username, role: user.role, must_change_password: !!user.must_change_password });
}));

// First login (S-SETUP-*): an account with no password is claimed with the setup code from the log.
// Only from the local network (S-SETUP-6). The code is used up only when the new password is saved
// (S-SETUP-9): a too-short password or a repeat that does not match keeps the code valid.
router.post('/setup', wrap(async (req, res) => {
  const { username, code, password, repeat } = req.body || {};
  if (unclaimedCount() === 0) return res.status(404).json({ error: 'No account is waiting for a setup code.' });
  const { client, local } = clientOf(req);
  if (!local) {
    logSignin('setup refused', username || '', client, 'not local');
    return res.status(403).json({ error: 'Setup is only possible from the local network.' });
  }
  if (typeof username !== 'string' || typeof code !== 'string' || !username || !code) {
    return res.status(400).json({ error: 'username and setup code required' });
  }
  const key = limitKey(client, username);
  if (limiter.blocked(key)) {
    logSignin('setup refused', username, client, 'rate-limited');
    return res.status(429).json({ error: 'Too many failed tries. Try again in 15 minutes.' });
  }
  const user = db.prepare("SELECT id, username, role FROM users WHERE username = ? AND password_hash = ''").get(username);
  if (!user) {
    limiter.fail(key);
    logSignin('setup failed', username, client, 'no such account waiting');
    return res.status(401).json({ error: 'Wrong username or setup code.' });
  }
  let claimed;
  try {
    claimed = await setup.use(code, async () => {
      const bad = policyError(password);
      if (bad) throw Object.assign(new Error(bad), { status: 400 });
      if (password !== repeat) throw Object.assign(new Error('the two passwords do not match'), { status: 400 });
      const hash = await hashPassword(password);
      const r = db.prepare("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ? AND password_hash = ''")
        .run(hash, user.id);
      if (r.changes !== 1) throw Object.assign(new Error('this account was claimed already'), { status: 409 });
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    });
  } catch (err) {
    // Not a wrong try: the code stays valid and the limiter does not count it.
    if (err instanceof SetupBusyError) return res.status(409).json({ error: 'Another setup is running. Try again in a moment.' });
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error('Card-Hub: setup failed:', err);
    return res.status(500).json({ error: 'could not save the password' });
  }
  if (!claimed) {
    limiter.fail(key);
    logSignin('setup failed', username, client, 'wrong code');
    return res.status(401).json({ error: 'Wrong username or setup code.' });
  }
  limiter.success(key);
  startSession(req, res, user.id);
  logSignin('setup ok', user.username, client);
  logAudit({ userId: user.id, username: user.username, action: 'login', entityType: 'user', entityId: user.id, details: 'claimed with setup code' });
  res.json({ id: user.id, username: user.username, role: user.role, must_change_password: false });
}));

// The second step of a sign-in that waits for one (S-2FA-5): an authenticator code or a backup code. The pending
// step's token is in the cardhub_2fa cookie. A wrong code counts toward the limiter for this client address and
// the account's name; after 5 wrong codes (or 5 minutes) the password is needed again. A right code clears the
// counter and makes the session.
router.post('/login/code', wrap(async (req, res) => {
  const token = second.stepToken(req);
  const pending = second.parsePending(second.steps.peek(token));
  const { client } = clientOf(req);
  const ended = (msg) => {
    second.endStepCookie(req, res);
    return res.status(401).json({ error: msg, step_ended: true });
  };
  if (!pending) return ended('That sign-in has ended. Enter your password again.');
  const user = db.prepare('SELECT id, username, role, must_change_password FROM users WHERE id = ?').get(pending.id);
  if (!user) {
    second.steps.end(token);
    return ended('That sign-in has ended. Enter your password again.');
  }
  const key = limitKey(client, user.username);
  if (limiter.blocked(key)) {
    logSignin('second step refused', user.username, client, 'rate-limited');
    return res.status(429).json({ error: 'Too many failed tries. Try again in 15 minutes.' });
  }
  const { code } = req.body || {};
  let used = null;
  let result;
  try {
    result = await second.steps.check(token, (who) => {
      used = typeof code === 'string' ? second.checkCode(second.parsePending(who).id, code) : null;
      return used !== null;
    });
  } catch (err) {
    if (err instanceof StepBusyError) return res.status(409).json({ error: 'That code is being checked. Try again in a moment.' });
    if (err instanceof StepEndedError) return ended('That sign-in has ended. Enter your password again.');
    throw err;
  }
  if (!result.ok) {
    limiter.fail(key);
    logSignin('second step failed', user.username, client, 'wrong code');
    if (second.steps.peek(token) === null) return ended('Too many wrong codes. Enter your password again.');
    return res.status(401).json({ error: 'That code is not right.' });
  }
  limiter.success(key);
  second.endStepCookie(req, res);
  startSession(req, res, user.id, pending.kind);
  logSignin(`sign-in ok (second step: ${used})`, user.username, client);
  if (used === 'backup code') logAudit({ userId: user.id, username: user.username, action: 'login', entityType: 'user', entityId: user.id, details: 'backup code used' });
  logAudit({ userId: user.id, username: user.username, action: 'login', entityType: 'user', entityId: user.id });
  res.json({ id: user.id, username: user.username, role: user.role, must_change_password: !!user.must_change_password });
}));

router.post('/logout', (req, res) => {
  endSession(req, res);
  res.status(204).end();
});

router.get('/me', (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!user) return res.status(401).json({ error: 'not logged in' });
  res.json({
    id: user.id,
    username: user.username,
    role: user.role,
    must_change_password: user.must_change_password,
    source: user.source,
    session_kind: req.session.kind || 'password',
    totp: second.isOn(user),
    backup_codes_left: second.backupCodesLeft(user),
    sso_bound: Boolean(user.oidc_key),
    sso_enabled: sso.enabled(),
  });
});

router.post('/change-password', wrap(async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const { currentPassword, newPassword } = req.body || {};
  const bad = policyError(newPassword);
  if (bad) return res.status(400).json({ error: `new ${bad}` });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (user && user.source === 'sso') return res.status(400).json({ error: 'This account signs in with single sign-on and has no password here.' });
  // Counted with the sign-in tries (S-RATE-1). A right password does not clear them: only a full sign-in does.
  const key = limitKey(clientOf(req).client, user ? user.username : '');
  if (limiter.blocked(key)) return res.status(429).json({ error: 'Too many failed tries. Try again in 15 minutes.' });
  if (!user || !(await verify(String(currentPassword || ''), user.password_hash)).ok) {
    limiter.fail(key);
    return res.status(401).json({ error: 'current password incorrect' });
  }
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(await hashPassword(newPassword), user.id);
  endOtherSessions(user.id, req.session.tokenHash);
  res.status(204).end();
}));

// Lets any logged-in user find other accounts to friend - deliberately minimal fields
// (just id/username), unlike the admin-only full user list below.
router.get('/users/search', (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json([]);
  const rows = db.prepare('SELECT id, username FROM users WHERE username LIKE ? AND id != ? ORDER BY username LIMIT 20')
    .all(`%${q}%`, req.session.userId);
  res.json(rows);
});

// User management (admin only)
router.get('/users', requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT id, username, role, must_change_password, created_at, source, oidc_name,
                                  oidc_key IS NOT NULL AS sso_bound, totp_secret IS NOT NULL AS totp FROM users ORDER BY id`).all();
  res.json(rows.map((r) => ({ ...r, sso_bound: !!r.sso_bound, totp: !!r.totp })));
});

// An admin-made account gets a temporary password that its owner must change at first sign-in.
// With sso: true it is a single sign-on account instead (S-OIDC-7, linked by name): no password, a member, and
// the provider's user name (sso_name), bound to the provider's key at that person's first single sign-on.
router.post('/users', requireAdmin, wrap(async (req, res) => {
  const { username, password, role = 'member', sso: forSso, sso_name: ssoName } = req.body || {};
  if (typeof username !== 'string' || username.trim().length < 3) return res.status(400).json({ error: 'username must be at least 3 characters' });
  if (forSso === true) {
    if (role !== 'member') return res.status(400).json({ error: 'single sign-on accounts are members (an admin binds single sign-on by hand)' });
    const provName = typeof ssoName === 'string' && ssoName.trim() ? ssoName.trim() : username.trim();
    try {
      const info = db.prepare(`INSERT INTO users (username, password_hash, role, must_change_password, source, oidc_name)
                               VALUES (?, ?, 'member', 0, 'sso', ?)`).run(username.trim(), sso.SSO_HASH, provName);
      logAudit({ userId: req.session.userId, action: 'create', entityType: 'user', entityId: info.lastInsertRowid, details: `${username.trim()} (single sign-on as ${provName})` });
      return res.status(201).json({ id: info.lastInsertRowid, username: username.trim(), role: 'member', source: 'sso' });
    } catch {
      return res.status(400).json({ error: 'username already exists' });
    }
  }
  const bad = policyError(password);
  if (bad) return res.status(400).json({ error: bad });
  if (!ROLES.has(role)) return res.status(400).json({ error: 'role must be admin or member' });
  const hash = await hashPassword(password);
  try {
    const info = db.prepare('INSERT INTO users (username, password_hash, role, must_change_password) VALUES (?, ?, ?, 1)')
      .run(username.trim(), hash, role);
    logAudit({ userId: req.session.userId, action: 'create', entityType: 'user', entityId: info.lastInsertRowid, details: username.trim() });
    res.status(201).json({ id: info.lastInsertRowid, username: username.trim(), role });
  } catch (e) {
    res.status(400).json({ error: 'username already exists' });
  }
}));

// Removing an account ends its sessions (FK cascade). An admin cannot remove themselves, so at least
// one admin always remains (S-ACCT-3).
router.delete('/users/:id', requireAdmin, (req, res) => {
  if (Number(req.params.id) === req.session.userId) return res.status(400).json({ error: 'cannot delete your own account' });
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  logAudit({ userId: req.session.userId, action: 'delete', entityType: 'user', entityId: req.params.id });
  res.status(204).end();
});

// S-2FA-3: an admin can turn the second step off for another account (for example a lost phone). Logged.
router.post('/users/:id/second-step-off', requireAdmin, (req, res) => {
  const user = db.prepare('SELECT id, username, totp_secret FROM users WHERE id = ?').get(Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'no such account' });
  second.turnOff(user.id);
  const by = db.prepare('SELECT username FROM users WHERE id = ?').get(req.session.userId);
  console.log(`Card-Hub: second step turned off for "${user.username}" by admin "${by ? by.username : '?'}".`);
  logAudit({ userId: req.session.userId, action: 'update', entityType: 'user', entityId: user.id, details: `second step turned off for ${user.username}` });
  res.status(204).end();
});

module.exports = router;
