// Excel export and import, end to end: what one account exports, the import reads back.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, claim, newPassword } = require('./helpers');

const FIELDS = ['category', 'sport_or_game', 'player_or_character', 'set_name', 'year', 'card_number', 'quantity', 'cost_basis', 'current_value', 'notes'];
const pick = (card) => Object.fromEntries(FIELDS.map((f) => [f, card[f]]));

test('an exported Excel file imports again with the same values', async (t) => {
  const s = await startServer({ portBase: 25400 });
  t.after(() => s.stop());
  const cookie = await claim(s, 'aon0829', newPassword());
  const card = {
    category: 'tcg', sport_or_game: 'Pokemon', player_or_character: 'Flabébé & "Friends"', set_name: 'Base <1>', year: '1999',
    card_number: '004/102', quantity: 2, cost_basis: 12.5, current_value: 99.99, notes: 'first line\nsecond line',
  };
  const made = await s.req('POST', '/api/cards', { cookie, body: card });
  assert.equal(made.status, 201);

  const file = await fetch(`${s.base}/api/export/excel`, { headers: { cookie } });
  assert.equal(file.status, 200);
  const bytes = Buffer.from(await file.arrayBuffer());
  assert.equal(bytes.subarray(0, 2).toString(), 'PK', 'an .xlsx file is a zip');
  assert.equal((await s.req('DELETE', `/api/cards/${made.json.id}`, { cookie })).status < 300, true);

  const send = async (path) => {
    const form = new FormData();
    form.append('file', new Blob([bytes]), 'cards.xlsx');
    const r = await fetch(s.base + path, { method: 'POST', headers: { cookie, 'x-aon-request': '1' }, body: form });
    return { status: r.status, json: await r.json() };
  };
  const preview = await send('/api/import/preview');
  assert.equal(preview.status, 200);
  assert.equal(preview.json.totalRows, 1);
  assert.ok(preview.json.headers.includes('Player/Character'));

  assert.deepEqual(await send('/api/import/excel'), { status: 200, json: { inserted: 1, totalRows: 1 } });
  const list = await s.req('GET', '/api/cards', { cookie });
  assert.equal(list.json.total, 1);
  assert.deepEqual(pick(list.json.rows[0]), card);
});
