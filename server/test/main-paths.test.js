// Main-path tests: login and logout, card create/read/update/delete, per-user isolation and the dashboard.
// Spawns the real server on its own temp data folder and port, separate from security.test.js.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, claim, newPassword } = require('./helpers');

// security.test.js uses 18080-18579; stay clear of it because node --test runs files in parallel.
let s;
let adminCookie;
const req = (...a) => s.req(...a);
test.before(async () => {
  s = await startServer({ portBase: 19080 });
  // Registration is off by default (S-ACCT-4): claim the first account, then let members sign up.
  adminCookie = await claim(s, 'aon0829', newPassword());
  const r = await req('PUT', '/api/settings', { cookie: adminCookie, body: { registration_enabled: true } });
  if (r.status !== 204) throw new Error('could not turn registration on: ' + r.text);
});
test.after(() => { s.stop(); });

let aliceCookie, bobCookie, cardId;
const alicePw = newPassword();

test('API needs a login', async () => {
  assert.equal((await req('GET', '/api/auth/me')).status, 401);
  assert.equal((await req('GET', '/api/cards')).status, 401);
  assert.equal((await req('GET', '/api/dashboard')).status, 401);
});

test('register, me, logout, then login again', async () => {
  const r = await req('POST', '/api/auth/register', { body: { username: 'alice', password: alicePw } });
  assert.equal(r.status, 201);
  assert.equal(r.json.role, 'member');
  aliceCookie = r.cookie;

  const me = await req('GET', '/api/auth/me', { cookie: aliceCookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.username, 'alice');

  assert.equal((await req('POST', '/api/auth/logout', { cookie: aliceCookie })).status, 204);
  assert.equal((await req('GET', '/api/auth/me', { cookie: aliceCookie })).status, 401);

  assert.equal((await req('POST', '/api/auth/login', { body: { username: 'alice', password: 'wrong-password-x' } })).status, 401);
  const l = await req('POST', '/api/auth/login', { body: { username: 'alice', password: alicePw } });
  assert.equal(l.status, 200);
  assert.equal(l.json.must_change_password, false);
  aliceCookie = l.cookie;
  assert.equal((await req('GET', '/api/auth/me', { cookie: aliceCookie })).json.username, 'alice');

  // A second registration with the same name is refused.
  assert.equal((await req('POST', '/api/auth/register', { body: { username: 'alice', password: newPassword() } })).status, 400);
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
  const r = await req('POST', '/api/auth/register', { body: { username: 'bob', password: newPassword() } });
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

test('/api/v1: personal tokens read the owner\'s cards, as before (S-TOK-1)', async () => {
  const c = await req('POST', '/api/cards', { cookie: aliceCookie, body: { player_or_character: 'Pikachu', category: 'tcg', current_value: 5 } });
  const made = await req('POST', '/api/api-tokens', { cookie: aliceCookie, body: { label: 'dash' } });
  assert.equal(made.status, 201);
  const token = made.json.token;
  assert.match(token, /^ch_[A-Za-z0-9_-]{43}$/);

  // The list never shows the token again, only its last 4 characters.
  const list = await req('GET', '/api/api-tokens', { cookie: aliceCookie });
  assert.equal(list.json.length, 1);
  assert.equal(list.json[0].token, undefined);
  assert.equal(list.json[0].hint, token.slice(-4));
  assert.equal(list.json[0].last_used_at, null);

  const auth = { authorization: `Bearer ${token}` };
  const cards = await req('GET', '/api/v1/cards', { headers: auth });
  assert.equal(cards.status, 200);
  const own = (await req('GET', '/api/cards', { cookie: aliceCookie })).json.rows.map((x) => x.id).sort();
  assert.deepEqual(cards.json.map((x) => x.id).sort(), own);
  assert.ok(own.includes(c.json.id));
  assert.equal((await req('GET', `/api/v1/cards/${c.json.id}`, { headers: auth })).json.player_or_character, 'Pikachu');
  assert.equal((await req('GET', '/api/v1/dashboard', { headers: auth })).json.card_lines, own.length);
  assert.equal((await req('GET', `/api/v1/cards?token=${encodeURIComponent(token)}`)).status, 200, '?token= still works');
  assert.ok((await req('GET', '/api/api-tokens', { cookie: aliceCookie })).json[0].last_used_at);

  // Another user's token does not see Alice's card; no token, a wrong one or a cookie alone are refused.
  const bt = await req('POST', '/api/api-tokens', { cookie: bobCookie, body: {} });
  assert.equal((await req('GET', `/api/v1/cards/${c.json.id}`, { headers: { authorization: `Bearer ${bt.json.token}` } })).status, 404);
  assert.equal((await req('GET', '/api/v1/cards')).status, 401);
  assert.equal((await req('GET', '/api/v1/cards', { headers: { authorization: 'Bearer ch_wrong' } })).status, 401);
  assert.equal((await req('GET', '/api/v1/cards', { cookie: aliceCookie })).status, 401);
  // Read-only: no writes on /api/v1.
  assert.equal((await req('POST', '/api/v1/cards', { headers: auth, body: { player_or_character: 'x' } })).status, 404);

  // Revoked tokens stop working.
  assert.equal((await req('DELETE', `/api/api-tokens/${made.json.id}`, { cookie: aliceCookie })).status, 204);
  assert.equal((await req('GET', '/api/v1/cards', { headers: auth })).status, 401);
});

test('/api/public: share links work without a login, as before', async () => {
  const link = await req('POST', '/api/share', { cookie: aliceCookie, body: { kind: 'collection', label: 'mine' } });
  assert.equal(link.status, 201, link.text);
  const pub = await req('GET', `/api/public/share/${link.json.token}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.json.label, 'mine');
  assert.ok(pub.json.cards.some((x) => x.player_or_character === 'Pikachu'));
  assert.equal(pub.json.cards[0].cost_basis, undefined, 'no private fields');
  assert.equal((await req('GET', '/api/public/share/not-a-token')).status, 404);
});
