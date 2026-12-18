'use strict';

const express = require('express');
const compression = require('compression');
const { BoundedCache } = require('./lib/cache');
const { createKvStore } = require('./lib/kvstore');
const { renderDiscussion, renderArticle, renderFallback } = require('./lib/render');
const { FEEDS, fetchSourceItems } = require('./lib/feeds');
const { createTracking, PIXEL_GIF } = require('./lib/tracking');
const { createSyncStore, itemIdFor } = require('./lib/syncstore');
const { createReaderApi } = require('./lib/readerapi');
const { createLabelData } = require('./lib/labeldata');
const { labelStories } = require('./lib/labels');
const ratings = require('./lib/ratings');
const { renderDebugPage } = require('./lib/debugpage');

const app = express();
const PORT = process.env.PORT || 3000;
const SECRET = process.env.API_SECRET;

if (!SECRET) {
  console.error('API_SECRET env var required');
  process.exit(1);
}

// Tunables (all optional, with sensible defaults).
const ENTRY_TTL_MS = parseInt(process.env.ENTRY_TTL_MS || String(24 * 60 * 60 * 1000), 10);
const ENTRY_MAX = parseInt(process.env.ENTRY_MAX || '500', 10);
const FETCH_CONCURRENCY = parseInt(process.env.FETCH_CONCURRENCY || '3', 10);

// Overall wall-clock budget for assembling a feed. Individual fetch timeouts
// don't bound the whole build: a single front-page story whose host blackholes
// our datacenter IP can burn ~60s across the direct/Jina/archive/Wayback tiers
// (each retried), and a few of those in parallel push the function past Vercel's
// maxDuration — failing the *entire* feed with FUNCTION_INVOCATION_TIMEOUT
// rather than just that one entry. This deadline caps the render phase a margin
// under maxDuration; whatever hasn't finished by then is served as a link-out
// fallback, so the feed always returns valid and on time and slow entries
// degrade individually. Their in-flight renders still populate the cache when
// they eventually complete (or get negative-cached), so later builds are fast.
//
// The budget is derived from maxDuration so the two can't silently drift: it
// must stay under the platform's kill timer, but only by enough to cover the
// after-the-deadline work (assemble + gzip the feed is ~50ms; the rest of the
// headroom absorbs setTimeout jitter — the deadline races synchronous HTML
// parses that block the event loop — plus cold-start and egress). Keep
// MAX_DURATION_MS in sync with vercel.json's maxDuration. BUILD_BUDGET_MS still
// works as an explicit override for anyone who wants to pin the budget directly.
const MAX_DURATION_MS = parseInt(process.env.MAX_DURATION_MS || String(60 * 1000), 10);
const BUDGET_HEADROOM_MS = parseInt(process.env.BUDGET_HEADROOM_MS || String(8 * 1000), 10);
const BUILD_BUDGET_MS =
  parseInt(process.env.BUILD_BUDGET_MS, 10) || Math.max(1000, MAX_DURATION_MS - BUDGET_HEADROOM_MS);

// Per-kind entry lifetimes. Articles are immutable once published, so they get
// the long default; discussions are append-only and grow while a story is hot,
// so comments get a much shorter TTL to re-render and pick up new replies.
// ENTRY_TTL_MS remains the article default for backward compatibility.
const ARTICLE_TTL_MS = parseInt(process.env.ARTICLE_TTL_MS || String(ENTRY_TTL_MS), 10);
const COMMENTS_TTL_MS = parseInt(process.env.COMMENTS_TTL_MS || String(30 * 60 * 1000), 10);

// id -> rendered HTML of a discussion page. This is the "map from id to
// content" that avoids re-fetching pages we've already rendered; it is bounded
// in both age (TTL) and size (LRU eviction) so memory can't grow forever. The
// default ttl is the longer (article) one; comments entries pass their own
// shorter ttl per set() below.
const entryCache = new BoundedCache({ maxEntries: ENTRY_MAX, ttlMs: ARTICLE_TTL_MS });

// Optional L2 cache that survives serverless cold starts (see lib/kvstore.js).
// Disabled automatically when its env vars are absent. The deploy's git commit
// (injected by Vercel) namespaces the keys, so a new deploy starts with a fresh
// cache and never serves HTML rendered by older code; stale keys expire by TTL.
const RENDER_VERSION = (process.env.VERCEL_GIT_COMMIT_SHA || 'dev').slice(0, 7);
const entryStore = createKvStore({
  keyPrefix: `offlinerss:${RENDER_VERSION}:entry:`,
  ttlMs: ARTICLE_TTL_MS,
});

// Negative cache. When an entry can't be rendered (every article fallback
// missed, a fetch timed out, etc.) we remember that briefly so we don't
// re-attempt it — and re-spend its whole fetch budget — on every single build.
// Without this, one persistently failing page is retried on each refresh and
// can keep timing the function out indefinitely even when the rest is cached.
// The TTL is short so an entry recovers on its own once the upstream issue
// clears (e.g. a transient 429). Mirrors the entry cache's L1 + L2 layering.
const FAIL_TTL_MS = parseInt(process.env.FAIL_TTL_MS || String(10 * 60 * 1000), 10);
const failCache = new BoundedCache({ maxEntries: ENTRY_MAX, ttlMs: FAIL_TTL_MS });
const failStore = createKvStore({
  keyPrefix: `offlinerss:${RENDER_VERSION}:fail:`,
  ttlMs: FAIL_TTL_MS,
});

// Stale-on-error cache. Holds the last successfully rendered HTML for each
// entry far longer than its freshness TTL, so when a re-render fails (e.g. an
// HN 429 on a comments refresh, after the short comments TTL has already
// evicted the fresh copy) we can serve the previous render instead of the
// link-out fallback. Refreshed on every successful render, so it only ages
// while renders keep failing. A slightly stale comment thread — or a day-old
// copy of an immutable article — beats a "couldn't load" card. Read only on
// the failure paths below, so the warm/success path never touches it. Mirrors
// the entry cache's L1 + L2 layering.
const STALE_TTL_MS = parseInt(process.env.STALE_TTL_MS || String(24 * 60 * 60 * 1000), 10);
const lastGoodCache = new BoundedCache({ maxEntries: ENTRY_MAX, ttlMs: STALE_TTL_MS });
const lastGoodStore = createKvStore({
  keyPrefix: `offlinerss:${RENDER_VERSION}:good:`,
  ttlMs: STALE_TTL_MS,
});

// Last-good cache for the *source story list* itself. Per-story rendered content
// is cached above, but the result of the one source RSS fetch per build — the
// list of stories — was not, so a slow or failed source fetch took down the
// whole feed with a 500 even when every entry was still cached. hnrss.org (the
// HN source) has flaky days where it stalls or errors; that shouldn't break the
// feed. We hold the last good parsed list far longer than a build interval and
// fall back to it when a fetch fails, so a transient source outage degrades to a
// slightly stale front page instead of a dead feed. Refreshed on every
// successful fetch, so it only ages during an outage. KV values are strings, so
// the list is JSON-encoded into L2. Mirrors the entry caches' L1 + L2 layering.
const SOURCE_STALE_TTL_MS = parseInt(
  process.env.SOURCE_STALE_TTL_MS || String(6 * 60 * 60 * 1000),
  10
);
const sourceCache = new BoundedCache({ maxEntries: 16, ttlMs: SOURCE_STALE_TTL_MS });
const sourceStore = createKvStore({
  keyPrefix: `offlinerss:${RENDER_VERSION}:source:`,
  ttlMs: SOURCE_STALE_TTL_MS,
});

