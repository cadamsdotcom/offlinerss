'use strict';

// Renders the /debug page (see server.js) from data gathered there. Plain
// server-rendered HTML; every value is escaped.

const esc = (v) =>
  String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const time = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '');
const secs = (ms) => (ms == null ? '' : ms < 60000 ? `${Math.round(ms / 1000)}s` : `${(ms / 60000).toFixed(1)}m`);
const ago = (ms, now) => {
  if (!ms) return '';
  const d = Math.max(0, now - ms) / 1000;
  if (d < 90) return `${Math.round(d)}s ago`;
  if (d < 5400) return `${Math.round(d / 60)}m ago`;
  if (d < 129600) return `${Math.round(d / 3600)}h ago`;
  return `${Math.round(d / 86400)}d ago`;
};

const STYLE = `
  :root { color-scheme: light dark; --muted: #888; --line: rgba(128,128,128,.25); --err: #c62828; --warn: #b26a00; --ok: #2e7d32; }
  body { font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 16px; max-width: 1200px; }
  h1 { font-size: 20px; } h2 { font-size: 16px; margin-top: 28px; border-bottom: 1px solid var(--line); padding-bottom: 4px; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 4px 6px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { font-weight: 600; }
  .notice { padding: 8px 10px; border: 1px solid var(--line); border-radius: 4px; margin: 12px 0; }
  form.danger { border: 1px solid var(--err); border-radius: 4px; padding: 10px; margin-top: 8px; }
  form.danger input[type=text] { font: inherit; padding: 3px 6px; }
  .muted { color: var(--muted); } .error { color: var(--err); } .warn { color: var(--warn); } .ok { color: var(--ok); }
  .scroll { overflow-x: auto; }
  code, pre { font: 12px/1.4 ui-monospace, Menlo, monospace; }
  pre { white-space: pre-wrap; word-break: break-word; background: rgba(128,128,128,.08); padding: 8px; border-radius: 4px; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0; }
  dt { font-weight: 600; }
  nav a { margin-right: 12px; }
`;

function statusList(items) {
  return `<dl>${items
    .map(([k, v, cls]) => `<dt>${esc(k)}</dt><dd class="${cls || ''}" style="margin:0">${esc(v)}</dd>`)
    .join('')}</dl>`;
}

function renderLog(entries, now) {
  if (!entries.length) return '<p class="muted">Nothing logged yet.</p>';
  return `<div class="scroll"><table><tr><th>When</th><th>Area</th><th>Message</th><th>Instance</th></tr>${entries
    .map(
      (e) =>
        `<tr class="${e.level === 'error' ? 'error' : e.level === 'warn' ? 'warn' : ''}"><td title="${esc(time(e.t))}">${esc(ago(e.t, now))}</td>` +
        `<td>${esc(e.area)}</td><td>${esc(e.msg)}</td><td class="muted">${esc(e.inst)}</td></tr>`
    )
    .join('')}</table></div>`;
}

function eventSummary(e) {
  const bits = [];
  if (e.src === 'sync') {
    bits.push(`${e.ev} (sync, request of ${e.batch})`);
  } else {
    bits.push(e.ev + (e.noscript ? ' (no JS)' : ''));
    if (e.activeMs != null) bits.push(`active ${secs(e.activeMs)}`);
    if (e.depth) bits.push(`depth ${e.depth}%`);
    if (e.disc) bits.push('reached discussion');
    if (e.kind) bits.push(`kind ${e.kind}`);
    if (e.awayMs) bits.push(`away ${secs(e.awayMs)}`);
    if (e.hiddenMs) bits.push(`hidden ${secs(e.hiddenMs)}`);
    if (e.expands) bits.push(`expands ${e.expands}`);
  }
  return bits.join(' · ');
}

