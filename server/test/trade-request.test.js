// Completing a trade between friends: the other side gets a clean copy, and the giver keeps the line with its
// cost, notes and history, one copy smaller.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, claim, newPassword } = require('./helpers');

async function setup(t, portBase) {
  const s = await startServer({ portBase });
  t.after(() => s.stop());
  const admin = await claim(s, 'aon0829', newPassword());
  await s.req('PUT', '/api/settings', { cookie: admin, body: { registration_enabled: true } });
  const user = async (username) => {
    const r = await s.req('POST', '/api/auth/register', { body: { username, password: newPassword() } });
    assert.equal(r.status, 201, r.text);
    const cookie = r.cookie;
    const { id } = (await s.req('GET', '/api/auth/me', { cookie })).json;
    return { id, cookie, call: (method, url, body) => s.req(method, url, { cookie, body }) };
  };
  const alice = await user('alice');
  const bob = await user('bob');
  const f = await alice.call('POST', '/api/friends', { username: 'bob' });
  assert.equal((await bob.call('POST', `/api/friends/${f.json.id}/accept`)).status, 200);
  const agree = async (offered, requested) => {
    const r = await alice.call('POST', '/api/trade-requests', { recipientId: bob.id, offered_card_ids: offered, requested_card_ids: requested });
    assert.equal(r.status, 201, r.text);
    assert.equal((await bob.call('POST', `/api/trade-requests/${r.json.id}/accept`)).status, 200);
    return r.json.id;
  };
  return { s, alice, bob, agree };
}

test('a completed trade gives a clean copy and keeps the private data with the giver', async (t) => {
  const { s, alice, bob, agree } = await setup(t, 13800);
  const mine = (await alice.call('POST', '/api/cards', {
    player_or_character: 'Alpha', set_name: 'Test Set', card_number: '7', category: 'tcg', quantity: 3, cost_basis: 90, notes: 'secret note',
    storage_location: 'Box 1', tags: 'private', purchase_source: 'a shop', purchase_date: '2026-01-02', is_consigned: 1, consignor_name: 'Someone',
    current_value: 12, for_trade: 1, status: 'listed',
  })).json;
  await alice.call('POST', '/api/sales', { card_id: mine.id, quantity_sold: 1, sale_price: 40 });
  const form = new FormData();
  form.append('image', new Blob(['image bytes'], { type: 'image/png' }), 'front.png');
  const up = await fetch(`${s.base}/api/cards/${mine.id}/images`, { method: 'POST', headers: { cookie: alice.cookie, 'x-aon-request': '1' }, body: form });
  assert.equal(up.status, 201);
  const theirs = (await bob.call('POST', '/api/cards', { player_or_character: 'Beta', quantity: 1, cost_basis: 5, for_trade: 1 })).json;

  const id = await agree([mine.id], [theirs.id]);
  assert.equal((await bob.call('POST', `/api/trade-requests/${id}/complete`)).status, 200);

  const got = (await bob.call('GET', '/api/cards?q=Alpha')).json.rows;
  assert.equal(got.length, 1);
  const copy = (await bob.call('GET', `/api/cards/${got[0].id}`)).json;
  assert.notEqual(copy.id, mine.id);
  assert.deepEqual([copy.set_name, copy.card_number, copy.category, copy.quantity, copy.current_value, copy.status, copy.for_trade], ['Test Set', '7', 'tcg', 1, 12, 'owned', 0]);
  for (const f of ['cost_basis', 'notes', 'storage_location', 'tags', 'purchase_source', 'purchase_date', 'consignor_name']) assert.equal(copy[f], null, f);
  assert.equal(copy.is_consigned, 0);
  assert.equal(copy.sales.length, 0);
  assert.equal((await bob.call('GET', '/api/sales')).json.length, 0, 'the sales of the giver stay with the giver');

  const left = (await alice.call('GET', `/api/cards/${mine.id}`)).json;
  assert.deepEqual([left.quantity, left.status, left.cost_basis, left.notes, left.sales.length], [1, 'listed', 90, 'secret note', 1]);
  const trades = (await alice.call('GET', '/api/trades')).json;
  assert.deepEqual(trades.map((x) => [x.card_id, x.direction, x.quantity, x.counterparty]), [[mine.id, 'out', 1, 'bob']]);

  // The single copy Bob gave away: gone from what friends see, and Alice has her own.
  const gave = (await bob.call('GET', `/api/cards/${theirs.id}`)).json;
  assert.deepEqual([gave.quantity, gave.status, gave.for_trade], [0, 'sold', 0]);
  assert.equal((await alice.call('GET', '/api/cards?q=Beta')).json.total, 1);

  // Each side has its own image file: the giver deleting the card leaves the other one.
  assert.equal(copy.images.length, 1);
  assert.notEqual(copy.images[0].filename, left.images[0].filename);
  assert.equal((await alice.call('DELETE', `/api/cards/${mine.id}`)).status, 204);
  assert.equal((await s.req('GET', `/images/${copy.images[0].filename}`)).status, 200);

  assert.equal((await alice.call('POST', `/api/trade-requests/${id}/complete`)).status, 404, 'only once');
});

test('a trade with a card that is no longer there moves nothing', async (t) => {
  const { alice, bob, agree } = await setup(t, 13200);
  const a = (await alice.call('POST', '/api/cards', { player_or_character: 'Alpha', quantity: 1 })).json;
  const b = (await bob.call('POST', '/api/cards', { player_or_character: 'Beta', quantity: 1 })).json;
  const id = await agree([a.id], [b.id]);
  assert.equal((await bob.call('POST', '/api/sales', { card_id: b.id, sale_price: 1 })).status, 201);
  const r = await alice.call('POST', `/api/trade-requests/${id}/complete`);
  assert.equal(r.status, 409, r.text);
  assert.match(r.json.error, /Beta/);
  assert.equal((await alice.call('GET', `/api/cards/${a.id}`)).json.quantity, 1);
  assert.equal((await bob.call('GET', '/api/cards')).json.total, 1);
  assert.equal((await alice.call('GET', '/api/trade-requests')).json[0].status, 'accepted');
});
