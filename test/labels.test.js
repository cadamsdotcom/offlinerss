'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { labelStories } = require('../lib/labels');

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const T0 = Date.UTC(2026, 11, 1);
const MAC = 'mac:aaaa1111';
const IOS = 'ios:bbbb2222';

const story = (guid, extra = {}) => ({ guid, feed: 'hn', title: guid, availableAt: T0, articleWords: 1000, ...extra });

// A page view: open at `at`, then whatever events follow (each carrying
// running totals, as the in-item script sends them).
function view(guid, v, at, steps = [], dev = MAC) {
  const evs = [{ g: guid, v, seq: 0, ev: 'open', at, rx: at, dev, activeMs: 0 }];
  let seq = 1;
  for (const s of steps) evs.push({ g: guid, v, seq: seq++, rx: s.at, dev, ...s });
  return evs;
}
const sync = (guid, ev, rx, batch = 1) => ({ src: 'sync', g: guid, ev, rx, batch, dev: 'other:x' });

// Opens of three other stories, so the reader counts as active that week.
const busyWeek = (start = T0 + DAY) =>
  ['o1', 'o2', 'o3'].flatMap((g, i) => view(g, `bv${i}`, start + i * 10 * MIN, [{ ev: 'leave', at: start + i * 10 * MIN + MIN, activeMs: 60000 }]));

const label = (stories, events, now = T0 + 30 * DAY) => {
  const { rows } = labelStories(stories, events, { now });
  return Object.fromEntries(rows.map((r) => [r.guid, r]));
};

test('not opened within 7 days while reading other stories -> negative', () => {
  const r = label([story('s')], busyWeek());
  assert.equal(r.s.interest, 'negative');
  assert.deepEqual(r.s.reasons, ['not_opened']);
  assert.equal(r.s.bucket, 0);
});

test('not opened, but the reader was away that week -> neutral', () => {
  const r = label([story('s')], []);
  assert.equal(r.s.interest, 'neutral');
  assert.deepEqual(r.s.reasons, ['reader_away']);
  assert.equal(r.s.bucket, null);
});

test('not opened and the 7 days are not up yet -> pending', () => {
  const r = label([story('s')], busyWeek(), T0 + 3 * DAY);
  assert.equal(r.s.interest, 'pending');
});

test('opened for a few seconds -> glanced, negative', () => {
  const r = label([story('s')], view('s', 'v', T0 + MIN, [{ ev: 'leave', at: T0 + MIN + 4000, activeMs: 4000 }]));
  assert.equal(r.s.interest, 'negative');
  assert.deepEqual(r.s.reasons, ['glanced']);
  assert.equal(r.s.bucketLabel, 'skipped');
});

test('a long read -> positive, bucketed by engaged time', () => {
  const r = label([story('s')], view('s', 'v', T0 + MIN, [
    { ev: 'hb', at: T0 + 2 * MIN, activeMs: 60000, depth: 40 },
    { ev: 'leave', at: T0 + 7 * MIN, activeMs: 6 * MIN, depth: 95, disc: 1 },
  ]));
  assert.equal(r.s.interest, 'positive');
  assert.ok(r.s.reasons.includes('read'));
  assert.equal(r.s.activeMs, 6 * MIN);
  assert.equal(r.s.bucketLabel, 'read fully');
  assert.equal(r.s.timeToOpenMs, MIN);
});

test('totals come from the highest seq, whatever order events arrive in', () => {
  const evs = view('s', 'v', T0, [
    { ev: 'hb', at: T0 + 2000, activeMs: 2000 },
    { ev: 'hb', at: T0 + 60000, activeMs: 60000 },
  ]).reverse();
  const r = label([story('s')], evs);
  assert.equal(r.s.activeMs, 60000);
});

