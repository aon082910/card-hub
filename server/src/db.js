const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { hashToken } = require('../lib/aon-signin/index.js');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data');
const IMAGES_DIR = path.join(DATA_DIR, 'images');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(IMAGES_DIR)) fs.mkdirSync(IMAGES_DIR, { recursive: true });

const dbPath = path.join(DATA_DIR, 'cardhub.db');

// A restore staged via Settings -> Automated Backups writes the chosen backup here rather
// than swapping the live file while it's open (unsafe with an active WAL). Swap it in now,
// before anything opens the database - this only takes effect after a container restart.
// The reset-password command (cli.js) sets CARDHUB_CLI so it never swaps files under a running server.
const pendingRestorePath = path.join(DATA_DIR, 'restore-pending.db');
if (process.env.CARDHUB_CLI !== '1' && fs.existsSync(pendingRestorePath)) {
  for (const suffix of ['', '-wal', '-shm']) {
    const p = dbPath + suffix;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  fs.renameSync(pendingRestorePath, dbPath);
  console.log('Card-Hub: restored database from a staged backup');
}

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
db.exec(schema);

// CREATE TABLE IF NOT EXISTS won't add new columns to a table that already existed
// before these fields were introduced - patch them in for upgrades.
function addColumnsIfMissing(table, columns) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [col, type] of Object.entries(columns)) {
    if (!existing.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
}

addColumnsIfMissing('cards', {
  raw_value: 'REAL',
  graded_value_estimate: 'REAL',
  last_sold_value: 'REAL',
  is_consigned: 'INTEGER NOT NULL DEFAULT 0',
  consignor_name: 'TEXT',
  consignment_payout_pct: 'REAL',
  for_trade: 'INTEGER NOT NULL DEFAULT 0',
});

addColumnsIfMissing('listings', {
  ebay_offer_id: 'TEXT',
  ebay_sku: 'TEXT',
});

addColumnsIfMissing('cards', { user_id: 'INTEGER REFERENCES users(id) ON DELETE CASCADE' });
addColumnsIfMissing('card_sets', { user_id: 'INTEGER REFERENCES users(id) ON DELETE CASCADE' });
addColumnsIfMissing('decks', { user_id: 'INTEGER REFERENCES users(id) ON DELETE CASCADE' });
addColumnsIfMissing('ebay_watches', { user_id: 'INTEGER REFERENCES users(id) ON DELETE CASCADE' });
addColumnsIfMissing('portfolio_snapshots', { user_id: 'INTEGER REFERENCES users(id) ON DELETE CASCADE' });

// AoN Sign-In 2.0.1: the second step with an authenticator app (section 12) and single sign-on (section 11).
// totp_secret: the authenticator secret, sealed with the key file (secondStep.js); NULL = second step off.
// totp_pending: a secret being set up, sealed, until its first code works. totp_last_step: the step of the last
// accepted code (no replay, S-2FA-1). backup_codes: JSON list of SHA-256 hashes (S-2FA-4).
// oidc_key: the provider's "issuer|sub" bound to this account (S-OIDC-7). oidc_name: the provider's user name an
// admin entered for a single sign-on account, bound at its first sign-in. source: 'local' or 'sso'.
addColumnsIfMissing('users', {
  totp_secret: 'TEXT',
  totp_pending: 'TEXT',
  totp_last_step: 'INTEGER NOT NULL DEFAULT 0',
  backup_codes: 'TEXT',
  oidc_key: 'TEXT',
  oidc_name: 'TEXT',
  source: "TEXT NOT NULL DEFAULT 'local'",
});
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oidc_key ON users(oidc_key)');
// 'password' or 'sso': how the session was made. Sessions from older versions were all password sign-ins.
addColumnsIfMissing('sessions', { kind: "TEXT NOT NULL DEFAULT 'password'" });

// Only safe to create after the user_id backfill above - on an upgrade, schema.sql's own
// CREATE TABLE IF NOT EXISTS is a no-op against the pre-existing cards table, so an index
// on cards(user_id) inside schema.sql would fail with "no such column" before this point.
db.exec('CREATE INDEX IF NOT EXISTS idx_cards_user ON cards(user_id)');

// API tokens used to be stored as plain text in a "token" column. Store only their SHA-256
// (AoN Sign-In S-TOK-1). Existing tokens keep working: the API hashes what it is sent and looks that up.
// Runs once: after the rebuild the table has no "token" column.
if (db.prepare('PRAGMA table_info(api_tokens)').all().some((c) => c.name === 'token')) {
  db.transaction(() => {
    const old = db.prepare('SELECT * FROM api_tokens').all();
    db.exec(`
      CREATE TABLE api_tokens_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        hint TEXT,
        label TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_used_at TEXT
      )`);
    const ins = db.prepare('INSERT INTO api_tokens_new (id, user_id, token_hash, hint, label, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const t of old) ins.run(t.id, t.user_id, hashToken(t.token), String(t.token).slice(-4), t.label, t.created_at, t.last_used_at);
    db.exec('DROP TABLE api_tokens');
    db.exec('ALTER TABLE api_tokens_new RENAME TO api_tokens');
  })();
  console.log('Card-Hub: API tokens are now stored hashed (existing tokens keep working)');
}

// No account ships with a password (AoN Sign-In S-ACCT-1, S-ACCT-2). On a new install the first
// account is AUTH_USERNAME (default aon0829), an admin with no password yet. The server prints a
// one-time setup code to its log, and the owner claims the account with it (see signin.js).
const userCount = db.prepare('SELECT COUNT(*) as n FROM users').get().n;
if (userCount === 0) {
  let name = String(process.env.AUTH_USERNAME || '').trim();
  if (name.length < 3 || name.length > 64) {
    if (name) console.log('Card-Hub: AUTH_USERNAME must be 3 to 64 characters; using aon0829');
    name = 'aon0829';
  }
  db.prepare("INSERT INTO users (username, password_hash, role, must_change_password) VALUES (?, '', 'admin', 0)").run(name);
  console.log(`Card-Hub: created the first account "${name}" (admin). Claim it with the setup code shown in this log.`);
}

// Card-Hub used to be a single shared collection per install. Now every card/deck/set/
// watch/snapshot belongs to an account - anything left over from before this change
// (user_id IS NULL) is assigned to the original admin account so nothing is orphaned.
const firstAdmin = db.prepare(`SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1`).get();
if (firstAdmin) {
  for (const table of ['cards', 'card_sets', 'decks', 'ebay_watches', 'portfolio_snapshots']) {
    const { n } = db.prepare(`SELECT COUNT(*) as n FROM ${table} WHERE user_id IS NULL`).get();
    if (n > 0) {
      db.prepare(`UPDATE ${table} SET user_id = ? WHERE user_id IS NULL`).run(firstAdmin.id);
      console.log(`Card-Hub: assigned ${n} pre-existing ${table} row(s) to the admin account (#${firstAdmin.id})`);
    }
  }
}

function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return row.value; }
}

function setSetting(key, value) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, serialized);
}

function logAudit({ userId, username, action, entityType, entityId, details }) {
  db.prepare(`
    INSERT INTO audit_log (user_id, username, action, entity_type, entity_id, details)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(userId || null, username || null, action, entityType, entityId || null, details || null);
}

module.exports = { db, DATA_DIR, IMAGES_DIR, getSetting, setSetting, logAudit };
