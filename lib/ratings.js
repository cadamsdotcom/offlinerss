'use strict';

// Interest ratings: asks OpenAI's Decisions API how much attention each new
// story is likely to get, given the reader's labelled history, and turns the
// answer into a symbol (⏫ 🔼 ➖ 🔽 ⏬, by rank against recent predictions) plus
// an expected read time. See README "Interest ratings".
//
// The Decisions API only returns probabilities, so read time is asked as a
// score over the same six engagement buckets the labels use, and converted to
// time with the reader's own typical time in each bucket.

const crypto = require('crypto');
const { BUCKETS } = require('./labels');

const MIN = 60 * 1000;

const LEVELS = [
  { label: 'skipped', description: 'Not opened within a week, or opened for under 10 seconds' },
  { label: 'glanced', description: 'Opened and engaged for 10 to 30 seconds' },
  { label: 'skimmed', description: 'Engaged for 30 seconds to 2 minutes' },
  { label: 'read some', description: 'Engaged for 2 to 5 minutes' },
  { label: 'read fully', description: 'Engaged for 5 to 15 minutes' },
  { label: 'deep', description: 'Engaged for over 15 minutes: long read, comment threads, or the original article' },
];

// Typical engaged time per bucket when the history doesn't have enough of its
// own (roughly each range's middle).
const DEFAULT_TYPICAL_MS = [0, 20 * 1000, 75 * 1000, 3.5 * MIN, 10 * MIN, 25 * MIN];

// Rank against recent predictions -> symbol.
const SYMBOLS = [
  { min: 0.9, symbol: '⏫', text: 'top 10% for you' },
  { min: 0.7, symbol: '🔼', text: 'above your usual' },
  { min: 0.3, symbol: '➖', text: 'about your usual' },
  { min: 0.1, symbol: '🔽', text: 'below your usual' },
  { min: -Infinity, symbol: '⏬', text: 'bottom 10% for you' },
];

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

