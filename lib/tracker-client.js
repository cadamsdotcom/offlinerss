'use strict';

// The reading tracker that runs inside each feed item. It is never executed on
// the server: lib/tracking.js inlines its source (via Function#toString) into a
// <script> at the end of every item, so it must stay self-contained ES5-ish
// browser code with no closures over this module.
//
// What it measures, per page view of one item:
// - activeMs: time spent reading, built from start/stop timestamps rather than
//   timer ticks, so throttled or suspended timers (iOS backgrounding) can't
//   distort it. A reading period runs while the page is visible, the reader
//   hasn't left for a clicked link, and there was input in the last IDLE ms
//   (the first GRACE ms after opening count without input).
// - depth: the furthest point of the page seen, as a percentage.
// - disc: whether the discussion (the #ort-disc marker) came into view.
// - articleCollapsed / expands / collapses: user-initiated <details> toggles.
// - clicks / awayMs: outbound link clicks and the time until the reader came
//   back to the page.
//
// Every event carries the running totals plus a per-page-view id (v) and an
// increasing sequence number, so any single beacon can be lost, duplicated or
// reordered without losing data: the server keeps the highest seq per view.
//
// NetNewsWire strips any <script> that assigns to location.href, so never write
// that pattern in here.
function ortTracker() {
  try {
    var s = document.currentScript;
    // Only one tracker per document: a reader that shows several items on one
    // page would otherwise mix their measurements.
    if (!s || window.__ortActive) return;
    window.__ortActive = true;

    var d = s.dataset;
    var IDLE = 30000;
    var GRACE = 20000;
    var USER_ACTION_WINDOW = 1000;
    var now = function () { return Date.now(); };
    var t0 = now();
    var v = t0.toString(36) + Math.random().toString(36).slice(2, 8);
    var seq = 0;
    var st = {
      activeMs: 0, depth: 0, disc: 0, articleCollapsed: 0,
      expands: 0, collapses: 0, clicks: 0, awayMs: 0
    };
    var segStart = null;
    var lastInput = 0;
    var lastUserAction = 0;
    var hiddenAt = null;
    var awayFrom = null;
    var awayKind = null;
    var lastSent = '';
    var marker = document.getElementById('ort-disc');

    var norm = function (u) {
      if (!u) return '';
      try {
        var x = new URL(u, document.baseURI);
        x.hash = '';
        return x.href.replace(/\/+$/, '');
      } catch (e) {
        return String(u);
      }
    };
    var ORIG = norm(d.orig);
    var THREAD = norm(d.thread);

    var visible = function () { return document.visibilityState !== 'hidden'; };
    var idleEnd = function () { return Math.max(lastInput + IDLE, t0 + GRACE); };
    var shouldRead = function (t) { return visible() && awayFrom === null && t < idleEnd(); };

    // Open or close the current reading period to match the page's state. A
    // period that ends through idleness ends at the idle deadline, not when the
    // idleness was noticed.
    var update = function () {
      var t = now();
      if (segStart !== null && !shouldRead(t)) {
        var end = Math.min(t, idleEnd());
        if (end > segStart) st.activeMs += end - segStart;
        segStart = null;
      } else if (segStart === null && shouldRead(t)) {
        segStart = t;
      }
    };

    var totals = function () {
      var o = {};
      for (var k in st) o[k] = st[k];
      if (segStart !== null) o.activeMs += Math.max(0, Math.min(now(), idleEnd()) - segStart);
      o.activeMs = Math.round(o.activeMs);
      return o;
    };

    // Outbox: events not yet confirmed delivered, oldest first. Retried while
    // this page is open (no storage outlives it), so a failed send isn't lost
    // to a flaky connection or a server error, and events queued offline go
    // out when the connection returns. Every event carries the running
    // totals, so a newer event makes queued heartbeats redundant; one-off
    // events (open, click, return, hide, resume, leave) are all kept, in order.
    var outbox = [];
    var OUTBOX_MAX = 50;
    var sending = false;
    var inFlight = null;
    var retryTimer = null;
    var retryDelay = 15000;

    var enqueue = function (body) {
      for (var i = outbox.length - 1; i >= 0; i--) if (outbox[i].ev === 'hb') outbox.splice(i, 1);
      outbox.push(body);
      if (outbox.length > OUTBOX_MAX) outbox.shift();
    };

    // One delivery attempt. Resolves true when the event needn't be sent
    // again: stored, or rejected (a bad key won't improve); false on a
    // network failure or a server error. Posted as text/plain, so the
    // cross-origin request needs no CORS preflight.
    var post = function (body) {
      var opts = { method: 'POST', body: JSON.stringify(body), keepalive: true };
      if (window.AbortController) {
        var ac = new AbortController();
        setTimeout(function () { ac.abort(); }, 10000);
        opts.signal = ac.signal;
      }
      return fetch(d.e, opts).then(
        function (r) { return r.status < 500; },
        function () { return false; }
      );
    };

    var scheduleRetry = function () {
      if (retryTimer) return;
      retryTimer = setTimeout(function () {
        retryTimer = null;
        flush();
      }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 120000);
    };

    // Send queued events one at a time, in order; stop at the first failure
    // and retry later (with backoff, and on regaining the connection).
    var flush = function () {
      if (sending || !outbox.length) return;
      if (!window.fetch) {
        // No fetch: fire and forget.
        while (outbox.length) {
          try { navigator.sendBeacon(d.e, JSON.stringify(outbox.shift())); } catch (e) {}
        }
        return;
      }
      if (navigator.onLine === false) return scheduleRetry();
      sending = true;
      var next = function () {
        if (!outbox.length) {
          sending = false;
          retryDelay = 15000;
          return;
        }
        var body = outbox[0];
        inFlight = body;
        post(body).then(function (done) {
          inFlight = null;
          if (!done) {
            sending = false;
            return scheduleRetry();
          }
          if (outbox[0] === body) outbox.shift();
          next();
        });
      };
      next();
    };

    // The page is going away: hand whatever is left to sendBeacon, which
    // can outlive the page (delivery can't be confirmed, so this is the
    // last attempt). The event already in flight is skipped: its keepalive
    // request completes on its own.
    var flushOnExit = function () {
      while (outbox.length) {
        var body = outbox.shift();
        if (body === inFlight) continue;
        try {
          if (navigator.sendBeacon && navigator.sendBeacon(d.e, JSON.stringify(body))) continue;
        } catch (e) {}
        try { fetch(d.e, { method: 'POST', body: JSON.stringify(body), keepalive: true }); } catch (e) {}
      }
    };

    var send = function (ev, extra) {
      var body = totals();
      // Any event carries the totals, so a heartbeat only needs to go out when
      // they've changed since whichever event was sent last.
      lastSent = JSON.stringify(body);
      body.g = d.g;
      body.k = d.k;
      body.v = v;
      body.seq = seq++;
      body.ev = ev;
      body.at = now();
      if (extra) for (var k in extra) body[k] = extra[k];
      enqueue(body);
      flush();
    };

    var measure = function () {
      var de = document.documentElement;
      var full = Math.max(de.scrollHeight, 1);
      var y = window.scrollY || de.scrollTop || 0;
      var seen = Math.round(100 * Math.min(1, (y + window.innerHeight) / full));
      if (seen > st.depth) st.depth = seen;
      if (marker && !st.disc && marker.getBoundingClientRect().top < window.innerHeight) st.disc = 1;
    };

    var back = function (t) {
      var away = t - awayFrom;
      awayFrom = null;
      st.awayMs += away;
      send('return', { awayMs: away, kind: awayKind });
      update();
    };

    var onInput = function (e) {
      var t = now();
      var type = e && e.type;
      // Coming back from a clicked link. A mouse merely passing over the
      // window (e.g. side by side with the browser) isn't a return; neither is
      // anything in the first moments after the click itself.
      if (awayFrom !== null) {
        if (type === 'mousemove' || t - awayFrom < 250) return;
        back(t);
      }
      if (type === 'pointerdown' || type === 'keydown' || type === 'touchstart') lastUserAction = t;
      lastInput = t;
      update();
      if (type === 'scroll' || type === 'wheel' || type === 'touchstart') measure();
    };

    var heartbeat = function () {
      update();
      measure();
      if (JSON.stringify(totals()) !== lastSent) send('hb');
    };

    ['scroll', 'wheel', 'keydown', 'pointerdown', 'touchstart', 'mousemove'].forEach(function (n) {
      window.addEventListener(n, onInput, { capture: true, passive: true });
    });

    // <details> toggles. `toggle` doesn't bubble, so listen in the capture
    // phase. Browsers also fire it for every <details open> as the page loads,
    // so only count toggles that closely follow a real click, tap or key.
    document.addEventListener('toggle', function (e) {
      var el = e.target;
      if (!el || el.tagName !== 'DETAILS') return;
      if (now() - lastUserAction > USER_ACTION_WINDOW) return;
      if (el.id === 'article') {
        if (!el.open) st.articleCollapsed = 1;
      } else if (el.open) {
        st.expands++;
      } else {
        st.collapses++;
      }
    }, true);

    // Outbound clicks. NetNewsWire cancels the navigation and opens the link in
    // the browser, so this page stays loaded and can tell when the reader
    // comes back.
    document.addEventListener('click', function (e) {
      var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!a) return;
      var raw = a.getAttribute('href') || '';
      if (raw.charAt(0) === '#' || !/^https?:/i.test(a.href)) return;
      var h = norm(a.href);
      var kind;
      if (h === ORIG) kind = 'original';
      else if (h === THREAD) kind = 'thread';
      else if (/(^|\.)archive\.(today|org|ph|is|li|md)\//i.test(h.replace(/^https?:\/\//i, ''))) kind = 'archive';
      else if (/^reply$/i.test((a.textContent || '').replace(/^\s+|\s+$/g, ''))) kind = 'reply';
      else kind = a.closest('#article') ? 'article-link' : 'comment-link';
      var t = now();
      lastUserAction = t;
      lastInput = t;
      st.clicks++;
      awayFrom = t;
      awayKind = kind;
      update();
      send('click', { href: a.href.slice(0, 500), kind: kind });
    }, true);

    document.addEventListener('visibilitychange', function () {
      var t = now();
      if (!visible()) {
        update();
        hiddenAt = t;
        send('hide', { hiddenAt: t });
      } else {
        if (awayFrom !== null) back(t);
        var h = hiddenAt;
        hiddenAt = null;
        update();
        // Carries the hide time too, in case the 'hide' beacon was lost when
        // the app was suspended.
        send('resume', h ? { hiddenAt: h, hiddenMs: t - h } : null);
      }
    });

    window.addEventListener('focus', function () {
      if (awayFrom !== null && now() - awayFrom >= 250) back(now());
    });

    window.addEventListener('pagehide', function () {
      update();
      send('leave');
      flushOnExit();
    });

    // Back online: drop any backed-off wait and retry now.
    window.addEventListener('online', function () {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      retryDelay = 15000;
      flush();
    });

    // Fine-grained early updates (where accept-or-reject happens), then every
    // 15s while anything changes. The 1s tick only opens and closes reading
    // periods; it doesn't count time itself.
    [2000, 5000, 10000].forEach(function (ms) { setTimeout(heartbeat, ms); });
    setTimeout(function () { setInterval(heartbeat, 15000); }, 10000);
    setInterval(update, 1000);

    update();
    measure();
    send('open', { w: window.innerWidth, h: window.innerHeight });
  } catch (e) {
    // Never let tracking break the article.
  }
}

module.exports = { ortTracker };
