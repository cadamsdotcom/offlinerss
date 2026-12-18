'use strict';

// Turns the reading-signal log into one labelled row per story: how much
// attention it got, and an interest label for training a rating model.
// Pure functions over plain data, so the same rules serve the export endpoint
// and (later) the prediction step. See README "Labels".
//
// Inputs:
//   stories: [{ guid, feed, title, link, commentsUrl, author, pubDate,
//               availableAt (epoch ms: when the reader could first see it),
//               articleWords, selfPost, description }]
//   events:  the raw event log (page events from the in-item script, and
//            src:"sync" events from the sync server), in any order.

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

const DEFAULTS = {
  negativeAfterMs: 7 * DAY, // not opened within this long -> negative (if active)
  activeOpensNeeded: 3, // opens of other stories in that window to count as "reading that week"
  transitGapMs: 1500, // a near-instant view followed this soon by another open = moving through the list
  transitMaxActiveMs: 1000,
  glanceMs: 10 * 1000, // opened but engaged less than this -> glanced (negative)
  positiveMs: 45 * 1000, // engaged at least this long -> read (positive)
  bounceMs: 10 * 1000, // back from a click-out this fast -> bounced (paywall, bot wall)
  awayCapMs: 30 * MIN, // time away after a click-out counts up to this
  bulkBatch: 10, // a sync "read" in a request this large, with no page view -> dismissed in bulk
  defaultWpm: 230,
  minWpmSamples: 5,
};

// Engagement buckets (on engaged time), lowest to highest.
const BUCKETS = [
  { label: 'skipped', maxMs: 10 * 1000 },
  { label: 'glanced', maxMs: 30 * 1000 },
  { label: 'skimmed', maxMs: 2 * MIN },
  { label: 'read some', maxMs: 5 * MIN },
  { label: 'read fully', maxMs: 15 * MIN },
  { label: 'deep', maxMs: Infinity },
];

const bucketFor = (ms) => BUCKETS.findIndex((b) => ms < b.maxMs);

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Page events grouped into views (one per page load). Each view's totals come
// from its highest-seq event: every event carries running totals, so lost or
// reordered events don't matter.
function buildViews(events) {
  const byView = new Map();
  // The in-item script retries failed sends, so an event can arrive twice
  // (stored, but the confirmation was lost). Keep one per view and seq.
  const seen = new Set();
  for (const e of events) {
    if (e.src === 'sync' || !e.g) continue;
    if (e.v && e.seq != null) {
      const id = `${e.g}\u0000${e.v}\u0000${e.seq}`;
      if (seen.has(id)) continue;
      seen.add(id);
    }
    // The no-JavaScript image sends no view id: each such open is its own view.
    const v = e.v || `nojs:${e.rx}`;
    const key = `${e.g}\u0000${v}`;
    if (!byView.has(key)) byView.set(key, []);
    byView.get(key).push(e);
  }
  const views = [];
  for (const evs of byView.values()) {
    evs.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || (a.at ?? a.rx) - (b.at ?? b.rx));
    const last = evs[evs.length - 1];
    const times = evs.map((e) => e.at ?? e.rx).filter(Number.isFinite);
    views.push({
      guid: last.g,
      v: last.v || `nojs:${last.rx}`,
      dev: last.dev || 'unknown',
      noscript: evs.some((e) => e.noscript),
      start: Math.min(...times),
      end: Math.max(...times),
      activeMs: last.activeMs || 0,
      depth: last.depth || 0,
      disc: Boolean(last.disc),
      articleCollapsed: Boolean(last.articleCollapsed),
      expands: last.expands || 0,
      collapses: last.collapses || 0,
      events: evs,
    });
  }
  return views.sort((a, b) => a.start - b.start);
}

// Per device, the start of the next view after each view: the bound for a
// view whose own later events were lost, and for a click-out with no return.
function linkNextViews(views) {
  const byDev = new Map();
  for (const v of views) {
    if (!byDev.has(v.dev)) byDev.set(v.dev, []);
    byDev.get(v.dev).push(v);
  }
  for (const list of byDev.values()) {
    for (let i = 0; i < list.length; i++) list[i].next = list[i + 1] || null;
  }
}

function clicksAndReturns(view, opts) {
  const out = { clicks: {}, clickCount: 0, interestClicks: 0, bounced: 0, awayMs: 0, awayUnknown: false };
  const evs = view.events;
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i];
    if (e.ev !== 'click') continue;
    const kind = e.kind || 'link';
    out.clicks[kind] = (out.clicks[kind] || 0) + 1;
    out.clickCount++;
    // The return for this click: the next event in the view that is one.
    const ret = evs.slice(i + 1).find((x) => x.ev === 'return' || x.ev === 'click');
    let away = null;
    if (ret && ret.ev === 'return' && Number.isFinite(ret.awayMs)) away = ret.awayMs;
    else if (ret && ret.ev === 'click' && Number.isFinite(ret.at) && Number.isFinite(e.at)) away = ret.at - e.at; // back already, clicking again
    else if (view.next && Number.isFinite(e.at)) away = view.next.start - e.at; // left for another story instead
    if (away == null || away < 0) {
      out.awayUnknown = true;
      out.interestClicks++;
      continue;
    }
    const outbound = kind === 'original' || kind === 'archive' || kind === 'article-link';
    if (outbound && away < opts.bounceMs) {
      out.bounced++;
      continue;
    }
    out.interestClicks++;
    out.awayMs += Math.min(away, opts.awayCapMs);
  }
  return out;
}

