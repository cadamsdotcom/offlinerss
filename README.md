# offlinerss

Re-exports Hacker News and Lobsters RSS feeds with extra content embedded for
offline reading in a feed reader.

It's designed and tested primarily for [NetNewsWire](https://netnewswire.com/):
the embedded content is styled with inline CSS (NetNewsWire strips `<style>`
blocks but keeps inline styles) and comment threads use native `<details>` for
collapsing. Other readers should work, but may render the embedded content
differently.

| Feed | Contents |
|------|----------|
| `/hn.xml` | HN front page |
| `/lobsters.xml` | Lobsters top stories (past week) |

Each source feed is queried **once per request** (the feed is rebuilt fresh
every time — see [Caching & freshness](#caching--freshness)), and each story
produces **one item**, in the source's original order, containing:

1. **The article** — the full body extracted via reader mode (comments, nav,
   and boilerplate stripped), wrapped in a collapsible `<details>` block (open
   by default) whose byline is the toggle, so it can be folded away.
2. **The discussion** — the HN/Lobsters thread rendered as clean, threaded
   comments, each collapsible the same way.

The two halves are still rendered and cached separately (`article:` /
`comments:` keys with their own TTLs), so refreshing comments never re-fetches
the article. If one half fails, only that half shows a link-out fallback.

**Self/text posts** (Ask HN, Lobsters discussions, etc.) point at their own
discussion page rather than an external article, so they're rendered as just
that discussion, with the post's own body (also collapsible) above the thread.

Article extraction uses
[Mozilla Readability](https://github.com/mozilla/readability) (the engine behind
Firefox Reader View) over a lightweight [linkedom](https://github.com/WebReflection/linkedom)
DOM, so only the main article remains.

## Auth

Every request requires a shared secret as a query param:

```
https://your-host/hn.xml?secret=YOUR_SECRET
```

The secret is passed as a URL query parameter rather than an `Authorization`
header or HTTP Basic auth because many RSS readers don't let you attach custom
headers (or credentials) to a feed subscription — a query param is the lowest
common denominator that works in every reader. The usual trade-off applies:
query-string secrets can surface in server/proxy access logs, so treat the feed
URL itself as sensitive.

`/health` is exempt so uptime monitors can probe it.

## Bot walls & captchas

Some article pages sit behind a proof-of-work / captcha interstitial (Anubis,
Cloudflare "Just a moment", etc.). The feeds detect these and fall back,
in order:

1. **[Jina Reader](https://r.jina.ai)** — fetches/renders the page from Jina's
   infrastructure (gets past most walls), on by default. Set `JINA_READER=0` to
   opt out. Sends the article URL to Jina's servers.
2. **archive.today** — best-effort snapshot fetch (often blocked from
   datacenter IPs, so mostly a last resort).
3. **[Wayback Machine](https://web.archive.org)** — the closest archive.org
   snapshot, fetched raw (no toolbar), on by default. Set `WAYBACK=0` to opt
   out. Sends the article URL to archive.org.
4. **Link-out** — if all else fails and there's no prior render to fall back to
   (see stale-on-error below), the entry shows links to the article, an
   archive.today snapshot, and the discussion.

## Caching & freshness

The feed is **rebuilt from a fresh source fetch on every request**, so the story
list always reflects the current front page. Rebuilds stay cheap because each
story's rendered content is cached and only re-rendered when stale:

- **Articles** are immutable once published → cached for `ARTICLE_TTL_MS` (24h).
- **Comments** grow while a story is active → cached only for `COMMENTS_TTL_MS`
  (30m), then re-rendered to pick up new replies. Item guids are stable, so a
  refreshed thread updates *in place* in your reader instead of appearing as a
  duplicate.
- **Stale-on-error**: if a re-render fails (e.g. an HN 429 on a comments
  refresh), the last good render keeps being served for up to `STALE_TTL_MS`
  (7 days) rather than degrading to the link-out card — a transient upstream
  error means "slightly stale," not "unavailable." Sync downloads use these
  saved renders too (see [Syncing with NetNewsWire](#syncing-with-netnewswire)).

With [Upstash/Vercel KV](#configuration) configured, this cache persists across
serverless cold starts and deploys; without it, an in-memory cache is used per
instance. After changing how stories are rendered, bump `RENDER_VERSION` in
`server.js` to re-render cached ones.

## Reading signals

Each item carries a small script that reports how it was read, as groundwork
for a personalised interest rating. It's designed around NetNewsWire, which runs
scripts in item content and, when a link is clicked, opens the browser without
unloading the item.

Per view of an item it measures:

- **Reading time** (`activeMs`): counted while the item is visible and there
  was input (scroll, key, tap, click) in the last 30s; the first 20s after
  opening count without input. Built from start/stop timestamps, so throttled
  or suspended timers (iOS backgrounding) don't distort it.
- **Depth** (`depth`, % of the page seen) and whether the discussion came into
  view (`disc`).
- **Toggles**: collapsing the article (`articleCollapsed`), and opening or
  closing comment threads (`expands`, `collapses`). Only toggles following a
  real click or key count; browsers fire `toggle` for every open thread on
  load.
- **Click-outs** (`click`, with `kind`: `original`, `thread`, `archive`,
  `reply`, `article-link`, `comment-link`) and the **time until coming back**
  (`return`, `awayMs`).
- **Backgrounding** (`hide` / `resume`; `resume` repeats the hide time in case
  the `hide` beacon was lost when the app was suspended).

It sends `open` straight away, progress updates (`hb`) at 2s, 5s and 10s and
then every 15s while anything changes, and `leave` when the item is closed.
Every event carries the running totals, a per-view id (`v`) and an increasing
sequence number (`seq`), so a lost, duplicated or reordered event loses no
data: take the highest `seq` per view. With JavaScript off, a `<noscript>`
image records just the open.

Sends that fail (no connection, or a server error) wait in an in-memory outbox
and are retried in order, with backoff, immediately on regaining the
connection, and once more via `sendBeacon` when the item is closed. A queued
heartbeat is dropped when a newer event is queued, since every event carries
the totals. The outbox can't outlive the page (NetNewsWire keeps no storage
for it), so it recovers failures while an item is open, but not reading done
offline across several items; read and starred state still arrive via sync.
A retried event can arrive twice, so the labels keep one per view and `seq`.

Events go to `POST /events` (and `GET /events.gif` for the image). Both are
exempt from `?secret`: each item carries its own key, an HMAC of its guid under
`API_SECRET`, so the secret never appears in item HTML. The server keeps only
known fields, adds the arrival time (`rx`) and a device tag (`dev`: `mac`,
`ios` or `other`, plus a short hash of the User-Agent), and appends the event
to an append-only log in KV:

| Key | Contents |
|-----|----------|
| `offlinerss:events:<yyyy-mm-dd>` | List of that UTC day's events, one JSON object each; kept `EVENTS_TTL_DAYS` |
| `offlinerss:item:<guid>` | Written once, when a story is first served: `firstServedAt`, title, links, author, source description, `articleWords` (null if the article didn't render); kept `ITEM_TTL_DAYS` |

These keys don't include the render version, so renderer changes never orphan
the history. Without KV configured, events are accepted and discarded. Working
out labels from the log (merging views, bounding returns, the 7-day "not
opened" rule) is a separate later step.

The script only reports while the reader is online; offline reads send
nothing. NetNewsWire's own "Open in Browser" command bypasses the page, so only
clicks on links inside the item are seen.

## Labels and exports

The event log is turned into one labelled row per story by `lib/labels.js`
(rules tested in `test/labels.test.js`; run `npm test`). Both exports need
`?secret=` and KV:

```bash
# One labelled row per story available in the last 90 days (JSON Lines)
curl -s "https://<your-deployment>/export/labels.jsonl?secret=$API_SECRET&days=90" > labels.jsonl

# The raw event log for a range of UTC days (default: the last 7); keep a copy
curl -s "https://<your-deployment>/export/events.jsonl?secret=$API_SECRET&from=2026-12-01&to=2026-12-31" > events-2026-12.jsonl
```

How a story is labelled, from its page views (grouped by the per-view id,
each taking its highest-`seq` totals) and its sync events:

| Interest | Reason | When |
|---|---|---|
| `positive` | `starred` | Starred in NetNewsWire |
| `positive` | `kept_unread` | Marked unread again after being read |
| `positive` | `clicked_out` | Clicked a link out (not a bounce), including when no return was seen |
| `positive` | `expanded_threads` | Opened a comment thread |
| `positive` | `read` | Engaged at least 45s (time on the page plus time away after a click-out, capped at 30 min per click) |
| `positive` | `read_fully` | Read time at least 80% of the article's expected reading time (short articles) |
| `weak_positive` | `bounced` | Clicked out but came back within 10s (paywall, bot wall: intent, not a judgment) |
| `weak_positive` | `opened` | Opened for 10–45s without a stronger signal |
| `weak_positive` | `opened_no_js` | Only the no-JavaScript image recorded an open |
| `negative` | `glanced` | Opened for under 10s |
| `negative` | `gave_up` | Opened for 10–45s, under 20% of the article's expected reading time |
| `negative` | `not_opened` | Not opened within 7 days of becoming available, while you opened at least 3 other stories in that time |
| `weak_negative` | `dismissed` | Marked read via sync without a recorded view |
| `neutral` | `passed_over` | Only near-instant views followed within 1.5s by another open (moving through the list) |
| `neutral` | `reader_away` | Not opened, but you weren't reading that week |
| `pending` | | Not opened yet and the 7 days aren't up |

Each row also has the measurements: `activeMs`, `awayMs`, `engagedMs`,
`depth`, `disc`, `articleCollapsed`, `expands`, `collapses`, `clicks` (by
kind), `bounced`, `views`, `timeToOpenMs`, `articleWords`,
`expectedMs` and `readFraction` (against your reading speed, estimated from
articles read to the end; 230 wpm until there are 5 of those), sync state, and
an engagement `bucket` (0–5: skipped, glanced, skimmed, read some, read fully,
deep, on `engagedMs`; null when the time isn't known). Page-view times come
from the device's clock and sync times from the server's.

For training and prediction, each row also has a compact `outcome` that keeps
the rules' exclusions:

| Field | Values |
|---|---|
| `opened` | `true`, `false` (not opened in 7 days while reading other stories, or marked read without a view), or `null` when the story says nothing about interest (pending, reader away, only passed over in the list) |
| `engagedMs` | Engaged time when opened; `0` when not opened; `null` when the time isn't meaningful or known (starred without a page view, no JavaScript, or a bounce, which is about the site rather than the story) |
| `strongSignal` | `true` if starred, kept unread, clicked out, or a thread was expanded |

The other fields are outcomes too: they describe what happened after you saw
a story, so they're for auditing and tuning the rules, not inputs for
predicting a new story.

## Interest ratings

With `OPENAI_API_KEY` set, the Decisions API estimates how interested you
would be in each story if you had never seen it before. Both RSS and sync
titles show the expected score rounded to the nearest level (ties round up).

| Score | Symbol | Personal interest |
|---|---|---|
| 5 | ▲▲ | Extremely interested |
| 4 | ▲ | Interested |
| 3 | – | Neutral |
| 2 | ▼ | Uninterested |
| 1 | ▼▼ | Very uninterested |

A `?` means no estimate is available. NetNewsWire keeps titles it already
downloaded. Each submission keeps its own discussion and rating.

Each new story contributes only its title, site and word count to its
question. History examples also include active seconds, time away after
clicks, estimated reading fraction when known, clicks on the original,
thread expansion, stars and marking a story unread again. Short visits can
reflect prior exposure. Time away can include unrelated activity.

The history uses measured views and explicit stars or returns to unread.
A sync read alone might be an offline read. It still appears in the labels
export but never supplies a zero-second example. Silence, pending stories,
bounces and unresolved click-outs are excluded. Without usable examples the
server skips the API call.

The labels export stores `prediction.version` 2, `expectedScore` (1–5),
`probabilities` in ascending score order, model, history size and timestamp.
The expected score is the probability-weighted mean of levels 1 to 5.
Previous duration forecasts appear separately as `durationPrediction` until
their existing expiry. No reset is needed when upgrading.

For a blind review, sample 20 stories scored before you opened them, hide
the scores and rate each title and site on the same scale. Compare afterwards
and flag stories you already knew.

## Debugging

`/debug?secret=…` (linked from the home page) shows:

- **Status:** KV, reading signals, the sync server's counts (indexed, read,
  starred), whether ratings are on, the history size, and the
  estimated reading speed.
- **Activity log:** sync refreshes, status changes and contents sent to
  NetNewsWire, rating calls (with input and cached tokens), and errors, from
  every server instance (kept in KV: last 300 entries, 14 days).
- **Latest events** as they arrive (use *Auto-refresh* while reading a story).
- **Stories** from the last few days (`&days=`) with their rating
  (expected interest out of five) and what the labels made of
  them. Click one for its full event trail, sync state, prediction and label
  row (`&guid=`).

*Load more* under each list shows more rows (`&log=`, `&events=`, `&stories=`).

`&format=json` returns the same data. `/debug/rating-request.json` shows the
exact request the rating model would get for the newest stories (`&n=`), with
its size, without sending it.

**Reset ratings** (under *Maintenance*, after a confirmation prompt) deletes stored interest forecasts and the cached
rating history (all keys under `offlinerss:interest:v2:`). Stories still being served
are re-rated on the next build; titles NetNewsWire has already downloaded
don't change. Events, labels, sync state and the render cache are untouched.

## Syncing with NetNewsWire

offlinerss can also act as the sync server for a NetNewsWire **FreshRSS**
account (it speaks the subset of the Google Reader API that NetNewsWire uses).
Compared with subscribing to the RSS feeds:

- **Read and starred state lives on the server.** NetNewsWire queues changes
  made offline and sends them on its next sync, and they're appended to the
  reading-signal log as `src: "sync"` events (`read`, `unread`, `star`,
  `unstar`, with `batch`: how many items were in that request, which helps
  tell "mark all as read" from individual reads).
- **The same state on every device** that uses the account.
- **Each story's content is downloaded once.** NetNewsWire never refetches a
  synced item, so its comments are as they were at that moment, where the RSS
  feeds keep updating them. `SYNC_SETTLE_MINUTES` trades freshness for fuller
  threads. A story only syncs once its renders have finished, and one whose
  render failed is held back for up to `SYNC_FAILURE_GRACE_MINUTES` for a
  successful retry, so a temporary failure doesn't become a permanent "couldn't
  load" page.
- **Catching up is cheap.** Downloads reuse a story's last good render for up
  to `STALE_TTL_MS`, so a device that's been idle for days doesn't make the
  server fetch everything again. The comments are as of that render.

It needs KV. State lives under `offlinerss:sync:` (an index of stories by the
time they became visible, per-story records, and read/starred sets). Stories
join the index from every feed build, both RSS requests and NetNewsWire
refreshes (rebuilt at most every `SYNC_REFRESH_MINUTES`), and leave it after
`SYNC_RETENTION_DAYS`. The feeds are fixed: adding, removing or renaming
subscriptions and folders from NetNewsWire is refused.

### Setting up NetNewsWire

1. **Settings → Accounts → +** (Mac) or **Settings → Add Account** (iOS), and
   choose **FreshRSS**.
2. **Username:** anything (e.g. `offlinerss`).
   **Password:** your `API_SECRET`.
   **API URL:** `https://<your-deployment>/greader` (the home page shows the
   exact URL).
3. Once it has synced, **remove the old `/hn.xml` and `/lobsters.xml`
   subscriptions** from your On My Mac / On My iPhone account, or you'll see
   every story twice.
4. On other devices, add the same account.

The first sync on a cold cache only brings in what renders within
`SYNC_BUDGET_MS`; the rest arrive over the next few refreshes.

## Configuration

Set via environment variables (on Vercel, project env vars; locally, `.env` —
see `.env.example`).

| Var | Default | Purpose |
|-----|---------|---------|
| `API_SECRET` | _(required)_ | Shared secret for `?secret=`, and the sync account's password |
| `ENTRY_TTL_MS` | `86400000` (24h) | Default cached lifetime; also the fallback for `ARTICLE_TTL_MS` |
| `ARTICLE_TTL_MS` | _(= `ENTRY_TTL_MS`)_ | How long a rendered **article** stays cached (immutable, so long) |
| `COMMENTS_TTL_MS` | `1800000` (30m) | How long a rendered **discussion** stays cached before re-rendering to pick up new comments |
| `FAIL_TTL_MS` | `600000` (10m) | How long a failed render is remembered (and skipped) before being retried |
| `STALE_TTL_MS` | `604800000` (7 days) | How long the last good render is kept, for sync downloads and for when a re-render fails |
| `ENTRY_MAX` | `500` | Max cached entries before LRU eviction |
| `FETCH_CONCURRENCY` | `3` | Parallel page fetches per feed build |
| `JINA_READER` | _(on)_ | Set `0`/`false`/`off`/`no` to disable the Jina fallback |
| `JINA_API_KEY` | _(none)_ | Optional; raises Jina's rate limit |
| `WAYBACK` | _(on)_ | Set `0`/`false`/`off`/`no` to disable the Wayback Machine fallback |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | _(none)_ | Optional Upstash/Vercel KV for a persistent cache across cold starts |
| `TRACKING` | _(on)_ | Set `0`/`false`/`off`/`no` to disable the reading-signal script and endpoints (see [Reading signals](#reading-signals)) |
| `PUBLIC_URL` | _(from request)_ | Base URL items use to reach `/events`; defaults to the request's forwarded protocol and host |
| `EVENTS_TTL_DAYS` | `365` | How long each day's event list is kept in KV |
| `ITEM_TTL_DAYS` | `400` | How long each story's first-served record is kept in KV |
| `SYNC` | _(on)_ | Set `0`/`false`/`off`/`no` to disable the sync server (see [Syncing with NetNewsWire](#syncing-with-netnewswire)) |
| `SYNC_RETENTION_DAYS` | `30` | How long stories stay in the sync index; older unread ones drop off (NetNewsWire then marks them read) |
| `SYNC_SETTLE_MINUTES` | `0` | Hold new stories back this long before they sync, so their threads can grow first (NetNewsWire downloads each item once) |
| `SYNC_REFRESH_MINUTES` | `10` | Minimum time between rebuilds triggered by NetNewsWire refreshes (per server instance) |
| `SYNC_FAILURE_GRACE_MINUTES` | `120` | How long a story whose render failed is held back, waiting for a successful render, before syncing with the "couldn't load" fallback |
| `SYNC_BUDGET_MS` | `20000` | Render time budget for sync requests; unfinished stories join on a later refresh |
| `OPENAI_API_KEY` | _(none)_ | Turns on interest ratings (see [Interest ratings](#interest-ratings)) |
| `RATINGS` | _(on with a key)_ | Set `0`/`false`/`off`/`no` to disable ratings |
| `RATING_MODEL` | `gpt-6-luna` | Decisions API model |
| `RATING_HISTORY_MAX` | `200` | Most history examples sent per request |
| `RATING_HISTORY_DAYS` | `60` | How far back the history looks |
| `RATING_HISTORY_REFRESH_HOURS` | `6` | How often the history is rebuilt (each rebuild starts a new prompt cache) |
| `RATING_TIMEOUT_MS` | `15000` | Longest wait for a rating response |
| `SYNC_MAX_CONTENT_BYTES` | `8388608` (8MB) | Cap on item HTML per contents response; the rest are sent on the next sync |

## Running

```sh
npm install
API_SECRET=dev npm start          # or: npm run start (reads .env)
```

Then open `http://localhost:3000/?secret=dev` for the feed index.

## Deploying (Vercel)

The app runs as a zero-config Vercel serverless function — no build step or
framework settings needed. `vercel.json` routes every request to `api/index.js`
(which exports the Express app) and sets the function timeout.

1. **Import the repo.** In Vercel, *Add New → Project* and import this Git
   repository. Leave the build/output settings at their defaults.
2. **Set `API_SECRET`.** Under *Settings → Environment Variables*, add
   `API_SECRET` with a long random value. It's the only required variable; see
   [Configuration](#configuration) for the optional tunables.
3. **(Recommended) Add a KV store.** Under *Storage*, create or connect an
   Upstash Redis store (via Vercel's Marketplace) and attach it to the project.
   Vercel injects the credentials automatically — the code reads either Vercel
   KV's `KV_REST_API_URL` / `KV_REST_API_TOKEN` or Upstash's
   `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`, so no code changes are
   needed. Without it the cache is in-memory only, which on serverless is wiped
   on every cold start — so each build re-fetches every page from one IP and is
   far more likely to be rate-limited. See [Caching & freshness](#caching--freshness).
4. **Deploy** — or redeploy after adding the env var / KV store so they take
   effect.

Your feeds are then at `https://<your-deployment>/hn.xml?secret=YOUR_SECRET` (and
`/lobsters.xml?secret=…`); open `https://<your-deployment>/?secret=…` for the
index, then subscribe to the feed URLs in your reader.
