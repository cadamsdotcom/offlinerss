'use strict';

// Storage for the sync server (see lib/readerapi.js), in KV:
//
//   <prefix>index            sorted set: item id -> visibleAt (epoch ms)
//   <prefix>index:<feed>     the same, per feed
//   <prefix>rec:<id>         JSON record: guid, feed, source story, timestamps
//   <prefix>read             set of read item ids
//   <prefix>starred          set of starred item ids
//
// Item ids are what NetNewsWire's Reader API client expects: a decimal 64-bit
// integer in id lists, and the long form "tag:google.com,2005:reader/item/"
// plus 16 hex digits elsewhere. Ours are the first 52 bits of a hash of the
// item's guid, so they're stable across instances and need no counter.

const crypto = require('crypto');

const LONG_ID_PREFIX = 'tag:google.com,2005:reader/item/';

function itemIdFor(guid) {
  const hex = crypto.createHash('sha256').update(String(guid)).digest('hex').slice(0, 13);
  return BigInt(`0x${hex}`).toString();
}

function longItemId(id) {
  return LONG_ID_PREFIX + BigInt.asUintN(64, BigInt(id)).toString(16).padStart(16, '0');
}

// Accepts the long form (hex) or the short form (decimal). Returns the decimal
// form, or null if it's neither.
function parseItemId(value) {
  const s = String(value == null ? '' : value).trim();
  const m = s.match(/reader\/item\/([0-9a-f]{1,16})$/i);
  if (m) return BigInt.asIntN(64, BigInt(`0x${m[1]}`)).toString();
  if (/^-?\d{1,20}$/.test(s)) return BigInt.asIntN(64, BigInt(s)).toString();
  return null;
}

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function createSyncStore({ kv, prefix = 'offlinerss:sync:', recordTtlMs }) {
  const key = (name) => prefix + name;
  const recTtlSec = String(Math.max(1, Math.round(recordTtlMs / 1000)));

  // Add items not already indexed. `entries`: [{ id, feed, visibleAt, record }].
  // NX throughout, so re-adding a known item never moves it or rewrites it.
  // Resolves to how many were actually new.
  async function add(entries) {
    let added = 0;
    for (const batch of chunks(entries, 100)) {
      const commands = [];
      for (const e of batch) {
        commands.push(['ZADD', key('index'), 'NX', String(e.visibleAt), e.id]);
        commands.push(['ZADD', key(`index:${e.feed}`), 'NX', String(e.visibleAt), e.id]);
        commands.push(['SET', key(`rec:${e.id}`), JSON.stringify(e.record), 'NX', 'EX', recTtlSec]);
      }
      const results = await kv.pipeline(commands);
      for (let i = 0; i < results.length; i += 3) added += Number(results[i]) || 0;
    }
    return added;
  }

  // Indexed ids with visibleAt in [sinceMs, untilMs], newest first, as
  // [{ id, ts }]. `feed` narrows to one feed.
  async function range({ feed, sinceMs = 0, untilMs }) {
    const flat = await kv.command([
      'ZREVRANGEBYSCORE', key(feed ? `index:${feed}` : 'index'),
      String(untilMs), String(sinceMs), 'WITHSCORES',
    ]);
    const out = [];
    for (let i = 0; i + 1 < (flat || []).length; i += 2) out.push({ id: flat[i], ts: Number(flat[i + 1]) });
    return out;
  }

  const members = async (name) => new Set((await kv.command(['SMEMBERS', key(name)])) || []);
  const readSet = () => members('read');
  const starredSet = () => members('starred');

  // Starred ids with their index timestamps (0 once pruned from the index),
  // newest first.
  async function starred() {
    const ids = [...(await starredSet())];
    if (!ids.length) return [];
    const scores = await kv.command(['ZMSCORE', key('index'), ...ids]);
    return ids
      .map((id, i) => ({ id, ts: Number((scores || [])[i]) || 0 }))
      .sort((a, b) => b.ts - a.ts);
  }

  async function records(ids) {
    const out = new Map();
    for (const batch of chunks(ids, 200)) {
      const values = await kv.command(['MGET', ...batch.map((id) => key(`rec:${id}`))]);
      batch.forEach((id, i) => {
        const raw = values && values[i];
        if (!raw) return;
        try {
          out.set(id, JSON.parse(raw));
        } catch {
          // Corrupt record: treat as missing.
        }
      });
    }
    return out;
  }

  // Set or clear a state ('read' or 'starred') on items. Resolves to the ids
  // whose state actually changed.
  async function mark(ids, state, on) {
    const changed = [];
    for (const batch of chunks(ids, 500)) {
      const [flags] = await kv.pipeline([['SMISMEMBER', key(state), ...batch]]);
      const flips = batch.filter((id, i) => Boolean(Number((flags || [])[i])) !== on);
      if (flips.length) await kv.command([on ? 'SADD' : 'SREM', key(state), ...flips]);
      changed.push(...flips);
    }
    return changed;
  }

  // Drop items that became visible before cutoffMs from the index and the read
  // set. Records expire on their own; starred ids are kept.
  async function prune(cutoffMs, feedKeys) {
    const old = await kv.command(['ZRANGEBYSCORE', key('index'), '-inf', `(${cutoffMs}`]);
    const commands = [['ZREMRANGEBYSCORE', key('index'), '-inf', `(${cutoffMs}`]];
    for (const f of feedKeys) commands.push(['ZREMRANGEBYSCORE', key(`index:${f}`), '-inf', `(${cutoffMs}`]);
    for (const batch of chunks(old || [], 500)) commands.push(['SREM', key('read'), ...batch]);
    await kv.pipeline(commands);
    return (old || []).length;
  }

  return { enabled: kv.enabled, add, range, readSet, starredSet, starred, records, mark, prune };
}

module.exports = { createSyncStore, itemIdFor, longItemId, parseItemId };
