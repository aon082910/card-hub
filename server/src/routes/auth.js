const express = require('express');
const bcrypt = require('bcryptjs');
const { db, getSetting, logAudit } = require('../db');

const MIN_PASSWORD = 8;
const ROLES = new Set(['admin', 'member']);

// Login rate limit: after 10 failures for one username+address in 15 minutes, refuse for the rest of the window.
const FAILS = new Map();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 10;
function failKey(req, username) { return `${req.ip}|${String(username).toLowerCase()}`; }
function tooManyFails(key) {
  const f = FAILS.get(key);
  if (!f) return false;
  if (Date.now() - f.first > WINDOW_MS) { FAILS.delete(key); return false; }
  return f.count >= MAX_FAILS;
}
function noteFail(key) {
  const f = FAILS.get(key);
  if (!f || Date.now() - f.first > WINDOW_MS) FAILS.set(key, { count: 1, first: Date.now() });
  else f.count += 1;
  if (FAILS.size > 5000) for (const [k, v] of FAILS) if (Date.now() - v.first > WINDOW_MS) FAILS.delete(k);
}

// A fresh session id after authenticating, so a pre-login id can never become a logged-in one.
function startSession(req, userId, cb) {
  req.session.regenerate((err) => {
    if (err) return cb(err);
    req.session.userId = userId;
    req.session.save(cb);
  });
}

const router = express.Router();

// Public self-registration - every account gets its own private collection (Card-Hub is
// multi-tenant). Disable via Settings if this instance shouldn't accept new signups.
router.post('/register', (req, res) => {
  if (!getSetting('registration_enabled', true)) {
    return res.status(403).json({ error: 'Registration is currently disabled on this server.' });
  }
  const { username, password } = req.body;
  if (!username || username.trim().length < 3) return res.status(400).json({ error: 'username must be at least 3 characters' });
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) return res.status(400).json({ error: `password must be at least ${MIN_PASSWORD} characters` });
  if (typeof username !== 'string') return res.status(400).json({ error: 'username required' });
  const hash = bcrypt.hashSync(password, 10);
  let info;
  try {
    info = db.prepare('INSERT INTO users (username, password_hash, role, must_change_password) VALUES (?, ?, ?, 0)')
      .run(username.trim(), hash, 'member');
  } catch {
    return res.status(400).json({ error: 'That username is already taken.' });
  }
  startSession(req, info.lastInsertRowid, (err) => {
    if (err) return res.status(500).json({ error: 'could not start session' });
    logAudit({ userId: info.lastInsertRowid, username: username.trim(), action: 'create', entityType: 'user', entityId: info.lastInsertRowid, details: 'self-registered' });
    res.status(201).json({ id: info.lastInsertRowid, username: username.trim(), role: 'member', must_change_password: false });
  });
});

router.post('/login', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });
  if (typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'username and password required' });
  const key = failKey(req, username);
  if (tooManyFails(key)) return res.status(429).json({ error: 'Too many failed logins. Try again in 15 minutes.' });
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    noteFail(key);
    return res.status(401).json({ error: 'invalid credentials' });
  }
  FAILS.delete(key);
  startSession(req, user.id, (err) => {
    if (err) return res.status(500).json({ error: 'could not start session' });
    logAudit({ userId: user.id, username: user.username, action: 'login', entityType: 'user', entityId: user.id });
    res.json({ id: user.id, username: user.username, role: user.role, must_change_password: !!user.must_change_password });
  });
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.status(204).end());
});

router.get('/me', (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const user = db.prepare('SELECT id, username, role, must_change_password FROM users WHERE id = ?').get(req.session.userId);
  if (!user) return res.status(401).json({ error: 'not logged in' });
  res.json(user);
});

router.post('/change-password', (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const { currentPassword, newPassword } = req.body;
  if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD) return res.status(400).json({ error: `new password must be at least ${MIN_PASSWORD} characters` });
  if (newPassword === 'admin') return res.status(400).json({ error: 'choose a password other than the default' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!bcrypt.compareSync(currentPassword || '', user.password_hash)) {
    return res.status(401).json({ error: 'current password incorrect' });
  }
  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(hash, user.id);
  res.status(204).end();
});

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

router.post('/users', requireAdmin, (req, res) => {
  const { username, password, role = 'member' } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) return res.status(400).json({ error: `password must be at least ${MIN_PASSWORD} characters` });
  if (!ROLES.has(role)) return res.status(400).json({ error: 'role must be admin or member' });
  const hash = bcrypt.hashSync(password, 10);
  try {
    const info = db.prepare('INSERT INTO users (username, password_hash, role, must_change_password) VALUES (?, ?, ?, 1)')
      .run(username, hash, role);
    logAudit({ userId: req.session.userId, action: 'create', entityType: 'user', entityId: info.lastInsertRowid, details: username });
    res.status(201).json({ id: info.lastInsertRowid, username, role });
  } catch (e) {
    res.status(400).json({ error: 'username already exists' });
  }
});

router.delete('/users/:id', requireAdmin, (req, res) => {
  if (Number(req.params.id) === req.session.userId) return res.status(400).json({ error: 'cannot delete your own account' });
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  logAudit({ userId: req.session.userId, action: 'delete', entityType: 'user', entityId: req.params.id });
  res.status(204).end();
});

function requireAdmin(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  next();
}

module.exports = router;
