// Single sign-on routes (AoN Sign-In 2.0.1, S-OIDC-1 to S-OIDC-10), mounted at /api/auth/oidc. Every route
// answers 404 while single sign-on is not set up (OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_REDIRECT_URL).
// Start and callback count toward the sign-in limiter under the client address and "(single sign-on)", and
// are logged like a password sign-in, by kind only: never a code, state, nonce or token (S-LOG-1).

const express = require('express');
const { db, logAudit } = require('../db');
const {
  signin, limiter, limitKey, countTry, wrap, clientOf, readCookie, setCookie, startSession, logSignin,
} = require('../signin');
const second = require('../secondStep');
const sso = require('../sso');

const { OIDCError, OIDC_STATE_TTL, SSO_LIMIT_NAME, ssoNeedsSecondStep, PendingFullError } = signin;

const router = express.Router();

router.use((req, res, next) => {
  if (!sso.enabled()) return res.status(404).json({ error: 'Single sign-on is not set up.' });
  next();
});

const SHOWN = {
  provider: 'The provider turned the sign-in down.',
  state: 'That sign-in took too long or was not started here. Try again.',
  binding: 'That sign-in was started in another browser. Try again here.',
};

// Back to the sign-in page with a plain message (never a detail of the failure).
function toLogin(res, message) {
  res.redirect(302, `/login?sso_error=${encodeURIComponent(message)}`);
}

// Sends the browser to the provider, with the binding cookie that ties the answer to this browser (S-OIDC-3).
router.get('/start', wrap(async (req, res) => {
  const { client } = clientOf(req);
  const key = limitKey(client, SSO_LIMIT_NAME);
  const tried = countTry(req, key);
  if (!tried) return toLogin(res, 'Too many failed sign-ins. Try again in 15 minutes.');
  let begun;
  try {
    begun = await sso.begin();
  } catch (err) {
    if (!(err instanceof OIDCError)) throw err;
    logSignin('single sign-on could not start', SSO_LIMIT_NAME, client, err.kind);
    return toLogin(res, 'Single sign-on is not available right now.');
  }
  tried.giveBack(); // a start that works is not a failed try; the callback counts its own
  setCookie(req, res, sso.BINDING_COOKIE, begun.binding, OIDC_STATE_TTL);
  res.redirect(302, begun.url);
}));

// The provider's answer: a sign-in (S-OIDC-4 to S-OIDC-8, S-OIDC-10) or a hand-bind round-trip (S-OIDC-8).
router.get('/callback', wrap(async (req, res) => {
  const { client } = clientOf(req);
  const key = limitKey(client, SSO_LIMIT_NAME);
  setCookie(req, res, sso.BINDING_COOKIE, '', 0);
  const tried = countTry(req, key); // counted until the sign-in or the link is right (S-RATE-5)
  if (!tried) return toLogin(res, 'Too many failed sign-ins. Try again in 15 minutes.');
  let link;
  let claims;
  try {
    ({ claims, link } = await sso.finish(req.query, readCookie(req, sso.BINDING_COOKIE)));
  } catch (err) {
    if (!(err instanceof OIDCError)) throw err;
    logSignin('single sign-on failed', SSO_LIMIT_NAME, client, err.kind);
    return toLogin(res, SHOWN[err.kind] || 'Single sign-on failed. Try again.');
  }

  if (link) {
    // Hand bind: only for the session that started it; makes no session and changes none.
    const why = sso.bindByHand(link, req.session && req.session.userId, claims);
    const user = db.prepare('SELECT username FROM users WHERE id = ?').get(Number(link));
    const name = user ? user.username : `#${link}`;
    if (why) {
      logSignin('single sign-on bind refused', name, client, why);
      return res.redirect(302, `/settings?sso_link=${encodeURIComponent('Single sign-on was not linked: ' + why + '.')}`);
    }
    limiter.success(key);
    logSignin('single sign-on bound by hand', name, client);
    return res.redirect(302, `/settings?sso_link=${encodeURIComponent('Single sign-on is linked to this account.')}`);
  }

  const found = sso.accountFor(claims);
  if (found.refused) {
    logSignin('single sign-on refused', claims.claims.preferred_username || '', client, found.refused);
    return toLogin(res, 'There is no Card-Hub account for that sign-in. Ask the admin.');
  }
  const user = found.user;
  if (user.role === 'admin') {
    // Only a hand-bound admin gets here (S-OIDC-8). Card-Hub's own second step still runs, unless the provider
    // is known to ask for its second factor (OIDC_PROVIDER_2FA).
    if (ssoNeedsSecondStep(true, sso.providerTwoFactor())) {
      if (!second.isOn(user)) {
        logSignin('single sign-on refused', user.username, client, 'admin without the second step');
        return toLogin(res, 'Turn on the second step for this account, or sign in with the password.');
      }
      const adminKey = limitKey(client, user.username);
      const adminTry = countTry(req, adminKey); // counted like the password step (S-2FA-5)
      if (!adminTry) {
        tried.giveBack();
        return toLogin(res, 'Too many failed sign-ins. Try again in 15 minutes.');
      }
      try {
        second.beginStep(req, res, user, 'sso');
      } catch (err) {
        if (!(err instanceof PendingFullError)) throw err;
        adminTry.giveBack();
        tried.giveBack();
        return toLogin(res, 'Too many sign-ins are waiting. Try again in a few minutes.');
      }
      limiter.success(key);
      logSignin('single sign-on ok, waiting for the second step', user.username, client);
      return res.redirect(302, '/login?second_step=1');
    }
  }
  limiter.success(key);
  startSession(req, res, user.id, 'sso');
  logSignin('single sign-on ok', user.username, client);
  logAudit({ userId: user.id, username: user.username, action: 'login', entityType: 'user', entityId: user.id, details: 'single sign-on' });
  res.redirect(302, '/');
}));