test('arrowing through the list: near-instant views are neutral, the one you stopped on is judged', () => {
  const evs = [
    ...view('a', 'va', T0 + 1000, [], MAC),
    ...view('b', 'vb', T0 + 1300, [], MAC),
    ...view('c', 'vc', T0 + 1600, [{ ev: 'leave', at: T0 + 1600 + 3 * MIN, activeMs: 3 * MIN }], MAC),
  ];
  const r = label([story('a'), story('b'), story('c')], evs);
  assert.equal(r.a.interest, 'neutral');
  assert.deepEqual(r.a.reasons, ['passed_over']);
  assert.equal(r.b.interest, 'neutral');
  assert.equal(r.c.interest, 'positive');
});

test('click out to the original and come back: time away counts toward engagement', () => {
  const r = label([story('s')], view('s', 'v', T0, [
    { ev: 'click', at: T0 + 5000, kind: 'original', activeMs: 5000 },
    { ev: 'return', at: T0 + 5000 + 8 * MIN, awayMs: 8 * MIN, kind: 'original', activeMs: 5000 },
  ]));
  assert.equal(r.s.interest, 'positive');
  assert.ok(r.s.reasons.includes('clicked_out'));
  assert.equal(r.s.awayMs, 8 * MIN);
  assert.equal(r.s.engagedMs, 5000 + 8 * MIN);
  assert.deepEqual(r.s.clicks, { original: 1 });
});

test('time away is capped', () => {
  const r = label([story('s')], view('s', 'v', T0, [
    { ev: 'click', at: T0 + 1000, kind: 'thread', activeMs: 1000 },
    { ev: 'return', at: T0 + 5 * 60 * MIN, awayMs: 5 * 60 * MIN, kind: 'thread', activeMs: 1000 },
  ]));
  assert.equal(r.s.awayMs, 30 * MIN);
});

test('click out with no return: bounded by the next open on the same device', () => {
  const evs = [
    ...view('s', 'v1', T0, [{ ev: 'click', at: T0 + 2000, kind: 'original', activeMs: 2000 }], IOS),
    ...view('t', 'v2', T0 + 4 * MIN, [], IOS),
  ];
  const r = label([story('s'), story('t')], evs);
  assert.equal(r.s.awayMs, 4 * MIN - 2000);
  assert.equal(r.s.interest, 'positive');
});

test('click out with no return and nothing after: positive, duration unknown', () => {
  const r = label([story('s')], view('s', 'v', T0, [{ ev: 'click', at: T0 + 2000, kind: 'original', activeMs: 2000 }]));
  assert.equal(r.s.interest, 'positive');
  assert.equal(r.s.awayUnknown, true);
  assert.equal(r.s.awayMs, 0);
});

test('back within seconds from the original -> bounced: weak positive, not a negative', () => {
  const r = label([story('s')], view('s', 'v', T0, [
    { ev: 'click', at: T0 + 3000, kind: 'original', activeMs: 3000 },
    { ev: 'return', at: T0 + 6000, awayMs: 3000, kind: 'original', activeMs: 3000 },
    { ev: 'leave', at: T0 + 8000, activeMs: 5000 },
  ]));
  assert.equal(r.s.interest, 'weak_positive');
  assert.deepEqual(r.s.reasons, ['bounced']);
  assert.equal(r.s.bounced, 1);
});

test('expanding threads is positive even when the time is short', () => {
  const r = label([story('s')], view('s', 'v', T0, [{ ev: 'leave', at: T0 + 20000, activeMs: 20000, expands: 2 }]));
  assert.equal(r.s.interest, 'positive');
  assert.deepEqual(r.s.reasons, ['expanded_threads']);
});

test('20s on a long article -> gave up; 20s on a short one -> read fully', () => {
  const evs = [
    ...view('long', 'v1', T0, [{ ev: 'leave', at: T0 + 20000, activeMs: 20000 }]),
    ...view('short', 'v2', T0 + 10 * MIN, [{ ev: 'leave', at: T0 + 10 * MIN + 20000, activeMs: 20000 }]),
  ];
  const r = label([story('long', { articleWords: 4000 }), story('short', { articleWords: 70 })], evs);
  assert.deepEqual(r.long.reasons, ['gave_up']);
  assert.equal(r.long.interest, 'negative');
  assert.deepEqual(r.short.reasons, ['read_fully']);
  assert.equal(r.short.interest, 'positive');
});