// Reading signals (see README "Reading signals"). Each item gets a small script
// that reports how it was read to /events; the events go to an append-only log
// in KV, one list per UTC day, and each story's first-served time and details
// are recorded once. These keys deliberately omit RENDER_VERSION: a renderer
// change must not orphan the reading history. TRACKING=off disables both the
// script and the endpoints.
const tracking = createTracking({
  secret: SECRET,
  enabled: !/^(0|off|false|no)$/i.test(process.env.TRACKING || ''),
});
const DAY_MS = 24 * 60 * 60 * 1000;
const EVENTS_TTL_MS = parseInt(process.env.EVENTS_TTL_DAYS || '365', 10) * DAY_MS;
const ITEM_TTL_MS = parseInt(process.env.ITEM_TTL_DAYS || '400', 10) * DAY_MS;
const eventStore = createKvStore({ keyPrefix: 'offlinerss:events:', ttlMs: EVENTS_TTL_MS });
const itemStore = createKvStore({ keyPrefix: 'offlinerss:item:', ttlMs: ITEM_TTL_MS });
// Guids this instance has already recorded, so a warm instance doesn't send a
// (no-op) SET NX for every item on every build.
const recordedItems = new BoundedCache({ maxEntries: 2000, ttlMs: ITEM_TTL_MS });

// The address readers reach this service at, for links embedded in items.
// Behind a TLS-terminating proxy (Vercel) req.protocol can read "http", and a
// beacon to an http URL from an https page is blocked as mixed content, so
// prefer the forwarded protocol. PUBLIC_URL overrides both.
function baseUrlOf(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const proto = String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
}

