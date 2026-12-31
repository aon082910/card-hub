// Purchase cost in the totals. cost_basis is the cost of the whole line (schema.sql), so a sale takes its share
// of it: that share lowers Realized Profit and is no longer part of the cost of the cards still owned.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { startServer, claim, newPassword } = require('./helpers');

async function setup(t, portBase) {
  const s = await startServer({ portBase });
  t.after(() => s.stop());
  const cookie = await claim(s, 'aon0829', newPassword());
  const post = async (url, body) => {
    const r = await s.req('POST', url, { cookie, body });
    assert.ok(r.status < 300, `${url}: ${r.text}`);
    return r.json;
  };
  const dashboard = async () => (await s.req('GET', '/api/dashboard', { cookie })).json;
  return { s, cookie, post, dashboard };
}

test('Realized Profit subtracts the purchase cost of the sold quantity', async (t) => {
  const { post, dashboard } = await setup(t, 15000);
  const one = await post('/api/cards', { player_or_character: 'Single', cost_basis: 100, quantity: 1 });
  await post('/api/sales', { card_id: one.id, sale_price: 80 });
  assert.equal((await dashboard()).profit, -20, 'bought for 100, sold for 80');

  const four = await post('/api/cards', { player_or_character: 'Four copies', cost_basis: 40, quantity: 4 });
  await post('/api/sales', { card_id: four.id, quantity_sold: 1, sale_price: 25, fees: 2, shipping_cost: 3 });
  assert.equal((await dashboard()).profit, -10, '25 - 5 - a quarter of 40');
  await post('/api/sales', { card_id: four.id, quantity_sold: 2, sale_price: 30 });
  assert.equal((await dashboard()).profit, 0, 'a second sale still uses 10 per copy');

  const free = await post('/api/cards', { player_or_character: 'No cost entered', quantity: 1 });
  await post('/api/sales', { card_id: free.id, sale_price: 5 });
  assert.equal((await dashboard()).profit, 5);
});

test('total cost covers only the copies still owned, in the dashboard, the snapshot and the API', async (t) => {
  const { s, cookie, post, dashboard } = await setup(t, 15600);
  const card = await post('/api/cards', { player_or_character: 'Four copies', cost_basis: 40, quantity: 4, current_value: 15 });
  const { token } = await post('/api/api-tokens', {});
  const all = async () => [
    (await dashboard()).totals.total_cost,
    (await s.req('POST', '/api/dashboard/snapshot', { cookie })).json.total_cost,
    (await s.req('GET', '/api/v1/dashboard', { headers: { authorization: `Bearer ${token}` } })).json.total_cost,
  ];
  assert.deepEqual(await all(), [40, 40, 40], 'cost_basis is the cost of the line, not of one copy');
  await post('/api/sales', { card_id: card.id, quantity_sold: 1, sale_price: 20 });
  assert.deepEqual(await all(), [30, 30, 30], 'one copy sold');
  await post('/api/trades', { card_id: card.id, direction: 'out', quantity: 1 });
  await post('/api/trades', { card_id: card.id, direction: 'in', quantity: 1 });
  assert.deepEqual(await all(), [20, 20, 20], 'one copy traded away; a received trade is only a note');
});

test('sales saved by an older version count too, also one larger than the stock', async (t) => {
  const { s, post, dashboard } = await setup(t, 16200);
  const card = await post('/api/cards', { player_or_character: 'Oversold', cost_basis: 50, quantity: 0, status: 'sold' });
  const db = new Database(path.join(s.dataDir, 'cardhub.db'));
  db.prepare('INSERT INTO sales (card_id, quantity_sold, sale_price) VALUES (?, 5, 70)').run(card.id);
  db.close();
  assert.equal((await dashboard()).profit, 20, 'never more than the cost of the line');
});
