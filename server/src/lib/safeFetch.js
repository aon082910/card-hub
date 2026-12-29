// Fetch for URLs a user typed in. Allows only http/https to public internet addresses, checks every
// redirect hop, and caps time and size. Without this, "import image from URL" can read anything the
// server can reach (cloud metadata, the Docker host, the LAN). Admin-configured URLs (webhook, OCR
// endpoint) are NOT sent through here because they are often legitimately on the LAN.
const dns = require('dns').promises;
const net = require('net');

const MAX_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 15000;

function isPrivateIp(ip) {
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::' || l.startsWith('fe80') || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('ff')) return true;
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l);
    if (m) return isPrivateIp(m[1]);
    // The same IPv4-in-IPv6 address the way URL writes it: ::ffff:7f00:1 is 127.0.0.1.
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(l);
    if (!hex) return false;
    const [hi, lo] = [parseInt(hex[1], 16), parseInt(hex[2], 16)];
    return isPrivateIp([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  }
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n))) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) || a >= 224;
}

async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('invalid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http and https URLs are allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw new Error('host could not be resolved');
  if (addrs.some((a) => isPrivateIp(a.address))) throw new Error('that address is not a public internet address');
  return u;
}

// Returns { buffer, contentType }. Throws Error with a message safe to show the caller.
async function fetchPublic(url, { maxBytes = MAX_BYTES } = {}) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const u = await assertPublicUrl(current);
    const resp = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if ([301, 302, 303, 307, 308].includes(resp.status)) {
      const loc = resp.headers.get('location');
      if (!loc) throw new Error('redirect without a target');
      current = new URL(loc, u).toString();
      continue;
    }
    if (!resp.ok) throw new Error(`fetch failed (${resp.status})`);
    const declared = Number(resp.headers.get('content-length') || 0);
    if (declared > maxBytes) throw new Error('file too large');
    const chunks = [];
    let total = 0;
    for await (const c of resp.body) {
      total += c.length;
      if (total > maxBytes) throw new Error('file too large');
      chunks.push(c);
    }
    return { buffer: Buffer.concat(chunks), contentType: resp.headers.get('content-type') || '' };
  }
  throw new Error('too many redirects');
}

module.exports = { fetchPublic, assertPublicUrl, isPrivateIp };