// Rough word count of rendered HTML (the article's length, for normalising
// reading time later).
function countWords(html) {
  const text = String(html || '').replace(/<[^>]*>/g, ' ').replace(/&[#\w]+;/g, ' ');
  return text.split(/\s+/).filter(Boolean).length;
}

// Record when each story was first served, with its details as served (titles
// and scores change later). Write-once, so later builds never move the date.
async function recordServed(feed, items) {
  if (!tracking.enabled || !itemStore.enabled) return;
  const servedAt = new Date().toISOString();
  const fresh = items.filter((item) => !recordedItems.get(item.guid));
  await Promise.all(
    fresh.map((item) => {
      recordedItems.set(item.guid, true);
      const record = {
        guid: item.guid,
        feed: feed.key,
        firstServedAt: servedAt,
        title: item.title,
        link: item.link || null,
        commentsUrl: item.commentsUrl || null,
        author: item.author || null,
        pubDate: item.pubDate || null,
        selfPost: !item.hasArticle,
        // Null when the article failed to render (or it's a self-post).
        articleWords: item.articleWords == null ? null : item.articleWords,
        description: item.origDescription ? String(item.origDescription).slice(0, 2000) : null,
      };
      return itemStore.setnx(item.guid, JSON.stringify(record));
    })
  );
}

// Sync server (see lib/readerapi.js and README "Syncing with NetNewsWire").
// NetNewsWire fetches each synced item's content once and never again, so an
// item only joins the sync index once its content is ready: never while a
// render is still unfinished, and not while a render has failed unless it
// keeps failing past the grace period. SYNC_SETTLE_MINUTES optionally holds new
// stories back so their threads can grow before they're fetched.
const SYNC_ENABLED = !/^(0|off|false|no)$/i.test(process.env.SYNC || '');
const minutes = (name, dflt) => parseFloat(process.env[name] || String(dflt)) * 60 * 1000;
const SYNC_RETENTION_MS = parseInt(process.env.SYNC_RETENTION_DAYS || '30', 10) * DAY_MS;
const SYNC_SETTLE_MS = minutes('SYNC_SETTLE_MINUTES', 0);
const SYNC_REFRESH_MS = minutes('SYNC_REFRESH_MINUTES', 10);
const SYNC_FAILURE_GRACE_MS = minutes('SYNC_FAILURE_GRACE_MINUTES', 120);
// Render budget for sync requests. Shorter than a feed build's, so NetNewsWire
// gets an answer well inside its request timeout; anything unfinished joins on
// a later refresh (and the abandoned renders still fill the cache).
const SYNC_BUDGET_MS = parseInt(process.env.SYNC_BUDGET_MS || '20000', 10);
const SYNC_MAX_CONTENT_BYTES = parseInt(process.env.SYNC_MAX_CONTENT_BYTES || String(8 * 1024 * 1024), 10);
const syncKv = createKvStore();

// Activity log for the /debug page: notable sync, rating and export events,
// kept in KV (last DEBUG_LOG_MAX entries, 14 days) so every server instance's
// activity is visible, not just the one serving the page. Also printed.
const DEBUG_LOG_KEY = 'offlinerss:debug:log';
const DEBUG_LOG_MAX = 300;
const INSTANCE_ID = Math.random().toString(36).slice(2, 8);
async function debugLog(area, level, msg) {
  (level === 'error' ? console.error : console.log)(`[${area}] ${msg}`);
  if (!syncKv.enabled) return;
  try {
    const entry = JSON.stringify({ t: Date.now(), area, level, msg, inst: INSTANCE_ID });
    await syncKv.pipeline([
      ['LPUSH', DEBUG_LOG_KEY, entry],
      ['LTRIM', DEBUG_LOG_KEY, '0', String(DEBUG_LOG_MAX - 1)],
      ['EXPIRE', DEBUG_LOG_KEY, String(14 * 24 * 60 * 60)],
    ]);
  } catch {
    // Logging must never break the request.
  }
}
const syncStore = createSyncStore({ kv: syncKv, recordTtlMs: SYNC_RETENTION_MS + 7 * DAY_MS });
if (!SYNC_ENABLED) syncStore.enabled = false;
// Guids already in the index (skip re-adding), and when this instance first
// saw each not-yet-indexed guid (for the failure grace period).
const syncIndexed = new BoundedCache({ maxEntries: 4000, ttlMs: SYNC_RETENTION_MS });
const syncFirstSeen = new BoundedCache({ maxEntries: 4000, ttlMs: DAY_MS });
const syncLastRefresh = new Map();
let syncLastPrune = 0;

// Add a build's ready items to the sync index.
async function indexForSync(feed, sources, items) {
  if (!syncStore.enabled) return;
  const now = Date.now();
  const entries = [];
  for (const item of items) {
    if (!item.src || syncIndexed.get(item.guid)) continue;
    if (item.budgeted) continue;
    if (!syncFirstSeen.get(item.guid)) syncFirstSeen.set(item.guid, now);
    if (item.renderFailed && now - syncFirstSeen.get(item.guid) < SYNC_FAILURE_GRACE_MS) continue;
    const src = item.src;
    const visibleAt = now + SYNC_SETTLE_MS;
    entries.push({
      id: itemIdFor(item.guid),
      feed: feed.key,
      visibleAt,
      record: {
        guid: item.guid,
        feed: feed.key,
        firstSeenAt: syncFirstSeen.get(item.guid),
        visibleAt,
        src: {
          id: src.id,
          title: src.title,
          link: src.link,
          commentsUrl: src.commentsUrl,
          author: src.author,
          pubDate: src.pubDate,
          origDescription: src.origDescription ? String(src.origDescription).slice(0, 2000) : null,
        },
      },
    });
  }
  if (!entries.length) return;
  try {
    const added = await syncStore.add(entries);
    for (const e of entries) syncIndexed.set(e.record.guid, true);
    if (added) await debugLog('sync', 'info', `${feed.key}: indexed ${added} new item(s)`);
  } catch (err) {
    await debugLog('sync', 'error', `${feed.key}: indexing failed: ${err.message}`);
  }
}

// Pull new stories into the index: rebuild each feed whose last rebuild on this
// instance is older than SYNC_REFRESH_MINUTES. Called on a NetNewsWire refresh.
async function syncRefresh(baseUrl) {
  const start = Date.now();
  await Promise.all(
    Object.values(FEEDS).map(async (feed) => {
      if (start - (syncLastRefresh.get(feed.key) || 0) < SYNC_REFRESH_MS) return;
      syncLastRefresh.set(feed.key, start);
      try {
        const { items: sources } = await getSourceItems(feed);
        const { items, stats } = await assembleItems(feed, sources, baseUrl, {
          deadline: start + SYNC_BUDGET_MS,
        });
        await recordServed(feed, items);
        await rateItems(feed, items, { deadline: start + SYNC_BUDGET_MS + RATING_TIMEOUT_MS });
        await indexForSync(feed, sources, items);
        await debugLog(
          'sync',
          stats.failed || stats.budgeted ? 'warn' : 'info',
          `${feed.key} refreshed in ${Date.now() - start}ms (rendered ${stats.rendered}, ` +
            `failed ${stats.failed}, budgeted ${stats.budgeted})`
        );
      } catch (err) {
        await debugLog('sync', 'error', `${feed.key} refresh failed: ${err.message}`);
      }
    })
  );
  if (start - syncLastPrune > 6 * 60 * 60 * 1000) {
    syncLastPrune = start;
    try {
      const n = await syncStore.prune(start - SYNC_RETENTION_MS, Object.keys(FEEDS));
      if (n) await debugLog('sync', 'info', `pruned ${n} item(s) older than ${SYNC_RETENTION_MS / DAY_MS} days`);
    } catch (err) {
      await debugLog('sync', 'error', `prune failed: ${err.message}`);
    }
  }
}

// Render stored items for NetNewsWire, from the render cache where possible.
// Returns guid -> item for items that are ready; unfinished ones are left out.
async function syncContentsFor(records, baseUrl) {
  const deadline = Date.now() + SYNC_BUDGET_MS;
  const byFeed = new Map();
  for (const rec of records) {
    if (!FEEDS[rec.feed] || !rec.src) continue;
    if (!byFeed.has(rec.feed)) byFeed.set(rec.feed, []);
    byFeed.get(rec.feed).push(rec.src);
  }
  const ready = new Map();
  await Promise.all(
    [...byFeed].map(async ([key, sources]) => {
      const { items } = await assembleItems(FEEDS[key], sources, baseUrl, { deadline });
      const done = items.filter((item) => !item.budgeted);
      await rateItems(FEEDS[key], done);
      for (const item of done) ready.set(item.guid, item);
    })
  );
  return ready;
}

// Read/starred changes from NetNewsWire, into the reading-signal log.
async function logSyncEvents(changes, batchSize, userAgent) {
  if (!tracking.enabled) return;
  const ids = [...new Set(changes.flatMap((c) => c.ids))];
  const recs = await syncStore.records(ids);
  const rx = Date.now();
  const dev = tracking.deviceOf(userAgent);
  const names = { read: ['unread', 'read'], starred: ['unstar', 'star'] };
  const events = [];
  for (const c of changes) {
    for (const id of c.ids) {
      const rec = recs.get(id);
      events.push({
        src: 'sync',
        g: rec ? rec.guid : null,
        id,
        ev: names[c.state][c.on ? 1 : 0],
        rx,
        dev,
        batch: batchSize,
      });
    }
  }
  await storeEvents(events);
}

// Fetch the source story list, but never let a slow/failed source fetch break an
// otherwise-serveable feed. On success, refresh the last-good copy (L1 + L2). On
// failure, fall back to the last good list (L1 then L2). Only a failure with no
// prior list to fall back to propagates (a genuine cold first failure).
async function getSourceItems(feed) {
  try {
    const items = await fetchSourceItems(feed);
    sourceCache.set(feed.key, items);
    await sourceStore.set(feed.key, JSON.stringify(items));
    return { items, stale: false };
  } catch (err) {
    const local = sourceCache.get(feed.key);
    if (local) {
      console.warn(
        `[build] ${feed.key} source fetch failed (${err.message}); serving last-good list (L1, ${local.length} stories)`
      );
      return { items: local, stale: true };
    }
    const remoteRaw = await sourceStore.get(feed.key);
    if (remoteRaw) {
      try {
        const remote = JSON.parse(remoteRaw);
        sourceCache.set(feed.key, remote);
        console.warn(
          `[build] ${feed.key} source fetch failed (${err.message}); serving last-good list (L2, ${remote.length} stories)`
        );
        return { items: remote, stale: true };
      } catch {
        // Corrupt L2 value — fall through to rethrow.
      }
    }
    throw err;
  }
}

// Each feed is reassembled from a fresh source fetch on every request, so the
// story list always reflects the current front page (nothing falls through a
// stale-feed window). This stays cheap because per-story rendered content is
// cached above — a rebuild only fetches/renders stories it hasn't seen yet.

// Each item repeats the same stylesheets, so the assembled feed is large but
// highly compressible; gzip cuts the wire transfer ~7x.
app.use(compression());

// Health check is exempt from the secret so uptime monitors can probe it.
app.get('/health', (_req, res) => res.type('text/plain').send('ok'));

// Reading-signal endpoints. Exempt from the secret too: they're called from
// inside feed items, which carry a per-item key instead (checked in
// cleanEvent). The tracker posts JSON as text/plain via sendBeacon, so the
// cross-origin request needs no CORS preflight and its response is never read.
// Resolves true when stored, or when there's no KV to store them in (events
// are then discarded by design, so a retry wouldn't help).
async function storeEvents(events) {
  if (!eventStore.enabled) return true;
  const byDay = new Map();
  for (const ev of events) {
    const day = new Date(ev.rx).toISOString().slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(JSON.stringify(ev));
  }
  const lengths = await Promise.all([...byDay].map(([day, lines]) => eventStore.rpush(day, lines)));
  return lengths.every((n) => n > 0);
}
const storeEvent = (ev) => storeEvents([ev]);

// Readable cross-origin, so the in-item script can tell a stored or rejected
// event from a server error worth retrying. Set before the body is parsed so
// it's on every response, including a too-large body. Responses carry no data.
const eventsCors = (_req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  next();
};

app.post('/events', eventsCors, express.text({ type: () => true, limit: '8kb' }), async (req, res) => {
  if (!tracking.enabled) return res.status(404).end();
  let raw;
  try {
    raw = JSON.parse(req.body);
  } catch {
    return res.status(400).end();
  }
  const ev = tracking.cleanEvent(raw, req.get('user-agent'));
  if (!ev) return res.status(403).end();
  // Report a storage failure as a server error so the script retries.
  if (!(await storeEvent(ev))) return res.status(503).end();
  res.status(204).end();
});

// The <noscript> fallback: an image load records the open when the reader has
// JavaScript turned off.
app.get('/events.gif', async (req, res) => {
  if (tracking.enabled) {
    const ev = tracking.cleanEvent(
      { g: req.query.g, k: req.query.k, ev: req.query.ev === 'open' ? 'open' : null, at: Date.now() },
      req.get('user-agent')
    );
    if (ev) {
      ev.noscript = 1;
      await storeEvent(ev);
    }
  }
  res.set('Cache-Control', 'no-store').type('image/gif').send(PIXEL_GIF);
});

// The sync server authenticates with its own login (see lib/readerapi.js), so
// it's mounted ahead of the ?secret check.
app.use(
  '/greader',
  createReaderApi({
    secret: SECRET,
    password: SECRET,
    store: syncStore,
    feeds: FEEDS,
    baseUrlOf,
    refresh: syncRefresh,
    contentsFor: syncContentsFor,
    logSyncEvents,
    maxContentBytes: SYNC_MAX_CONTENT_BYTES,
    log: debugLog,
    unavailableMessage: SYNC_ENABLED
      ? 'Sync needs the KV store (KV_REST_API_URL / KV_REST_API_TOKEN).'
      : 'Sync is turned off (SYNC=off).',
  })
);

// Auth middleware - require ?secret=xxx (mirrors tpcal).
app.use((req, res, next) => {
  if (req.query.secret !== SECRET) return res.status(404).send('Not found');
  next();
});

/** Run async tasks with bounded concurrency, preserving input order. */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

/**
 * Last successfully rendered HTML for an entry (the stale-on-error fallback),
 * checked L1 then L2 and promoting an L2 hit into L1. Undefined when there's no
 * prior good render to fall back to.
 */
async function getLastGood(id) {
  const local = lastGoodCache.get(id);
  if (local) return local;
  const remote = await lastGoodStore.get(id);
  if (remote) {
    lastGoodCache.set(id, remote);
    return remote;
  }
  return undefined;
}

/**
 * Get a discussion page's rendered HTML. Checks the in-memory cache (L1), then
 * the persistent KV store (L2) if configured, and only re-renders on a full
 * miss — populating both layers so later builds and cold starts reuse it. When
 * a re-render fails, falls back to the last good render (stale-on-error) before
 * giving up and letting the caller show the link-out fallback.
 */
async function getEntryHtml(id, kind, targetUrl, feedKey, story, stats) {
  // Comments are append-only and grow while a story is active, so they expire
  // quickly to be re-rendered; articles are immutable and kept for the long
  // default. Computed once here and reused for every positive-cache write
  // below, so an entry's L1 and L2 copies share the same expiry.
  const ttl = kind === 'comments' ? COMMENTS_TTL_MS : ARTICLE_TTL_MS;
  const local = entryCache.get(id);
  if (local) {
    if (stats) stats.l1++;
    return local;
  }
  const remote = await entryStore.get(id);
  if (remote) {
    if (stats) stats.l2++;
    entryCache.set(id, remote, ttl);
    return remote;
  }
  // If we recently failed to render this entry, don't retry it on this build:
  // serve the last good render if we have one, else re-throw the remembered
  // error so the caller shows the link-out fallback — either way without
  // re-spending the fetch budget. Checked only on a positive-cache miss, so the
  // warm/success path pays no extra lookups.
  const failedLocal = failCache.get(id);
  if (failedLocal) {
    if (stats) stats.skipped++;
    const stale = await getLastGood(id);
    if (stale) {
      if (stats) stats.stale++;
      return stale;
    }
    throw new Error(failedLocal);
  }
  const failedRemote = await failStore.get(id);
  if (failedRemote) {
    if (stats) stats.skipped++;
    failCache.set(id, failedRemote);
    const stale = await getLastGood(id);
    if (stale) {
      if (stats) stats.stale++;
      return stale;
    }
    throw new Error(failedRemote);
  }
  // Cold render. Log the start so an entry that's still in flight when the
  // function is killed (FUNCTION_INVOCATION_TIMEOUT) is identifiable: it leaves
  // a "start" line with no matching completion. The render functions log their
  // own fetch/parse/tier timing on completion; here we just time the whole
  // entry and report failures (with elapsed ms).
  const t0 = Date.now();
  console.log(`[entry] start ${id} ${targetUrl}`);
  try {
    const html =
      kind === 'article'
        ? await renderArticle(targetUrl, feedKey, story)
        : await renderDiscussion(targetUrl, feedKey, story);
    if (stats) stats.rendered++;
    console.log(`[entry] ok ${id} ${Date.now() - t0}ms ${html.length}b`);
    entryCache.set(id, html, ttl);
    await entryStore.set(id, html, ttl);
    // Refresh the stale-on-error copy (long TTL) so it only ages while renders
    // are failing.
    lastGoodCache.set(id, html);
    await lastGoodStore.set(id, html);
    return html;
  } catch (err) {
    // Remember the failure (short TTL) so the next build doesn't re-attempt the
    // same slow render. Then, rather than failing outright, serve the last good
    // render if we have one (stale-on-error) — better a slightly old thread than
    // a "couldn't load" card. Only with no prior render do we re-throw, letting
    // the caller show the link-out fallback.
    const msg = err.message || String(err);
    if (stats) stats.failed++;
    console.warn(`[entry] FAIL ${id} ${Date.now() - t0}ms: ${msg}`);
    failCache.set(id, msg);
    await failStore.set(id, msg);
    const stale = await getLastGood(id);
    if (stale) {
      if (stats) stats.stale++;
      console.warn(`[entry] stale-served ${id} (render failed; using last good render)`);
      return stale;
    }
    throw err;
  }
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function cdata(str) {
  // Safely embed arbitrary HTML in CDATA by splitting any "]]>" sequences.
  return `<![CDATA[${String(str || '').replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
}

function rfc822(dateStr) {
  const d = dateStr ? new Date(dateStr) : new Date();
  return (isNaN(d.getTime()) ? new Date() : d).toUTCString();
}

function buildRss(feed, items, selfUrl) {
  const parts = [];
  parts.push('<?xml version="1.0" encoding="UTF-8"?>');
  parts.push(
    '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom">'
  );
  parts.push('<channel>');
  parts.push(`<title>${escapeXml(feed.title)}</title>`);
  parts.push(`<link>${escapeXml(feed.homepage)}</link>`);
  parts.push(`<description>${escapeXml(feed.description)}</description>`);
  parts.push(`<lastBuildDate>${rfc822()}</lastBuildDate>`);
  parts.push(`<generator>offlinerss</generator>`);
  if (selfUrl) {
    parts.push(`<atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml"/>`);
  }

  for (const item of items) {
    parts.push('<item>');
    parts.push(`<title>${escapeXml(item.displayTitle || item.title)}</title>`);
    if (item.link) parts.push(`<link>${escapeXml(item.link)}</link>`);
    parts.push(`<guid isPermaLink="false">${escapeXml(item.guid)}</guid>`);
    if (item.pubDate) parts.push(`<pubDate>${rfc822(item.pubDate)}</pubDate>`);
    if (item.author) parts.push(`<dc:creator>${escapeXml(item.author)}</dc:creator>`);
    if (item.commentsUrl) parts.push(`<comments>${escapeXml(item.commentsUrl)}</comments>`);
    if (item.origDescription) {
      parts.push(`<description>${cdata(item.origDescription)}</description>`);
    }
    if (item.contentHtml) {
      parts.push(`<content:encoded>${cdata(item.contentHtml)}</content:encoded>`);
    }
    parts.push('</item>');
  }

  parts.push('</channel>');
  parts.push('</rss>');
  return parts.join('\n');
}

/**
 * Render a list of source stories into feed items (each with `contentHtml`),
 * in the given order. Used by the RSS feeds and by the sync server, which
 * rebuilds items from stored source stories. Renders are capped at `deadline`
 * (epoch ms): anything unfinished gets a link-out fallback and its item is
 * flagged `budgeted`; an item with a part whose render failed is flagged
 * `renderFailed`.
 */
async function assembleItems(feed, sources, baseUrl, { deadline }) {
  const items = [];
  const tasks = [];
  for (const src of sources) {
    const story = {
      title: src.title,
      link: src.link,
      author: src.author,
      pubDate: src.pubDate,
      commentsUrl: src.commentsUrl,
    };

    // Self/text posts (Ask HN, Lobsters discussions, etc.) have no external
    // article: their `link` is the discussion page itself, and the discussion
    // view already renders the post's own body above the thread — so render
    // just the discussion.
    const isSelfPost = !src.link || src.link === src.commentsUrl;
    if (isSelfPost) {
      const target = src.commentsUrl || src.link;
      // Keep the `comments:` cache/guid namespace so this render shares a cache
      // key with the discussion half of a combined item.
      const selfItem = {
        title: src.title,
        link: target,
        guid: `comments:${src.id}`,
        pubDate: src.pubDate,
        author: src.author,
        commentsUrl: src.commentsUrl,
        origDescription: src.origDescription,
        src,
      };
      items.push(selfItem);
      if (target) {
        tasks.push({ item: selfItem, kind: 'comments', cacheId: `comments:${src.id}`, targetUrl: target, story });
      }
      continue;
    }

    // External-link stories become one item holding both renders: the
    // reader-mode article (a collapsible block, open by default) followed by
    // the threaded discussion. The two halves are still rendered and cached
    // separately — under their own `article:`/`comments:` keys and TTLs, so a
    // comments refresh never re-fetches the immutable article — and stitched
    // together once both have resolved (see combineParts below).
    const storyItem = {
      title: src.title,
      link: src.link,
      guid: `story:${src.id}`,
      pubDate: src.pubDate,
      author: src.author,
      commentsUrl: src.commentsUrl,
      origDescription: src.origDescription,
      src,
      parts: {},
    };
    items.push(storyItem);
    tasks.push({ item: storyItem, part: 'article', kind: 'article', cacheId: `article:${src.id}`, targetUrl: src.link, story });
    if (src.commentsUrl) {
      tasks.push({ item: storyItem, part: 'comments', kind: 'comments', cacheId: `comments:${src.id}`, targetUrl: src.commentsUrl, story });
    }
  }

  // Where a task's rendered HTML goes: its slot in a combined item, or the
  // item's whole content for single-part (self-post) items. A part that fails
  // gets a compact fallback (no title banner) since it sits inside an item.
  const has = (t) => (t.part ? t.item.parts[t.part] : t.item.contentHtml);
  const put = (t, html) => {
    if (t.part) t.item.parts[t.part] = html;
    else t.item.contentHtml = html;
  };
  const fallback = (t, err) =>
    renderFallback(t.targetUrl, feed.key, t.story, err, { compact: Boolean(t.part) });

  // Per-build tally of how each entry resolved (cache hits vs. fresh renders vs.
  // failures), summarized at the end. getEntryHtml does the per-entry logging.
  const stats = { l1: 0, l2: 0, rendered: 0, failed: 0, skipped: 0, stale: 0, budgeted: 0 };
  const renderAll = mapWithConcurrency(tasks, FETCH_CONCURRENCY, async (t) => {
    try {
      put(t, await getEntryHtml(t.cacheId, t.kind, t.targetUrl, feed.key, t.story, stats));
      if (t.part === 'article') t.item.articleRendered = true;
    } catch (err) {
      // Surface the failure in the entry itself (with links out) instead of
      // silently falling back to a bare description, so it's diagnosable. The
      // failure is negative-cached (short TTL) in getEntryHtml, so the next few
      // builds serve this fallback cheaply instead of re-attempting the render.
      // getEntryHtml already logged the failure/skip; no need to log again here.
      t.item.renderFailed = true;
      put(t, fallback(t, err));
    }
  });

  // Cap the render phase at the overall budget. Individual fetch timeouts can
  // stack (direct/Jina/archive/Wayback, each retried) well past maxDuration for
  // a single slow host, so without this the function is killed mid-build and the whole
  // feed fails. We race the render against the deadline; whatever's still in
  // flight when it fires is filled in below with a link-out fallback. The
  // abandoned renders keep running and may still populate the cache for the next
  // build before the platform freezes the function.
  let budgetHit = false;
  let budgetTimer;
  const budgetGuard = new Promise((resolve) => {
    budgetTimer = setTimeout(() => {
      budgetHit = true;
      resolve();
    }, Math.max(0, deadline - Date.now()));
    if (typeof budgetTimer.unref === 'function') budgetTimer.unref();
  });
  await Promise.race([renderAll, budgetGuard]);
  clearTimeout(budgetTimer);

  // Any entry that didn't finish within the budget gets a link-out fallback so
  // the feed is always complete and valid rather than truncated or timed out.
  if (budgetHit) {
    for (const t of tasks) {
      if (!has(t)) {
        stats.budgeted++;
        t.item.budgeted = true;
        put(t, fallback(t, new Error('Render exceeded the build time budget; serving link-out fallback')));
      }
    }
    console.warn(
      `[build] ${feed.key} hit the build time budget — ${stats.budgeted} entr${
        stats.budgeted === 1 ? 'y' : 'ies'
      } served as link-out fallback`
    );
  }

  // Stitch each combined item's halves together, article first, with a marker
  // where the discussion starts (the tracker notes when it comes into view).
  // Then add the reading tracker to every item. Both are added here, per build,
  // rather than in the cached renders, so changing them never invalidates the
  // cache.
  for (const item of items) {
    if (item.parts) {
      item.hasArticle = true;
      if (item.articleRendered) item.articleWords = countWords(item.parts.article);
      const marker = item.parts.comments && tracking.enabled ? '<div id="ort-disc"></div>' : '';
      item.contentHtml = [item.parts.article, marker, item.parts.comments].filter(Boolean).join('');
      delete item.parts;
    }
    item.contentHtml =
      (item.contentHtml || '') +
      tracking.snippet({ guid: item.guid, baseUrl, orig: item.link, thread: item.commentsUrl });
  }
  return { items, stats, taskCount: tasks.length };
}

async function buildFeedXml(feed, selfUrl, baseUrl) {
  const buildStart = Date.now();
  // Query the source feed once. Each source story becomes one output item, in
  // original order: the reader-mode article (collapsible) above its discussion.
  const srcStart = Date.now();
  const { items: sources, stale: sourceStale } = await getSourceItems(feed);
  console.log(
    `[build] ${feed.key} source: ${sources.length} stories in ${Date.now() - srcStart}ms` +
      (sourceStale ? ' (STALE — live source fetch failed, served last-good list)' : '')
  );

  const { items, stats, taskCount } = await assembleItems(feed, sources, baseUrl, {
    deadline: buildStart + BUILD_BUDGET_MS,
  });
  await recordServed(feed, items);
  await rateItems(feed, items, { deadline: buildStart + MAX_DURATION_MS - 4000 });
  // The sync server's index rides along on every build, so polling the RSS
  // feeds keeps it fresh too.
  await indexForSync(feed, sources, items);

  // Final tally. If the function times out, this line never prints — the
  // unmatched `[entry] start` line(s) above pinpoint what was still in flight.
  console.log(
    `[build] ${feed.key} done in ${Date.now() - buildStart}ms — ${taskCount} entries ` +
      `(L1 ${stats.l1}, L2 ${stats.l2}, rendered ${stats.rendered}, ` +
      `failed ${stats.failed}, neg-skipped ${stats.skipped}, stale-served ${stats.stale}, ` +
      `budgeted ${stats.budgeted})`
  );

  return buildRss(feed, items, selfUrl);
}

// Exports (see README "Labels and exports"). Both stream JSON Lines.
//
// /export/labels.jsonl?days=90  one labelled row per story that became
//   available in the last `days` days, newest first. The reading speed the
//   labels were computed with is in the X-Reader-Wpm header.
// /export/events.jsonl?from=YYYY-MM-DD&to=YYYY-MM-DD  the raw event log for
//   those UTC days (default: the last 7), for keeping a durable copy.
const labelData = createLabelData({ kv: syncKv });
// Interest ratings (see README "Interest ratings" and lib/ratings.js). On
// when OPENAI_API_KEY is set. New stories are rated once, in the build that
// first sees them, against a history rebuilt from the labels at most every
// RATING_HISTORY_REFRESH_HOURS (shared between instances via KV). Nothing is
// shown until the history has RATING_MIN_LABELS usable stories.
const RATINGS_ENABLED = Boolean(process.env.OPENAI_API_KEY) && !/^(0|off|false|no)$/i.test(process.env.RATINGS || '');
const intEnv = (name, dflt) => parseInt(process.env[name] || String(dflt), 10);
const RATING_MODEL = process.env.RATING_MODEL || 'gpt-6-luna';
const RATING_API_URL = process.env.RATING_API_URL || 'https://api.openai.com/v1/decisions';
const RATING_MIN_LABELS = intEnv('RATING_MIN_LABELS', 30);
const RATING_HISTORY_MAX = intEnv('RATING_HISTORY_MAX', 200);
const RATING_HISTORY_DAYS = intEnv('RATING_HISTORY_DAYS', 60);
const RATING_HISTORY_REFRESH_MS = intEnv('RATING_HISTORY_REFRESH_HOURS', 6) * 60 * 60 * 1000;
const RATING_HOLDOUT_PERCENT = intEnv('RATING_HOLDOUT_PERCENT', 10);
const RATING_TIMEOUT_MS = intEnv('RATING_TIMEOUT_MS', 15000);
const RATING_RECENT_MAX = 200;
const predStore = createKvStore({ keyPrefix: 'offlinerss:pred:', ttlMs: ITEM_TTL_MS });
const PRED_KEY = (guid) => `offlinerss:pred:${guid}`;
// Recent probabilities to rank against.
const RECENT_KEY = 'offlinerss:pred:_ranking';
// Ratings already read from KV. Short-lived, so a reset (see /debug) reaches
// every instance within minutes.
const predCache = new BoundedCache({ maxEntries: 4000, ttlMs: 10 * 60 * 1000 });
let historyMem = null;
let lastRatingNote = '';

async function noteRating(msg) {
  if (msg !== lastRatingNote) await debugLog('rating', 'info', msg);
  lastRatingNote = msg;
}

async function getRatingHistory() {
  const now = Date.now();
  if (historyMem && now - historyMem.at < RATING_HISTORY_REFRESH_MS) return historyMem;
  try {
    const cached = JSON.parse((await predStore.get('_history')) || 'null');
    if (cached && now - cached.at < RATING_HISTORY_REFRESH_MS) return (historyMem = cached);
  } catch {
    // Rebuild below.
  }
  const since = now - RATING_HISTORY_DAYS * DAY_MS;
  const [stories, events] = await Promise.all([labelData.loadStories(since), labelData.loadEvents(since - DAY_MS, now)]);
  const { rows } = labelStories(stories, events, { now });
  historyMem = {
    at: now,
    ...ratings.buildHistory(rows, { maxRows: RATING_HISTORY_MAX, minLabels: RATING_MIN_LABELS }),
  };
  await predStore.set('_history', JSON.stringify(historyMem), RATING_HISTORY_REFRESH_MS);
  return historyMem;
}

const storyForRating = (feed, item) => ({
  title: item.title,
  feed: feed.key,
  link: item.link,
  selfPost: !item.hasArticle,
  articleWords: item.articleWords ?? null,
  description: item.origDescription,
});

// Ask the Decisions API about stories with no rating yet, and store the
// answers. Each rating is ranked against the last RATING_RECENT_MAX ratings.
// Calls on an instance run one at a time: the feeds are rebuilt in parallel,
// and two simultaneous calls would each pay full price for the shared prefix,
// where back to back the second reads it from the prompt cache.
let ratingChain = Promise.resolve();
function predictRatings(feed, items, timeoutMs) {
  const queuedAt = Date.now();
  const run = ratingChain.then(() =>
    predictRatingsNow(feed, items, Math.max(1000, timeoutMs - (Date.now() - queuedAt)))
  );
  ratingChain = run.catch(() => {});
  return run;
}

async function predictRatingsNow(feed, items, timeoutMs) {
  const history = await getRatingHistory();
  if (!history.ready) {
    await noteRating(
      `waiting for labels: ${history.size}/${RATING_MIN_LABELS} usable stories ` +
        `(${history.opened} opened, ${history.notOpened} not)`
    );
    return;
  }
  const batch = items.slice(0, 150);
  const request = ratings.buildRequest({
    model: RATING_MODEL,
    history,
    stories: batch.map((item) => storyForRating(feed, item)),
    cacheKey: `offlinerss-history-${history.at}`,
  });
  const t0 = Date.now();
  const response = await ratings.callDecisions({
    url: RATING_API_URL,
    apiKey: process.env.OPENAI_API_KEY,
    request,
    timeoutMs,
  });
  const byName = new Map((response.answers || []).map((a) => [a.name, a]));
  const results = batch.map((item, i) => ratings.interpret(byName.get(`s${i}`)));
  const now = Date.now();
  const writes = [];
  batch.forEach((item, i) => {
    const probability = results[i];
    if (probability == null) return;
    // Only the model's answer and where it came from; rank, symbol and
    // holdout are worked out when the title is produced (see presentRating).
    const pred = {
      probability,
      model: response.model || RATING_MODEL,
      historySize: history.size,
      at: now,
    };
    predCache.set(item.guid, pred);
    writes.push(['SET', PRED_KEY(item.guid), JSON.stringify(pred), 'NX', 'EX', String(Math.round(ITEM_TTL_MS / 1000))]);
    writes.push(['LPUSH', RECENT_KEY, String(probability)]);
  });
  if (writes.length) {
    writes.push(['LTRIM', RECENT_KEY, '0', String(RATING_RECENT_MAX - 1)]);
    await syncKv.pipeline(writes);
    recentMem = null; // re-read with the new ratings
  }
  const u = response.usage || {};
  await debugLog(
    'rating',
    'info',
    `${feed.key}: rated ${results.filter((p) => p != null).length}/${batch.length} in ${Date.now() - t0}ms ` +
      `(history ${history.size}, input tokens ${u.input_tokens ?? '?'}, cached ${u.input_tokens_details?.cached_tokens ?? '?'})`
  );
}

// Attach ratings to items: the stored one, or a new prediction when `predict`
// and there's time before `deadline`. The symbol prefixes the title; the
// stored title is never changed.
// The recent probabilities ratings are ranked against (raw data, read from KV
// at most once a minute per instance).
let recentMem = null;
async function recentRatings() {
  if (recentMem && Date.now() - recentMem.at < 60 * 1000) return recentMem.values;
  const raw = syncKv.enabled ? await syncKv.command(['LRANGE', RECENT_KEY, '0', String(RATING_RECENT_MAX - 1)]) : [];
  recentMem = { at: Date.now(), values: (raw || []).map(Number).filter(Number.isFinite) };
  return recentMem.values;
}

// How a story's rating is shown right now: symbol, rank and basis, or the
// no-rating symbol (no rating, or held out to measure the symbols' effect).
function presentRating(guid, pred, recent) {
  const held = ratings.inHoldout(guid, RATING_HOLDOUT_PERCENT);
  const shown = !held && ratings.present(pred, recent);
  return shown ? { ...shown, held } : { symbol: ratings.NO_RATING, percentile: null, basis: held ? 'held out' : 'none', held };
}

async function rateItems(feed, items, { predict = true, deadline = Date.now() + RATING_TIMEOUT_MS } = {}) {
  if (RATINGS_ENABLED && syncKv.enabled && items.length) await lookUpOrPredict(feed, items, predict, deadline);
  // Every title gets a symbol: the rating's, or ? when there's none to show
  // (ratings off, not enough labels yet, the call failed, or held out).
  const recent = RATINGS_ENABLED ? await recentRatings().catch(() => []) : [];
  for (const item of items) {
    if (item.displayTitle) continue;
    const pred = RATINGS_ENABLED ? predCache.get(item.guid) : null;
    item.displayTitle = `${presentRating(item.guid, pred, recent).symbol} ${item.title}`;
  }
}

async function lookUpOrPredict(feed, items, predict, deadline) {
  try {
    const unknown = items.filter((i) => !predCache.get(i.guid));
    for (let i = 0; i < unknown.length; i += 200) {
      const batch = unknown.slice(i, i + 200);
      const values = await syncKv.command(['MGET', ...batch.map((it) => PRED_KEY(it.guid))]);
      batch.forEach((it, j) => {
        if (values && values[j]) predCache.set(it.guid, JSON.parse(values[j]));
      });
    }
    const missing = items.filter((i) => !predCache.get(i.guid));
    const timeLeft = deadline - Date.now();
    if (predict && missing.length && timeLeft > 3000) {
      await predictRatings(feed, missing, Math.min(RATING_TIMEOUT_MS, timeLeft - 1000));
    }
  } catch (err) {
    await debugLog('rating', 'error', `${feed.key}: ${err.message}`);
  }
}

const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && Number.isFinite(Date.parse(s));

app.get('/export/labels.jsonl', async (req, res) => {
  if (!syncKv.enabled) return res.status(503).type('text/plain').send('Exports need the KV store.');
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 90, 1), 400);
    const now = Date.now();
    const since = now - days * DAY_MS;
    const [stories, events] = await Promise.all([
      labelData.loadStories(since),
      // Events up to a day before the window too, so a story's earliest
      // views are never cut off.
      labelData.loadEvents(since - DAY_MS, now),
    ]);
    const { rows, wpm, wpmSamples } = labelStories(stories, events, { now });
    rows.sort((a, b) => b.availableAt - a.availableAt);
    res.set({ 'X-Reader-Wpm': String(wpm), 'X-Reader-Wpm-Samples': String(wpmSamples), 'X-Story-Count': String(rows.length) });
    res.type('application/x-ndjson').send(rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  } catch (err) {
    await debugLog('export', 'error', `labels failed: ${err.message}`);
    res.status(500).type('text/plain').send('Export failed: ' + err.message);
  }
});

