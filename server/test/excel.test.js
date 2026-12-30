// Excel export and import, end to end: what one account exports, the import reads back, and a file the
// import cannot use gets an error answer while the server keeps running.
const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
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

async function workbook(rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Cards');
  for (const row of rows) ws.addRow(row);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('an Excel file the import cannot use gets an error and the server keeps running', async (t) => {
  const s = await startServer({ portBase: 26000 });
  t.after(() => s.stop());
  const cookie = await claim(s, 'aon0829', newPassword());
  const good = await workbook([['Category', 'Player/Character', 'Qty'], ['tcg', 'Pikachu', 1]]);
  const files = {
    'plain text': Buffer.from('this is not a zip file'),
    'an empty file': Buffer.alloc(0),
    'a file cut off half way': good.subarray(0, Math.floor(good.length / 2)),
    'a workbook without a sheet': Buffer.from(await new ExcelJS.Workbook().xlsx.writeBuffer()),
    'a quantity that is not a number': await workbook([['Category', 'Player/Character', 'Qty'], ['tcg', 'Good row', 1], ['tcg', 'Bad row', 'two']]),
  };
  for (const [name, bytes] of Object.entries(files)) {
    const form = new FormData();
    form.append('file', new Blob([bytes]), 'cards.xlsx');
    let r;
    try {
      r = await fetch(`${s.base}/api/import/excel`, { method: 'POST', headers: { cookie, 'x-aon-request': '1' }, body: form, signal: AbortSignal.timeout(5000) });
    } catch (e) {
      assert.fail(`${name}: no answer (${e.name}), server exit code ${s.proc.exitCode}`);
    }
    const json = await r.json();
    assert.equal(r.status, 400, name);
    assert.equal(typeof json.error, 'string', name);
    assert.ok(json.error.length > 10, name);
    assert.equal(s.proc.exitCode, null, `${name}: the server still runs`);
  }
  assert.equal((await s.req('GET', '/api/cards', { cookie })).json.total, 0, 'a refused file adds no cards');
});

test('missing columns and empty cells get the default values', async (t) => {
  const s = await startServer({ portBase: 26600 });
  t.after(() => s.stop());
  const cookie = await claim(s, 'aon0829', newPassword());
  const send = async (rows) => {
    const form = new FormData();
    form.append('file', new Blob([await workbook(rows)]), 'cards.xlsx');
    const r = await fetch(`${s.base}/api/import/excel`, { method: 'POST', headers: { cookie, 'x-aon-request': '1' }, body: form, signal: AbortSignal.timeout(5000) });
    return { status: r.status, json: await r.json() };
  };
  assert.deepEqual(await send([]), { status: 200, json: { inserted: 0, totalRows: 0 } }, 'an empty sheet');
  assert.deepEqual(await send([['Player/Character'], ['Only a name']]), { status: 200, json: { inserted: 1, totalRows: 1 } });
  assert.deepEqual(await send([['Category', 'Graded', 'Player/Character', 'Qty', 'Status'], [null, null, 'Empty cells', null, null]]), { status: 200, json: { inserted: 1, totalRows: 1 } });
  const { rows } = (await s.req('GET', '/api/cards', { cookie })).json;
  assert.equal(rows.length, 2);
  for (const c of rows) assert.deepEqual([c.category, c.is_graded, c.quantity, c.status], ['sports', 0, 1, 'owned']);
});
