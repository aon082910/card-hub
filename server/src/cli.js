#!/usr/bin/env node
// Card-Hub commands run on the machine itself (AoN Sign-In S-SETUP-7).
//
//   docker exec <container> node src/cli.js reset-password [username]
//   (outside Docker, from the server folder: node src/cli.js reset-password [username])
//
// reset-password clears the account's password and ends all of its sessions. It cannot print a setup
// code: the code lives only in the running server's memory. The server notices the cleared password
// (on its next health check or sign-in page request) and prints a new setup code to its log.
// Without a username it resets the first admin account. It also turns the account's second step off
// (authenticator secret and backup codes) and removes its single sign-on link (AoN Sign-In S-SETUP-7), so the
// setup code is the one way back in. Single sign-on accounts have no password here and are refused.

const fs = require('fs');
const path = require('path');

process.env.CARDHUB_CLI = '1'; // db.js: never apply a staged backup restore under a running server

function usage() {
  console.log('Usage: node src/cli.js reset-password [username]');
  process.exit(2);
}

// docker exec runs as root by default. Become the owner of the database first, so any file SQLite
// creates (the -wal and -shm files) stays writable for the server, which runs as PUID:PGID.
function dropRoot() {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data');
  let st;
  try { st = fs.statSync(path.join(dataDir, 'cardhub.db')); } catch { return; }
  if (st.uid === 0) return;
  process.setgid(st.gid);
  process.setuid(st.uid);
}

function resetPassword(username) {
  const { db } = require('./db');
  const user = username
    ? db.prepare('SELECT id, username FROM users WHERE username = ?').get(username)
    : db.prepare("SELECT id, username FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get();
  if (!user) {
    console.error(username ? `No account named "${username}".` : 'No admin account found.');
    process.exit(1);
  }
  if (db.prepare('SELECT source FROM users WHERE id = ?').get(user.id).source === 'sso') {
    console.error(`"${user.username}" signs in with single sign-on and has no password here. Remove the account in Settings instead.`);
    process.exit(1);
  }
  db.transaction(() => {
    db.prepare(`UPDATE users SET password_hash = '', must_change_password = 0, totp_secret = NULL, totp_pending = NULL,
                totp_last_step = 0, backup_codes = NULL, oidc_key = NULL WHERE id = ?`).run(user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  })();
  db.prepare('INSERT INTO audit_log (user_id, username, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?, ?)')
    .run(null, 'cli', 'update', 'user', user.id, 'reset-password');
  console.log(`The password of "${user.username}" is cleared and its sessions are ended. Its second step and any single sign-on link are removed.`);
  console.log('The server log shows a new setup code within a minute (Unraid: Docker > Card-Hub > Logs).');
  console.log('Open the sign-in page from your local network, choose "Set a password with a setup code",');
  console.log('and enter the username, the code and a new password.');
}

const [cmd, arg] = process.argv.slice(2);
if (cmd !== 'reset-password') usage();
dropRoot();
resetPassword(arg);