app.get('/export/events.jsonl', async (req, res) => {
  if (!syncKv.enabled) return res.status(503).type('text/plain').send('Exports need the KV store.');
  const now = Date.now();
  const to = isDay(req.query.to) ? Date.parse(req.query.to) : now;
  const from = isDay(req.query.from) ? Date.parse(req.query.from) : to - 6 * DAY_MS;
  if (from > to || to - from > 400 * DAY_MS) {
    return res.status(400).type('text/plain').send('from must be on or before to, at most 400 days apart');
  }
  try {
    const lines = await labelData.loadEventLines(from, to);
    res.type('application/x-ndjson').send(lines.join('\n') + (lines.length ? '\n' : ''));
  } catch (err) {
    await debugLog('export', 'error', `events failed: ${err.message}`);
    res.status(500).type('text/plain').send('Export failed: ' + err.message);
  }
});

// Debugging (see README "Debugging"). /debug shows status, the activity log,
// the latest events and recent stories with their ratings and labels;
// &guid=<guid> adds one story's events, label and prediction; &format=json
// returns the same data. /debug/rating-request.json shows the request the
// rating model would get for the newest stories, without sending it.
app.get('/debug', async (req, res) => {
  if (!syncKv.enabled) return res.status(503).type('text/plain').send('Debugging needs the KV store.');
  try {
    const now = Date.now();
    const days = Math.min(Math.max(parseFloat(req.query.days) || 3, 0.1), 60);
    const since = now - days * DAY_MS;
    const guid = typeof req.query.guid === 'string' ? req.query.guid : null;
    const [kv, stories, events, logRaw, counts, history] = await Promise.all([
      kvStatus(),
      labelData.loadStories(since),
      labelData.loadEvents(since - DAY_MS, now),
      syncKv.command(['LRANGE', DEBUG_LOG_KEY, '0', '99']),
      syncKv.pipeline([
        ['ZCARD', 'offlinerss:sync:index'],
        ['SCARD', 'offlinerss:sync:read'],
        ['SCARD', 'offlinerss:sync:starred'],
        ['LLEN', RECENT_KEY],
      ]),
      getRatingHistory().catch(() => null),
    ]);
    const { rows, wpm, wpmSamples } = labelStories(stories, events, { now });
    rows.sort((a, b) => b.availableAt - a.availableAt);
    const recent = await recentRatings().catch(() => []);
    for (const r of rows) r.presented = presentRating(r.guid, r.prediction, recent);
    const titles = new Map(rows.map((r) => [r.guid, r.title]));
    const latest = [...events]
      .sort((a, b) => b.rx - a.rx)
      .slice(0, 60)
      .map((e) => ({ ...e, title: titles.get(e.g) }));

    let detail = null;
    if (guid) {
      const id = itemIdFor(guid);
      const [recRaw, flags, predRaw] = await syncKv.pipeline([
        ['GET', `offlinerss:sync:rec:${id}`],
        ['SMISMEMBER', 'offlinerss:sync:read', id],
        ['GET', PRED_KEY(guid)],
      ]).catch(() => [null, null, null]);
      const parse = (x) => {
        try {
          return x ? JSON.parse(x) : null;
        } catch {
          return null;
        }
      };
      const starred = await syncKv.command(['SISMEMBER', 'offlinerss:sync:starred', id]).catch(() => 0);
      detail = {
        guid,
        row: rows.find((r) => r.guid === guid) || null,
        events: events.filter((e) => e.g === guid).sort((a, b) => b.rx - a.rx),
        syncRec: parse(recRaw),
        syncState: { read: Boolean(flags && Number(flags[0])), starred: Boolean(Number(starred)) },
        prediction: parse(predRaw),
      };
    }

    const data = {
      secret: req.query.secret,
      now,
      days,
      instance: INSTANCE_ID,
      refresh: Math.min(Math.max(parseInt(req.query.refresh, 10) || 0, 0), 600),
      notice: typeof req.query.notice === 'string' ? req.query.notice.slice(0, 300) : null,
      kv,
      tracking: tracking.enabled,
      sync: {
        enabled: syncStore.enabled,
        indexed: Number(counts[0]) || 0,
        read: Number(counts[1]) || 0,
        starred: Number(counts[2]) || 0,
      },
      ratings: {
        enabled: RATINGS_ENABLED,
        model: RATING_MODEL,
        minLabels: RATING_MIN_LABELS,
        reason: process.env.OPENAI_API_KEY ? 'off (RATINGS=off)' : 'off (no OPENAI_API_KEY)',
      },
      history: history && { at: history.at, ready: history.ready, size: history.size, opened: history.opened, notOpened: history.notOpened },
      recentRatings: Number(counts[3]) || 0,
      wpm,
      wpmSamples,
      log: (logRaw || []).map((x) => {
        try {
          return JSON.parse(x);
        } catch {
          return { msg: x };
        }
      }),
      events: latest,
      stories: rows.slice(0, 150),
      detail,
    };
    if (req.query.format === 'json') {
      const { secret, ...rest } = data;
      return res.json(rest);
    }
    res.set('Cache-Control', 'no-store').type('html').send(renderDebugPage(data));
  } catch (err) {
    await debugLog('debug', 'error', `debug page failed: ${err.message}`);
    res.status(500).type('text/plain').send('Debug page failed: ' + err.message);
  }
});

