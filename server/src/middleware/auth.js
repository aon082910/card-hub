const { db } = require('../db');

// Logged in, and (for the seeded admin/admin account or an admin-created account) past the forced
// password change. The change-password route is not behind this middleware, so it stays reachable.
function requireAuth(req, res, next) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const user = db.prepare('SELECT id, role, must_change_password FROM users WHERE id = ?').get(req.session.userId);
  if (!user) return res.status(401).json({ error: 'not logged in' });
  if (user.must_change_password) return res.status(403).json({ error: 'password change required', must_change_password: true });
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'not logged in' });
  const user = db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.session.userId);
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  next();
}

// Cross-site request guard for cookie sessions: browsers send Origin on cross-site POST/PUT/DELETE,
// so a request whose Origin host differs from the Host it was sent to is refused. Non-browser
// clients (curl, API tokens) send no Origin and are unaffected.
function sameOriginOnly(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next();
  let host;
  try { host = new URL(origin).host; } catch { return res.status(403).json({ error: 'bad origin' }); }
  const allowed = (process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  // A reverse proxy may rewrite Host to the container address and pass the public name in
  // X-Forwarded-Host. A browser cannot set that header on a cross-site form post, so it is safe to accept.
  const fwdHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  if (host === req.headers.host || (fwdHost && host === fwdHost) || allowed.includes(origin)) return next();
  res.status(403).json({ error: 'cross-origin request refused' });
}

module.exports = { requireAuth, requireAdmin, sameOriginOnly };