function renderEvents(events, now, link) {
  if (!events.length) return '<p class="muted">No events in this window.</p>';
  return `<div class="scroll"><table><tr><th>When</th>${link ? '<th>Story</th>' : ''}<th>Event</th><th>Device</th><th>View · seq</th></tr>${events
    .map(
      (e) =>
        `<tr><td title="${esc(time(e.rx))}">${esc(ago(e.rx, now))}</td>` +
        (link ? `<td><a href="${link(e.g)}">${esc(e.title || e.g)}</a></td>` : '') +
        `<td>${esc(eventSummary(e))}</td><td class="muted">${esc(e.dev)}</td><td class="muted">${esc(e.v || '')}${e.seq != null ? ` · ${esc(e.seq)}` : ''}</td></tr>`
    )
    .join('')}</table></div>`;
}

function predictionCell(p, shown) {
  if (!p) return `<span class="muted">${esc(shown ? shown.symbol : '')} not rated</span>`;
  const prob = p.probability != null ? `${Math.round(p.probability * 100)}%` : '';
  const how = shown.percentile != null ? `rank p${Math.round(shown.percentile * 100)}` : shown.basis;
  return `${esc(shown.symbol)} ${esc(prob)} <span class="muted">${esc(how)}${shown.held && shown.basis !== 'held out' ? ' · held out' : ''}</span>`;
}

function renderStories(rows, now, link) {
  if (!rows.length) return '<p class="muted">No stories in this window.</p>';
  return `<div class="scroll"><table><tr><th>Available</th><th>Story</th><th>Rating</th><th>Interest</th><th>Engaged</th><th>Outcome</th></tr>${rows
    .map((r) => {
      const o = r.outcome || {};
      const outcome = `opened ${o.opened === null ? '—' : o.opened ? 'yes' : 'no'}${o.strongSignal ? ' · strong' : ''}`;
      const cls = r.interest === 'positive' ? 'ok' : r.interest === 'negative' ? 'error' : r.interest === 'weak_negative' ? 'warn' : '';
      return (
        `<tr><td title="${esc(time(r.availableAt))}">${esc(ago(r.availableAt, now))}</td>` +
        `<td><a href="${link(r.guid)}">${esc(r.title)}</a> <span class="muted">${esc(r.feed)}</span></td>` +
        `<td>${predictionCell(r.prediction, r.presented)}</td>` +
        `<td class="${cls}">${esc(r.interest)}${r.reasons.length ? ` <span class="muted">(${esc(r.reasons.join(', '))})</span>` : ''}</td>` +
        `<td>${esc(secs(r.views ? r.engagedMs : null))}</td><td>${esc(outcome)}</td></tr>`
      );
    })
    .join('')}</table></div>`;
}

function renderStoryDetail(d, now) {
  if (!d) return '';
  const { guid, row, events, syncRec, syncState, prediction } = d;
  return `
    <h2>Story: ${esc(row ? row.title : guid)}</h2>
    ${statusList([
      ['guid', guid],
      ['Sync', syncRec ? `indexed, visible ${time(syncRec.visibleAt)} · read ${syncState.read ? 'yes' : 'no'} · starred ${syncState.starred ? 'yes' : 'no'}` : 'not in the sync index'],
      ['Label', row ? `${row.interest} (${row.reasons.join(', ') || 'no reasons'}) · bucket ${row.bucketLabel ?? '—'}` : 'outside the window (try a larger days=)'],
    ])}
    <h3>Prediction</h3><pre>${esc(JSON.stringify(prediction, null, 2) || 'none')}</pre>
    <h3>Events (${events.length})</h3>${renderEvents(events, now, null)}
    <h3>Label row</h3><pre>${esc(JSON.stringify(row, null, 2) || 'none')}</pre>`;
}

