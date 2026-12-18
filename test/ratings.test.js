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

test('typical time per bucket comes from the reader, when there are enough samples', () => {
  const rows = [30, 40, 50].map((s, i) => row(i, { opened: true, engagedMs: s * 1000, strongSignal: false }, { bucket: 2 }));
  const h = r.buildHistory(rows);
  assert.equal(h.typicalMs[2], 40000);
  assert.equal(h.typicalMs[4], r.DEFAULT_TYPICAL_MS[4]);
});

test('request: one score question per story, six levels, history as JSON', () => {
  const history = { examples: [{ title: 'a' }] };
  const req = r.buildRequest({ model: 'gpt-6-luna', history, stories: [{ title: 'x', feed: 'hn' }, { title: 'y', feed: 'lobsters' }] });
  assert.equal(req.model, 'gpt-6-luna');
  assert.equal(req.input[0].role, 'developer');
  assert.deepEqual(req.input[1].content[0], { type: 'input_json', data: { reader_history: [{ title: 'a' }] } });
  assert.equal(req.questions.length, 2);
  assert.deepEqual(req.questions.map((q) => q.name), ['s0', 's1']);
  for (const q of req.questions) {
    assert.equal(q.type, 'score');
    assert.equal(q.levels.length, 6);
    assert.equal(q.instructions[1].type, 'input_json');
  }
});

test('interpret: expected time, time if opened, chance of engaging', () => {
  const typical = [0, 20000, 75000, 3.5 * MIN, 10 * MIN, 25 * MIN];
  const answer = {
    type: 'score', name: 's0', score: 2.1, confidence: 0.4,
    probabilities: [
      { value: 0, label: 'skipped', probability: 0.5 },
      { value: 4, label: 'read fully', probability: 0.5 },
    ],
  };
  const out = r.interpret(answer, typical);
  assert.equal(out.expectedMs, 5 * MIN);
  assert.equal(out.ifOpenedMs, 10 * MIN);
  assert.equal(out.pEngaged, 0.5);
  assert.equal(r.interpret({ type: 'refusal', name: 's0' }, typical), null);
});

test('symbols by rank: top 10% ⏫ … bottom 10% ⏬', () => {
  const dist = Array.from({ length: 100 }, (_, i) => i);
  assert.equal(r.symbolFor(r.percentile(95, dist)).symbol, '⏫');
  assert.equal(r.symbolFor(r.percentile(75, dist)).symbol, '🔼');
  assert.equal(r.symbolFor(r.percentile(50, dist)).symbol, '➖');
  assert.equal(r.symbolFor(r.percentile(15, dist)).symbol, '🔽');
  assert.equal(r.symbolFor(r.percentile(2, dist)).symbol, '⏬');
});

test('durations read naturally', () => {
  assert.equal(r.formatDuration(20000), '<1m');
  assert.equal(r.formatDuration(6.4 * MIN), '6m');
  assert.equal(r.formatDuration(90 * MIN), '1.5h');
  assert.equal(r.formatDuration(120 * MIN), '2h');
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
