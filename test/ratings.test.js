'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../lib/ratings');
const { buildHistory, buildRequest, interpret, displayTime } = r;
const seconds = row => buildHistory([row], { now }).examples[0]?.seconds ?? null;
const { labelStories } = require('../lib/labels');

const now = Date.UTC(2026, 11, 24);
const row = (ms, guid = 'old') => ({
  guid, title: 'Test', link: 'https://www.example.org/article', articleWords: 123,
  availableAt: now - 60000, starred: true, prediction: { probability: 1 },
  outcome: { opened: ms !== 0, engagedMs: ms },
});
const history = buildHistory([row(0), row(60000), row(120000), row(500000)], { now });
const score = (...p) => ({ type: 'score', probabilities: p.map((probability, value) => ({ value, probability })).reverse() });

test('use measured reads and synced skips immediately, leaving pending stories out', () => {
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
  assert.deepEqual(h.examples.map(x => [x.title, x.seconds]), [['read', 45], ['bulk', 0], ['single', 0]]);
});

test('pending stories do not displace observations at the history limit', () => {
  const pending = { ...row(null), availableAt: now };
  const h = buildHistory([pending, row(1000), { ...row(0), availableAt: now - 1 }], { now, maxRows: 1 });
  assert.deepEqual(h.examples, [{ title: 'Test', site: 'example.org', words: 123, seconds: 0 }]);
});

test('missing, partial and ambiguous durations are never skips', () => {
  for (const bad of [row(null), row(-1), row(NaN), { ...row(1), awayUnknown: true },
    { ...row(1), bounced: 1 }, { ...row(1), noscriptOnly: true }, { ...row(1), outcome: { opened: null } }]) {
    assert.equal(seconds(bad), null);
  }
  assert.equal(seconds(row(400)), 0.4);
});

test('weight historical durations including skip probability, independent of answer order', () => {
  assert.deepEqual(history.means, [0, 7.5, 37.5, 90, 500]);
  assert.equal(interpret(score(.5, 0, 0, .4, .1), history).expectedSeconds, 86);
  assert.equal(interpret(score(1, 0, 0, 0, 0), history).expectedSeconds, 0);
});

test('malformed distributions yield no prediction', () => {
  const duplicate = score(1, 0, 0, 0, 0);
  duplicate.probabilities[0].value = 1;
  for (const bad of [null, {}, duplicate, score(1), score(.4, 0, 0, 0, 0), score(1, -1, 1, 0, 0)]) {
    assert.equal(interpret(bad, history), null);
  }
});

test('holdout is stable per story and close to the requested share', () => {
  const guids = Array.from({ length: 2000 }, (_, i) => `story:hn-${i}`);
  const held = guids.filter((g) => r.inHoldout(g, 10)).length;
  assert.ok(held > 140 && held < 260, `held ${held}`);
  assert.equal(r.inHoldout('story:hn-1', 10), r.inHoldout('story:hn-1', 10));
  assert.equal(r.inHoldout('story:hn-1', 0), false);
});

test('one timed example is usable and predictions contain only pre-read features', () => {
  const one = buildHistory([row(12000)], { now });
  const req = buildRequest({ model: 'test', history: { ...one, at: now }, stories: [row(0), row(1)] });
  assert.equal(req.questions.length, 2);
  assert.equal(req.questions[0].type, 'score');
  assert.equal(req.questions[0].levels.length, 5);
  assert.deepEqual(req.questions[0].instructions[1].data, { title: 'Test', site: 'example.org', words: 123 });
  assert.deepEqual(req.input[1].content[0].data.history, [{ title: 'Test', site: 'example.org', words: 123, seconds: 12 }]);
  assert.equal(req.prompt_cache_key, 'duration-' + now);
});

test('missing estimates show ? and zero is a real estimate', () => {
  assert.equal(displayTime(null), '?');
  assert.equal(displayTime({}), '?');
  assert.equal(displayTime({ expectedSeconds: 0 }), '0s');
  assert.equal(displayTime({ expectedSeconds: 34.7 }), '35s');
  assert.equal(displayTime({ expectedSeconds: 59.9 }), '1m00s');
  assert.equal(displayTime({ expectedSeconds: 123 }), '2m03s');
});

test('feed symbols use fixed thresholds before rounding, including real zero', () => {
  for (const [expectedSeconds, symbol] of [
    [0, '▼▼'], [4.99, '▼▼'], [5, '▼'], [14.99, '▼'], [15, '–'],
    [59.99, '–'], [60, '▲'], [179.99, '▲'], [180, '▲▲'],
  ]) assert.equal(r.titleSymbol({ expectedSeconds }), symbol);
  assert.equal(r.titleSymbol({ expectedSeconds: 180 }, true), '?');
  assert.equal(r.titleSymbol(null), '?');
  assert.equal(r.titleSymbol({}), '?');
});
