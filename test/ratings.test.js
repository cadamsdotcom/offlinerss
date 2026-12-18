'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../lib/ratings');

const MIN = 60 * 1000;

const row = (i, outcome, extra = {}) => ({
  guid: `g${i}`,
  feed: 'hn',
  title: `Story ${i}`,
  link: `https://example${i % 3}.com/a`,
  availableAt: 1000 + i,
  articleWords: 800,
  description: '<p>Points: 120</p><p># Comments: 45</p>',
  reasons: [],
  clicks: {},
  outcome,
  bucket: outcome.engagedMs == null ? null : outcome.engagedMs < 10000 ? 0 : outcome.engagedMs < 30000 ? 1 : 3,
  ...extra,
});

test('source stats come from the hnrss description; missing for Lobsters', () => {
  assert.deepEqual(r.sourceStats('<p>Points: 412</p>\n<p># Comments: 230</p>'), { points: 412, comments: 230 });
  assert.deepEqual(r.sourceStats('<p><a href="x">Comments</a></p>'), { points: null, comments: null });
});

test('story features: only what is known before reading', () => {
  const f = r.storyFeatures({ title: 'T', feed: 'hn', link: 'https://www.example.com/x', articleWords: 900, description: '<p>Points: 5</p><p># Comments: 2</p>' });
  assert.deepEqual(f, { title: 'T', feed: 'hn', site: 'example.com', words: 900, points: 5, comments: 2 });
  assert.equal(r.storyFeatures({ title: 'Ask HN', feed: 'hn', selfPost: true }).site, 'discussion post');
});

test('history: not ready until enough usable stories of each kind', () => {
  const opened = Array.from({ length: 25 }, (_, i) => row(i, { opened: true, engagedMs: 60000, strongSignal: false }));
  const notOpened = Array.from({ length: 4 }, (_, i) => row(100 + i, { opened: false, engagedMs: 0, strongSignal: false }));
  const pending = Array.from({ length: 10 }, (_, i) => row(200 + i, { opened: null, engagedMs: null, strongSignal: false }));
  let h = r.buildHistory([...opened, ...notOpened, ...pending], { minLabels: 20 });
  assert.equal(h.size, 29);
  assert.equal(h.ready, false); // only 4 not opened
  h = r.buildHistory([...opened, ...notOpened, row(150, { opened: false, engagedMs: 0, strongSignal: false })], { minLabels: 20 });
  assert.equal(h.ready, true);
  assert.equal(h.examples[0].title, 'Story 150'); // newest first
});

test('history examples describe what happened in words', () => {
  const ex = r.historyExample(row(1, { opened: true, engagedMs: 200000, strongSignal: true }, {
    bucket: 3, starred: true, expands: 2, clicks: { original: 1 }, disc: true,
  }));
  assert.equal(ex.result, 'opened, engaged 200s (read some)');
  assert.equal(ex.notes, 'starred, opened comment threads, clicked original, reached the discussion');
  assert.equal(r.historyExample(row(2, { opened: false, engagedMs: 0, strongSignal: false }, { reasons: ['dismissed'] })).result, 'dismissed without opening');
  assert.equal(r.historyExample(row(3, { opened: true, engagedMs: null, strongSignal: false }, { reasons: ['bounced'] })).result, 'opened, bounced off the site');
});

test('request: one "worth your time" predicate per story, history as JSON', () => {
  const history = { examples: [{ title: 'a' }] };
  const req = r.buildRequest({ model: 'gpt-6-luna', history, stories: [{ title: 'x', feed: 'hn' }, { title: 'y', feed: 'lobsters' }] });
  assert.equal(req.model, 'gpt-6-luna');
  assert.equal(req.input[0].role, 'developer');
  assert.deepEqual(req.input[1].content[0], { type: 'input_json', data: { reader_history: [{ title: 'a' }] } });
  assert.equal(req.questions.length, 2);
  assert.deepEqual(req.questions.map((q) => q.name), ['s0', 's1']);
  for (const q of req.questions) {
    assert.equal(q.type, 'predicate');
    assert.equal(q.instructions[0].text, r.QUESTION);
    assert.equal(q.instructions[1].type, 'input_json');
  }
  assert.equal(req.questions[1].instructions[1].data.title, 'y');
});

