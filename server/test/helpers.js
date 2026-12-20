// Shared test helpers: spawn the real server on a temp data folder, read its log (the setup code is
// only ever printed there, AoN Sign-In S-SETUP-8), and make requests.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER = path.join(__dirname, '..', 'src', 'index.js');
const CODE_RE = /setup code ([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})/g;

// A random password for a throwaway test server (no password is written into the tests).
function newPassword() {
  return 'pw-' + crypto.randomBytes(12).toString('base64url');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Starts the server. portBase keeps the test files apart (node --test runs them in parallel).
async function startServer({ portBase, env = {}, dataDir } = {}) {
  const port = portBase + Math.floor(Math.random() * 500);
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'cardhub-'));
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, TRUSTED_PROXIES: '', AUTH_USERNAME: '', CORS_ORIGIN: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const s = {
    port,
    base: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    dataDir: dir,
    proc,
    log: '',
    codes: [],
  };
  // Always drain both pipes, or the child stalls once a pipe buffer fills.
  proc.stdout.on('data', (d) => {
    s.log += d.toString();
    s.codes = [...s.log.matchAll(CODE_RE)].map((m) => m[1]);
  });
  proc.stderr.on('data', (d) => { s.log += d.toString(); });
  s.stop = () => proc.kill();

  // Waits until the log holds more than `after` setup codes and returns the newest.
  s.waitForCode = async (after = 0) => {
    for (let i = 0; i < 100; i++) {
      if (s.codes.length > after) return s.codes[s.codes.length - 1];
      await sleep(50);
    }
    throw new Error('no setup code in the log:\n' + s.log);
  };

  // Request helper. JSON bodies send Content-Type: application/json; requests without a body send
  // X-AoN-Request: 1 (S-CSRF-2) unless raw is set, so a test can send exactly the headers it wants.
  s.req = async (method, url, { body, cookie, headers = {}, raw = false } = {}) => {
    const h = {};
    if (body !== undefined && !raw) h['content-type'] = 'application/json';
    if (body === undefined && !raw) h['x-aon-request'] = '1';
    if (cookie) h.cookie = cookie;
    Object.assign(h, headers);
    const r = await fetch(s.base + url, {
      method,
      headers: h,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
      redirect: 'manual',
    });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { /* not json */ }
    const setCookie = r.headers.get('set-cookie') || '';
    // Every Set-Cookie of the answer as name -> "name=value" (an answer may set the session and end a
    // pending second step at once). cookie: the session cookie if set, else the first cookie.
    const cookies = {};
    for (const c of r.headers.getSetCookie()) {
      const pair = c.split(';')[0];
      cookies[pair.slice(0, pair.indexOf('='))] = pair;
    }
    const outCookie = cookies.cardhub_session || setCookie.split(';')[0];
    return { status: r.status, json, text, setCookie, cookies, cookie: outCookie, location: r.headers.get('location') || '', headers: r.headers };
  };

  for (let i = 0; i < 100; i++) {
    try { await fetch(s.base + '/api/health'); return s; } catch { await sleep(100); }
    if (proc.exitCode !== null) break;
  }
  proc.kill();
  throw new Error('server did not start:\n' + s.log);
}

// Claims the waiting first account with the setup code from the log and returns its session cookie.
async function claim(s, username, password) {
  const code = await s.waitForCode();
  const r = await s.req('POST', '/api/auth/setup', { body: { username, code, password, repeat: password } });
  if (r.status !== 200) throw new Error(`setup failed: ${r.status} ${r.text}`);
  return r.cookie;
}

module.exports = { startServer, claim, newPassword, sleep };
