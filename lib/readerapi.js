'use strict';

// A small Google Reader API server: the subset NetNewsWire's FreshRSS account
// type uses, so offlinerss can be the sync server NetNewsWire reads from. That
// moves read and starred state onto the server (NetNewsWire queues changes
// made offline and sends them on its next sync), where they join the
// reading-signal log.
//
// Endpoints, relative to the API URL entered in NetNewsWire (<base>/greader):
//   POST /accounts/ClientLogin             password login -> auth token
//   GET  /reader/api/0/token               write token for POSTs
//   GET  /reader/api/0/user-info
//   GET  /reader/api/0/tag/list
//   GET  /reader/api/0/subscription/list   the fixed set of offlinerss feeds
//   GET  /reader/api/0/stream/items/ids    reading list / unread / starred ids
//   POST /reader/api/0/stream/items/contents
//   POST /reader/api/0/edit-tag            mark read/unread, star/unstar
// Subscription and folder edits aren't supported: the feeds are fixed.
//
// Behaviour this relies on, from NetNewsWire's ReaderAPI client: it fetches
// an item's content once, when it first sees the id, and never again. So an
// item must only appear in id lists once its content is ready (see
// indexForSync in server.js).

const crypto = require('crypto');
const express = require('express');
const { longItemId, parseItemId } = require('./syncstore');

const READING_LIST = 'user/-/state/com.google/reading-list';
const READ = 'user/-/state/com.google/read';
const STARRED = 'user/-/state/com.google/starred';

const OT_SLACK_MS = 5 * 60 * 1000;

const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