// Reset ratings: deletes every stored rating, the ranking list and the cached
// history (all keys under offlinerss:pred:), then they're rebuilt as stories
// are served. Events, labels, sync state and the render cache are untouched.
// POST only, so a refresh or a link preview can't trigger it.
app.post('/debug/reset-ratings', async (req, res) => {
  const back = (notice) =>
    res.redirect(303, `/debug?secret=${encodeURIComponent(req.query.secret)}&notice=${encodeURIComponent(notice)}`);
  if (!syncKv.enabled) return res.status(503).type('text/plain').send('Needs the KV store.');
  try {
    const keys = [];
    let cursor = '0';
    do {
      const [next, batch] = await syncKv.command(['SCAN', cursor, 'MATCH', 'offlinerss:pred:*', 'COUNT', '1000']);
      keys.push(...(batch || []));
      cursor = String(next);
    } while (cursor !== '0');
    for (let i = 0; i < keys.length; i += 500) await syncKv.command(['DEL', ...keys.slice(i, i + 500)]);
    predCache.clear();
    historyMem = null;
    recentMem = null;
    await debugLog('rating', 'warn', `ratings reset: deleted ${keys.length} key(s)`);
    back(`Ratings reset: deleted ${keys.length} key(s). Stories are re-rated as they're served.`);
  } catch (err) {
    await debugLog('rating', 'error', `ratings reset failed: ${err.message}`);
    back(`Reset failed: ${err.message}`);
  }
});

