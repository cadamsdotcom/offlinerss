'use strict';

// Runs the real app against an in-memory stand-in for the KV REST API. Any
// other outbound request is recorded and refused.

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.API_SECRET = 'secret';
process.env.KV_REST_API_URL = 'http://kv.test';
process.env.KV_REST_API_TOKEN = 'token';
process.env.OPENAI_API_KEY = 'test';
process.env.RATINGS = 'on';
process.env.RATING_API_URL = 'http://decisions.test';

const strings = new Map();
const lists = new Map();
const upstream = [];
const realFetch = globalThis.fetch;

function kv([cmd, key, ...args]) {
  switch (cmd) {
    case 'GET': return strings.get(key) ?? null;
    case 'SET': strings.set(key, args[0]); return 'OK';
    case 'MGET': return [key, ...args].map((k) => strings.get(k) ?? null);
    case 'LPUSH': lists.set(key, [...args.reverse(), ...(lists.get(key) || [])]); return 1;
    case 'LRANGE': return (lists.get(key) || []).slice(Number(args[0]), args[1] === '-1' ? undefined : Number(args[1]) + 1);
    case 'ZRANGEBYSCORE': case 'ZREVRANGEBYSCORE': case 'SMEMBERS': return [];
    case 'SCAN': return ['0', [...strings.keys()].filter(k => k.startsWith(args[1].slice(0, -1)))];
    default: return 0;
  }
}

globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://127.0.0.1')) return realFetch(url, opts);
  if (u === 'http://decisions.test') {
    const request = JSON.parse(opts.body);
    assert.deepEqual(request.input[1].content[0].data.history, [{ title: 'Earlier', starred: true }]);
    return Response.json({ model: 'test', answers: request.questions.map(({ name }) => ({
      name, type: 'score', probabilities: [0, 0, 0, 0, 1].map((probability, value) => ({ value, probability })),
    })) });
  }
  if (!u.startsWith('http://kv.test')) {
    upstream.push(u);
    throw new Error('offline');
  }
  const body = JSON.parse(opts.body);
  return Response.json(u.endsWith('/pipeline') ? body.map((c) => ({ result: kv(c) })) : { result: kv(body) });
};

const app = require('../server');
const { itemIdFor } = require('../lib/syncstore');

let server;
let base;
test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

test('a sync download reuses saved renders instead of fetching the story again', async () => {
  const id = itemIdFor('story:hn-1');
  strings.set('offlinerss:duration:story:hn-1', JSON.stringify({ version: 1, expectedSeconds: 0 }));
  strings.set('offlinerss:interest:v2:_observations', JSON.stringify({
    at: Date.now(), examples: [{ title: 'Earlier', starred: true }], guids: ['other'],
  }));
  strings.set(`offlinerss:sync:rec:${id}`, JSON.stringify({
    guid: 'story:hn-1',
    feed: 'hn',
    visibleAt: Date.now() - 3 * 86400000,
    src: { id: 'hn-1', title: 'Old story', link: 'https://example.com/a', commentsUrl: 'https://news.ycombinator.com/item?id=1' },
  }));
  // Only the long-lived copies are left: the fresh cache has expired.
  strings.set('offlinerss:v1:good:article:hn-1', '<p>saved article</p>');
  strings.set('offlinerss:v1:good:comments:hn-1', '<p>saved comments</p>');

  const login = await (await fetch(`${base}/greader/accounts/ClientLogin?Email=a&Passwd=secret`)).text();
  const headers = { Authorization: `GoogleLogin auth=${login.match(/^Auth=(.+)$/m)[1]}` };
  const res = await fetch(`${base}/greader/reader/api/0/stream/items/contents?i=${id}`, { headers });
  const { items } = await res.json();

  assert.equal(items.length, 1);
  assert.equal(items[0].title, '▲▲ Old story');
  const saved = JSON.parse(strings.get('offlinerss:interest:v2:story:hn-1'));
  assert.equal(saved.expectedScore, 5);
  assert.equal(saved.historySize, 1);
  assert.equal(saved.model, 'test');
  assert.ok(saved.at > 0);
  assert.match(items[0].summary.content, /saved article[\s\S]*saved comments/);
  assert.deepEqual(upstream, []);
});

test('debug page: load more shows more rows until there are none left', async () => {
  lists.set('offlinerss:debug:log', Array.from({ length: 150 }, (_, i) =>
    JSON.stringify({ t: Date.now(), area: 'test', level: 'info', msg: `entry-${i}.`, inst: 'x' })));
  const page = async (path) => (await fetch(base + path)).text();
  const rows = (html) => (html.match(/entry-\d+\./g) || []).length;

  const first = await page('/debug?secret=secret&days=7&refresh=15');
  assert.equal(rows(first), 100);
  const href = first.match(/href="([^"]+#log)">Load more/)[1].replace(/&amp;/g, '&');
  assert.match(href, /days=7&log=200&events=60&stories=150&refresh=15#log$/);

  const second = await page(href);
  assert.equal(rows(second), 150);
  assert.doesNotMatch(second, /Load more/);
});

test('labels and debug keep historical duration separate from the interest rating', async () => {
  const guid = 'story:hn-42';
  const duration = { version: 1, expectedSeconds: 60 };
  const rating = { version: 2, expectedScore: 4.2, probabilities: [0, 0, 0, .8, .2] };
  strings.set('offlinerss:item:' + guid, JSON.stringify({
    guid, title: 'Example', feed: 'hn', firstServedAt: new Date(Date.now() - 60000).toISOString(),
  }));
  strings.set('offlinerss:duration:' + guid, JSON.stringify(duration));
  const exported = async () => (await fetch(base + '/export/labels.jsonl?secret=secret')).json();
  assert.equal((await exported()).prediction, null);
  strings.set('offlinerss:interest:v2:' + guid, JSON.stringify(rating));
  const row = await exported();
  assert.deepEqual(row.prediction, rating);
  assert.deepEqual(row.durationPrediction, duration);
  const debug = await (await fetch(base + '/debug?secret=secret&guid=' + guid)).text();
  assert.match(debug, /▲ 4\.20\/5/);
  assert.match(debug, /probabilities/);
  const preview = await (await fetch(base + '/debug/rating-request.json?secret=secret')).json();
  assert.equal(preview.request.questions[0].levels[4].description, 'Extremely interested');
  assert.deepEqual(upstream, []);
});
