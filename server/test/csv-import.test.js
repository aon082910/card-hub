// CSV files are read as a whole, so a quoted cell may hold line breaks, and a price that cannot be read is reported.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, claim, newPassword } = require('./helpers');

let s, cookie;
const cards = async () => (await s.req('GET', '/api/cards?sort=player_or_character&dir=asc', { cookie })).json.rows;
const clear = async () => { for (const c of await cards()) await s.req('DELETE', `/api/cards/${c.id}`, { cookie }); };
test.before(async () => {
  s = await startServer({ portBase: 12600 });
  cookie = await claim(s, 'aon0829', newPassword());
});
test.after(() => s.stop());
test.beforeEach(clear);

const csv = (body) => s.req('POST', '/api/import/csv', { cookie, body, headers: { 'content-type': 'text/csv', 'x-aon-request': '1' } });
async function send(path, body, mapping) {
  const form = new FormData();
  form.append('file', new Blob([body]), 'cards.csv');
  if (mapping) form.append('mapping', JSON.stringify(mapping));
  const r = await fetch(s.base + path, { method: 'POST', headers: { cookie, 'x-aon-request': '1' }, body: form });
  return { status: r.status, json: await r.json() };
}

test('the CSV export with multi-line notes imports again unchanged, by both imports', async () => {
  const notes = 'first line\n\nthird, with "quotes"\r\nlast';
  await s.req('POST', '/api/cards', { cookie, body: { player_or_character: 'Alpha', notes, cost_basis: 5 } });
  await s.req('POST', '/api/cards', { cookie, body: { player_or_character: 'Beta', notes: 'plain' } });
  const file = (await s.req('GET', '/api/export/csv', { cookie })).text;
  await clear();

  assert.deepEqual((await csv(file)).json, { inserted: 2, totalRows: 2 });
  assert.deepEqual((await cards()).map((c) => [c.player_or_character, c.notes]), [['Alpha', notes], ['Beta', 'plain']]);

  const preview = await send('/api/import/preview', file);
  assert.equal(preview.json.totalRows, 2);
  const col = (name) => preview.json.headers.indexOf(name);
  const r = await send('/api/import/custom', file, { [col('Player/Character')]: 'player_or_character', [col('Notes')]: 'notes' });
  assert.deepEqual([r.status, r.json.inserted, r.json.totalRows], [200, 2, 2]);
  assert.equal((await cards()).filter((c) => c.notes === notes).length, 2);
});

test('a byte order mark, blank lines, CRLF and a lone quote inside a cell are read', async () => {
  const r = await csv('\uFEFFPlayer/Character,Notes\r\n\r\nAlpha,6" tall\r\nBeta, "a, b"\r\n');
  assert.deepEqual([r.status, r.json], [200, { inserted: 2, totalRows: 2 }]);
  assert.deepEqual((await cards()).map((c) => [c.player_or_character, c.notes]), [['Alpha', '6" tall'], ['Beta', 'a, b']]);
});

test('a CSV file that cannot be used gets a clear error and adds nothing', async () => {
  for (const body of ['Player/Character,Notes\nAlpha,"never closed\nBeta,x\n', '\n\n', 'Player/Character,Qty\nAlpha,1\nBeta,two\n']) {
    const r = await csv(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok(r.json.error.length > 10);
  }
  assert.equal((await cards()).length, 0);
});

test('prices with a currency sign are read, and one that cannot be read is reported', async () => {
  const file = 'Player/Character,Cost Basis,Current Value\nAlpha,$5.00,"$1,234.50"\nBeta,"5,00",about 3\nGamma,-2,€ 7\n';
  const warnings = ['Row 3, Cost Basis: "5,00" is not a number, left empty.', 'Row 3, Current Value: "about 3" is not a number, left empty.'];
  const r = await csv(file);
  assert.deepEqual(r.json, { inserted: 3, totalRows: 3, warnings });
  assert.deepEqual((await cards()).map((c) => [c.cost_basis, c.current_value]), [[5, 1234.5], [null, null], [-2, 7]]);
  const custom = await send('/api/import/custom', file, { 0: 'player_or_character', 1: 'cost_basis', 2: 'current_value' });
  assert.deepEqual([custom.json.inserted, custom.json.warnings], [3, warnings]);
});

test('a JSON body is refused: only plain text is a CSV file', async () => {
  for (const body of ['["Player/Character"]', '{"length":1000000000}']) {
    const r = await s.req('POST', '/api/import/csv', { cookie, body, headers: { 'content-type': 'application/json', 'x-aon-request': '1' } });
    assert.deepEqual([r.status, r.json.error], [400, 'no csv body']);
  }
});

// Every quote after the start of a cell used to read the whole cell again, so a small file of quotes stopped the
// server for every user (code scanning alert 156): 300,000 of them took about 20 seconds.
test('a long cell full of quotes does not hold up the server', async () => {
  const cell = 'x' + '"'.repeat(300_000);
  const started = Date.now();
  const r = await csv(`Player/Character,Notes\nAlpha,${cell}\n`);
  const ms = Date.now() - started;
  assert.deepEqual([r.status, r.json], [200, { inserted: 1, totalRows: 1 }]);
  assert.equal((await cards())[0].notes, cell);
  assert.ok(ms < 4000, `the import took ${ms} ms`);
});

test('a quote opens a cell only when nothing but spaces stands before it', async () => {
  const r = await csv('Player/Character,Notes\nAlpha, \t"a ""b"", c"\nBeta, x "y"\nGamma,"" "z"\nDelta,"x" "y"\n');
  assert.deepEqual([r.status, r.json], [200, { inserted: 4, totalRows: 4 }]);
  assert.deepEqual((await cards()).map((c) => [c.player_or_character, c.notes]), [['Alpha', 'a "b", c'], ['Beta', 'x "y"'], ['Delta', 'x "y"'], ['Gamma', 'z']]);
});

// Every row used to go through every column of the header (or of the mapping), so a small file with many short rows
// and many columns stopped the server for every user.
test('many columns and many short rows do not hold up the server', async () => {
  const n = 40_000;
  let started = Date.now();
  const r = await csv(`${'x,'.repeat(n)}Player/Character\n${'a\n'.repeat(n)}`);
  let ms = Date.now() - started;
  assert.deepEqual([r.status, r.json], [200, { inserted: 0, totalRows: n }]);
  assert.ok(ms < 4000, `the import took ${ms} ms`);

  const mapping = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [i, 'notes']));
  started = Date.now();
  const c = await send('/api/import/custom', `Name\n${'a\n'.repeat(20_000)}`, mapping);
  ms = Date.now() - started;
  assert.deepEqual([c.status, c.json.inserted, c.json.totalRows], [200, 0, 20_000]);
  assert.ok(ms < 4000, `the custom import took ${ms} ms`);
});

test('when two columns give the same field, the last one counts', async () => {
  const file = 'Player/Character,Notes,Notes\nAlpha,first,last\nBeta,only\n';
  const expected = [['Alpha', 'last'], ['Beta', null]];
  assert.equal((await csv(file)).status, 200);
  assert.deepEqual((await cards()).map((c) => [c.player_or_character, c.notes]), expected);
  await clear();
  assert.equal((await send('/api/import/custom', file, { 0: 'player_or_character', 1: 'notes', 2: 'notes' })).json.inserted, 2);
  const custom = (await cards()).map((c) => [c.player_or_character, c.notes]);
  assert.deepEqual(custom, expected);
});
