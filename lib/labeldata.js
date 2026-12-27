'use strict';

// Loads what lib/labels.js needs from KV: the stories (first-served records,
// plus the sync server's visible-from time where there is one) and the raw
// event log, one list per UTC day.

const { itemIdFor } = require('./syncstore');

const DAY = 24 * 60 * 60 * 1000;

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

function daysBetween(fromMs, toMs) {
  const out = [];
  for (let t = Date.parse(dayKey(fromMs)); t <= toMs; t += DAY) out.push(dayKey(t));
  return out;
}

function parseJson(raw) {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function createLabelData({
  kv,
  itemPrefix = 'offlinerss:item:',
  eventPrefix = 'offlinerss:events:',
  syncPrefix = 'offlinerss:sync:',
  predPrefix,
}) {
  // Every first-served record (SCAN, so no index to maintain).
  async function allItemRecords() {
    const keys = [];
    let cursor = '0';
    do {
      const [next, batch] = await kv.command(['SCAN', cursor, 'MATCH', `${itemPrefix}*`, 'COUNT', '1000']);
      keys.push(...(batch || []));
      cursor = String(next);
    } while (cursor !== '0');
    const records = [];
    for (const batch of chunks(keys, 200)) {
      const values = await kv.command(['MGET', ...batch]);
      for (const v of values || []) {
        const rec = parseJson(v);
        if (rec && rec.guid) records.push(rec);
      }
    }
    return records;
  }

  // Stories that became available at or after sinceMs. "Available" is when
  // the sync server let NetNewsWire see it, else when it was first served.
  async function loadStories(sinceMs) {
    const items = await allItemRecords();
    const syncVisible = new Map();
    const predictions = new Map();
    const durations = new Map();
    for (const batch of chunks(items, 200)) {
      const values = await kv.command([
        'MGET',
        ...batch.map((r) => `${syncPrefix}rec:${itemIdFor(r.guid)}`),
        ...batch.map((r) => `${predPrefix}${r.guid}`),
        ...batch.map((r) => `offlinerss:duration:${r.guid}`),
      ]);
      batch.forEach((r, i) => {
        const rec = parseJson(values && values[i]);
        if (rec && rec.visibleAt) syncVisible.set(r.guid, rec.visibleAt);
        const pred = parseJson(values && values[batch.length + i]);
        if (pred) predictions.set(r.guid, pred);
        const duration = parseJson(values && values[2 * batch.length + i]);
        if (duration) durations.set(r.guid, duration);
      });
    }
    return items
      .map((r) => ({
        guid: r.guid,
        feed: r.feed,
        title: r.title,
        link: r.link,
        commentsUrl: r.commentsUrl,
        author: r.author,
        pubDate: r.pubDate,
        selfPost: r.selfPost,
        articleWords: r.articleWords,
        description: r.description,
        firstServedAt: Date.parse(r.firstServedAt) || null,
        availableAt: syncVisible.get(r.guid) || Date.parse(r.firstServedAt) || null,
        prediction: predictions.get(r.guid) || null,
        durationPrediction: durations.get(r.guid) || null,
      }))
      .filter((s) => s.availableAt && s.availableAt >= sinceMs);
  }

  // Raw event lines for each UTC day in [fromMs, toMs], as stored.
  async function loadEventLines(fromMs, toMs) {
    const days = daysBetween(fromMs, toMs);
    const lines = [];
    for (const batch of chunks(days, 50)) {
      const results = await kv.pipeline(batch.map((d) => ['LRANGE', `${eventPrefix}${d}`, '0', '-1']));
      for (const r of results) lines.push(...(r || []));
    }
    return lines;
  }

  async function loadEvents(fromMs, toMs) {
    return (await loadEventLines(fromMs, toMs)).map(parseJson).filter(Boolean);
  }

  return { loadStories, loadEvents, loadEventLines };
}

module.exports = { createLabelData, daysBetween };