app.get('/debug/rating-request.json', async (req, res) => {
  if (!syncKv.enabled) return res.status(503).type('text/plain').send('Needs the KV store.');
  try {
    const n = Math.min(Math.max(parseInt(req.query.n, 10) || 5, 1), 50);
    const now = Date.now();
    const [history, stories] = await Promise.all([getRatingHistory(), labelData.loadStories(now - 3 * DAY_MS)]);
    const newest = stories.sort((a, b) => b.availableAt - a.availableAt).slice(0, n);
    const request = ratings.buildRequest({
      model: RATING_MODEL,
      history,
      stories: newest,
      cacheKey: `offlinerss-history-${history.at}`,
    });
    res.json({
      note: 'Not sent. This is the request the rating model would get for the newest stories.',
      historyReady: history.ready,
      historySize: history.size,
      requestBytes: Buffer.byteLength(JSON.stringify(request)),
      roughInputTokens: Math.round(Buffer.byteLength(JSON.stringify(request.input)) / 4),
      request,
    });
  } catch (err) {
    res.status(500).type('text/plain').send('Failed: ' + err.message);
  }
});

// Feed routes: /hn.xml and /lobsters.xml
app.get('/:feed.xml', async (req, res) => {
  const feed = FEEDS[req.params.feed];
  if (!feed) return res.status(404).type('text/plain').send('Unknown feed');
  try {
    const baseUrl = baseUrlOf(req);
    const selfUrl = `${baseUrl}/${feed.key}.xml`;
    const xml = await buildFeedXml(feed, selfUrl, baseUrl);
    res.type('application/rss+xml').send(xml);
  } catch (err) {
    console.error(`Error building ${feed.key} feed:`, err);
    res.status(500).type('text/plain').send('Error building feed: ' + err.message);
  }
});

