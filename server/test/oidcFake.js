// A small OpenID Connect provider for the tests, on http://127.0.0.1 (loopback http is allowed, S-OIDC-5).
// It serves discovery and a token endpoint. issue() plays the provider's sign-in page: it reads state and
// nonce from the authorization address Card-Hub sent the browser to, and returns a code whose ID token
// carries that nonce. The ID token is unsigned on purpose: Card-Hub checks claims, not signatures (S-OIDC-5).
const http = require('node:http');
const crypto = require('node:crypto');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

async function startFakeProvider({ clientId = 'card-hub' } = {}) {
  const codes = new Map();
  const fake = { codes, tokenForms: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, fake.base);
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, { issuer: fake.base, authorization_endpoint: `${fake.base}/authorize`, token_endpoint: `${fake.base}/token` });
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const form = new URLSearchParams(body);
        fake.tokenForms.push(Object.fromEntries(form));
        const entry = codes.get(form.get('code'));
        codes.delete(form.get('code'));
        if (!entry) return json(400, { error: 'invalid_grant' });
        const now = Math.floor(Date.now() / 1000);
        const claims = { iss: fake.base, aud: clientId, iat: now, exp: now + 300, nonce: entry.nonce, sub: entry.sub };
        if (entry.name) claims.preferred_username = entry.name;
        json(200, { access_token: 'at', token_type: 'Bearer', id_token: `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.c2ln` });
      });
      return undefined;
    }
    res.writeHead(404);
    res.end();
    return undefined;
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fake.base = `http://127.0.0.1:${server.address().port}`;
  // The provider's sign-in page: who signs in. Returns the code and state for the callback.
  fake.issue = (authUrl, { sub, name }) => {
    const q = new URL(authUrl).searchParams;
    const code = crypto.randomBytes(12).toString('hex');
    codes.set(code, { nonce: q.get('nonce'), sub, name });
    return { code, state: q.get('state') };
  };
  fake.close = () => server.close();
  return fake;
}

module.exports = { startFakeProvider };
