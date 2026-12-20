// Single sign-on with OpenID Connect (AoN Sign-In 2.0.1, section 11, S-OIDC-*). Off until OIDC_ISSUER,
// OIDC_CLIENT_ID and OIDC_REDIRECT_URL are set (plus OIDC_CLIENT_SECRET for a confidential client): until then
// the sign-in page shows no button and the routes answer 404. The module does no HTTP; this file fetches the
// provider's discovery document and posts to its token endpoint, never following redirects.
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

const { OIDC, OIDCError, checkDiscovery, idTokenFrom } = signin;

// The password hash of an account made for single sign-on: no password verifies against it, and it is not ''
// (which means "waiting for a setup code"), so the setup code can never claim such an account.
const SSO_HASH = '!sso';
const BINDING_COOKIE = 'cardhub_oidc';
const DISCOVERY_MAX_AGE = 6 * 60 * 60 * 1000;

const yes = (v) => /^(1|true|yes|on)$/i.test(String(v || '').trim());

function config() {
  return {
    issuer: String(process.env.OIDC_ISSUER || '').trim(),
    clientId: String(process.env.OIDC_CLIENT_ID || '').trim(),
    clientSecret: String(process.env.OIDC_CLIENT_SECRET || ''),
    redirectUrl: String(process.env.OIDC_REDIRECT_URL || '').trim(),
    // S-OIDC-8, S-OIDC-10: on only when this app's client at the provider requires the provider's second
    // factor (Authelia: authorization_policy: two_factor). Then a hand-bound admin's SSO sign-in skips
    // Card-Hub's own second step.
    providerTwoFactor: yes(process.env.OIDC_PROVIDER_2FA),
  };
}

function enabled() {
  const c = config();
  return Boolean(c.issuer && c.clientId && c.redirectUrl);
}

// One OIDC object for the life of the process (it keeps the pending sign-ins); its authorization endpoint
// comes from discovery, read again after DISCOVERY_MAX_AGE.
let provider = null; // { oidc, tokenEndpoint, loadedAt }

async function getJSON(url, init) {
  const r = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) });
  let body = null;
  try { body = await r.json(); } catch { /* not JSON */ }
  return { ok: r.ok, status: r.status, body };
}

/** The checked provider (S-OIDC-6). Throws OIDCError('discovery') when it cannot be read or does not pass. */
async function getProvider() {
  const c = config();
  if (provider && Date.now() - provider.loadedAt < DISCOVERY_MAX_AGE) return provider;
  let doc;
  try {
    const r = await getJSON(`${c.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`, { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    doc = r.body;
  } catch {
    throw new OIDCError('discovery');
  }
  checkDiscovery(c.issuer, doc);
  if (provider) {
    provider.oidc.authorizationEndpoint = doc.authorization_endpoint;
    provider.tokenEndpoint = doc.token_endpoint;
    provider.loadedAt = Date.now();
  } else {
    provider = {
      oidc: new OIDC({ issuer: c.issuer, clientId: c.clientId, redirectUrl: c.redirectUrl, authorizationEndpoint: doc.authorization_endpoint }),
      tokenEndpoint: doc.token_endpoint,
      loadedAt: Date.now(),
    };
  }
  return provider;
}

/** Reads the discovery document at start, so a wrong setting shows in the log early. Never fails the start. */
async function warmUp() {
  if (!enabled()) {
    console.log('Card-Hub: single sign-on is off (OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_REDIRECT_URL are not all set).');
    return;
  }
  try {
    await getProvider();
    console.log(`Card-Hub: single sign-on is on (provider ${config().issuer}).`);
  } catch (err) {
    console.log(`Card-Hub: single sign-on provider could not be read (${err.kind || 'error'}); will try again at the next sign-in.`);
  }
}

/**
 * The provider's answer (S-OIDC-4, S-OIDC-5): checks the callback, trades the code at the token endpoint and
 * checks the ID token. Returns { cb, claims }. Throws OIDCError (log its kind only, never the values, S-LOG-1).
 */
async function finish(query, binding) {
  const p = await getProvider();
  const cb = p.oidc.callback(query, binding);
  const form = p.oidc.tokenForm(cb);
  const secret = config().clientSecret;
  if (secret) form.set('client_secret', secret); // client_secret_post, as Model-Hub
  let r;
  try {
    r = await getJSON(p.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    });
  } catch {
    throw new OIDCError('token');
  }
  if (!r.ok) throw new OIDCError('token');
  const claims = p.oidc.checkIDToken(idTokenFrom(r.body), cb);
  return { cb, claims };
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
  config,
  enabled,
  getProvider,
  warmUp,
  finish,
  accountFor,
  bindByHand,
  OIDCError,
  logSignin,
};