test('starred via sync -> positive even without a page view', () => {
  const r = label([story('s')], [sync('s', 'read', T0 + DAY), sync('s', 'star', T0 + DAY + 1000)]);
  assert.equal(r.s.interest, 'positive');
  assert.ok(r.s.reasons.includes('starred'));
  assert.equal(r.s.bucket, null);
});

test('read via sync, no page view, small batch -> read offline (weak positive)', () => {
  const r = label([story('s')], [sync('s', 'read', T0 + DAY, 2)]);
  assert.equal(r.s.interest, 'weak_positive');
  assert.deepEqual(r.s.reasons, ['read_offline']);
});

test('read via sync in a large batch with no page view -> dismissed in bulk', () => {
  const r = label([story('s')], [sync('s', 'read', T0 + DAY, 40)]);
  assert.equal(r.s.interest, 'weak_negative');
  assert.deepEqual(r.s.reasons, ['dismissed']);
  assert.equal(r.s.bucket, 0);
});

test('marked unread again after reading -> kept for later, positive', () => {
  const r = label([story('s')], [sync('s', 'read', T0 + DAY), sync('s', 'unread', T0 + DAY + 5000)]);
  assert.equal(r.s.interest, 'positive');
  assert.deepEqual(r.s.reasons, ['kept_unread']);
});

test('a transit view plus its automatic sync read stays neutral', () => {
  const evs = [
    ...view('a', 'va', T0, [], MAC),
    ...view('b', 'vb', T0 + 400, [{ ev: 'leave', at: T0 + 2 * MIN, activeMs: 2 * MIN }], MAC),
    sync('a', 'read', T0 + 5 * MIN, 2),
  ];
  const r = label([story('a'), story('b')], evs);
  assert.equal(r.a.interest, 'neutral');
});

test('views on several devices add up; hide/resume add no time of their own', () => {
  const evs = [
    ...view('s', 'v1', T0, [
      { ev: 'hide', at: T0 + 30000, activeMs: 30000, hiddenAt: T0 + 30000 },
      { ev: 'resume', at: T0 + 60 * MIN, activeMs: 30000, hiddenAt: T0 + 30000, hiddenMs: 60 * MIN - 30000 },
      { ev: 'leave', at: T0 + 61 * MIN, activeMs: 50000 },
    ], IOS),
    ...view('s', 'v2', T0 + DAY, [{ ev: 'leave', at: T0 + DAY + 40000, activeMs: 40000 }], MAC),
  ];
  const r = label([story('s')], evs);
  assert.equal(r.s.activeMs, 90000);
  assert.equal(r.s.views, 2);
});

test('reading speed is estimated from stories read to the end', () => {
  const stories = [];
  const evs = [];
  for (let i = 0; i < 6; i++) {
    stories.push(story(`r${i}`, { articleWords: 1500 }));
    // 1500 words in 5 minutes = 300 wpm
    evs.push(...view(`r${i}`, `v${i}`, T0 + i * DAY, [{ ev: 'leave', at: T0 + i * DAY + 5 * MIN, activeMs: 5 * MIN, depth: 100 }]));
  }
  const { wpm, wpmSamples } = labelStories(stories, evs, { now: T0 + 30 * DAY });
  assert.equal(wpm, 300);
  assert.equal(wpmSamples, 6);
});

test('an open recorded only by the no-JavaScript image -> weak positive, no bucket', () => {
  // As /events.gif stores it: no view id, no seq.
  const r = label([story('s')], [{ g: 's', ev: 'open', rx: T0, at: T0, dev: MAC, noscript: 1 }]);
  assert.equal(r.s.interest, 'weak_positive');
  assert.deepEqual(r.s.reasons, ['opened_no_js']);
  assert.equal(r.s.bucket, null);
});

