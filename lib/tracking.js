'use strict';

// Reading-signal collection: the snippet added to each feed item, and the
// validation of the events it sends back. See README "Reading signals".
//
// Each item carries its own key (an HMAC of its guid under API_SECRET), so the
// shared secret never appears in item HTML. A leaked key only lets someone add
// events for that one story.

const crypto = require('crypto');
const { ortTracker } = require('./tracker-client');

// Inlined once at startup. Comment-only lines and indentation are dropped to
// keep the per-item cost down (the tracker has no multi-line strings, so this
// is safe), and the result is wrapped as an immediately-invoked function.
const CLIENT_JS =
  '(' +
  ortTracker
    .toString()
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('//'))
    .join('\n') +
  ')();';

const EVENT_TYPES = new Set(['open', 'hb', 'hide', 'resume', 'leave', 'click', 'return']);
const NUMERIC_FIELDS = [
  'seq', 'at', 'activeMs', 'depth', 'disc', 'articleCollapsed', 'expands',
  'collapses', 'clicks', 'awayMs', 'hiddenAt', 'hiddenMs', 'w', 'h',
];
const LINK_KINDS = new Set(['original', 'thread', 'archive', 'reply', 'article-link', 'comment-link']);

// 1x1 transparent GIF for the <noscript> fallback.
const PIXEL_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function escapeAttr(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function createTracking({ secret, enabled = true }) {
  const itemKey = (guid) =>
    crypto.createHmac('sha256', secret).update(String(guid)).digest('hex').slice(0, 16);

  function verify(guid, key) {
    if (typeof guid !== 'string' || typeof key !== 'string' || key.length !== 16) return false;
    return crypto.timingSafeEqual(Buffer.from(key), Buffer.from(itemKey(guid)));
  }

  // Markup appended to an item's content: the tracker script, plus an image
  // that records the open when the reader has JavaScript turned off.
  function snippet({ guid, baseUrl, orig, thread }) {
    if (!enabled) return '';
    const k = itemKey(guid);
    const pixel =
      `${baseUrl}/events.gif?g=${encodeURIComponent(guid)}&k=${k}&ev=open`;
    return (
      `<script data-e="${escapeAttr(`${baseUrl}/events`)}" data-g="${escapeAttr(guid)}" ` +
      `data-k="${k}" data-orig="${escapeAttr(orig)}" data-thread="${escapeAttr(thread)}">` +
      CLIENT_JS +
      `</script>` +
      `<noscript><img src="${escapeAttr(pixel)}" width="1" height="1" alt=""></noscript>`
    );
  }

  // Coarse device class plus a short hash of the full User-Agent, so the
  // labelling job can tell two devices apart without storing the UA itself.
  function deviceOf(ua) {
    const s = String(ua || '');
    const cls = /iPhone|iPad|iPod/.test(s) ? 'ios' : /Macintosh/.test(s) ? 'mac' : 'other';
    const hash = crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);
    return `${cls}:${hash}`;
  }

  // Validate and normalise an incoming event. Returns null when it should be
  // rejected (bad key, unknown type, malformed). Only known fields are kept.
  function cleanEvent(raw, ua) {
    if (!raw || typeof raw !== 'object') return null;
    const guid = typeof raw.g === 'string' ? raw.g.slice(0, 200) : null;
    if (!guid || !EVENT_TYPES.has(raw.ev) || !verify(guid, raw.k)) return null;
    const ev = { g: guid, ev: raw.ev, rx: Date.now(), dev: deviceOf(ua) };
    if (typeof raw.v === 'string') ev.v = raw.v.slice(0, 40);
    for (const f of NUMERIC_FIELDS) {
      const n = Number(raw[f]);
      if (raw[f] != null && Number.isFinite(n)) ev[f] = Math.round(n);
    }
    if (LINK_KINDS.has(raw.kind)) ev.kind = raw.kind;
    if (typeof raw.href === 'string' && /^https?:\/\//i.test(raw.href)) ev.href = raw.href.slice(0, 500);
    return ev;
  }

  return { enabled, itemKey, verify, snippet, cleanEvent, deviceOf };
}

module.exports = { createTracking, PIXEL_GIF, CLIENT_JS };