test('interpret: a predicate answer is the probability; anything else is no answer', () => {
  assert.equal(r.interpret({ type: 'predicate', name: 's0', probability: 0.73219 }), 0.7322);
  assert.equal(r.interpret({ type: 'predicate', name: 's0', probability: 1.2 }), 1);
  assert.equal(r.interpret({ type: 'refusal', name: 's0' }), null);
  assert.equal(r.interpret(undefined), null);
});

test('symbols by rank: top 10% ▲▲ … bottom 10% ▼▼', () => {
  const dist = Array.from({ length: 100 }, (_, i) => i);
  assert.equal(r.symbolFor(r.percentile(95, dist)), '▲▲');
  assert.equal(r.symbolFor(r.percentile(75, dist)), '▲');
  assert.equal(r.symbolFor(r.percentile(50, dist)), '–');
  assert.equal(r.symbolFor(r.percentile(15, dist)), '▼');
  assert.equal(r.symbolFor(r.percentile(2, dist)), '▼▼');
});

test('holdout is stable per story and close to the requested share', () => {
  const guids = Array.from({ length: 2000 }, (_, i) => `story:hn-${i}`);
  const held = guids.filter((g) => r.inHoldout(g, 10)).length;
  assert.ok(held > 140 && held < 260, `held ${held}`);
  assert.equal(r.inHoldout('story:hn-1', 10), r.inHoldout('story:hn-1', 10));
  assert.equal(r.inHoldout('story:hn-1', 0), false);
});

test('request carries a prompt cache key, capped at 64 characters', () => {
  const req = r.buildRequest({ model: 'm', history: { examples: [] }, stories: [{ title: 'x' }], cacheKey: 'offlinerss-history-1797591014829' });
  assert.equal(req.prompt_cache_key, 'offlinerss-history-1797591014829');
  assert.equal(r.buildRequest({ model: 'm', history: { examples: [] }, stories: [{ title: 'x' }], cacheKey: 'k'.repeat(100) }).prompt_cache_key.length, 64);
  assert.equal('prompt_cache_key' in r.buildRequest({ model: 'm', history: { examples: [] }, stories: [{ title: 'x' }] }), false);
});

test('presentation is worked out from the stored probability, never stored', () => {
  const recent = Array.from({ length: 20 }, (_, i) => i / 20);
  assert.deepEqual(r.present({ probability: 0.98 }, recent), { symbol: '▲▲', percentile: 1, basis: 'rank' });
  assert.equal(r.present({ probability: 0.01 }, recent).symbol, '▼▼');
  // The same rating ranks differently as the recent ratings change.
  assert.equal(r.present({ probability: 0.5 }, recent).symbol, '–');
  assert.equal(r.present({ probability: 0.5 }, recent.map((x) => x / 4)).symbol, '▲▲');
});

test('too few recent ratings to rank against: fixed cut-offs', () => {
  assert.deepEqual(r.present({ probability: 0.85 }, [0.1, 0.2]), { symbol: '▲▲', percentile: null, basis: 'cut-offs' });
  assert.equal(r.present({ probability: 0.5 }, []).symbol, '–');
  assert.equal(r.present({ probability: 0.05 }).symbol, '▼▼');
});

test('older stored ratings: probability wins over any stored symbol; rank-only ones use their rank', () => {
  assert.equal(r.present({ probability: 0.9, symbol: '⏬', percentile: 0.05, shown: false }, []).symbol, '▲▲');
  assert.deepEqual(r.present({ symbol: '⏫', percentile: 0.94, expectedMs: 576893 }, []), { symbol: '▲▲', percentile: 0.94, basis: 'stored rank' });
  assert.equal(r.present({ expectedMs: 1000 }, []), null);
  assert.equal(r.present(null), null);
});
