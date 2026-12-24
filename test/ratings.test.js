'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('../lib/ratings');
const { buildHistory, buildRequest, interpret, displayTime } = r;
const seconds = row => buildHistory([row], { now }).examples[0]?.seconds ?? null;
const { DEFAULTS } = require('../lib/labels');

const now = Date.UTC(2026, 11, 24);
const row = (ms, guid = 'old') => ({
  guid, title: 'Test', link: 'https://www.example.org/article', articleWords: 123,
  availableAt: now - DEFAULTS.negativeAfterMs, starred: true, prediction: { probability: 1 },
  outcome: { opened: ms !== 0, engagedMs: ms },
});
const history = buildHistory([row(0), row(60000), row(120000), row(500000)], { now });
const score = (...p) => ({ type: 'score', probabilities: p.map((probability, value) => ({ value, probability })).reverse() });

test('both reads and skips must mature before truncating history', () => {
  const fresh = [row(0), row(45000)].map(r => ({ ...r, availableAt: r.availableAt + 1 }));
  const h = buildHistory([...fresh, row(0), row(1000)], { now, maxRows: 1 });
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