// Points and comment count from the source feed's description (hnrss.org
// includes them; Lobsters' feed doesn't). Captured when first served, so they
// reflect what was known then.
function sourceStats(description) {
  const d = String(description || '');
  const num = (re) => {
    const m = d.match(re);
    return m ? parseInt(m[1], 10) : null;
  };
  return { points: num(/Points:\s*(\d+)/i), comments: num(/#\s*Comments:\s*(\d+)/i) };
}

// What's known about a story before it's read: the model's inputs.
function storyFeatures(story) {
  const { points, comments } = sourceStats(story.description);
  const f = {
    title: story.title,
    feed: story.feed,
    site: story.selfPost ? 'discussion post' : hostOf(story.link),
    words: story.articleWords ?? null,
  };
  if (points != null) f.points = points;
  if (comments != null) f.comments = comments;
  return f;
}

// One labelled story as a history example: features plus what happened.
function historyExample(row) {
  const o = row.outcome;
  let result;
  if (o.opened === false) result = row.reasons.includes('dismissed') ? 'dismissed without opening' : 'not opened';
  else if (o.engagedMs == null) result = row.reasons.includes('bounced') ? 'opened, bounced off the site' : 'opened (time unknown)';
  else result = `opened, engaged ${Math.round(o.engagedMs / 1000)}s (${BUCKETS[row.bucket].label})`;
  const notes = [];
  if (row.starred) notes.push('starred');
  if (row.markedUnread) notes.push('kept for later');
  if (row.expands > 0) notes.push('opened comment threads');
  for (const [kind, n] of Object.entries(row.clicks || {})) if (n) notes.push(`clicked ${kind}`);
  if (row.articleCollapsed) notes.push('collapsed the article');
  if (row.disc) notes.push('reached the discussion');
  return { ...storyFeatures(row), result, ...(notes.length ? { notes: notes.join(', ') } : {}) };
}

// The reader's labelled history, newest first: stories whose outcome says
// something about interest. Also the reader's typical engaged time per bucket.
function buildHistory(rows, { maxRows = 200, minLabels = 30, minEach = 5 } = {}) {
  const usable = rows
    .filter((r) => r.outcome && r.outcome.opened !== null)
    .sort((a, b) => b.availableAt - a.availableAt)
    .slice(0, maxRows);
  const opened = usable.filter((r) => r.outcome.opened).length;
  const notOpened = usable.length - opened;
  const ready = usable.length >= minLabels && opened >= minEach && notOpened >= minEach;

  const typicalMs = DEFAULT_TYPICAL_MS.map((dflt, i) => {
    const xs = rows.filter((r) => r.bucket === i && r.outcome && r.outcome.engagedMs != null).map((r) => r.outcome.engagedMs);
    return xs.length >= 3 ? median(xs) : dflt;
  });
  return {
    ready,
    size: usable.length,
    opened,
    notOpened,
    typicalMs,
    examples: usable.map(historyExample),
  };
}

const DEVELOPER_TEXT =
  'You predict how much attention one particular reader will give new stories from Hacker News and Lobsters, ' +
  "in a feed reader. The user message holds that reader's recent stories, newest first: what each story was " +
  '(title, site, length in words, points and comment count when known) and what the reader did with it. ' +
  'Judge each new story by this reader\'s demonstrated tastes, not general popularity. "Engaged" time includes ' +
  'reading the article and its comment thread, and time spent on the original site after clicking through.';

// The Decisions API request for a batch of new stories (one score question each).
// Everything before the questions (instructions, then history) is identical
// for every request until the history is rebuilt, so it's served from OpenAI's
// prompt cache after the first call; `cacheKey` keeps those calls together.
function buildRequest({ model, history, stories, cacheKey }) {
  return {
    model,
    ...(cacheKey ? { prompt_cache_key: String(cacheKey).slice(0, 64) } : {}),
    input: [
      { role: 'developer', content: DEVELOPER_TEXT },
      { role: 'user', content: [{ type: 'input_json', data: { reader_history: history.examples } }] },
    ],
    questions: stories.map((s, i) => ({
      type: 'score',
      name: `s${i}`,
      instructions: [
        { type: 'input_text', text: 'How much attention will this reader give this new story?' },
        { type: 'input_json', data: storyFeatures(s) },
      ],
      levels: LEVELS,
    })),
  };
}

// A score answer -> expected engaged time (unconditional, for ranking), the
// expected time if opened (for display), and the chance it's opened at all.
function interpret(answer, typicalMs) {
  if (!answer || answer.type !== 'score' || !Array.isArray(answer.probabilities)) return null;
  const p = new Array(LEVELS.length).fill(0);
  for (const x of answer.probabilities) if (x.value >= 0 && x.value < p.length) p[x.value] = x.probability;
  const total = p.reduce((a, b) => a + b, 0) || 1;
  const probs = p.map((x) => x / total);
  const expectedMs = probs.reduce((sum, pi, i) => sum + pi * typicalMs[i], 0);
  const pEngaged = 1 - probs[0];
  const ifOpenedMs = pEngaged > 0 ? probs.slice(1).reduce((sum, pi, i) => sum + pi * typicalMs[i + 1], 0) / pEngaged : 0;
  return {
    probs: probs.map((x) => Number(x.toFixed(4))),
    score: answer.score,
    confidence: answer.confidence,
    pEngaged: Number(pEngaged.toFixed(4)),
    expectedMs: Math.round(expectedMs),
    ifOpenedMs: Math.round(ifOpenedMs),
  };
}

// Where `value` ranks among `others` (0 = lowest, 1 = highest; ties count half).
function percentile(value, others) {
  if (!others.length) return 0.5;
  let below = 0;
  let equal = 0;
  for (const o of others) {
    if (o < value) below++;
    else if (o === value) equal++;
  }
  return (below + equal / 2) / others.length;
}

const symbolFor = (pct) => SYMBOLS.find((s) => pct >= s.min);

function formatDuration(ms) {
  const m = ms / MIN;
  if (m < 1) return '<1m';
  if (m < 60) return `${Math.round(m)}m`;
  return `${(m / 60).toFixed(1).replace(/\.0$/, '')}h`;
}

// A fixed share of stories is predicted but not shown, so the effect of the
// symbols on what gets read can be measured. Stable per story.
function inHoldout(guid, percent) {
  if (!percent) return false;
  const n = parseInt(crypto.createHash('sha256').update(`holdout:${guid}`).digest('hex').slice(0, 8), 16);
  return n % 100 < percent;
}

async function callDecisions({ url, apiKey, request, timeoutMs }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Decisions API ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

module.exports = {
  LEVELS,
  DEFAULT_TYPICAL_MS,
  SYMBOLS,
  sourceStats,
  storyFeatures,
  historyExample,
  buildHistory,
  buildRequest,
  interpret,
  percentile,
  symbolFor,
  formatDuration,
  inHoldout,
  callDecisions,
};
