// The second step with an authenticator app (AoN Sign-In 2.0.1, section 12, S-2FA-*): the secret at rest,
// the code check with its replay guard, backup codes and the pending second step after a right password.
// Optional per account: it is on when users.totp_secret is set. Single sign-on accounts never use it.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { db, DATA_DIR } = require('./db');
const { signin, logSignin, setCookie, readCookie, limiter, limitKey, clientOf } = require('./signin');

const { SecondStep, totpVerify, useBackupCode } = signin;

const STEP_COOKIE = 'cardhub_2fa';

// S-2FA-5: pending second steps (5 minutes, 5 wrong codes), keyed by a random token in an HttpOnly cookie.
const steps = new SecondStep();

// ---- Secret at rest (S-2FA-2) --------------------------------------------------------------------------
// AES-256-GCM with a random 12-byte nonce per secret and the account id as associated data, so a sealed
// secret copied to another account does not open. The 32-byte key lives in its own file, outside the
// database (CARDHUB_KEY_FILE, default <data folder>/totp.key, owner-only), made at the first start. A database
// backup alone cannot open the secrets. If the key file is lost, sign in with a backup code and set the
// authenticator up again, or use reset-password.

const KEY_FILE = process.env.CARDHUB_KEY_FILE || path.join(DATA_DIR, 'totp.key');
let key = null;

function loadKey() {
  if (key) return key;
  try {
    key = fs.readFileSync(KEY_FILE);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    const fresh = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
    try {
      fs.writeFileSync(KEY_FILE, fresh, { mode: 0o600, flag: 'wx' });
      console.log(`Card-Hub: made the key file for authenticator secrets (${KEY_FILE}). Back it up with the data folder.`);
      key = fresh;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      key = fs.readFileSync(KEY_FILE); // another process made it meanwhile
    }
  }
  if (key.length !== 32) {
    key = null;
    throw new Error(`the key file ${KEY_FILE} is not 32 bytes`);
  }
  return key;
}

const aad = (userId) => Buffer.from(`user:${userId}`, 'utf8');

/** Seals a base32 secret for one account: base64 of nonce, ciphertext and tag. */
function seal(userId, secret) {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', loadKey(), nonce);
  c.setAAD(aad(userId));
  const body = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
  return Buffer.concat([nonce, body, c.getAuthTag()]).toString('base64');
}