// Reader's words per minute, from stories that were clearly read through.
function estimateWpm(rows, opts) {
  const samples = rows
    .filter((r) => r.articleWords >= 300 && r.depth >= 90 && !r.articleCollapsed && r.activeMs >= 30 * 1000)
    .map((r) => r.articleWords / (r.activeMs / MIN));
  if (samples.length < opts.minWpmSamples) return { wpm: opts.defaultWpm, samples: samples.length };
  return { wpm: Math.min(600, Math.max(100, median(samples))), samples: samples.length };
}

function syncStates(events) {
  const byGuid = new Map();
  const sorted = events.filter((e) => e.src === 'sync' && e.g).sort((a, b) => a.rx - b.rx);
  for (const e of sorted) {
    if (!byGuid.has(e.g)) byGuid.set(e.g, { read: false, starred: false, starredEver: false, markedUnread: false, firstReadAt: null, firstReadBatch: null });
    const s = byGuid.get(e.g);
    if (e.ev === 'read') {
      if (!s.read && s.firstReadAt == null) {
        s.firstReadAt = e.rx;
        s.firstReadBatch = e.batch || 1;
      }
      s.read = true;
    } else if (e.ev === 'unread') {
      if (s.read || s.firstReadAt != null) s.markedUnread = true;
      s.read = false;
    } else if (e.ev === 'star') {
      s.starred = true;
      s.starredEver = true;
    } else if (e.ev === 'unstar') {
      s.starred = false;
    }
  }
  return byGuid;
}

// The compact form of a label, for training and prediction: three fields that
// keep the detailed rules' exclusions. `opened` is null when the story says
// nothing about interest (pending, the reader was away, only passed over in
// the list). `engagedMs` is null when the time isn't meaningful or known
// (read offline, starred without a page view, no JavaScript, or a bounce,
// which is about the site rather than the story); 0 when it wasn't opened.
function compactOutcome(row, reasons) {
  const last = reasons[reasons.length - 1];
  const strongSignal = Boolean(row.starred || row.markedUnread || row.expands > 0 || reasons.includes('clicked_out'));
  if (row.interest === 'pending' || row.interest === 'neutral') return { opened: null, engagedMs: null, strongSignal };
  if (last === 'not_opened' || last === 'dismissed') return { opened: false, engagedMs: 0, strongSignal };
  const timed = row.views > 0 && !row.noscriptOnly && last !== 'bounced';
  return { opened: true, engagedMs: timed ? row.engagedMs : null, strongSignal };
}