// Report whether the persistent KV cache is not just configured but actually
// reachable, by doing a real set/get round-trip. Surfaced on the home page so
// the KV status is checkable at runtime (the startup log only runs in local
// dev, never on serverless).
async function kvStatus() {
  if (!entryStore.enabled) return 'disabled — no KV env vars detected (in-memory cache only)';
  try {
    const token = `ping-${Date.now()}`;
    await entryStore.set('__healthcheck', token);
    const got = await entryStore.get('__healthcheck');
    return got === token
      ? 'enabled and reachable (set/get round-trip OK)'
      : 'configured, but the set/get round-trip failed (check the KV URL/token)';
  } catch (err) {
    return `configured, but unreachable: ${err.message}`;
  }
}

app.get('/', async (req, res) => {
  const s = req.query.secret;
  const kv = await kvStatus();
  res.send(`
    <h1>offlinerss</h1>
    <p>HN and Lobsters feeds for offline reading. Each story is one item, in
    the source's order: the full article body extracted via reader mode, in a
    collapsible block, followed by the threaded discussion. Self/text posts (Ask
    HN, Lobsters discussions) that link to their own thread are rendered as that
    discussion.</p>
    <ul>
      ${Object.values(FEEDS)
        .map(
          (f) =>
            `<li><strong>${escapeXml(f.title)}</strong> — <a href="/${f.key}.xml?secret=${encodeURIComponent(s)}">/${f.key}.xml</a></li>`
        )
        .join('')}
    </ul>
    <p><a href="/debug?secret=${encodeURIComponent(s)}">Debugging →</a></p>
    <p><strong>Persistent cache (KV):</strong> ${escapeXml(kv)}</p>
    <p><strong>Reading signals:</strong> ${
      !tracking.enabled
        ? 'off (TRACKING=off)'
        : eventStore.enabled
          ? 'on — events logged to KV'
          : 'on, but KV is disabled, so events are discarded'
    }</p>
    <p><strong>Interest ratings:</strong> ${
      !RATINGS_ENABLED
        ? process.env.OPENAI_API_KEY ? 'off (RATINGS=off)' : 'off (no OPENAI_API_KEY)'
        : historyMem
          ? historyMem.ready
            ? `on — history of ${historyMem.size} labelled stories`
            : `waiting for labels (${historyMem.size}/${RATING_MIN_LABELS} usable stories so far)`
          : 'on (history not loaded yet on this instance)'
    }</p>
    <p><strong>Sync server:</strong> ${
      !SYNC_ENABLED
        ? 'off (SYNC=off)'
        : syncStore.enabled
          ? `on — in NetNewsWire, add a FreshRSS account with API URL <code>${escapeXml(baseUrlOf(req))}/greader</code>`
          : 'unavailable: needs KV'
    }</p>
  `);
});

// Start a listener only when run directly (local dev). On serverless hosts
// the platform imports the exported app and invokes it per request instead.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`offlinerss running at http://localhost:${PORT}`);
    console.log(`Feeds: ${Object.keys(FEEDS).map((k) => `/${k}.xml`).join(', ')}`);
    console.log(`Entry cache: in-memory${entryStore.enabled ? ' + KV (persistent)' : ''}`);
  });
}

module.exports = app;
