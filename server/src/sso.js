// Single sign-on with OpenID Connect (AoN Sign-In 2.1.0, section 11, S-OIDC-*). Off until OIDC_ISSUER,
// OIDC_CLIENT_ID and OIDC_REDIRECT_URL are set (plus OIDC_CLIENT_SECRET for a confidential client): until then
// the sign-in page shows no button and the routes answer 404. The HTTP side (discovery, token request, the
// answer limits) is the shared module's lib/aon-signin/sso.js (S-OIDC-11); this file keeps the accounts.
//
// Which account a sign-in reaches (S-OIDC-7, S-OIDC-8):
// - the account whose oidc_key equals the ID token's "issuer|sub";
// - else a single sign-on account an admin made with the provider's user name (oidc_name), bound now
//   (source 'sso', not an admin, no key yet; compare-and-swap);
// - else, only when the admin setting "sso_create_accounts" is on, a new member account named after the
//   provider's user name, if no account has that name. Never an admin, never an account with a password.
// The admin account gets a key only by hand (POST /api/auth/oidc/link): password plus a current authenticator code.

const { db, getSetting, logAudit } = require('./db');
const { signin, logSignin } = require('./signin');
const { SSO, ssoConfigFromEnv } = require('../lib/aon-signin/sso.js');

const { OIDCError } = signin;

// The password hash of an account made for single sign-on: no password verifies against it, and it is not ''
// (which means "waiting for a setup code"), so the setup code can never claim such an account.
const SSO_HASH = '!sso';
// Card-Hub's own binding cookie name (S-OIDC-11): the module's default is aon_oidc, which apps on one host share.
const BINDING_COOKIE = 'cardhub_oidc';

// One SSO client for the life of the process: it keeps the pending sign-ins and the discovery document. The
// settings are read at the first use, S-OIDC-9: OIDC_REDIRECT_URL, never built from the Host header.
let client = null;
function current() {
  client ??= new SSO(ssoConfigFromEnv(), { cookie: BINDING_COOKIE });
  return client;
}

/** True when single sign-on is set up and its settings can work. */
function enabled() {
  return current().enabled;
}

/** OIDC_PROVIDER_2FA (S-OIDC-8, S-OIDC-10): on only when this app's client at the provider requires its second factor. */
function providerTwoFactor() {
  return current().providerTwoFactor;
}

/** Reads the discovery document at start, so a wrong setting shows in the log early. Never fails the start. */
async function warmUp() {
  const c = current();
  if (c.problem) {
    console.log(`Card-Hub: single sign-on is off: ${c.problem}.`);
    return;
  }
  if (!c.enabled) {
    console.log('Card-Hub: single sign-on is off (OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_REDIRECT_URL are not all set).');
    return;
  }
  try {
    await c.discover();
    console.log(`Card-Hub: single sign-on is on (provider ${c.issuer}).`);
  } catch (err) {
    console.log(`Card-Hub: single sign-on provider could not be read (${err.kind || 'error'}); will try again at the next sign-in.`);
  }
}

/** Starts a sign-in, or a hand-bind round-trip for an account (S-OIDC-8). Returns { url, binding }; throws OIDCError. */
function begin(account = '') {
  return current().begin(account);
}

/**
 * The provider's answer (S-OIDC-4, S-OIDC-5): checks the callback, trades the code at the token endpoint and
 * checks the ID token. Returns { claims, link }. Throws OIDCError (log its kind only, never the values, S-LOG-1).
 */
function finish(query, binding) {
  return current().finish(query, binding);
}

/** A provider user name as Card-Hub's account name, or '' when it cannot be one (3 to 64 characters). */
function nameFrom(claims) {
  const v = claims.claims.preferred_username;
  if (typeof v !== 'string') return '';
  const name = v.trim();
  return name.length >= 3 && name.length <= 64 ? name : '';
}

/**
 * The account an SSO sign-in reaches, binding or making one where the rules allow (S-OIDC-7, S-OIDC-8).
 * Returns { user } or { refused: reason } (the reason goes to the log only).
 */
function accountFor(claims) {
  const bound = db.prepare('SELECT * FROM users WHERE oidc_key = ?').get(claims.key);
  if (bound) return { user: bound };
  const name = nameFrom(claims);
  if (!name) return { refused: 'no usable preferred_username' };
  // Linked by name: an admin made this account for single sign-on and typed the provider's user name.
  const linked = db.prepare(`SELECT * FROM users WHERE oidc_name = ? AND source = 'sso' AND oidc_key IS NULL
                             AND role != 'admin' AND password_hash = ?`).get(name, SSO_HASH);
  if (linked) {
    try {
      const r = db.prepare('UPDATE users SET oidc_key = ? WHERE id = ? AND oidc_key IS NULL').run(claims.key, linked.id);
      if (r.changes !== 1) return { refused: 'account was bound meanwhile' };
    } catch {
      return { refused: 'key already bound to another account' };
    }
    console.log(`Card-Hub: single sign-on bound to account "${linked.username}" (linked by name).`);
    logAudit({ userId: linked.id, username: linked.username, action: 'update', entityType: 'user', entityId: linked.id, details: 'single sign-on bound (linked by name)' });
    return { user: db.prepare('SELECT * FROM users WHERE id = ?').get(linked.id) };
  }
  if (getSetting('sso_create_accounts', false) !== true) return { refused: 'no account for this sign-in' };
  // Never makes an account whose name is taken (an admin's name included, S-OIDC-8).
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(name)) return { refused: 'user name taken by an account without single sign-on' };
  let info;
  try {
    info = db.prepare(`INSERT INTO users (username, password_hash, role, must_change_password, source, oidc_key, oidc_name)
                       VALUES (?, ?, 'member', 0, 'sso', ?, ?)`).run(name, SSO_HASH, claims.key, name);
  } catch {
    return { refused: 'could not make the account' };
  }
  const id = Number(info.lastInsertRowid);
  console.log(`Card-Hub: made member account "${name}" at its first single sign-on.`);
  logAudit({ userId: id, username: name, action: 'create', entityType: 'user', entityId: id, details: 'made at first single sign-on' });
  return { user: db.prepare('SELECT * FROM users WHERE id = ?').get(id) };
}

/**
 * Hand bind (S-OIDC-8): binds the ID token's key to the account the link round-trip was started for, only if
 * the session making the callback is that account and neither it nor any other account has the key.
 * Returns '' on success or the reason for the log.
 */
function bindByHand(linkAccount, sessionUserId, claims) {
  if (String(sessionUserId || '') !== linkAccount) return 'the callback came in another session';
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(linkAccount));
  if (!user) return 'account removed';
  if (user.oidc_key) return 'account already has single sign-on';
  try {
    const r = db.prepare('UPDATE users SET oidc_key = ? WHERE id = ? AND oidc_key IS NULL').run(claims.key, user.id);
    if (r.changes !== 1) return 'account was bound meanwhile';
  } catch {
    return 'that sign-in is already bound to another account';
  }
  logAudit({ userId: user.id, username: user.username, action: 'update', entityType: 'user', entityId: user.id, details: 'single sign-on bound by hand' });
  return '';
}

module.exports = {
  SSO_HASH,
  BINDING_COOKIE,
  enabled,
  providerTwoFactor,
  warmUp,
  begin,
  finish,
  accountFor,
  bindByHand,
  OIDCError,
  logSignin,
};
