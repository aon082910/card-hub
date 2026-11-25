const express = require('express');
const session = require('express-session');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { IMAGES_DIR, DATA_DIR } = require('./db');
const { requireAuth, sameOriginOnly } = require('./middleware/auth');
const { startScheduler } = require('./lib/snapshotJob');
const { startScheduler: startBackupScheduler } = require('./lib/backupJob');
const { startScheduler: startNotifyScheduler } = require('./lib/notifyJob');

const app = express();
const PORT = process.env.PORT || 8080;
// The session secret signs login cookies, so it must never be a known string. Use SESSION_SECRET when it is
// a real value; otherwise make a random one once and keep it in the data folder so logins survive restarts.
const KNOWN_BAD_SECRETS = new Set(['', 'card-hub-dev-secret-change-me', 'change-this-to-a-random-string']);
function loadSessionSecret() {
  const fromEnv = (process.env.SESSION_SECRET || '').trim();
  if (!KNOWN_BAD_SECRETS.has(fromEnv) && fromEnv.length >= 16) return fromEnv;
  const file = path.join(DATA_DIR, 'session-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch { /* first start */ }
  const fresh = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, fresh, { mode: 0o600 });
  console.log('Card-Hub: SESSION_SECRET is missing or a known placeholder; generated a private one in ' + file);
  return fresh;
}
const SESSION_SECRET = loadSessionSecret();

app.set('trust proxy', 1);
// Same-origin by default: the web app is served by this server. Set CORS_ORIGIN (comma separated) to allow other sites.
const corsOrigins = (process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
app.use(cors({ origin: corsOrigins.length ? corsOrigins : false, credentials: true }));
app.use(sameOriginOnly);
app.use(express.json({ limit: '5mb' }));
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 30 * 24 * 60 * 60 * 1000 },
}));

app.use('/api/auth', require('./routes/auth'));
app.use('/api/oauth', require('./routes/oauth'));
app.use('/api/public', require('./routes/public'));
// Its own bearer-token auth, not the session cookie - see apiV1.js.
app.use('/api/v1', require('./routes/apiV1'));

app.use('/api/cards', requireAuth, require('./routes/cards'));
app.use('/api/sales', requireAuth, require('./routes/sales'));
app.use('/api/listings', requireAuth, require('./routes/listings'));
app.use('/api/sets', requireAuth, require('./routes/sets'));
app.use('/api/dashboard', requireAuth, require('./routes/dashboard'));
app.use('/api/export', requireAuth, require('./routes/export'));
app.use('/api/import', requireAuth, require('./routes/import'));
app.use('/api/settings', requireAuth, require('./routes/settings'));
app.use('/api/lookup', requireAuth, require('./routes/lookup'));
app.use('/api/grading', requireAuth, require('./routes/grading'));
app.use('/api/decks', requireAuth, require('./routes/decks'));
app.use('/api/trades', requireAuth, require('./routes/trades'));
app.use('/api/share', requireAuth, require('./routes/share'));
app.use('/api/watches', requireAuth, require('./routes/watches'));
app.use('/api/backups', requireAuth, require('./routes/backups'));
app.use('/api/api-tokens', requireAuth, require('./routes/apiTokens'));
app.use('/api/trade-match', requireAuth, require('./routes/tradeMatch'));
app.use('/api/friends', requireAuth, require('./routes/friends'));
app.use('/api/messages', requireAuth, require('./routes/messages'));
app.use('/api/trade-requests', requireAuth, require('./routes/tradeRequests'));
app.use('/api/ocr', requireAuth, require('./routes/ocr'));

// Not auth-gated: this is what a public share link resolves to (opted into by an admin/member
// generating the link), and share pages need to display the referenced card images.
app.use('/images', express.static(IMAGES_DIR, {
  setHeaders: (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; sandbox");
  },
}));

const clientDist = path.join(__dirname, '..', '..', 'client', 'dist');
app.use(express.static(clientDist));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/images')) return next();
  res.sendFile(path.join(clientDist, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Card-Hub server listening on port ${PORT}`);
  startScheduler();
  startBackupScheduler();
  startNotifyScheduler();
});
