// The custom import takes only known card fields, and an error in an export, the label sheet or the trade
// match gets an error answer while the server keeps running (Express 4 does not catch async errors).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { startServer, claim, newPassword } = require('./helpers');

// One request with exact headers. Fails with the server state when no answer comes.
function get(s, url, { cookie, host } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(s.base + url, { headers: { ...(cookie ? { cookie } : {}), ...(host ? { host } : {}) }, timeout: 5000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('no answer')));
    req.on('error', (e) => reject(new Error(`${url.slice(0, 80)}: ${e.message}, server exit code ${s.proc.exitCode}`)));
  });
}

async function stillRuns(s, name) {
  assert.equal((await get(s, '/api/health')).status, 200, `${name}: the server still answers`);
  assert.equal(s.proc.exitCode, null, `${name}: the server still runs`);
}

test('the custom import takes only the card fields it offers', async (t) => {
  const s = await startServer({ portBase: 27200 });
  t.after(() => s.stop());
  const cookie = await claim(s, 'aon0829', newPassword());
  const send = async (mapping) => {
    const form = new FormData();
    form.append('file', new Blob(['Name,Set,Price\nPikachu,Base,5\n']), 'cards.csv');
    form.append('mapping', typeof mapping === 'string' ? mapping : JSON.stringify(mapping));
    const r = await fetch(`${s.base}/api/import/custom`, { method: 'POST', headers: { cookie, 'x-aon-request': '1' }, body: form, signal: AbortSignal.timeout(5000) });
    return { status: r.status, json: await r.json() };
  };
  const refused = {
    'SQL text': { 0: 'player_or_character', 1: 'notes) VALUES (@user_id, @player_or_character, (SELECT 1)) --' },
    'another column of the table': { 0: 'player_or_character', 1: 'user_id' },
    'the card id': { 0: 'player_or_character', 1: 'id' },
    'an unknown name': { 0: 'player_or_character', 1: 'nothing_like_this' },
    'a name in a list': { 0: 'player_or_character', 1: ['notes'] },
    'an object method name': { 0: 'player_or_character', 1: 'constructor' },
  };
  for (const [name, mapping] of Object.entries(refused)) {
    assert.deepEqual(await send(mapping), { status: 400, json: { error: 'unknown card field in the column mapping' } }, name);
  }
  assert.equal((await send('null')).status, 400);
  assert.equal((await s.req('GET', '/api/cards', { cookie })).json.total, 0, 'a refused mapping adds no cards');

  // Every field the page offers is accepted, and skipped columns ('') stay allowed.
  const form = new FormData();
  form.append('file', new Blob(['Name\nx\n']), 'cards.csv');
  const preview = await fetch(`${s.base}/api/import/preview`, { method: 'POST', headers: { cookie, 'x-aon-request': '1' }, body: form });
  const { targetFields } = await preview.json();
  assert.ok(targetFields.length > 20);
  for (const field of targetFields) {
    if (field === 'player_or_character') continue;
    assert.equal((await send({ 0: 'player_or_character', 1: '', 2: field })).json.inserted, 1, field);
  }
});

test('an export that fails gets an error answer and the server keeps running', async (t) => {
  const s = await startServer({ portBase: 27800 });
  t.after(() => s.stop());
  const cookie = await claim(s, 'aon0829', newPassword());
  assert.equal((await s.req('POST', '/api/cards', { cookie, body: { category: 'tcg', player_or_character: 'Pikachu' } })).status, 201);

  const twice = '?category=tcg&category=sports'; // a filter sent twice arrives as a list, which the database refuses
  for (const url of [`/api/export/excel${twice}`, '/api/export/excel?preset=constructor', `/api/export/pdf-photos${twice}`, `/api/export/labels${twice}`]) {
    const r = await get(s, url, { cookie });
    assert.equal(r.status, 500, url);
    assert.deepEqual(JSON.parse(r.body), { error: 'server error' }, url);
    assert.equal(r.headers['content-disposition'], undefined, `${url}: an error is not a download`);
    await stillRuns(s, url);
  }
  // Fails after the document was started: an address too long for a QR code.
  const long = await get(s, '/api/export/labels', { cookie, host: `${'a'.repeat(4000)}.example` });
  assert.equal(long.status, 500);
  assert.deepEqual(JSON.parse(long.body), { error: 'server error' });
  await stillRuns(s, 'long address');

  for (const [url, type, start] of [
    ['/api/export/excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'PK'],
    ['/api/export/pdf-photos', 'application/pdf', '%PDF'],
    ['/api/export/labels', 'application/pdf', '%PDF'],
    ['/api/export/labels?ids=1', 'application/pdf', '%PDF'],
  ]) {
    const r = await get(s, url, { cookie });
    assert.equal(r.status, 200, url);
    assert.equal(r.headers['content-type'], type, url);
    assert.match(r.headers['content-disposition'], /^attachment; filename="card-hub-/, url);
    assert.equal(r.body.subarray(0, start.length).toString(), start, url);
    if (start === '%PDF') assert.match(r.body.subarray(-10).toString(), /%%EOF/, `${url}: the document is complete`);
  }
});

test('a trade match with broken cards in the other list is answered', async (t) => {
  // The server loads this first: share links on 93.184.216.34 are answered here, without the network.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cardhub-fetch-'));
  const preload = path.join(dir, 'fetch.js');
  fs.writeFileSync(preload, `
    const real = globalThis.fetch;
    const good = { player_or_character: 'Pikachu', set_name: 'Base', card_number: '58' };
    const lists = { broken: [null, 7, 'text', [], good], odd: [{ set_name: { toString: 1 } }] };
    globalThis.fetch = async (url, options) => {
      const u = new URL(url);
      if (u.hostname !== '93.184.216.34') return real(url, options);
      return new Response(JSON.stringify({ kind: 'for_trade', label: 'Theirs', cards: lists[u.pathname.split('/').pop()] }));
    };`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = await startServer({ portBase: 28400, env: { NODE_OPTIONS: `--require "${preload.replaceAll('\\', '/')}"` } });
  t.after(() => s.stop());
  const cookie = await claim(s, 'aon0829', newPassword());
  await s.req('POST', '/api/cards', { cookie, body: { category: 'tcg', player_or_character: 'Pikachu', set_name: 'Base', card_number: '58', status: 'wanted' } });

  const match = (name) => s.req('POST', '/api/trade-match', { cookie, body: { url: `http://93.184.216.34/share/${name}` } })
    .catch((e) => assert.fail(`${name}: no answer (${e.message}), server exit code ${s.proc.exitCode}`));
  const broken = await match('broken');
  assert.equal(broken.status, 200, broken.text);
  assert.equal(broken.json.matches.length, 1, 'the good card still matches');
  await stillRuns(s, 'broken');
  assert.equal((await match('odd')).status, 500);
  await stillRuns(s, 'odd');
});
