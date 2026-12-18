'use strict';

// Optional persistent cache backed by Upstash Redis (the engine behind Vercel
// KV), spoken over its REST API so there's no SDK dependency. Serverless hosts
// like Vercel discard the in-memory cache between cold starts, so without this
// every build re-fetches all discussion pages from one IP and gets rate-limited
// (429s). When the env vars are absent (e.g. local dev), this is a no-op and
// the in-memory cache is used alone.
//
// Reads either Vercel KV's variable names or Upstash's native ones, whichever
// the chosen integration injects.
function createKvStore({ keyPrefix = '', ttlMs } = {}) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  const enabled = Boolean(url && token);
  const ttlSec = ttlMs ? Math.max(1, Math.round(ttlMs / 1000)) : null;

  async function command(args) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    if (!res.ok) throw new Error(`KV ${res.status}`);
    return (await res.json()).result;
  }

  return {
    enabled,
    // A cache miss or any KV error degrades gracefully to re-rendering: the
    // store is an optimization, never a correctness dependency.
    async get(key) {
      if (!enabled) return undefined;
      try {
        const value = await command(['GET', keyPrefix + key]);
        return value == null ? undefined : value;
      } catch (err) {
        console.error(`KV get failed for ${key}: ${err.message}`);
        return undefined;
      }
    },
    // `ttlMs` overrides the store-wide default expiry for this key only; omit
    // it to use the ttl passed to createKvStore.
    async set(key, value, ttlMs) {
      if (!enabled) return;
      try {
        const args = ['SET', keyPrefix + key, value];
        const sec = ttlMs ? Math.max(1, Math.round(ttlMs / 1000)) : ttlSec;
        if (sec) args.push('EX', String(sec));
        await command(args);
      } catch (err) {
        console.error(`KV set failed for ${key}: ${err.message}`);
      }
    },
    // Set only if the key doesn't exist yet (write-once records). Resolves to
    // true when this call created the key, false if it already existed or on
    // error.
    async setnx(key, value, ttlMs) {
      if (!enabled) return false;
      try {
        const args = ['SET', keyPrefix + key, value, 'NX'];
        const sec = ttlMs ? Math.max(1, Math.round(ttlMs / 1000)) : ttlSec;
        if (sec) args.push('EX', String(sec));
        return (await command(args)) === 'OK';
      } catch (err) {
        console.error(`KV setnx failed for ${key}: ${err.message}`);
        return false;
      }
    },
    // Append to a list (an append-only log). The store-wide ttl is applied
    // when the push creates the list, so each list expires a fixed time after
    // its first entry without spending an EXPIRE on every append. Resolves to
    // the list's new length, or 0 on error.
    async rpush(key, value) {
      if (!enabled) return 0;
      try {
        const len = await command(['RPUSH', keyPrefix + key, value]);
        if (len === 1 && ttlSec) await command(['EXPIRE', keyPrefix + key, String(ttlSec)]);
        return len;
      } catch (err) {
        console.error(`KV rpush failed for ${key}: ${err.message}`);
        return 0;
      }
    },
  };
}

module.exports = { createKvStore };