function createReaderApi({
  secret,
  password,
  store,
  feeds,
  baseUrlOf,
  refresh,
  contentsFor,
  logSyncEvents,
  maxContentBytes,
  log = async (area, level, msg) => console.error(`[${area}] ${msg}`),
  unavailableMessage = 'Sync needs the KV store (KV_REST_API_URL / KV_REST_API_TOKEN).',
}) {
  const router = express.Router();
  const mac = (label) => crypto.createHmac('sha256', secret).update(label).digest('hex');
  const AUTH_TOKEN = mac('greader-auth-v1');
  const WRITE_TOKEN = mac('greader-write-v1').slice(0, 57);
  const sameSecret = (a, b) =>
    crypto.timingSafeEqual(
      crypto.createHash('sha256').update(String(a)).digest(),
      crypto.createHash('sha256').update(String(b)).digest()
    );

  const form = express.urlencoded({ extended: false, limit: '2mb', type: () => true });
  const params = (req) => ({ ...req.query, ...(req.body && typeof req.body === 'object' ? req.body : {}) });

  router.use((req, res, next) => {
    if (!store.enabled) {
      return res.status(503).type('text/plain').send(unavailableMessage);
    }
    next();
  });

  // Login. Any username; the password is API_SECRET.
  // The response format is "key=value" lines, which NetNewsWire splits on "=",
  // so the token must not contain one.
  router.all('/accounts/ClientLogin', form, (req, res) => {
    const p = params(req);
    if (!p.Email || !p.Passwd || !sameSecret(p.Passwd, password)) {
      return res.status(401).type('text/plain').send('Error=BadAuthentication\n');
    }
    res.type('text/plain').send(`SID=${AUTH_TOKEN}\nLSID=null\nAuth=${AUTH_TOKEN}\n`);
  });

  router.use('/reader/api/0', (req, res, next) => {
    const m = String(req.get('authorization') || '').match(/^GoogleLogin\s+auth=(\S+)$/i);
    if (!m || !sameSecret(m[1], AUTH_TOKEN)) return res.status(401).type('text/plain').send('Unauthorized');
    next();
  });

  // Writes carry the token from /token as T; NetNewsWire refetches it on a 401.
  const requireWriteToken = (req, res, next) => {
    const t = params(req).T;
    if (!t || !sameSecret(t, WRITE_TOKEN)) return res.status(401).type('text/plain').send('Bad token');
    next();
  };

  router.get('/reader/api/0/token', (_req, res) => res.type('text/plain').send(`${WRITE_TOKEN}\n`));

  router.get('/reader/api/0/user-info', (_req, res) =>
    res.json({ userId: '1', userName: 'offlinerss', userProfileId: '1', userEmail: '' })
  );

  router.get('/reader/api/0/tag/list', (_req, res) => res.json({ tags: [{ id: STARRED }] }));

  router.get('/reader/api/0/subscription/list', (req, res) => {
    const base = baseUrlOf(req);
    res.json({
      subscriptions: Object.values(feeds).map((f) => ({
        id: `feed/${f.key}`,
        title: f.title,
        categories: [],
        url: `${base}/${f.key}.xml`,
        htmlUrl: f.homepage,
      })),
    });
  });

  // The feeds are fixed, so subscription and folder changes are refused.
  router.post('/reader/api/0/subscription/quickadd', form, (_req, res) =>
    res.json({ numResults: 0, error: 'offlinerss serves a fixed set of feeds' })
  );
  for (const path of ['subscription/edit', 'subscription/import', 'rename-tag', 'disable-tag', 'mark-all-as-read']) {
    router.post(`/reader/api/0/${path}`, (_req, res) =>
      res.status(400).type('text/plain').send('Not supported: offlinerss serves a fixed set of feeds')
    );
  }

  // Item id lists. NetNewsWire asks for:
  //   s=reading-list&ot=<since>     every id since its last refresh
  //   s=reading-list&xt=read        every unread id
  //   s=starred                     every starred id
  //   s=feed/<key>&ot=<since>       one feed's ids, when it adds a feed
  // paged by n (count) and c (continuation). Newest first unless r=o.
  router.get('/reader/api/0/stream/items/ids', async (req, res) => {
    try {
      const p = req.query;
      const stream = String(p.s || READING_LIST);
      const exclude = new Set(asList(p.xt).map(String));
      const include = new Set(asList(p.it).map(String));

      // The "everything since your last refresh" request is the one a refresh
      // makes, so that's when to pull new stories in.
      if (stream === READING_LIST && p.ot && !exclude.size) await refresh(baseUrlOf(req));

      // NetNewsWire's next `ot` is this response's Date header (whole
      // seconds), so the window is set after the refresh, and widened at the
      // start: an item indexed just as a response went out could otherwise
      // fall between two windows. Repeats are harmless.
      const now = Date.now();
      const sinceMs = p.ot ? Math.max(0, Number(p.ot) * 1000 - OT_SLACK_MS) : 0;
      const untilMs = Math.min(now, p.nt ? Number(p.nt) * 1000 : now);

      let refs;
      if (stream === STARRED) {
        refs = (await store.starred()).filter((r) => r.ts === 0 || (r.ts >= sinceMs && r.ts <= untilMs));
      } else if (stream === READING_LIST || stream === READ || stream.startsWith('feed/')) {
        const feed = stream.startsWith('feed/') ? stream.slice(5) : null;
        if (feed && !feeds[feed]) return res.status(404).json({ error: 'Unknown stream' });
        refs = await store.range({ feed, sinceMs, untilMs });
        if (stream === READ) include.add(READ);
      } else {
        return res.status(404).json({ error: 'Unknown stream' });
      }

      if (exclude.has(READ) || include.has(READ)) {
        const read = await store.readSet();
        if (exclude.has(READ)) refs = refs.filter((r) => !read.has(r.id));
        if (include.has(READ)) refs = refs.filter((r) => read.has(r.id));
      }
      if (include.has(STARRED)) {
        const starred = await store.starredSet();
        refs = refs.filter((r) => starred.has(r.id));
      }
      if (p.r === 'o') refs.reverse();

      const n = Math.min(Math.max(parseInt(p.n, 10) || 20, 1), 10000);
      const offset = Math.max(parseInt(p.c, 10) || 0, 0);
      const page = refs.slice(offset, offset + n);
      const body = {
        itemRefs: page.map((r) => ({
          id: r.id,
          directStreamIds: [],
          timestampUsec: String(Math.round(r.ts * 1000)),
        })),
      };
      if (offset + n < refs.length) body.continuation = String(offset + n);
      res.json(body);
    } catch (err) {
      await log('sync', 'error', `ids failed: ${err.message}`);
      res.status(500).type('text/plain').send('Error');
    }
  });

  // Item contents, rendered now from the render cache. An item whose render
  // isn't ready in time is left out; NetNewsWire asks again on its next sync.
  // The response is also capped in size (NetNewsWire asks for 150 at once and
  // full articles with threads are large); the rest come on the next sync.
  async function contents(req, res) {
    try {
      const p = params(req);
      const ids = [...new Set(asList(p.i).map(parseItemId).filter(Boolean))].slice(0, 1000);
      const recs = await store.records(ids);
      const ready = await contentsFor([...recs.values()], baseUrlOf(req));
      const items = [];
      let bytes = 0;
      for (const id of ids) {
        const rec = recs.get(id);
        const item = rec && ready.get(rec.guid);
        if (!item) continue;
        const entry = toEntry(id, rec, item, feeds);
        const size = Buffer.byteLength(entry.summary.content || '');
        if (items.length && bytes + size > maxContentBytes) break;
        bytes += size;
        items.push(entry);
      }
      if (ids.length) {
        const noRecord = ids.filter((id) => !recs.has(id)).length;
        const timedOut = ids.filter((id) => recs.has(id) && !ready.get(recs.get(id).guid)).length;
        const overCap = ids.length - noRecord - timedOut - items.length;
        const left = [
          noRecord && `${noRecord} no record`,
          timedOut && `${timedOut} timed out`,
          overCap && `${overCap} over the size cap`,
        ].filter(Boolean);
        await log(
          'sync',
          left.length ? 'warn' : 'info',
          `contents: sent ${items.length} of ${ids.length} asked for` + (left.length ? ` (${left.join(', ')})` : '')
        );
      }
      res.json({
        direction: 'ltr',
        id: READING_LIST,
        title: 'Reading list',
        updated: Math.floor(Date.now() / 1000),
        items,
      });
    } catch (err) {
      await log('sync', 'error', `contents failed: ${err.message}`);
      res.status(500).type('text/plain').send('Error');
    }
  }
  router.post('/reader/api/0/stream/items/contents', form, requireWriteToken, contents);
  router.get('/reader/api/0/stream/items/contents', contents);

  // Read/starred changes. NetNewsWire sends a=<state> to set and r=<state> to
  // clear, for up to 1000 ids at a time. Only actual changes are logged.
  router.post('/reader/api/0/edit-tag', form, requireWriteToken, async (req, res) => {
    try {
      const p = params(req);
      const ids = [...new Set(asList(p.i).map(parseItemId).filter(Boolean))];
      const changes = [];
      for (const [tag, on] of [...asList(p.a).map((t) => [t, true]), ...asList(p.r).map((t) => [t, false])]) {
        const state = tag === READ ? 'read' : tag === STARRED ? 'starred' : null;
        if (!state || !ids.length) continue;
        const changed = await store.mark(ids, state, on);
        if (changed.length) changes.push({ state, on, ids: changed });
      }
      if (changes.length) {
        await logSyncEvents(changes, ids.length, req.get('user-agent'));
        const summary = changes.map((c) => `${c.ids.length} ${c.on ? '' : 'un'}${c.state}`).join(', ');
        await log('sync', 'info', `status from NetNewsWire: ${summary} (request of ${ids.length})`);
      }
      res.type('text/plain').send('OK');
    } catch (err) {
      await log('sync', 'error', `edit-tag failed: ${err.message}`);
      res.status(500).type('text/plain').send('Error');
    }
  });

  return router;
}

function toEntry(id, rec, item, feeds) {
  const feed = feeds[rec.feed] || { title: rec.feed };
  const published = Date.parse(rec.src && rec.src.pubDate);
  const entry = {
    id: longItemId(id),
    crawlTimeMsec: String(rec.visibleAt),
    timestampUsec: String(rec.visibleAt * 1000),
    published: Math.floor((Number.isFinite(published) ? published : rec.visibleAt) / 1000),
    title: item.displayTitle || item.title,
    summary: { direction: 'ltr', content: item.contentHtml },
    categories: [READING_LIST],
    origin: { streamId: `feed/${rec.feed}`, title: feed.title, htmlUrl: feed.homepage },
  };
  if (item.author) entry.author = item.author;
  if (item.link) {
    entry.alternate = [{ href: item.link, type: 'text/html' }];
    entry.canonical = [{ href: item.link }];
  }
  return entry;
}

module.exports = { createReaderApi };
