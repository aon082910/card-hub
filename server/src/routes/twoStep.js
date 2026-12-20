// The signed-in account's own second step (AoN Sign-In 2.0.1, S-2FA-2 to S-2FA-4, S-2FA-7): set up an
// authenticator app, turn it off, make a new set of backup codes. Mounted at /api/auth/2fa.
// Single sign-on accounts have no password here and never use it (S-OIDC-10): the provider asks for its own.

const express = require('express');
const QRCode = require('qrcode');
const { db, logAudit } = require('../db');
const { clientOf, logSignin } = require('../signin');
const second = require('../secondStep');

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const router = express.Router();

// The account of this session; only local password accounts may change a second step.
function ownAccount(req, res) {
  if (!req.session || !req.session.userId) {
    res.status(401).json({ error: 'not logged in' });
    return null;
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  if (!user || !user.password_hash) {
    res.status(401).json({ error: 'not logged in' });
    return null;
  }
  if (user.source === 'sso') {
    res.status(400).json({ error: 'This account signs in with single sign-on; its second step is at the provider.' });
    return null;
  }
  return user;
}

function log(user, req, what) {
  logSignin(what, user.username, clientOf(req).client);
  logAudit({ userId: user.id, username: user.username, action: 'update', entityType: 'user', entityId: user.id, details: what });
}

// Step 1 of turning it on: a new secret, shown once as text and as a QR code of its otpauth:// address.
router.post('/begin', wrap(async (req, res) => {
  const user = ownAccount(req, res);
  if (!user) return;
  if (second.isOn(user)) return res.status(409).json({ error: 'The second step is already on.' });
  const { secret, uri } = second.beginEnrolment(user);
  let qr = null;
  try {
    qr = await QRCode.toString(uri, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
  } catch { /* the secret can still be typed in */ }
  res.json({ secret, uri, qr });
}));

// Step 2: the first working code turns it on; the backup codes are shown once.
router.post('/enable', (req, res) => {
  const user = ownAccount(req, res);
  if (!user) return;
  const codes = second.confirmEnrolment(user, (req.body || {}).code);
  if (!codes) return res.status(400).json({ error: 'That code is not right. Check the time on your phone and try the next code.' });
  log(user, req, 'second step turned on');
  res.json({ backup_codes: codes });
});

// Turning it off needs the password and a current code or a backup code (S-2FA-3).
router.post('/disable', wrap(async (req, res) => {
  const user = ownAccount(req, res);
  if (!user) return;
  if (!second.isOn(user)) return res.status(409).json({ error: 'The second step is not on.' });
  // A hand-bound admin's single sign-on depends on it (S-OIDC-8): unlink single sign-on first.
  if (user.oidc_key) return res.status(409).json({ error: 'Remove the single sign-on link first.' });
  const proof = await second.proveOwner(req, user, req.body || {});
  if (proof.error) return res.status(proof.status).json({ error: proof.error });
  second.turnOff(user.id);
  log(user, req, 'second step turned off');
  res.status(204).end();
}));

// A new set of 10 backup codes replaces the old one (S-2FA-4), with the same proof as turning it off.
router.post('/backup-codes', wrap(async (req, res) => {
  const user = ownAccount(req, res);
  if (!user) return;
  if (!second.isOn(user)) return res.status(409).json({ error: 'The second step is not on.' });
  const proof = await second.proveOwner(req, user, req.body || {});
  if (proof.error) return res.status(proof.status).json({ error: proof.error });
  const codes = second.newBackupCodes(user);
  log(user, req, 'new set of backup codes made');
  res.json({ backup_codes: codes });
}));

module.exports = router;
