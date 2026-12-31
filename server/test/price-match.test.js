// "Refresh Value" saves a price only when it is certain which printing the card is. The price sites are stubbed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cardhub-price-'));
const { PROVIDERS } = require('../src/lib/priceProviders');
const { db } = require('../src/db');
const real = globalThis.fetch;
test.after(() => { globalThis.fetch = real; db.close(); fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); });

const TCGDEX_CARDS = [
  ['aa1-9', 'Dark Testasaur', '9', 'Alpha Set', 1], ['aa1-4', 'Testasaur', '4', 'Alpha Set', 10],
  ['bb1-004', 'Testasaur', '004', 'Beta Set', 20], ['bb1-030', 'Testasaur', '030', 'Beta Set', 30], ['aa1-5', 'Solo', '5', 'Alpha Set', 7],
];
const MAGIC = [
  { name: 'Test Bolt', collector_number: '1', set_name: 'First', prices: { usd: '1.00', tix: '0.10' } },
  { name: 'Test Bolt', collector_number: '2', set_name: 'Second', prices: { usd: '2.00', tix: '0.20' } },
  { name: 'Test Bolt Master', collector_number: '3', set_name: 'Third', prices: { usd: '3.00', tix: '0.30' } },
];
const YUGIOH = [
  { id: 1, name: 'Test Dragon Knight', card_sets: [{ set_name: 'Legend', set_code: 'LEG-EN009', set_rarity: 'Rare', set_price: '99' }] },
  { id: 2, name: 'Test Dragon', card_sets: [
    { set_name: 'Legend', set_code: 'LEG-EN001', set_rarity: 'Ultra Rare', set_price: '50.00' },
    { set_name: 'Starter', set_code: 'STA-EN001', set_rarity: 'Common', set_price: '0.50' },
    { set_name: 'Starter', set_code: 'STA-EN001', set_rarity: 'Super Rare', set_price: '4.00' },
  ] },
];

test.beforeEach(() => {
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const answer = (x) => new Response(JSON.stringify(x));
    if (u.hostname === 'api.tcgdex.net') {
      if (u.pathname.endsWith('/sets')) return answer([{ id: 'aa1', name: 'Alpha Set' }, { id: 'bb1', name: 'Beta Set' }]);
      const one = TCGDEX_CARDS.find((c) => u.pathname.endsWith(`/cards/${c[0]}`));
      if (one) return answer({ id: one[0], name: one[1], localId: one[2], set: { name: one[3] }, variants_detailed: [{ pricing: { tcgplayer: { normal: { marketPrice: one[4] } } } }] });
      const name = u.searchParams.get('name').toLowerCase();
      return answer(TCGDEX_CARDS.filter((c) => c[1].toLowerCase().includes(name)).map((c) => ({ id: c[0], name: c[1], localId: c[2] })));
    }
    // Scryfall gives one printing per card unless it is asked for all of them.
    if (u.hostname === 'api.scryfall.com') return answer({ data: u.searchParams.get('unique') === 'prints' ? MAGIC : MAGIC.slice(1) });
    if (u.hostname === 'db.ygoprodeck.com') return answer({ data: YUGIOH });
    throw new Error('unexpected address ' + url);
  };
});

const card = (player_or_character, set_name, card_number, rarity) => ({ player_or_character, set_name, card_number, rarity });

test('TCGdex: set and number pick the printing, anything unclear asks', async () => {
  const price = PROVIDERS.tcgdex;
  assert.equal(await price(card('Testasaur', 'Alpha Set', '4')), 10);
  assert.equal(await price(card('testasaur', 'beta set', '4/102')), 20, 'leading zeros and the set size do not matter');
  assert.equal(await price(card('Testasaur', null, '#30')), 30, 'the number alone is enough when only one has it');
  assert.equal(await price(card('Testasaur', 'Alpha Set')), 10, 'the set alone is enough when it has one');
  assert.equal(await price(card('Solo')), 7, 'the only printing there is');
  assert.equal(await price({ ...card('Testasaur', null, '30'), team_or_set: 'Beta Set' }), 30, 'Team/Set stands in for an empty Set Name');
  await assert.rejects(price({ ...card('Testasaur', 'Alpha Set', '30'), team_or_set: 'Beta Set' }), /Set Name/, 'an old Team/Set does not count next to a Set Name');
  for (const c of [card('Testasaur'), card('Testasaur', null, '4'), card('Testasaur', 'Beta Set'), card('Testasaur', 'Alpha Set', '30'), card('Testasaur', 'Unknown Set', '4'), card('Testasaur', null, '77'), card(null, 'Alpha Set', '4')]) {
    await assert.rejects(price(c), /Set Name|Card #|Player\/Character/, JSON.stringify(c));
  }
});

for (const [name, first, second] of [['scryfall', 1, 2], ['cardhoarder', 0.1, 0.2]]) {
  test(`${name}: set and number pick the printing, anything unclear asks`, async () => {
    const price = PROVIDERS[name];
    assert.equal(await price(card('Test Bolt', 'Second', '2')), second);
    assert.equal(await price(card('Test Bolt', 'First')), first, 'every printing is searched, not one per card');
    assert.equal(await price(card('Test Bolt', null, '1')), first);
    for (const c of [card('Test Bolt'), card('Test Bolt', 'First', '2'), card('Test Bolt', 'Unknown'), card('Test', 'Third')]) {
      await assert.rejects(price(c), /Set Name|Card #/, JSON.stringify(c));
    }
  });
}

test('Scryfall: when the first page is full, there may be more printings, so the number is needed', async () => {
  const page = Array.from({ length: 175 }, (_, i) => ({ name: 'Test Land', collector_number: String(i + 1), set_name: `Set ${i}`, prices: { usd: '1.00' } }));
  globalThis.fetch = async () => new Response(JSON.stringify({ data: page }));
  await assert.rejects(PROVIDERS.scryfall(card('Test Land', 'Set 5')), /Card #/);
});

test('YGOPRODeck: the price of the matching set and rarity, anything unclear asks', async () => {
  const price = PROVIDERS.ygoprodeck;
  assert.equal(await price(card('Test Dragon', 'Legend')), 50);
  assert.equal(await price(card('Test Dragon', null, 'LEG-EN001')), 50);
  assert.equal(await price(card('Test Dragon', 'Starter', 'STA-EN001', 'Common')), 0.5);
  for (const c of [card('Test Dragon'), card('Test Dragon', 'Starter'), card('Test Dragon', 'Unknown'), card('Test Dragon', 'Legend', 'STA-EN001')]) {
    await assert.rejects(price(c), /Set Name|Card #/, JSON.stringify(c));
  }
});
