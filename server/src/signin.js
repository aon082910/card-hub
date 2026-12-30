// Card-Hub's use of the AoN Sign-In Spec 2.2.0 (vendored module in ../lib/aon-signin, rules in its SPEC.md).
// Everything about who is signed in lives here: trusted proxies, the first-login setup code, the
// sign-in rate limit, sessions and the cross-site write check. Rule IDs (S-...) point at the spec.
// The second step (authenticator app) is in secondStep.js, single sign-on in sso.js.

const signin = require('../lib/aon-signin/index.js');
const { db } = require('./db');

const {
  Proxies, SetupCode, Limiter, limitKey, fromNode, verify, newToken, hashToken, sessionCookie, SESSION_MAX_AGE,
} = signin;

// S-NET-1: TRUSTED_PROXIES, empty by default. Forwarding headers from any other peer are ignored,
// so cloudflared on the Unraid host (connecting from 127.0.0.1 or 172.17.x) never makes a request local.
const parsed = Proxies.parse(process.env.TRUSTED_PROXIES);
const proxies = parsed.proxies;
if (parsed.bad.length) console.log(`Card-Hub: TRUSTED_PROXIES entries ignored (not an IP or CIDR): ${parsed.bad.join(', ')}`);

// Extra full origins allowed to write with the session cookie (CORS_ORIGINS, S-CSRF-8). Card-Hub's
// old name CORS_ORIGIN is still read, but only when CORS_ORIGINS is empty.
const corsOrigins = ([process.env.CORS_ORIGINS, process.env.CORS_ORIGIN].map((v) => String(v || '').trim()).find(Boolean) || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

// S-SETUP-2..9: one code per run, printed only to the log. No method returns it (S-SETUP-8).
const setup = new SetupCode((code) => {
  console.log(`Card-Hub: first login setup code ${code} (use it on the sign-in page from your local network; it works once)`);
}, { start: false });

// S-RATE-1: sign-in and setup failures, per client address and username.
const limiter = new Limiter();

// S-RATE-5: counts a try before the slow check, in the same step that looks whether the key is blocked, so tries
// that arrive together cannot all pass. null: too many tries. A wrong password or code leaves the try counted and
// limiter.success clears it. A handler that ends without an answer about the password or code calls giveBack();
// wrap does it for an unexpected error.
function countTry(req, key) {
  const tried = limiter.attempt(key);
  if (tried) (req.tries ||= []).push(tried);
  return tried;
}

// Express 4 does not catch a rejected promise: pass it to the error handler instead of crashing. The tries of
// the request are given back first (that does nothing for a try that limiter.success cleared).
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch((err) => {
  for (const tried of req.tries || []) tried.giveBack();
  next(err);
});

// Accounts with no password yet: the first account on a new install, or one cleared by reset-password
// or by the default-password check below. Read from the database every time, never cached (S-SETUP-7).
// Single sign-on accounts never count: they have the unusable hash SSO_HASH, never '' (see sso.js).
function unclaimedCount() {
  return db.prepare("SELECT COUNT(*) AS n FROM users WHERE password_hash = ''").get().n;
}

// Makes and logs a new setup code when an account waits for one and no code is waiting.
// Called at start, by /api/health (the Docker health check) and on every /api/auth request, so a
// reset-password run from another process shows a new code in this server's log.
function ensureSetupCode() {
  if (unclaimedCount() > 0) setup.ensure();
}

// Older Card-Hub versions seeded admin/admin. Any account that still has that password is cleared at
// start, so it can only be claimed again with a setup code from the log. Only bcrypt hashes can hold
// it: new passwords need 12+ characters (S-PASS-4).
async function clearDefaultPasswords() {
  const rows = db.prepare("SELECT id, username, password_hash FROM users WHERE password_hash LIKE '$2%'").all();
  for (const u of rows) {
    const { ok } = await verify('admin', u.password_hash);
    if (!ok) continue;
    db.prepare("UPDATE users SET password_hash = '', must_change_password = 0 WHERE id = ?").run(u.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    console.log(`Card-Hub: account "${u.username}" still had the old default password "admin". It was cleared; set a new one with the setup code shown in this log.`);
  }
}

// Request facts from the socket, never from req.ip (Express "trust proxy" is off).
function info(req) {
  return fromNode(req);
}

function clientOf(req) {
  return proxies.clientOf(info(req));
}

function isHttps(req) {
  return proxies.isHttps(info(req));
}

// Base URL for links Card-Hub hands out (QR labels, eBay image URLs). https only when the connection
// is TLS or a trusted proxy says so (S-SESS-2).
function baseUrl(req) {
  return `${isHttps(req) ? 'https' : 'http'}://${req.get('host')}`;
}

// ---- Sessions (S-SESS-*) --------------------------------------------------------------------------

const COOKIE = 'cardhub_session';

function readCookie(req, name = COOKIE) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

// Adds a cookie to the answer (several can be set in one answer: the session plus the end of a pending
// second step or of a single sign-on binding). maxAge in seconds; 0 deletes the cookie.
function setCookie(req, res, name, value, maxAge) {
  res.append('Set-Cookie', sessionCookie(name, value, isHttps(req), maxAge));
}

const now = () => Math.floor(Date.now() / 1000);

// A new random token at every sign-in (S-SESS-5); only its SHA-256 is stored (S-SESS-3).
// kind: 'password' (password sign-in or setup claim, with the second step when it is on) or 'sso'.
// Only a password session may bind single sign-on to the admin account by hand (S-OIDC-8).
function startSession(req, res, userId, kind = 'password') {
  const token = newToken();
  const t = now();
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(t);
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, kind) VALUES (?, ?, ?, ?, ?)')
    .run(hashToken(token), userId, t, t + SESSION_MAX_AGE, kind);
  setCookie(req, res, COOKIE, token, SESSION_MAX_AGE);
  req.session = { userId, tokenHash: hashToken(token), kind };
}

function endSession(req, res) {
  if (req.session && req.session.tokenHash) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(req.session.tokenHash);
  setCookie(req, res, COOKIE, '', 0);
  req.session = { userId: null };
}

// S-SESS-4: a password change ends every other session of that user.
function endOtherSessions(userId, keepHash) {
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, keepHash || '');
}