function labelStories(stories, events, { now = Date.now(), ...overrides } = {}) {
  const opts = { ...DEFAULTS, ...overrides };
  const views = buildViews(events);
  linkNextViews(views);

  for (const v of views) {
    const quiet = v.activeMs < opts.transitMaxActiveMs && !v.expands && !v.collapses && !v.events.some((e) => e.ev === 'click');
    v.transit = Boolean(quiet && v.next && v.next.guid !== v.guid && v.next.start - v.start < opts.transitGapMs);
  }

  const viewsByGuid = new Map();
  for (const v of views) {
    if (!viewsByGuid.has(v.guid)) viewsByGuid.set(v.guid, []);
    viewsByGuid.get(v.guid).push(v);
  }
  const sync = syncStates(events);

  // Times the reader deliberately opened something, for the "were you reading
  // that week" check.
  const opens = [];
  for (const v of views) if (!v.transit) opens.push({ guid: v.guid, at: v.start });
  for (const [guid, s] of sync) {
    if (s.firstReadAt != null && (s.firstReadBatch || 1) < opts.bulkBatch) opens.push({ guid, at: s.firstReadAt });
  }

  const rows = stories.map((story) => {
    const vs = viewsByGuid.get(story.guid) || [];
    const real = vs.filter((v) => !v.transit);
    const s = sync.get(story.guid) || null;
    const row = {
      guid: story.guid,
      feed: story.feed,
      title: story.title,
      link: story.link || null,
      commentsUrl: story.commentsUrl || null,
      author: story.author || null,
      pubDate: story.pubDate || null,
      availableAt: story.availableAt,
      selfPost: Boolean(story.selfPost),
      articleWords: story.articleWords ?? null,
      description: story.description || null,
      // The rating shown when the story was served, if any (for evaluating
      // the ratings against what actually happened).
      prediction: story.prediction || null,
      views: real.length,
      transitViews: vs.length - real.length,
      devices: [...new Set(real.map((v) => v.dev.split(':')[0]))],
      firstOpenAt: real.length ? real[0].start : null,
      activeMs: 0,
      awayMs: 0,
      depth: 0,
      disc: false,
      articleCollapsed: false,
      expands: 0,
      collapses: 0,
      clicks: {},
      bounced: 0,
      awayUnknown: false,
      noscriptOnly: real.length > 0 && real.every((v) => v.noscript),
      starred: Boolean(s && s.starredEver),
      syncRead: Boolean(s && s.firstReadAt != null),
      syncReadBatch: s ? s.firstReadBatch : null,
      markedUnread: Boolean(s && s.markedUnread),
    };
    let interestClicks = 0;
    for (const v of real) {
      row.activeMs += v.activeMs;
      row.depth = Math.max(row.depth, v.depth);
      row.disc = row.disc || v.disc;
      row.articleCollapsed = row.articleCollapsed || v.articleCollapsed;
      row.expands += v.expands;
      row.collapses += v.collapses;
      const c = clicksAndReturns(v, opts);
      for (const [k, n] of Object.entries(c.clicks)) row.clicks[k] = (row.clicks[k] || 0) + n;
      row.bounced += c.bounced;
      row.awayMs += c.awayMs;
      row.awayUnknown = row.awayUnknown || c.awayUnknown;
      interestClicks += c.interestClicks;
    }
    row.engagedMs = row.activeMs + row.awayMs;
    row.timeToOpenMs = row.firstOpenAt != null && story.availableAt ? Math.max(0, row.firstOpenAt - story.availableAt) : null;
    row._interestClicks = interestClicks;
    return row;
  });

  const { wpm, samples } = estimateWpm(rows, opts);

  for (const row of rows) {
    row.expectedMs = row.articleWords >= 50 ? Math.round((row.articleWords / wpm) * MIN) : null;
    row.readFraction = row.expectedMs && row.views ? Number((row.activeMs / row.expectedMs).toFixed(3)) : null;

    const openedOnPage = row.views > 0;
    const offlineRead = !openedOnPage && row.syncRead && row.syncReadBatch < opts.bulkBatch && row.transitViews === 0;
    const dismissed = !openedOnPage && row.syncRead && row.syncReadBatch >= opts.bulkBatch;
    const windowEnd = row.availableAt + opts.negativeAfterMs;
    const othersOpened = opens.filter((o) => o.guid !== row.guid && o.at >= row.availableAt && o.at <= windowEnd).length;
    row.readerActive = othersOpened >= opts.activeOpensNeeded;

    const reasons = [];
    if (row.starred) reasons.push('starred');
    if (row.markedUnread) reasons.push('kept_unread');
    if (row._interestClicks > 0) reasons.push('clicked_out');
    if (row.expands > 0) reasons.push('expanded_threads');
    if (row.engagedMs >= opts.positiveMs) reasons.push('read');
    else if (openedOnPage && row.readFraction != null && row.readFraction >= 0.8) reasons.push('read_fully');

    let interest;
    if (reasons.length) {
      interest = 'positive';
    } else if (openedOnPage) {
      if (row.bounced) {
        interest = 'weak_positive';
        reasons.push('bounced');
      } else if (row.noscriptOnly) {
        interest = 'weak_positive';
        reasons.push('opened_no_js');
      } else if (row.engagedMs < opts.glanceMs) {
        interest = 'negative';
        reasons.push('glanced');
      } else if (row.expectedMs && row.readFraction < 0.2) {
        interest = 'negative';
        reasons.push('gave_up');
      } else {
        interest = 'weak_positive';
        reasons.push('opened');
      }
    } else if (offlineRead) {
      interest = 'weak_positive';
      reasons.push('read_offline');
    } else if (dismissed) {
      interest = 'weak_negative';
      reasons.push('dismissed');
    } else if (row.transitViews > 0) {
      interest = 'neutral';
      reasons.push('passed_over');
    } else if (now < windowEnd) {
      interest = 'pending';
    } else if (row.readerActive) {
      interest = 'negative';
      reasons.push('not_opened');
    } else {
      interest = 'neutral';
      reasons.push('reader_away');
    }
    row.interest = interest;
    row.reasons = reasons;

    // Engagement bucket: from measured time when there's a page view; 0 when
    // it was clearly passed over; unknown otherwise (offline read, pending,
    // starred without a page view, no JavaScript).
    if (openedOnPage && !row.noscriptOnly) row.bucket = bucketFor(row.engagedMs);
    else if (['not_opened', 'dismissed', 'passed_over'].includes(reasons[reasons.length - 1])) row.bucket = 0;
    else row.bucket = null;
    row.bucketLabel = row.bucket == null ? null : BUCKETS[row.bucket].label;
    row.outcome = compactOutcome(row, reasons);
    delete row._interestClicks;
  }

  return { rows, wpm: Math.round(wpm), wpmSamples: samples, labelledAt: now };
}

module.exports = { labelStories, buildViews, BUCKETS, DEFAULTS };
