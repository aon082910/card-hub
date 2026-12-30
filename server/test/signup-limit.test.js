// Open sign-up makes at most 5 accounts per address per hour.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, claim, newPassword } = require('./helpers');

test('5 new accounts per address per hour; a refused form does not count', async (t) => {
  const s = await startServer({ portBase: 24800 });
  t.after(() => s.stop());
  const pw = newPassword();
  const cookie = await claim(s, 'aon0829', pw);
  assert.equal((await s.req('PUT', '/api/settings', { cookie, body: { registration_enabled: true } })).status, 204);
  const signUp = (username, password = pw) => s.req('POST', '/api/auth/register', { body: { username, password } });
  for (let i = 0; i < 5; i++) {
    assert.equal((await signUp(`user${i}`)).status, 201);
    assert.equal((await signUp(`user${i}`)).status, 400, 'a taken name');
    assert.equal((await signUp(`short${i}`, 'short')).status, 400, 'a short password');
  }
  const r = await signUp('user5');
  assert.equal(r.status, 429);
  assert.match(r.json.error, /Too many new accounts/);
  assert.equal((await s.req('POST', '/api/auth/login', { body: { username: 'user0', password: pw } })).status, 200, 'sign-in still works');
});