/** Opens a sealed secret, or returns null (wrong key file, another account's secret, damaged value). */
function unseal(userId, sealed) {
  try {
    const raw = Buffer.from(String(sealed || ''), 'base64');
    if (raw.length < 12 + 16 + 1) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', loadKey(), raw.subarray(0, 12));
    d.setAAD(aad(userId));
    d.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// ---- Codes --------------------------------------------------------------------------------------------

const nowSec = () => Date.now() / 1000;

function backupHashes(row) {
  try {
    const list = JSON.parse(row.backup_codes || '[]');
    return Array.isArray(list) ? list.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * Checks an authenticator code for the account and saves its step in the same write (S-2FA-1): the UPDATE
 * only changes the row while the stored step is older, so the same code never works twice, also when two
 * checks race. Returns true for an accepted code.
 */
function useTotpCode(userId, code) {
  const row = db.prepare('SELECT id, totp_secret, totp_last_step FROM users WHERE id = ?').get(userId);
  if (!row || !row.totp_secret) return false;
  const secret = unseal(row.id, row.totp_secret);
  if (!secret) return false;
  const step = totpVerify(secret, String(code ?? ''), row.totp_last_step, nowSec());
  if (step === null) return false;
  const r = db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ? AND totp_secret = ?')
    .run(step, row.id, step, row.totp_secret);
  return r.changes === 1;
}

/** Uses up a backup code (S-2FA-4): removed in a write that only succeeds on the set it was checked against. */
function useBackup(userId, code) {
  const row = db.prepare('SELECT id, totp_secret, backup_codes FROM users WHERE id = ?').get(userId);
  if (!row || !row.totp_secret || !row.backup_codes) return false;
  const { ok, rest } = useBackupCode(String(code ?? ''), backupHashes(row));
  if (!ok) return false;
  const r = db.prepare('UPDATE users SET backup_codes = ? WHERE id = ? AND backup_codes = ?')
    .run(JSON.stringify(rest), row.id, row.backup_codes);
  return r.changes === 1;
}

/** An authenticator code or else a backup code. Returns 'code', 'backup code' or null (wrong). */
function checkCode(userId, code) {
  if (useTotpCode(userId, code)) return 'code';
  if (useBackup(userId, code)) return 'backup code';
  return null;
}

function isOn(user) {
  return Boolean(user && user.totp_secret);
}

function backupCodesLeft(user) {
  return isOn(user) ? backupHashes(user).length : 0;
}

// ---- Turning it on and off (S-2FA-2, S-2FA-3, S-2FA-4) --------------------------------------------------

/** Starts setting up an authenticator: a new secret, kept sealed as pending until its first code works. */
function beginEnrolment(user) {
  const secret = signin.newTOTPSecret();
  db.prepare('UPDATE users SET totp_pending = ? WHERE id = ?').run(seal(user.id, secret), user.id);
  return { secret, uri: signin.totpURI('Card-Hub', user.username, secret) };
}

/**
 * Finishes setting up: the first working code turns the second step on, its step becomes the last used step,
 * and a new set of backup codes is made. Returns the codes (shown once), or null for a wrong code.
 */
function confirmEnrolment(user, code) {
  const row = db.prepare('SELECT id, totp_pending, totp_secret FROM users WHERE id = ?').get(user.id);
  if (!row || !row.totp_pending || row.totp_secret) return null;
  const secret = unseal(row.id, row.totp_pending);
  if (!secret) return null;
  const step = totpVerify(secret, String(code ?? ''), 0, nowSec());
  if (step === null) return null;
  const { codes, hashes } = signin.newBackupCodes();
  const r = db.prepare(`UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_last_step = ?, backup_codes = ?
                        WHERE id = ? AND totp_pending = ? AND totp_secret IS NULL`)
    .run(step, JSON.stringify(hashes), row.id, row.totp_pending);
  return r.changes === 1 ? codes : null;
}

/** A new set of backup codes replaces the old one (S-2FA-4). Returns the codes, shown once. */
function newBackupCodes(user) {
  const { codes, hashes } = signin.newBackupCodes();
  db.prepare('UPDATE users SET backup_codes = ? WHERE id = ? AND totp_secret IS NOT NULL').run(JSON.stringify(hashes), user.id);
  return codes;
}

/** Turns the second step off and forgets the secret and backup codes. */
function turnOff(userId) {
  db.prepare('UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_last_step = 0, backup_codes = NULL WHERE id = ?').run(userId);
}

// ---- The pending second step after a right password (S-2FA-5) -------------------------------------------

// The pending step remembers the account and how the sign-in started ('password', or 'sso' for a hand-bound
// admin's single sign-on, S-OIDC-8), so the session made after the code has the right kind.
function beginStep(req, res, user, kind = 'password') {
  const token = steps.begin(`${user.id}|${kind}`); // throws PendingFullError when 10000 sign-ins wait
  setCookie(req, res, STEP_COOKIE, token, signin.SECOND_STEP_TTL);
  return token;
}

/** { id, kind } of a pending step's account, or null. */
function parsePending(who) {
  const m = /^(\d+)\|(password|sso)$/.exec(String(who || ''));
  return m ? { id: Number(m[1]), kind: m[2] } : null;
}

function stepToken(req) {
  return readCookie(req, STEP_COOKIE);
}

function endStepCookie(req, res) {
  setCookie(req, res, STEP_COOKIE, '', 0);
}

/**
 * S-2FA-3, S-OIDC-8: the signed-in account proves itself with its password and a current authenticator code
 * (or a backup code, when backupOk) before it changes its second step or its single sign-on bind, so a
 * browser left open is not enough. Wrong tries count toward the sign-in limiter. Returns
 * { kind: 'code' | 'backup code' } or { status, error } for the answer.
 */
async function proveOwner(req, user, { password, code }, { backupOk = true } = {}) {
  const { client } = clientOf(req);
  const key = limitKey(client, user.username);
  if (limiter.blocked(key)) return { status: 429, error: 'Too many failed tries. Try again in 15 minutes.' };
  if (typeof password !== 'string' || typeof code !== 'string') return { status: 400, error: 'password and code required' };
  const ok = user.source !== 'sso' && user.password_hash && (await signin.verify(password, user.password_hash)).ok;
  let kind = null;
  if (ok) kind = useTotpCode(user.id, code) ? 'code' : backupOk && useBackup(user.id, code) ? 'backup code' : null;
  if (!kind) {
    limiter.fail(key);
    logSignin('account check failed', user.username, client, 'wrong password or code');
    return { status: 401, error: 'The password or the code is not right.' };
  }
  limiter.success(key);
  if (kind === 'backup code') logSignin('backup code used', user.username, client);
  return { kind };
}

module.exports = {
  proveOwner,
  STEP_COOKIE,
  KEY_FILE,
  steps,
  loadKey,
  seal,
  unseal,
  useTotpCode,
  checkCode,
  isOn,
  backupCodesLeft,
  beginEnrolment,
  confirmEnrolment,
  newBackupCodes,
  turnOff,
  beginStep,
  parsePending,
  stepToken,
  endStepCookie,
  logSignin,
};