// The signed-in account of a password session (S-OIDC-8: never an SSO session).
function passwordAdmin(req, res) {
  if (!req.session || !req.session.userId) {
    res.status(401).json({ error: 'not logged in' });
    return null;
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!user || user.role !== 'admin') {
    res.status(403).json({ error: 'Only an admin account binds single sign-on by hand.' });
    return null;
  }
  if (req.session.kind !== 'password') {
    res.status(403).json({ error: 'Sign in with your password (not single sign-on) to change this.' });
    return null;
  }
  return user;
}

// Hand bind, step 1 (S-OIDC-8): password plus a current authenticator code (a backup code is not enough; the
// second step must be on). Answers the provider address the page then opens; the callback binds.
router.post('/link', wrap(async (req, res) => {
  const user = passwordAdmin(req, res);
  if (!user) return;
  if (user.oidc_key) return res.status(409).json({ error: 'Single sign-on is already linked to this account.' });
  if (!second.isOn(user)) return res.status(409).json({ error: 'Turn on the second step first.' });
  const proof = await second.proveOwner(req, user, req.body || {}, { backupOk: false });
  if (proof.error) return res.status(proof.status).json({ error: proof.error });
  const { client } = clientOf(req);
  const key = limitKey(client, SSO_LIMIT_NAME);
  const tried = countTry(req, key);
  if (!tried) return res.status(429).json({ error: 'Too many failed sign-ins. Try again in 15 minutes.' });
  let begun;
  try {
    begun = await sso.begin(String(user.id));
  } catch (err) {
    if (!(err instanceof OIDCError)) throw err;
    logSignin('single sign-on link could not start', user.username, client, err.kind);
    return res.status(502).json({ error: 'Single sign-on is not available right now.' });
  }
  tried.giveBack();
  setCookie(req, res, sso.BINDING_COOKIE, begun.binding, OIDC_STATE_TTL);
  logSignin('single sign-on link started', user.username, client);
  res.json({ url: begun.url });
}));

// Removing the bind: password plus a current authenticator code, logged (S-OIDC-8).
router.post('/unlink', wrap(async (req, res) => {
  const user = passwordAdmin(req, res);
  if (!user) return;
  if (!user.oidc_key) return res.status(409).json({ error: 'Single sign-on is not linked to this account.' });
  const proof = await second.proveOwner(req, user, req.body || {}, { backupOk: false });
  if (proof.error) return res.status(proof.status).json({ error: proof.error });
  db.prepare('UPDATE users SET oidc_key = NULL WHERE id = ?').run(user.id);
  logSignin('single sign-on unlinked by hand', user.username, clientOf(req).client);
  logAudit({ userId: user.id, username: user.username, action: 'update', entityType: 'user', entityId: user.id, details: 'single sign-on removed by hand' });
  res.status(204).end();
}));

module.exports = router;
