const express = require('express');
const cors = require('cors');
const path = require('path');
const { IMAGES_DIR } = require('./db');
const { requireAuth } = require('./middleware/auth');
const signin = require('./signin');
const { startScheduler } = require('./lib/snapshotJob');
const { startScheduler: startBackupScheduler } = require('./lib/backupJob');
const { startScheduler: startNotifyScheduler } = require('./lib/notifyJob');
const { stopOnSignal } = require('./lib/shutdown');

const app = express();
const PORT = process.env.PORT || 8080;

// No "trust proxy": forwarding headers count only from TRUSTED_PROXIES, read by signin.js from the socket
// (AoN Sign-In S-NET-*). Express's own req.ip / req.protocol are not used for anything that matters.
// Same-origin by default: the web app is served by this server. Set CORS_ORIGINS (comma separated; the old name CORS_ORIGIN is still read) to allow other sites.
app.use(cors({ origin: signin.corsOrigins.length ? signin.corsOrigins : false, credentials: true }));
app.use(signin.referrerPolicy);
app.use(signin.writeGuard);
app.use(express.json({ limit: '5mb' }));
app.use(signin.sessionMiddleware);

// Docker health check. While an account waits for its setup code this also re-reads that state, so a
// reset-password run shows a new code in the log within one health-check interval (S-SETUP-7).
app.get('/api/health', (req, res) => {
  signin.ensureSetupCode();
  res.json({ ok: true });
});

app.use('/api/auth/2fa', require('./routes/twoStep'));
app.use('/api/auth/oidc', require('./routes/sso'));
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

// Errors passed on by routes (and by the async sign-in routes). A 4xx error keeps its status and message
// (bad JSON, a refused upload type); anything else is logged and answered with 500 without details.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number(err && (err.status || err.statusCode));
  if (status >= 400 && status < 500) return res.status(status).json({ error: err.message });
  console.error('Card-Hub: request failed:', err);
  res.status(500).json({ error: 'server error' });
});

async function main() {
  await signin.clearDefaultPasswords();
  signin.ensureSetupCode();
  require('./secondStep').loadKey(); // made at the first start, so a missing or broken key file shows now
  await require('./sso').warmUp();
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Card-Hub server listening on port ${PORT}`);
    startScheduler();
    startBackupScheduler();
    startNotifyScheduler();
  });
  stopOnSignal(server);
}

main().catch((err) => {
  console.error('Card-Hub: could not start:', err);
  process.exit(1);
});
