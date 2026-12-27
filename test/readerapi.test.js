'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createReaderApi } = require('../lib/readerapi');

test('the contents log says why stories were left out', async (t) => {
  const logs = [];
  // Ids 1-4 have records, 5-7 don't. Story 1 isn't rendered in time, and only
  // one of the other three fits under the size cap.
  const app = express();
  app.use(createReaderApi({
    secret: 's',
    password: 's',
    feeds: { hn: { key: 'hn', title: 'HN', homepage: 'https://example.com' } },
    baseUrlOf: () => '',
    store: {
      enabled: true,
      records: async (ids) =>
        new Map(ids.filter((id) => Number(id) <= 4).map((id) => [id, { guid: `g${id}`, feed: 'hn', visibleAt: 0, src: {} }])),
    },
    contentsFor: async (recs) =>
      new Map(recs.filter((r) => r.guid !== 'g1').map((r) => [r.guid, { title: 't', contentHtml: 'x'.repeat(60) }])),
    maxContentBytes: 100,
    log: async (area, level, msg) => logs.push([level, msg]),
  }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const login = await (await fetch(`${base}/accounts/ClientLogin?Email=a&Passwd=s`)).text();
  const headers = { Authorization: `GoogleLogin auth=${login.match(/^Auth=(.+)$/m)[1]}` };
  const get = async (ids) =>
    (await fetch(`${base}/reader/api/0/stream/items/contents?${ids.map((i) => `i=${i}`).join('&')}`, { headers })).json();

  assert.equal((await get([1, 2, 3, 4, 5, 6, 7])).items.length, 1);
  await get([2]);
  assert.deepEqual(logs, [
    ['warn', 'contents: sent 1 of 7 asked for (3 no record, 1 timed out, 2 over the size cap)'],
    ['info', 'contents: sent 1 of 1 asked for'],
  ]);
});