// Sets req.session = { userId, tokenHash } from the cookie ({ userId: null } when signed out). The route
// files only read req.session.userId, as they did with express-session.
function sessionMiddleware(req, res, next) {
  req.session = { userId: null };
  const token = readCookie(req);
  if (token) {
    const h = hashToken(token);
    const row = db.prepare('SELECT user_id, kind FROM sessions WHERE token_hash = ? AND expires_at > ?').get(h, now());
    if (row) req.session = { userId: row.user_id, tokenHash: h, kind: row.kind };
  }
  next();
}

// S-CSRF-1, 2, 4, 6: every write made with the session cookie. Same-origin browser requests pass on
// Origin / Sec-Fetch-Site; scripts that send neither must send JSON or X-AoN-Request: 1.
// /api/v1 uses bearer tokens and has no writes (S-CSRF-3).
function writeGuard(req, res, next) {
  if (req.path.startsWith('/api/v1/') || req.path === '/api/v1') return next();
  if (proxies.checkWrite(info(req), corsOrigins)) return next();
  res.status(403).json({ error: 'cross-origin request refused' });
}

// S-CSRF-6: every page of the web app has forms or scripts that write, so none may send
// Referrer-Policy: no-referrer (on a plain-HTTP LAN address its writes would send Origin: null and get 403).
// same-origin keeps the address off other sites and lets the browser send a real Origin.
function referrerPolicy(req, res, next) {
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
}

// S-LOG-1: sign-in results with time, username, client address and reason. Never passwords or codes.
function logSignin(event, username, client, reason) {
  const extra = reason ? ` reason=${reason}` : '';
  console.log(`Card-Hub: ${new Date().toISOString()} ${event} user=${JSON.stringify(String(username).slice(0, 64))} client=${client}${extra}`);
}

module.exports = {
  signin,
  proxies,
  corsOrigins,
  setup,
  limiter,
  limitKey,
  countTry,
  wrap,
  unclaimedCount,
  ensureSetupCode,
  clearDefaultPasswords,
  clientOf,
  isHttps,
  baseUrl,
  readCookie,
  setCookie,
  now,
  startSession,
  endSession,
  endOtherSessions,
  sessionMiddleware,
  writeGuard,
  referrerPolicy,
  logSignin,
};
