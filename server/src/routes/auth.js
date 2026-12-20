const express = require('express');
const { db, getSetting, logAudit } = require('../db');
const {
  signin, setup, limiter, limitKey, unclaimedCount, ensureSetupCode, clientOf,
  startSession, endSession, endOtherSessions, logSignin,
} = require('../signin');
const { requireAdmin } = require('../middleware/auth');

const { checkPolicy, hashPassword, verify, verifyDummy, SetupBusyError } = signin;
const ROLES = new Set(['admin', 'member']);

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
  // S-PASS-5: an unknown user, or one with no password yet, costs the same time as a real check.
  if (user && user.password_hash) result = await verify(password, user.password_hash);
  else await verifyDummy(password);
  if (!result.ok) {
    limiter.fail(key);
    logSignin('sign-in failed', username, client, user ? (user.password_hash ? 'wrong password' : 'no password yet') : 'unknown user');
    return res.status(401).json({ error: 'invalid credentials' }); // S-RATE-3: same answer for every case
  }
  // S-PASS-3: move bcrypt (and weaker argon2id) hashes to the current argon2id settings.
  if (result.needsRehash) {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?')
      .run(await hashPassword(password), user.id, user.password_hash);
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

router.post('/logout', (req, res) => {
  endSession(req, res);
  res.status(204).end();
});

router.get('/me', (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const user = db.prepare('SELECT id, username, role, must_change_password FROM users WHERE id = ?').get(req.session.userId);
  if (!user) return res.status(401).json({ error: 'not logged in' });
  res.json(user);
});

router.post('/change-password', wrap(async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const { currentPassword, newPassword } = req.body || {};
  const bad = policyError(newPassword);
  if (bad) return res.status(400).json({ error: `new ${bad}` });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!user || !(await verify(String(currentPassword || ''), user.password_hash)).ok) {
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
  res.json(db.prepare('SELECT id, username, role, must_change_password, created_at FROM users ORDER BY id').all());
});

// An admin-made account gets a temporary password that its owner must change at first sign-in.
router.post('/users', requireAdmin, wrap(async (req, res) => {
  const { username, password, role = 'member' } = req.body || {};
  if (typeof username !== 'string' || username.trim().length < 3) return res.status(400).json({ error: 'username must be at least 3 characters' });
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

module.exports = router;
