// `docker stop` sends SIGTERM. Node as process 1 ignores it without a handler, so Docker waited and then killed
// the server. Windows has no SIGTERM, so these tests run on Linux (CI and the container) only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { startServer, sleep } = require('./helpers');

const skip = process.platform === 'win32';

async function stopWith(s, signal) {
  const t0 = Date.now();
  const ended = new Promise((r) => s.proc.once('exit', (code, sig) => r({ code, sig })));
  s.proc.kill(signal);
  const end = await Promise.race([ended, sleep(15000).then(() => ({ code: 'still running' }))]);
  if (end.code === 'still running') s.proc.kill('SIGKILL');
  return { ...end, ms: Date.now() - t0 };
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`${signal} closes the database and ends the server with code 0`, { skip }, async () => {
    const s = await startServer({ portBase: 20080 });
    const end = await stopWith(s, signal);
    assert.deepEqual([end.code, end.sig], [0, null], s.log);
    assert.ok(end.ms < 3000, `took ${end.ms} ms`);
    assert.equal(fs.existsSync(path.join(s.dataDir, 'cardhub.db-wal')), false, 'the database was not closed');
  });
}

test('a request that never ends does not hold up the stop', { skip }, async () => {
  const s = await startServer({ portBase: 20680 });
  const sock = net.connect(s.port, '127.0.0.1');
  sock.on('error', () => {});
  sock.write('POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
  await sleep(300);
  const end = await stopWith(s, 'SIGTERM');
  sock.destroy();
  assert.deepEqual([end.code, end.sig], [0, null], s.log);
  assert.ok(end.ms < 8000, `took ${end.ms} ms`);
});