function renderDebugPage(d) {
  const q = (extra) => `?secret=${encodeURIComponent(d.secret)}${extra || ''}`;
  const link = (guid) => `/debug${q(`&days=${d.days}&guid=${encodeURIComponent(guid)}#story`)}`;
  const h = d.history;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  ${d.refresh ? `<meta http-equiv="refresh" content="${d.refresh}">` : ''}
  <title>offlinerss debug</title><style>${STYLE}</style></head><body>
  <h1>offlinerss debug</h1>
  <nav>
    <a href="/${q()}">Home</a>
    <a href="/debug${q(`&days=${d.days}${d.refresh ? '' : '&refresh=15'}`)}">${d.refresh ? 'Stop auto-refresh' : 'Auto-refresh (15s)'}</a>
    <a href="/debug/rating-request.json${q()}">Rating request preview</a>
    <a href="/debug${q(`&days=${d.days}&format=json`)}">This page as JSON</a>
    <a href="/export/labels.jsonl${q()}">Labels export</a>
  </nav>
  ${d.notice ? `<p class="notice">${esc(d.notice)}</p>` : ''}
  <p class="muted">Generated ${esc(time(d.now))} UTC by instance ${esc(d.instance)}. Window: stories from the last ${esc(d.days)} day(s) (<a href="/debug${q('&days=1')}">1</a> · <a href="/debug${q('&days=3')}">3</a> · <a href="/debug${q('&days=7')}">7</a> · <a href="/debug${q('&days=30')}">30</a>).</p>

  <h2>Status</h2>
  ${statusList([
    ['KV', d.kv, /reachable/.test(d.kv) ? 'ok' : 'error'],
    ['Reading signals', d.tracking ? 'on' : 'off'],
    ['Sync server', d.sync.enabled ? `on — ${d.sync.indexed} indexed, ${d.sync.read} read, ${d.sync.starred} starred` : 'off'],
    ['Ratings', d.ratings.enabled ? `on (${d.ratings.model})` : d.ratings.reason, d.ratings.enabled ? 'ok' : 'warn'],
    ['Rating history', h ? `${h.ready ? 'ready' : 'not ready'}: ${h.size} usable stories (${h.opened} opened, ${h.notOpened} not), needs ${d.ratings.minLabels} with 5+ of each · built ${ago(h.at, d.now)}` : 'unavailable', h && h.ready ? 'ok' : 'warn'],
    ['Recent ratings ranked against', `${d.recentRatings} stored probabilities`],
    ['Reading speed', `${d.wpm} wpm (${d.wpmSamples} sample${d.wpmSamples === 1 ? '' : 's'}; 230 until 5)`],
  ])}

  ${d.detail ? `<div id="story">${renderStoryDetail(d.detail, d.now)}</div>` : ''}

  <h2>Activity log</h2>
  <p class="muted">Sync refreshes and status changes, rating calls (with cached input tokens), and errors, from every instance. Newest first.</p>
  ${renderLog(d.log, d.now)}

  <h2>Latest events</h2>
  <p class="muted">The most recent ${esc(d.events.length)} events from reading (page) and NetNewsWire (sync). Read a story and refresh to see yours arrive.</p>
  ${renderEvents(d.events, d.now, link)}

  <h2>Stories</h2>
  <p class="muted">Rating: symbol, probability it's worth your time, and its rank among recent ratings. Interest and outcome are what the labels make of what you did.</p>
  ${renderStories(d.stories, d.now, link)}

  <h2>Maintenance</h2>
  <form class="danger" method="post" action="/debug/reset-ratings${q()}">
    <strong>Reset ratings.</strong> Deletes every stored rating, the list they're ranked against, and the cached
    rating history. Stories still being served are re-rated on the next build (and older ones when NetNewsWire
    fetches them); titles NetNewsWire has already downloaded don't change. Events, labels, sync state and the
    render cache are not touched.
    <p><label>Type <code>reset ratings</code> to confirm: <input type="text" name="confirm" autocomplete="off"></label>
    <button type="submit">Reset ratings</button></p>
  </form>
  </body></html>`;
}

module.exports = { renderDebugPage };