test('compact outcome keeps the exclusions', () => {
  const evs = [
    ...busyWeek(),
    // read for 6 minutes
    ...view('read', 'v1', T0 + 2 * DAY, [{ ev: 'leave', at: T0 + 2 * DAY + 6 * MIN, activeMs: 6 * MIN }]),
    // bounced off a paywall
    ...view('bounce', 'v2', T0 + 3 * DAY, [
      { ev: 'click', at: T0 + 3 * DAY + 2000, kind: 'original', activeMs: 2000 },
      { ev: 'return', at: T0 + 3 * DAY + 5000, awayMs: 3000, kind: 'original', activeMs: 2000 },
    ]),
    // glanced
    ...view('glance', 'v3', T0 + 4 * DAY, [{ ev: 'leave', at: T0 + 4 * DAY + 3000, activeMs: 3000 }]),
    sync('offline', 'read', T0 + 2 * DAY, 1),
    sync('bulk', 'read', T0 + 2 * DAY, 30),
    sync('star', 'star', T0 + 2 * DAY),
  ];
  const r = label(['read', 'bounce', 'glance', 'offline', 'bulk', 'star', 'skipped'].map((g) => story(g)), evs);
  assert.deepEqual(r.read.outcome, { opened: true, engagedMs: 6 * MIN, strongSignal: false });
  assert.deepEqual(r.bounce.outcome, { opened: true, engagedMs: null, strongSignal: false });
  assert.deepEqual(r.glance.outcome, { opened: true, engagedMs: 3000, strongSignal: false });
  assert.deepEqual(r.offline.outcome, { opened: true, engagedMs: null, strongSignal: false });
  assert.deepEqual(r.bulk.outcome, { opened: false, engagedMs: 0, strongSignal: false });
  assert.deepEqual(r.star.outcome, { opened: true, engagedMs: null, strongSignal: true });
  assert.deepEqual(r.skipped.outcome, { opened: false, engagedMs: 0, strongSignal: false });
});

test('compact outcome: away, pending and passed over say nothing', () => {
  const away = label([story('s')], []);
  assert.deepEqual(away.s.outcome, { opened: null, engagedMs: null, strongSignal: false });
  const pending = label([story('s')], busyWeek(), T0 + 2 * DAY);
  assert.deepEqual(pending.s.outcome, { opened: null, engagedMs: null, strongSignal: false });
  const passed = label([story('a'), story('b')], [...view('a', 'va', T0, [], MAC), ...view('b', 'vb', T0 + 300, [], MAC)]);
  assert.equal(passed.a.outcome.opened, null);
});

test('compact outcome: a click-out is a strong signal', () => {
  const r = label([story('s')], view('s', 'v', T0, [
    { ev: 'click', at: T0 + 5000, kind: 'thread', activeMs: 5000 },
    { ev: 'return', at: T0 + 5 * MIN, awayMs: 5 * MIN - 5000, kind: 'thread', activeMs: 5000 },
  ]));
  assert.deepEqual(r.s.outcome, { opened: true, engagedMs: 5 * MIN, strongSignal: true });
});

test('an event delivered twice (a retried send) counts once', () => {
  const evs = view('s', 'v', T0, [
    { ev: 'click', at: T0 + 2000, kind: 'original', activeMs: 2000 },
    { ev: 'return', at: T0 + 5 * MIN, awayMs: 5 * MIN - 2000, kind: 'original', activeMs: 2000 },
  ]);
  const doubled = [...evs, ...evs.map((e) => ({ ...e, rx: e.rx + 60000 }))];
  const r = label([story('s')], doubled);
  assert.deepEqual(r.s.clicks, { original: 1 });
  assert.equal(r.s.awayMs, 5 * MIN - 2000);
});

test('one timeline across devices: a click-out on the Mac is bounded by the next open on the phone', () => {
  const evs = [
    ...view('s', 'v1', T0, [{ ev: 'click', at: T0 + 2000, kind: 'original', activeMs: 2000 }], MAC),
    ...view('t', 'v2', T0 + 6 * MIN, [], IOS),
  ];
  const r = label([story('s'), story('t')], evs);
  assert.equal(r.s.awayMs, 6 * MIN - 2000);
  assert.equal(r.s.awayUnknown, false);
});
