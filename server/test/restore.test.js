// A restore never costs data: a damaged file is refused, and the database it replaces is kept as a backup.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { startServer, claim, newPassword } = require('./helpers');

const stopped = (s, signal) => new Promise((resolve) => {
  if (s.proc.exitCode !== null || s.proc.signalCode !== null) return resolve();
  s.proc.once('exit', resolve);
  s.proc.kill(signal);
});
const names = (file) => {
  const db = new Database(file);
  try { return db.prepare('SELECT player_or_character AS n FROM cards ORDER BY id').all().map((r) => r.n); } finally { db.close(); }
};
const kept = (dataDir) => fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => f.startsWith('pre-restore-') && f.endsWith('.db'));

// A server with card "old", a backup of that, then card "new".
async function setup(portBase) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cardhub-restore-'));
  const s = await startServer({ portBase, dataDir });
  const cookie = await claim(s, 'aon0829', newPassword());
  const add = (name) => s.req('POST', '/api/cards', { cookie, body: { player_or_character: name, notes: 'x'.repeat(3000) } });
  await add('old');
  const { filename } = (await s.req('POST', '/api/backups', { cookie })).json;
  await add('new');
  const backup = fs.readFileSync(path.join(dataDir, 'backups', filename));
  const upload = async (bytes) => {
    const form = new FormData();
    form.append('file', new Blob([bytes]), 'upload.db');
    const r = await fetch(`${s.base}/api/backups/restore-upload`, { method: 'POST', headers: { cookie, 'x-aon-request': '1' }, body: form });
    return { status: r.status, json: await r.json() };
  };
  return { s, cookie, dataDir, filename, backup, upload, live: path.join(dataDir, 'cardhub.db'), pending: path.join(dataDir, 'restore-pending.db') };
}

// Right header, broken pages.
function damaged(backup) {
  const b = Buffer.from(backup);
  b.fill(0xa5, 4096, b.length - 4096);
  return b;
}

test('a damaged or foreign file is refused when it is uploaded', async () => {
  const x = await setup(10200);
  try {
    const foreign = path.join(x.dataDir, 'foreign.db');
    const db = new Database(foreign);
    db.exec('CREATE TABLE something (id INTEGER)');
    db.close();
    assert.equal((await x.upload(x.backup)).status, 200);
    const staged = fs.readFileSync(x.pending);
    const files = { damaged: damaged(x.backup), 'cut off': x.backup.subarray(0, 8192), 'another program': fs.readFileSync(foreign), text: Buffer.from('not a database at all') };
    for (const [name, bytes] of Object.entries(files)) {
      const r = await x.upload(bytes);
      assert.equal(r.status, 400, name);
      assert.ok(r.json.error.length > 10, name);
      assert.deepEqual(fs.readFileSync(x.pending), staged, `${name}: the good file staged before stays`);
    }
    assert.deepEqual(fs.readdirSync(x.dataDir).filter((f) => f.startsWith('restore-')), ['restore-pending.db'], 'no leftovers');
  } finally { await stopped(x.s); }
});

test('a damaged staged file does not replace the database at the start', async () => {
  const x = await setup(10800);
  await stopped(x.s);
  fs.writeFileSync(x.pending, damaged(x.backup));
  const s = await startServer({ portBase: 10800, dataDir: x.dataDir });
  await stopped(s);
  assert.match(s.log, /restore was not applied/);
  assert.equal(fs.existsSync(x.pending), false, 'it is not tried again');
  assert.equal(fs.readdirSync(x.dataDir).filter((f) => /^restore-rejected-.*\.db$/.test(f)).length, 1, 'it is kept aside');
  assert.deepEqual(names(x.live), ['old', 'new']);
});

test('a restore keeps the replaced database, with its newest rows, as a backup that is never pruned', async () => {
  const x = await setup(11400);
  assert.equal((await x.s.req('POST', `/api/backups/${x.filename}/restore`, { cookie: x.cookie })).status, 200);
  await stopped(x.s, 'SIGKILL'); // the newest rows are still only in the -wal file
  assert.ok(fs.statSync(x.live + '-wal').size > 0);

  const s = await startServer({ portBase: 11400, dataDir: x.dataDir });
  try {
    assert.match(s.log, /restored database/);
    const [copy, ...more] = kept(x.dataDir);
    assert.ok(copy);
    assert.equal(more.length, 0);
    const file = path.join(x.dataDir, 'backups', copy);
    assert.deepEqual(names(file), ['old', 'new']);
    const list = await s.req('GET', '/api/cards', { cookie: x.cookie });
    assert.deepEqual(list.json.rows.map((c) => c.player_or_character), ['old']);

    // Old by date and past the retention count, it still stays; ordinary backups are pruned as before.
    fs.utimesSync(file, 1, 1);
    assert.equal((await s.req('PUT', '/api/settings', { cookie: x.cookie, body: { backup_retention: 1 } })).status, 204);
    await s.req('POST', '/api/backups', { cookie: x.cookie });
    const left = (await s.req('GET', '/api/backups', { cookie: x.cookie })).json.map((b) => b.filename);
    assert.equal(left.length, 2);
    assert.ok(left.includes(copy));
  } finally { await stopped(s); }
});

test('a restore works when the live database is missing or broken', async () => {
  const x = await setup(12000);
  await stopped(x.s);
  for (const live of [null, damaged(x.backup)]) {
    fs.writeFileSync(x.pending, x.backup);
    fs.rmSync(x.live);
    if (live) fs.writeFileSync(x.live, live);
    const s = await startServer({ portBase: 12000, dataDir: x.dataDir });
    await stopped(s);
    assert.deepEqual(names(x.live), ['old']);
    if (live) assert.ok(kept(x.dataDir).some((f) => fs.readFileSync(path.join(x.dataDir, 'backups', f)).equals(live)), 'the broken one is kept as it was');
  }
});
