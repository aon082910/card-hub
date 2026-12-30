// Vendored from aon082910/aon-signin node/limit.js, AoN Sign-In Spec 2.2.0 (tag v2.2.0, commit 5ecbb8d).
// Do not edit here: fix it in aon-signin and copy it in again together with testdata/cases.json.

// Failed sign-in counter (S-RATE-1, S-RATE-2, S-RATE-4, S-RATE-5). Port of go/signin/limit.go.

/**
 * Builds the key from the client address (Proxies.client) and the username (case-insensitive). The
 * address cap (S-RATE-4) reads the address from it, so build every key with limitKey.
 * @param {string} client
 * @param {string} username
 */
export function limitKey(client, username) {
  return `${client}|${String(username).toLowerCase()}`;
}

/**
 * The client address part of a limitKey, or null for a key without one.
 * @param {string} key
 */
function clientOf(key) {
  const i = key.indexOf('|');
  return i < 0 ? null : key.slice(0, i);
}

/**
 * Counts failed sign-in and setup tries per key. 10 failures in 15 minutes block the key (S-RATE-1), 50 over
 * all names block the client address (S-RATE-4). Use attempt before the password check, so tries that arrive
 * together cannot all pass (S-RATE-5).
 */
export class Limiter {
  /** @typedef {{ n: number, first: number }} Hit */
  /** @type {Map<string, Hit>} */
  #hits = new Map();
  /** @type {Map<string, Map<string, Hit>>} client address: its keys in #hits */
  #clients = new Map();

  /**
   * @param {object} [opts]
   * @param {number} [opts.max] failures allowed in the window (default 10)
   * @param {number} [opts.windowMs] window length in milliseconds (default 15 minutes)
   * @param {() => number} [opts.now] clock in milliseconds (default Date.now), for tests
   * @param {number} [opts.maxPerClient] failures allowed per client address over all names (default 50;
   *   negative: no cap; never below max)
   */
  constructor({ max = 10, windowMs = 15 * 60 * 1000, now = Date.now, maxPerClient = 50 } = {}) {
    this.max = max > 0 ? max : 10;
    this.windowMs = windowMs > 0 ? windowMs : 15 * 60 * 1000;
    this.now = now;
    this.maxPerClient = maxPerClient < 0 ? maxPerClient : Math.max(maxPerClient || 50, this.max);
  }

  /** @param {string} key */
  #drop(key) {
    this.#hits.delete(key);
    const client = clientOf(key);
    const keys = client === null ? undefined : this.#clients.get(client);
    if (!keys) return;
    keys.delete(key);
    if (keys.size === 0) this.#clients.delete(/** @type {string} */ (client));
  }

  /**
   * Reports whether key has used up its tries in the current window (S-RATE-1), or its client address has
   * used up the tries of all names together (S-RATE-4). It counts nothing: before a password or code check use
   * attempt.
   * @param {string} key
   */
  blocked(key) {
    const now = this.now();
    const h = this.#hits.get(key);
    if (h) {
      if (now - h.first > this.windowMs) this.#drop(key);
      else if (h.n >= this.max) return true;
    }
    const client = clientOf(key);
    if (client === null || this.maxPerClient < 0) return false;
    let total = 0;
    for (const [k, v] of this.#clients.get(client) ?? []) {
      if (now - v.first > this.windowMs) {
        this.#drop(k);
        continue;
      }
      total += v.n;
      if (total >= this.maxPerClient) return true;
    }
    return false;
  }

  /**
   * Checks key as blocked does and counts the try, in one step (S-RATE-5). null: blocked, nothing is counted,
   * answer "too many tries". Call it before the password hash. Then:
   * - wrong password or code: nothing, the try is counted;
   * - signed in: success(key);
   * - right password, second step still to come: nothing, the try stays counted (S-2FA-5);
   * - no answer about the password or code (an internal error, busy): giveBack() on the result. It works once,
   *   and does nothing after a success for the key or the end of the window, so it never takes back another
   *   request's try.
   * @param {string} key
   * @returns {{ giveBack: () => void } | null}
   */
  attempt(key) {
    if (this.blocked(key)) return null;
    /** @type {Hit | null} */
    let hit = this.#count(key);
    return {
      giveBack: () => {
        if (hit && this.#hits.get(key) === hit && --hit.n === 0) this.#drop(key);
        hit = null;
      },
    };
  }

  /**
   * Records one failed try. Do not call it for a try that attempt counted.
   * @param {string} key
   */
  fail(key) {
    this.#count(key);
  }

  /**
   * @param {string} key
   * @returns {Hit}
   */
  #count(key) {
    const now = this.now();
    let hit = this.#hits.get(key);
    if (hit && now - hit.first <= this.windowMs) {
      hit.n++;
    } else {
      hit = { n: 1, first: now };
      this.#hits.set(key, hit);
      const client = clientOf(key);
      if (client !== null) {
        const keys = this.#clients.get(client) ?? new Map();
        this.#clients.set(client, keys.set(key, hit));
      }
    }
    if (this.#hits.size > 10000) {
      for (const [k, v] of this.#hits) {
        if (now - v.first > this.windowMs) this.#drop(k);
      }
    }
    return hit;
  }

  /**
   * Clears the counter for key after a success (S-RATE-2). The failures of other names from the same address
   * stay (S-RATE-4).
   * @param {string} key
   */
  success(key) {
    this.#drop(key);
  }
}
