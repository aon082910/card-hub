// Main-path tests: login and logout, card create/read/update/delete, per-user isolation and the dashboard.
// Spawns the real server on its own temp data folder and port, separate from security.test.js.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// security.test.js uses 18080-18579; stay clear of it because node --test runs files in parallel.
const PORT = 19080 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
let proc, dataDir;

async function req(method, url, { body, cookie, headers = {} } = {}) {
  const r = await fetch(BASE + url, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text, cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}

test.before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cardhub-main-'));
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, SESSION_SECRET: '' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE + '/api/auth/me'); return; } catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  throw new Error('server did not start');
});
test.after(() => { proc.kill(); });

let aliceCookie, bobCookie, cardId;

test('API needs a login', async () => {
  assert.equal((await req('GET', '/api/auth/me')).status, 401);
  assert.equal((await req('GET', '/api/cards')).status, 401);
  assert.equal((await req('GET', '/api/dashboard')).status, 401);
});

test('register, me, logout, then login again', async () => {
  const r = await req('POST', '/api/auth/register', { body: { username: 'alice', password: 'alice-password' } });
  assert.equal(r.status, 201);
  assert.equal(r.json.role, 'member');
  aliceCookie = r.cookie;

  const me = await req('GET', '/api/auth/me', { cookie: aliceCookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.username, 'alice');

  assert.equal((await req('POST', '/api/auth/logout', { cookie: aliceCookie })).status, 204);
  assert.equal((await req('GET', '/api/auth/me', { cookie: aliceCookie })).status, 401);

  assert.equal((await req('POST', '/api/auth/login', { body: { username: 'alice', password: 'wrong-password' } })).status, 401);
  const l = await req('POST', '/api/auth/login', { body: { username: 'alice', password: 'alice-password' } });
  assert.equal(l.status, 200);
  assert.equal(l.json.must_change_password, false);
  aliceCookie = l.cookie;
  assert.equal((await req('GET', '/api/auth/me', { cookie: aliceCookie })).json.username, 'alice');

  // A second registration with the same name is refused.
  assert.equal((await req('POST', '/api/auth/register', { body: { username: 'alice', password: 'another-pass' } })).status, 400);
});

test('create a card, then read it by id and find it in the list', async () => {
  const c = await req('POST', '/api/cards', {
    cookie: aliceCookie,
    body: { player_or_character: 'Ken Griffey Jr.', category: 'sports', set_name: 'Upper Deck', year: 1989, card_number: '1', quantity: 2, current_value: 50 },
  });
  assert.equal(c.status, 201, c.text);
  cardId = c.json.id;
  assert.ok(cardId);

  const g = await req('GET', `/api/cards/${cardId}`, { cookie: aliceCookie });
  assert.equal(g.status, 200);
  assert.equal(g.json.player_or_character, 'Ken Griffey Jr.');
  assert.equal(g.json.values.length, 1, 'starting value is recorded in value history');

  await req('POST', '/api/cards', { cookie: aliceCookie, body: { player_or_character: 'Charizard', category: 'tcg' } });
  const list = await req('GET', '/api/cards?q=Griffey', { cookie: aliceCookie });
  assert.equal(list.status, 200);
  assert.equal(list.json.total, 1);
  assert.equal(list.json.rows[0].id, cardId);
  assert.equal((await req('GET', '/api/cards', { cookie: aliceCookie })).json.total, 2);
});

test('update a card: fields change and a new value adds a history row', async () => {
  const u = await req('PUT', `/api/cards/${cardId}`, { cookie: aliceCookie, body: { current_value: 75, notes: 'graded soon' } });
  assert.equal(u.status, 200, u.text);
  assert.equal(u.json.current_value, 75);
  assert.equal(u.json.notes, 'graded soon');

  const g = await req('GET', `/api/cards/${cardId}`, { cookie: aliceCookie });
  assert.equal(g.json.current_value, 75);
  assert.deepEqual(g.json.values.map((v) => v.value), [50, 75]);

  assert.equal((await req('PUT', `/api/cards/${cardId}`, { cookie: aliceCookie, body: {} })).status, 400, 'empty update is refused');
});

test('dashboard totals follow the cards', async () => {
  const d = await req('GET', '/api/dashboard', { cookie: aliceCookie });
  assert.equal(d.status, 200, d.text);
  assert.equal(d.json.totals.card_lines, 2);
  assert.equal(d.json.totals.total_quantity, 3);
  assert.equal(d.json.totals.total_value, 150, '75 x 2');
});

test('another user cannot see, change or delete the card', async () => {
  const r = await req('POST', '/api/auth/register', { body: { username: 'bob', password: 'bobs-password' } });
  assert.equal(r.status, 201);
  bobCookie = r.cookie;

  assert.equal((await req('GET', '/api/cards', { cookie: bobCookie })).json.total, 0);
  assert.equal((await req('GET', `/api/cards/${cardId}`, { cookie: bobCookie })).status, 404);
  assert.equal((await req('PUT', `/api/cards/${cardId}`, { cookie: bobCookie, body: { notes: 'mine now' } })).status, 404);
  assert.equal((await req('DELETE', `/api/cards/${cardId}`, { cookie: bobCookie })).status, 404);
  const bulk = await req('POST', '/api/cards/bulk', { cookie: bobCookie, body: { ids: [cardId], action: 'delete' } });
  assert.equal(bulk.json.affected, 0);
  assert.equal((await req('GET', '/api/dashboard', { cookie: bobCookie })).json.totals.card_lines, 0);

  // A member cannot use the admin user list either.
  assert.equal((await req('GET', '/api/auth/users', { cookie: bobCookie })).status, 403);

  const g = await req('GET', `/api/cards/${cardId}`, { cookie: aliceCookie });
  assert.equal(g.status, 200);
  assert.equal(g.json.notes, 'graded soon', 'owner sees the card unchanged');
});

test('delete a card, then it is gone', async () => {
  assert.equal((await req('DELETE', `/api/cards/${cardId}`, { cookie: aliceCookie })).status, 204);
  assert.equal((await req('GET', `/api/cards/${cardId}`, { cookie: aliceCookie })).status, 404);
  assert.equal((await req('GET', '/api/cards?q=Griffey', { cookie: aliceCookie })).json.total, 0);
});
