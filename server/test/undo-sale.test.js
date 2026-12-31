// Deleting a sale or an outgoing trade gives the copies back, and quantities that cannot be right are refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, claim, newPassword } = require('./helpers');

async function setup(t, portBase) {
  const s = await startServer({ portBase });
  t.after(() => s.stop());
  const cookie = await claim(s, 'aon0829', newPassword());
  const call = (method, url, body) => s.req(method, url, { cookie, body });
  const card = (await call('POST', '/api/cards', { player_or_character: 'Test card', quantity: 3 })).json;
  const state = async () => {
    const { json } = await call('GET', `/api/cards/${card.id}`);
    return [json.quantity, json.status];
  };
  return { call, card, state };
}

test('deleting a sale gives back the quantity and the status', async (t) => {
  const { call, card, state } = await setup(t, 16800);
  const first = await call('POST', '/api/sales', { card_id: card.id, quantity_sold: '1', sale_price: 5 });
  const rest = await call('POST', '/api/sales', { card_id: card.id, quantity_sold: '2', sale_price: 9 });
  assert.deepEqual(await state(), [0, 'sold']);
  assert.equal((await call('DELETE', `/api/sales/${rest.json.id}`)).status, 204);
  assert.deepEqual(await state(), [2, 'owned']);
  assert.equal((await call('DELETE', `/api/sales/${first.json.id}`)).status, 204);
  assert.deepEqual(await state(), [3, 'owned']);
  assert.equal((await call('DELETE', `/api/sales/${first.json.id}`)).status, 404, 'only once');
  assert.deepEqual(await state(), [3, 'owned']);
});

test('deleting an outgoing trade gives back the quantity, a received one changes nothing', async (t) => {
  const { call, card, state } = await setup(t, 17400);
  const out = await call('POST', '/api/trades', { card_id: card.id, direction: 'out', quantity: '2' });
  const got = await call('POST', '/api/trades', { card_id: card.id, direction: 'in', quantity: '7' });
  assert.deepEqual([out.status, got.status], [201, 201]);
  assert.deepEqual(await state(), [1, 'owned']);
  assert.equal((await call('DELETE', `/api/trades/${got.json.id}`)).status, 204);
  assert.deepEqual(await state(), [1, 'owned']);
  assert.equal((await call('DELETE', `/api/trades/${out.json.id}`)).status, 204);
  assert.deepEqual(await state(), [3, 'owned']);
});

test('a quantity that is negative, zero, broken or larger than the stock is refused', async (t) => {
  const { call, card, state } = await setup(t, 14400);
  for (const bad of [-1, 0, 1.5, 'two', '', null, 4]) {
    const sale = await call('POST', '/api/sales', { card_id: card.id, quantity_sold: bad, sale_price: 5 });
    assert.equal(sale.status, 400, `sale of ${JSON.stringify(bad)}`);
    const trade = await call('POST', '/api/trades', { card_id: card.id, direction: 'out', quantity: bad });
    assert.equal(trade.status, 400, `trade of ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(await state(), [3, 'owned']);
  assert.deepEqual([(await call('GET', '/api/sales')).json.length, (await call('GET', '/api/trades')).json.length], [0, 0]);
});
