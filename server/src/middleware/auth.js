const { db } = require('../db');

// Signed in (req.session comes from signin.sessionMiddleware), and, for an admin-made account, past the
// forced password change. The change-password route is not behind this middleware, so it stays reachable.
function requireAuth(req, res, next) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const user = db.prepare('SELECT id, role, must_change_password, password_hash FROM users WHERE id = ?').get(req.session.userId);
  if (!user || !user.password_hash) return res.status(401).json({ error: 'not logged in' });
  if (user.must_change_password) return res.status(403).json({ error: 'password change required', must_change_password: true });
  req.user = { id: user.id, role: user.role, must_change_password: user.must_change_password };
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.session.userId);
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  next();
}

// Cross-site writes are checked by signin.writeGuard (AoN Sign-In S-CSRF-*), which replaced sameOriginOnly.

module.exports = { requireAuth, requireAdmin };
