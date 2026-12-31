// Restoring a database backup. A restore is staged as restore-pending.db and swapped in at the next start,
// before anything opens the database (see db.js). Used by db.js, so it must not require it.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const KEPT_PREFIX = 'pre-restore-';
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function removeDb(file) {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
}

// Why the file cannot be restored, or null when it is a sound Card-Hub database.
function problemWith(file) {
  let db;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const [first] = db.pragma('integrity_check(1)');
    if (!first || first.integrity_check !== 'ok') return 'That database file is damaged.';
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cards'").get()) return 'That file is not a Card-Hub database.';
    return null;
  } catch {
    return 'That file is not a readable SQLite database, or it is damaged.';
  } finally {
    if (db) db.close();
    for (const suffix of ['-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  }
}

// Writes the backup next to the database and checks it there. Only a sound one becomes the pending restore.
function stageRestore(dataDir, buffer) {
  const tmp = path.join(dataDir, 'restore-check.db');
  removeDb(tmp);
  try {
    fs.writeFileSync(tmp, buffer);
    const problem = problemWith(tmp);
    if (!problem) fs.renameSync(tmp, path.join(dataDir, 'restore-pending.db'));
    return problem;
  } finally {
    removeDb(tmp);
  }
}

// At the start: swaps the pending restore in. The database it replaces is moved to the backups folder first, so
// the data is never gone, also when the start is cut off half way.
function applyPendingRestore(dataDir, dbPath) {
  const pending = path.join(dataDir, 'restore-pending.db');
  if (!fs.existsSync(pending)) return;
  const problem = problemWith(pending);
  if (problem) {
    const aside = path.join(dataDir, `restore-rejected-${stamp()}.db`);
    fs.renameSync(pending, aside);
    console.error(`Card-Hub: the staged restore was not applied, the database is unchanged. ${problem} The file is kept as ${aside}`);
    return;
  }

  const backups = path.join(dataDir, 'backups');
  fs.mkdirSync(backups, { recursive: true });
  const kept = path.join(backups, `${KEPT_PREFIX}${stamp()}.db`);
  if (fs.existsSync(dbPath)) {
    // Bring rows that are still only in the -wal file into the database file. A database too broken for that is
    // kept as it is, together with its -wal file.
    try {
      const live = new Database(dbPath);
      try { live.pragma('wal_checkpoint(TRUNCATE)'); } finally { live.close(); }
    } catch (e) {
      console.error(`Card-Hub: the replaced database could not be opened (${e.message}); it is kept as it is`);
    }
  }
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) fs.renameSync(dbPath + suffix, kept + suffix);
  }
  fs.renameSync(pending, dbPath);
  console.log('Card-Hub: restored database from a staged backup');
  if (fs.existsSync(kept)) console.log(`Card-Hub: the replaced database is kept as ${kept}`);
}

module.exports = { KEPT_PREFIX, stageRestore, applyPendingRestore, removeDb };
