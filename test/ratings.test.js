'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../lib/ratings');
const { buildHistory, buildRequest, interpret } = r;
const example = row => buildHistory([row], { now }).examples[0];
const { labelStories } = require('../lib/labels');

const now = Date.UTC(2026, 11, 24);
const row = (ms, guid = 'old') => ({
  guid, title: 'Test', link: 'https://www.example.org/article', articleWords: 123,
  availableAt: now - 60000, activeMs: ms, awayMs: 0, prediction: { probability: 1 },
  outcome: { opened: ms !== 0, engagedMs: ms },
});
const history = buildHistory([row(0), row(60000), row(120000), row(500000)], { now });
const score = (...p) => ({ type: 'score', probabilities: p.map((probability, value) => ({ value, probability })).reverse() });

test('use measured reads, excluding pending stories and sync reads without telemetry', () => {
  const stories = ['read', 'bulk', 'single', 'pending'].map(guid => ({ guid, title: guid, availableAt: now - 60000 }));
  const events = [
    { src: 'sync', g: 'read', ev: 'read', rx: now, batch: 17 },
    { src: 'sync', g: 'bulk', ev: 'read', rx: now, batch: 17 },
    { src: 'sync', g: 'single', ev: 'read', rx: now, batch: 1 },
    { g: 'read', v: 'a', seq: 0, ev: 'open', at: now - 45000, rx: now - 45000, activeMs: 0 },
    { g: 'read', v: 'a', seq: 1, ev: 'leave', at: now, rx: now, activeMs: 45000 },
  ];
  const { rows } = labelStories(stories, events, { now });
  const h = buildHistory(rows, { now });
  assert.deepEqual(h.guids, ['read']);
  assert.equal(h.examples[0].activeSeconds, 45);
});

test('only eligible observations count towards the history limit', () => {
  const newer = { ...row(400, 'new'), availableAt: now - 1 };
  const h = buildHistory([row(1000), newer, { ...row(0), availableAt: now }], { now, maxRows: 1 });
  assert.deepEqual(h.guids, ['new']);
  assert.equal(h.examples[0].activeSeconds, 0.4);
});

test('exclude ambiguous, absent and future observations', () => {
  for (const bad of [row(null), row(-1), row(NaN), row(0), { ...row(1), awayUnknown: true },
    { ...row(1), bounced: 1 }, { ...row(1), noscriptOnly: true }, { ...row(1), outcome: { opened: null } },
    { ...row(1), firstOpenAt: now + 1 }, { ...row(1), availableAt: now + 1 }]) {
    assert.equal(example(bad), undefined);
  }
});

test('explicit offline actions provide evidence without inventing time', () => {
  for (const action of ['starred', 'markedUnread']) {
    const e = example({ ...row(null), [action]: true });
    assert.equal(e[action], true);
    assert.equal(e.activeSeconds, undefined);
  }
});

test('score by interest level in ascending order regardless of response order', () => {
  assert.deepEqual(interpret(score(.5, 0, 0, .4, .1), history), {
    version: 2, expectedScore: 2.6, probabilities: [.5, 0, 0, .4, .1], historySize: 3,
  });
});

test('malformed distributions yield no prediction', () => {
  const duplicate = score(1, 0, 0, 0, 0);
  duplicate.probabilities[0].value = 1;
  for (const bad of [null, {}, duplicate, score(1), score(.4, 0, 0, 0, 0), score(1, -1, 1, 0, 0)]) {
    assert.equal(interpret(bad, history), null);
  }
});

test('one timed example is usable and predictions contain only pre-read features', () => {
  const one = buildHistory([{
    ...row(12000), activeMs: 5000, awayMs: 7000, clicks: { original: 1 },
    expands: 2, starred: true, readFraction: .45,
  }], { now });
  const req = buildRequest({ model: 'test', history: { ...one, at: now }, stories: [row(0, 'a'), row(1, 'b')] });
  assert.equal(req.questions.length, 2);
  assert.equal(req.questions[0].type, 'score');
  assert.equal(req.questions[0].levels.length, 5);
  assert.deepEqual(req.questions[0].instructions[1].data, { title: 'Test', site: 'example.org', words: 123 });
  assert.deepEqual(req.input[1].content[0].data.history, [{
    title: 'Test', site: 'example.org', words: 123, activeSeconds: 5, awaySeconds: 7,
    clickedOriginal: true, expandedThreads: true, starred: true, markedUnread: false, readFraction: .45,
  }]);
  assert.equal(req.prompt_cache_key, 'interest-v2-' + now);
});

test('round the expected score once and never render legacy or invalid ratings', () => {
  for (const [expectedScore, symbol] of [
    [1, '▼▼'], [1.499, '▼▼'], [1.5, '▼'], [2.5, '–'], [3.5, '▲'], [4.499, '▲'], [4.5, '▲▲'], [5, '▲▲'],
  ]) assert.equal(r.titleSymbol({ version: 2, expectedScore }), symbol);
  for (const pred of [null, {}, { version: 1, expectedSeconds: 180 }, { version: 2, expectedScore: 6 }]) {
    assert.equal(r.titleSymbol(pred), '?');
  }
});
