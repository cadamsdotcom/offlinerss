'use strict';

// Interest ratings: asks OpenAI's Decisions API, for each new story, how likely
// the reader is to find it worth their time, given their labelled history, and
// turns that into a symbol (▲▲ ▲ – ▼ ▼▼) by ranking it against recent
// predictions. See README "Interest ratings".
//
// "Worth their time" matches the labels: opened and engaged for at least 45
// seconds, or starred, clicked through, or opened comment threads.

const crypto = require('crypto');
const { BUCKETS } = require('./labels');

// Rank against recent predictions -> symbol.
const SYMBOLS = [
  { min: 0.9, symbol: '▲▲' }, // top 10%
  { min: 0.7, symbol: '▲' }, // next 20%
  { min: 0.3, symbol: '–' }, // middle 40%
  { min: 0.1, symbol: '▼' }, // next 20%
  { min: -Infinity, symbol: '▼▼' }, // bottom 10%
];

// Shown in place of a rating when there isn't one to show.
const NO_RATING = '?';

const QUESTION =
  'Will this reader find this new story worth their time? Count it as yes if they would open it and engage ' +
  'for at least 45 seconds (reading the article or its comments, or time on the original site after clicking ' +
  'through), or star it, click through to it, or open its comment threads.';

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
// something about interest.
function buildHistory(rows, { maxRows = 200, minLabels = 30, minEach = 5 } = {}) {
  const usable = rows
    .filter((r) => r.outcome && r.outcome.opened !== null)
    .sort((a, b) => b.availableAt - a.availableAt)
    .slice(0, maxRows);
  const opened = usable.filter((r) => r.outcome.opened).length;
  const notOpened = usable.length - opened;
  return {
    ready: usable.length >= minLabels && opened >= minEach && notOpened >= minEach,
    size: usable.length,
    opened,
    notOpened,
    examples: usable.map(historyExample),
  };
}

const DEVELOPER_TEXT =
  'You predict which new stories from Hacker News and Lobsters one particular reader will find worth their ' +
  "time, in a feed reader. The user message holds that reader's recent stories, newest first: what each story " +
  'was (title, site, length in words, points and comment count when known) and what the reader did with it. ' +
  "Judge each new story by this reader's demonstrated tastes, not general popularity. \"Engaged\" time includes " +
  'reading the article and its comment thread, and time spent on the original site after clicking through.';

// The Decisions API request for a batch of new stories (one predicate each).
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
      type: 'predicate',
      name: `s${i}`,
      instructions: [
        { type: 'input_text', text: QUESTION },
        { type: 'input_json', data: storyFeatures(s) },
      ],
    })),
  };
}

// A predicate answer -> the probability the story is worth the reader's time.
function interpret(answer) {
  if (!answer || answer.type !== 'predicate' || !Number.isFinite(answer.probability)) return null;
  return Number(Math.min(1, Math.max(0, answer.probability)).toFixed(4));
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

const symbolFor = (pct) => SYMBOLS.find((s) => pct >= s.min).symbol;

// Until there are enough recent ratings to rank against, the symbol comes from
// fixed cut-offs on the probability instead, so a story is never left without
// one just because it was among the first rated.
const MIN_TO_RANK = 10;
const FIXED_CUTOFFS = [
  { min: 0.8, symbol: '▲▲' },
  { min: 0.6, symbol: '▲' },
  { min: 0.35, symbol: '–' },
  { min: 0.15, symbol: '▼' },
  { min: -Infinity, symbol: '▼▼' },
];
const symbolForProbability = (p) => FIXED_CUTOFFS.find((c) => p >= c.min).symbol;

// The symbol to show for a stored rating, worked out from its numbers rather
// than its stored symbol, so ratings stored under an earlier symbol set (or
// before the fixed cut-offs existed) display consistently. Null if it has
// neither a rank nor a probability.
function displaySymbol(pred) {
  if (!pred) return null;
  // Ranked against enough recent ratings: use the rank. (Ratings stored as
  // not shown, before the fixed cut-offs, were ranked against too few.)
  if (pred.percentile != null && (pred.rankedBy === 'recent' || (!pred.rankedBy && pred.shown))) {
    return symbolFor(pred.percentile);
  }
  if (pred.probability != null) return symbolForProbability(pred.probability);
  return null;
}

// The symbol for a probability, ranked against `recent` when there are enough
// of them, else from the fixed cut-offs.
function chooseSymbol(probability, recent) {
  if (recent.length >= MIN_TO_RANK) {
    const pct = percentile(probability, recent);
    return { symbol: symbolFor(pct), percentile: Number(pct.toFixed(3)), rankedBy: 'recent' };
  }
  return { symbol: symbolForProbability(probability), percentile: null, rankedBy: 'fixed' };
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
  SYMBOLS,
  NO_RATING,
  QUESTION,
  sourceStats,
  storyFeatures,
  historyExample,
  buildHistory,
  buildRequest,
  interpret,
  percentile,
  symbolFor,
  symbolForProbability,
  chooseSymbol,
  displaySymbol,
  MIN_TO_RANK,
  inHoldout,
  callDecisions,
};
