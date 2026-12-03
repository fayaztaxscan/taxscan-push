/* Taxscan Web Push — client SDK
 *
 * Usage:
 *   <script>window.TAXSCAN_PUSH_CONFIG = { apiBase: 'https://push.taxscan.in' };</script>
 *   <script src="https://push.taxscan.in/taxscan-push.js" defer></script>
 *
 * If apiBase is not set, the SDK uses the script's current origin.
 * autoPrompt: false = never show the soft card on its own on this page (the site's button can still open it via
 * TaxscanPush.openAlerts(); a granted browser is still kept subscribed). Set it on every page load where it applies.
 */
(function () {
  'use strict';

  if (
    !('serviceWorker' in navigator) ||
    !('PushManager' in window) ||
    !('Notification' in window) ||
    typeof Notification.requestPermission !== 'function'
  ) {
    // Nothing to run here, but the site's "Get alerts" button may still call TaxscanPush.openAlerts(): answer instead of throwing.
    window.TaxscanPush = window.TaxscanPush || {
      openAlerts: function () {
        // The browsers that land here are the old ones: do not assume Promise exists.
        if (typeof Promise === 'function') return Promise.resolve('unsupported');
        return {
          then: function (ok) {
            return ok ? ok('unsupported') : undefined;
          },
        };
      },
    };
    return;
  }

  var defaults = {
    apiBase: window.location.origin,
    swPath: '/sw.js',
    portal: 'taxscan',
    dismissDays: 7,
    scrollThreshold: 0.5,
    dwellMs: 30000,
    secondPageDelayMs: 2000,
    // Prompt v2 only: on a reader's FIRST page (most arrive from Google/Discover
    // on one article and leave), ask only after real engagement.
    landingScrollThreshold: 0.6,
    landingDwellMs: 45000,
    // When true, after registering our own SW we unregister any OTHER
    // service worker the page has (e.g. iZooto's). Leave false during the
    // parallel-run cutover phase so both push systems coexist; flip to true
    // when this system becomes the only sender. See README "Cutover from iZooto".
    cutoverMode: false,
    // false = this page never arms the automatic soft card (paying subscribers, owner 29 Sep). Only the exact value
    // false counts; anything else keeps the automatic card. openAlerts() and the granted-browser upkeep are unaffected.
    autoPrompt: true,
  };
  var cfg = Object.assign({}, defaults, window.TAXSCAN_PUSH_CONFIG || {});
  if (!cfg.apiBase) cfg.apiBase = window.location.origin;

  // Display label -> slug used by the RSS pipeline and /api/send topic targets.
  // `defaultChecked: true` items are ticked when the prompt first renders;
  // "All news" is the default opt-in so new subscribers receive every campaign
  // until they refine. Topic-specific items override "All news" subscribers'
  // reach automatically since the backend folds 'all' into every topic dispatch.
  var TOPIC_OPTIONS = [
    { label: 'All news', slug: 'all', defaultChecked: true },
    { label: 'GST', slug: 'gst' },
    { label: 'Income Tax', slug: 'income-tax' },
    { label: 'Customs', slug: 'customs' },
    { label: 'Corporate', slug: 'corporate' },
  ];

  var registration = null;
  var vapidKey = null;
  var promptShown = false;
  // 'v1' = original prompt (topic chips, never on a first page); 'v2' = yes/no,
  // may appear on a first page after engagement. Chosen server-side
  // (SOFT_PROMPT_V2 → /api/config) so it can be switched without touching the site.
  var promptVariant = 'v1';
  var promptLanding = false;
  // SOFT_PROMPT_REAL_SCROLL (via /api/config.promptRealScroll). Off = the original
  // scroll/dwell rules untouched. On = the scroll trigger needs real user input,
  // a real distance on a real-length page, and a visible tab.
  var promptRealScroll = false;
  // SOFT_PROMPT_SECOND_CHANCE (via /api/config.promptSecondChance). Off = every dismissal waits cfg.dismissDays, as before.
  var promptSecondChance = false;
  // Per card, set when the card is shown and carried by every event of that card (see trackPrompt).
  var cardAsked = '1'; // how many times this browser has been shown the card: '1' | '2' | '3+'
  var cardChance = null; // 'second' on the card shown after an ignored browser prompt (flag on), else null
  var cardOpen = false; // our card is on screen right now
  var permissionPending = false; // the browser's own prompt is open (we are waiting for its answer)
  // Resolves true once the service worker is registered and /api/config is read (the card can then subscribe), false if init gave up.
  var readyResolve;
  var ready = new Promise(function (resolve) {
    readyResolve = resolve;
  });

  /* ---------------- helpers ---------------- */

  function post(path, body) {
    return fetch(cfg.apiBase + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).catch(function () {});
  }

  function track(type, extra) {
    return post('/api/track', Object.assign({ type: type }, extra || {}));
  }

  function deviceClass() {
    try {
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return 'mobile';
    } catch (_) {}
    return (window.innerWidth || 1024) <= 720 ? 'mobile' : 'desktop';
  }

  // Every soft-prompt funnel event carries the same small context, so the
  // losing step can be split by phone/desktop, first page or not, and variant.
  function trackPrompt(type, extra) {
    var meta = Object.assign(
      { device: deviceClass(), landing: promptLanding, variant: promptVariant, asked: cardAsked },
      cardChance ? { chance: cardChance } : {},
      extra || {},
    );
    return track(type, { meta: meta });
  }

  function urlBase64ToUint8Array(base64String) {
    var padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(base64);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; ++i) out[i] = raw.charCodeAt(i);
    return out;
  }

  function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function loadDismissed() {
    try {
      var raw = localStorage.getItem('txn_push_dismissed');
      if (!raw) return null;
      var data = JSON.parse(raw);
      if (data && typeof data.until === 'number' && data.until > Date.now()) return data;
      localStorage.removeItem('txn_push_dismissed');
    } catch (_) {}
    return null;
  }

  // `days` defaults to cfg.dismissDays (7). `kind` marks the one short wait after an ignored browser prompt: { until, kind: 'ignored' }.
  function setDismissed(days, kind) {
    try {
      var entry = { until: Date.now() + (days || cfg.dismissDays) * 86400000 };
      if (kind) entry.kind = kind;
      localStorage.setItem('txn_push_dismissed', JSON.stringify(entry));
    } catch (_) {}
  }

  /* ---------------- second chance, times asked, button entry (brief 2026-12-03-prompt-second-chance) ----------------
   * The decisions are pure functions (unit-tested); the storage reads and writes around them are small and wrapped in try/catch. */

  // The per-browser marker for the one short wait: null (never ignored), 'pending' (ignored once, the second-chance card has not been
  // shown yet), 'used' (it has). A separate key, because the dismissal entry is deleted when it expires.
  function loadSecondChance() {
    try {
      var v = localStorage.getItem('txn_push_second_chance');
      return v === 'pending' || v === 'used' ? v : null;
    } catch (_) {
      return null;
    }
  }

  function saveSecondChance(value) {
    try {
      localStorage.setItem('txn_push_second_chance', value);
    } catch (_) {}
  }

  /**
   * How long to wait after the browser's own prompt was closed or ignored (pure). Flag on and never ignored before: ONE day, once per
   * browser (kind 'ignored', marker 'pending'). Anything else, including a second ignore: the normal wait. A browser Block and our own
   * No / x / Esc never come through here.
   */
  function ignoreWait(secondChanceOn, state, normalDays) {
    if (secondChanceOn && state !== 'pending' && state !== 'used') {
      return { days: 1, kind: 'ignored', nextState: 'pending' };
    }
    return { days: normalDays, kind: null, nextState: state };
  }

  /**
   * Is the card about to be shown the second-chance card? (pure) Only the first AUTOMATIC card after an ignore: the site's own button
   * never uses it up and never carries the line (that reader asked for the card themselves).
   */
  function cardChanceFor(secondChanceOn, state, trigger) {
    if (secondChanceOn && state === 'pending' && trigger !== 'button') {
      return { chance: 'second', nextState: 'used' };
    }
    return { chance: null, nextState: state };
  }

  /** '1' | '2' | '3+' for the Nth card this browser has been shown (pure). Coarse on purpose. */
  function askedLabel(n) {
    return n >= 3 ? '3+' : n === 2 ? '2' : '1';
  }

  /**
   * Counts this card in a per-browser counter and returns its label (`store` is localStorage or anything shaped like it). Missing,
   * unreadable or corrupt storage counts as the first card ('1'). The counter holds one small integer: no id, no list of times.
   */
  function bumpAsked(store) {
    var n = 0;
    try {
      n = parseInt(store.getItem('txn_push_asked') || '0', 10);
    } catch (_) {
      return '1';
    }
    n = isFinite(n) && n > 0 ? n + 1 : 1;
    try {
      store.setItem('txn_push_asked', String(n));
    } catch (_) {}
    return askedLabel(n);
  }

  /**
   * What TaxscanPush.openAlerts() does, given the browser's permission and whether our card or the browser's prompt is already up
   * (pure). 'show' means: open our card now (the caller then answers 'shown').
   */
  function openAlertsOutcome(permission, busy) {
    if (permission === 'granted') return 'already_on';
    if (permission === 'denied') return 'blocked';
    return busy ? 'shown' : 'show';
  }

  function loadStoredTopics() {
    try {
      var raw = localStorage.getItem('txn_push_topics');
      if (!raw) return null;
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : null;
    } catch (_) {
      return null;
    }
  }

  function storeTopics(slugs) {
    try {
      localStorage.setItem('txn_push_topics', JSON.stringify(slugs));
    } catch (_) {}
  }

  function pageCount() {
    var n;
    try {
      n = parseInt(sessionStorage.getItem('txn_push_pages') || '0', 10);
    } catch (_) {
      n = 0;
    }
    n = isFinite(n) ? n + 1 : 1;
    try {
      sessionStorage.setItem('txn_push_pages', String(n));
    } catch (_) {}
    return n;
  }

  /* ---------------- iZooto migration / recapture ---------------- */

  async function ensureSubscribedSilently(source, topics) {
    var ourKey = urlBase64ToUint8Array(vapidKey);
    var existing = await registration.pushManager.getSubscription();

    if (existing) {
      var k = existing.options && existing.options.applicationServerKey;
      if (k && bytesEqual(new Uint8Array(k), ourKey)) {
        // Already ours — no recapture needed. Don't churn the endpoint.
        return existing;
      }
      try {
        await existing.unsubscribe();
      } catch (_) {}
    }

    var sub = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: ourKey,
    });
    // Default-topics rule: a subscriber must never end up receiving nothing.
    // - Explicit non-empty topics win.
    // - Otherwise fall back to anything previously stored locally.
    // - Otherwise default to ['all'] so iZooto migrants on the recapture path
    //   automatically land on every campaign until they refine.
    var storedTopics = loadStoredTopics();
    var finalTopics =
      topics && topics.length > 0
        ? topics
        : storedTopics && storedTopics.length > 0
          ? storedTopics
          : ['all'];
    await post('/api/subscribe', {
      subscription: sub.toJSON(),
      portal: cfg.portal,
      topics: finalTopics,
      userAgent: navigator.userAgent,
      source: source,
    });
    return sub;
  }

  /* ---------------- soft prompt UI ---------------- */

  function injectStyles() {
    if (document.getElementById('txnpush-styles')) return;
    var css = [
      '.txnpush{position:fixed;left:0;right:0;bottom:0;z-index:2147483000;display:flex;justify-content:center;',
      'padding:16px;pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;}',
      '.txnpush-card{pointer-events:auto;width:100%;max-width:440px;background:#fff;color:#0b2545;border:1px solid #e1e4e8;',
      'border-radius:14px;box-shadow:0 12px 32px rgba(11,37,69,.18);padding:18px 18px 14px;position:relative;',
      'transform:translateY(120%);transition:transform .22s ease;}',
      '.txnpush.is-in .txnpush-card{transform:translateY(0);}',
      '.txnpush-x{position:absolute;top:6px;right:8px;border:0;background:transparent;font-size:22px;line-height:1;',
      'color:#9aa4b2;cursor:pointer;padding:6px 10px;}',
      '.txnpush-x:focus{outline:2px solid #0b2545;border-radius:6px;}',
      '.txnpush-head{font-size:16px;font-weight:700;margin:0 0 4px;padding-right:28px;}',
      '.txnpush-sub{font-size:13px;color:#475569;margin:0 0 12px;}',
      '.txnpush-second{font-size:13px;line-height:1.4;font-weight:500;color:#0b2545;background:#f1f5f9;border-radius:8px;padding:8px 10px;margin:0 0 12px;}',
      '.txnpush-topics{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 14px;}',
      '.txnpush-topic{display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border:1px solid #cbd5e1;',
      'background:#f8fafc;border-radius:999px;font-size:12px;color:#334155;cursor:pointer;}',
      '.txnpush-topic input{margin:0;}',
      '.txnpush-topic:focus-within{outline:2px solid #0b2545;}',
      '.txnpush-actions{display:flex;justify-content:flex-end;gap:10px;align-items:center;}',
      '.txnpush-no{border:0;background:transparent;color:#64748b;font-size:13px;cursor:pointer;padding:8px;}',
      '.txnpush-no:focus,.txnpush-yes:focus{outline:2px solid #0b2545;outline-offset:2px;}',
      '.txnpush-yes{border:0;background:#0b2545;color:#fff;font-size:13px;font-weight:600;border-radius:8px;',
      'padding:9px 16px;cursor:pointer;}',
      '.txnpush-yes:hover{background:#13315c;}',
      '@media (max-width:480px){.txnpush-card{max-width:none;}}',
    ].join('');
    var style = document.createElement('style');
    style.id = 'txnpush-styles';
    style.textContent = css;
    document.head.appendChild(style);
  }

  function showSoftPrompt(trigger) {
    if (promptShown) return;
    promptShown = true;
    var shownTrigger = trigger || 'manual';
    var store = null;
    try {
      store = window.localStorage;
    } catch (_) {}
    cardAsked = bumpAsked(store);
    var chanceState = loadSecondChance();
    var chance = cardChanceFor(promptSecondChance, chanceState, shownTrigger);
    cardChance = chance.chance;
    if (chance.nextState !== chanceState) saveSecondChance(chance.nextState);
    cardOpen = true;
    trackPrompt('PROMPT_SHOWN', { trigger: shownTrigger });
    injectStyles();
    var simple = promptVariant === 'v2';

    var titleId = 'txnpush-title-' + Date.now();
    var descId = 'txnpush-desc-' + Date.now();
    var secondId = 'txnpush-second-' + Date.now();
    var selected = {};
    TOPIC_OPTIONS.forEach(function (t) {
      selected[t.slug] = !!t.defaultChecked;
    });

    var wrap = document.createElement('div');
    wrap.className = 'txnpush';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-labelledby', titleId);
    wrap.setAttribute('aria-describedby', cardChance ? descId + ' ' + secondId : descId);

    // v2 drops the topic chips: ~70% of subscribers kept the default "All news"
    // and most of the rest ticked "All news" plus topics, which changes nothing.
    var topicsHtml = simple ? '' : TOPIC_OPTIONS.map(function (t, i) {
      return (
        '<label class="txnpush-topic">' +
        '<input type="checkbox" data-slug="' +
        t.slug +
        '"' +
        (t.defaultChecked ? ' checked' : '') +
        ' aria-label="' +
        t.label +
        '" data-i="' +
        i +
        '">' +
        t.label +
        '</label>'
      );
    }).join('');

    wrap.innerHTML =
      '<div class="txnpush-card">' +
      '<button type="button" class="txnpush-x" aria-label="Dismiss">&times;</button>' +
      '<h2 class="txnpush-head" id="' +
      titleId +
      '">' +
      (simple
        ? 'Be first to know about new tax rulings'
        : 'Get notified of new GST &amp; Income Tax rulings?') +
      '</h2>' +
      '<p class="txnpush-sub" id="' +
      descId +
      '">' +
      // v2 copy approved 2026-10-15 (option A). Volume is stated because it is
      // real: ~21 pushes/day, none 23:00–07:00 (0 of 1,257 in the prior 60 days).
      (simple
        ? 'Supreme Court and High Court rulings as they’re published. About 20 a day, never at night.'
        : 'Pick the topics you care about. You can change this anytime.') +
      '</p>' +
      (cardChance
        ? '<p class="txnpush-second" id="' +
          secondId +
          '">Finish turning on alerts. <br>Tap the button, then choose Allow.</p>'
        : '') +
      (simple
        ? ''
        : '<div class="txnpush-topics" role="group" aria-label="Notification topics">' +
          topicsHtml +
          '</div>') +
      '<div class="txnpush-actions">' +
      '<button type="button" class="txnpush-no">No thanks</button>' +
      '<button type="button" class="txnpush-yes">' +
      (simple ? 'Turn on alerts' : 'Allow notifications') +
      '</button>' +
      '</div>' +
      '</div>';

    document.body.appendChild(wrap);
    requestAnimationFrame(function () {
      wrap.classList.add('is-in');
    });

    var yesBtn = wrap.querySelector('.txnpush-yes');
    var noBtn = wrap.querySelector('.txnpush-no');
    var xBtn = wrap.querySelector('.txnpush-x');

    function close() {
      cardOpen = false;
      wrap.classList.remove('is-in');
      document.removeEventListener('keydown', onKey);
      setTimeout(function () {
        if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
      }, 220);
    }

    // Product decision: Escape, × close, and No thanks ALL persist the 7-day
    // dismissed flag. Consistency over leniency — three "no" actions, one outcome.
    function dismiss(how) {
      trackPrompt('PROMPT_DECLINED', { trigger: shownTrigger, how: how });
      setDismissed();
      close();
    }

    function getFocusables() {
      var nodes = wrap.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      return Array.prototype.slice.call(nodes).filter(function (el) {
        return !el.disabled && el.offsetParent !== null;
      });
    }

    function onKey(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        dismiss('escape');
        return;
      }
      if (e.key !== 'Tab') return;
      var focusables = getFocusables();
      if (focusables.length === 0) return;
      // Fully manage Tab inside the banner: always preventDefault and move focus
      // to the next/previous focusable. Relying on the browser's natural Tab to
      // stay inside the wrap leaks at boundaries in some Chrome builds.
      e.preventDefault();
      var active = document.activeElement;
      var idx = focusables.indexOf(active);
      if (idx === -1) {
        focusables[0].focus();
        return;
      }
      var nextIdx = e.shiftKey
        ? (idx - 1 + focusables.length) % focusables.length
        : (idx + 1) % focusables.length;
      focusables[nextIdx].focus();
    }

    xBtn.addEventListener('click', function () {
      dismiss('close');
    });
    noBtn.addEventListener('click', function () {
      dismiss('no');
    });
    document.addEventListener('keydown', onKey);

    wrap.querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
      cb.addEventListener('change', function () {
        selected[cb.getAttribute('data-slug')] = cb.checked;
      });
    });

    yesBtn.addEventListener('click', async function () {
      var slugs = Object.keys(selected).filter(function (s) {
        return selected[s];
      });
      // If the user unchecks every box, default them to 'all' so they receive
      // something instead of nothing. Backend has the same safety net.
      if (slugs.length === 0) slugs = ['all'];
      storeTopics(slugs);
      close();
      trackPrompt('PROMPT_ALLOW_CLICKED', { trigger: shownTrigger });
      try {
        permissionPending = true;
        var perm = await Notification.requestPermission();
        permissionPending = false;
        if (perm === 'granted') {
          trackPrompt('PROMPT_ACCEPTED', { trigger: shownTrigger });
          await ensureSubscribedSilently('soft-prompt', slugs);
        } else {
          // 'denied' = blocked in the browser's own prompt; 'default' = closed
          // or ignored it (also what Chrome's quiet bell-icon prompt yields).
          trackPrompt(perm === 'denied' ? 'PROMPT_BLOCKED' : 'PROMPT_IGNORED', { trigger: shownTrigger });
          if (perm === 'denied') {
            setDismissed();
          } else {
            // Closed or ignored the browser's prompt: with SOFT_PROMPT_SECOND_CHANCE, ask again after ONE day, once per browser.
            var wait = ignoreWait(promptSecondChance, loadSecondChance(), cfg.dismissDays);
            if (wait.nextState) saveSecondChance(wait.nextState);
            setDismissed(wait.days, wait.kind);
          }
        }
      } catch (_) {
        permissionPending = false;
        setDismissed();
      }
    });

    // Focus management.
    setTimeout(function () {
      yesBtn.focus();
    }, 0);
  }

  /* ---------------- engagement gating ---------------- */

  /**
   * When the prompt may appear, as data (pure — unit-tested). A later page of a
   * visit: 2 s after load, after 30 s, or at 50% scroll (both variants). A
   * first page: never in v1; in v2 only after real engagement — 60% scroll or
   * 45 s on the page.
   */
  function promptTriggers(isLanding, variant) {
    if (isLanding) {
      if (variant !== 'v2') return [];
      return [
        { kind: 'dwell', ms: cfg.landingDwellMs },
        { kind: 'scroll', ratio: cfg.landingScrollThreshold },
      ];
    }
    return [
      { kind: 'second-page', ms: cfg.secondPageDelayMs },
      { kind: 'dwell', ms: cfg.dwellMs },
      { kind: 'scroll', ratio: cfg.scrollThreshold },
    ];
  }

  var SCROLL_KEYS = {
    ArrowUp: 1, ArrowDown: 1, PageUp: 1, PageDown: 1, Home: 1, End: 1, ' ': 1, Spacebar: 1,
  };

  /**
   * Is this input event a genuine reader's scroll gesture? (pure — unit-tested)
   * Only trusted events count; a keydown counts only for scroll keys.
   */
  function isRealScrollInput(type, isTrusted, key) {
    if (!isTrusted) return false;
    if (type === 'keydown') return !!SCROLL_KEYS[key];
    return type === 'wheel' || type === 'touchmove' || type === 'pointerdown';
  }

  /**
   * Should a scroll at this moment show the prompt? (pure — unit-tested)
   * s = { ratio, scrollTop, clientHeight, scrollHeight, sawInput }.
   * realScroll off: exactly the original rule (ratio of scrollable height).
   * realScroll on: also needs a prior trusted input, a full window scrolled, and
   * a page at least two windows tall at this moment (else keep listening).
   */
  function scrollShouldShow(realScroll, s) {
    var max = s.scrollHeight - s.clientHeight;
    if (max <= 0) return false;
    if (s.scrollTop / max < s.ratio) return false;
    if (!realScroll) return true;
    if (!s.sawInput) return false;
    if (s.scrollTop < s.clientHeight) return false;
    return s.scrollHeight >= 2 * s.clientHeight;
  }

  /**
   * May any trigger show the card right now? (pure — unit-tested)
   * Flag off: always. On: only in a visible tab. A trigger that fires in a hidden
   * tab is NOT dropped: maybeShow waits for `visibilitychange` and retries then.
   */
  function visibleOk(realScroll, visibilityState) {
    return !realScroll || visibilityState === 'visible';
  }

  function armSoftPrompt(isLanding) {
    if (loadDismissed()) return;
    if (Notification.permission !== 'default') return;
    promptLanding = isLanding;

    // Real-input gate (flag on only): flips true on the first trusted wheel,
    // touchmove, scroll key or pointerdown anywhere on the page.
    var sawInput = false;
    var recheck = [];
    if (promptRealScroll) {
      var onInput = function (e) {
        if (sawInput || !isRealScrollInput(e.type, e.isTrusted === true, e.key)) return;
        sawInput = true;
        ['wheel', 'touchmove', 'keydown', 'pointerdown'].forEach(function (n) {
          window.removeEventListener(n, onInput, true);
        });
        recheck.forEach(function (fn) {
          fn();
        });
      };
      ['wheel', 'touchmove', 'keydown', 'pointerdown'].forEach(function (n) {
        window.addEventListener(n, onInput, { capture: true, passive: true });
      });
    }

    promptTriggers(isLanding, promptVariant).forEach(function (t) {
      if (t.kind === 'scroll') {
        var onScroll = function () {
          var h = document.documentElement;
          var top = h.scrollTop || document.body.scrollTop || 0;
          if (!promptRealScroll) {
            // Original rule, unchanged.
            var max = h.scrollHeight - h.clientHeight;
            if (max <= 0) return;
            if (top / max >= t.ratio) {
              window.removeEventListener('scroll', onScroll);
              maybeShow('scroll');
            }
            return;
          }
          if (
            scrollShouldShow(true, {
              ratio: t.ratio,
              scrollTop: top,
              clientHeight: h.clientHeight,
              scrollHeight: h.scrollHeight,
              sawInput: sawInput,
            })
          ) {
            window.removeEventListener('scroll', onScroll);
            maybeShow('scroll');
          }
        };
        window.addEventListener('scroll', onScroll, { passive: true });
        if (promptRealScroll) recheck.push(onScroll);
      } else {
        setTimeout(function () {
          maybeShow(t.kind);
        }, t.ms);
      }
    });
  }

  function maybeShow(trigger) {
    if (promptShown) return;
    if (loadDismissed()) return;
    if (Notification.permission !== 'default') return;
    if (!visibleOk(promptRealScroll, document.visibilityState)) {
      // Hidden tab (flag on): WAIT for the tab to become visible, then ask again
      // (all the checks above re-run; promptShown stops duplicates). Chosen over
      // re-arming a timer so a reader who returns gets the prompt they earned once.
      var onVis = function () {
        if (document.visibilityState !== 'visible') return;
        document.removeEventListener('visibilitychange', onVis);
        maybeShow(trigger);
      };
      document.addEventListener('visibilitychange', onVis);
      return;
    }
    showSoftPrompt(trigger);
  }

  /* ---------------- cutover: unregister iZooto's service worker ---------------- */

  // Pure predicate: does a service-worker scriptURL belong to iZooto?
  // Match by HOST (cdn.izooto.com or any *.izooto.com), then fall back to a
  // case-insensitive substring check on the raw URL for safety. This must NEVER
  // match the site's own PWA worker (e.g. https://www.taxscan.in/service-worker.js)
  // or our worker (cfg.swPath on the page origin).
  function isIzootoWorker(scriptURL) {
    if (!scriptURL || typeof scriptURL !== 'string') return false;
    try {
      var u = new URL(scriptURL);
      if (u.host === 'cdn.izooto.com') return true;
      if (/(^|\.)izooto\.com$/i.test(u.host)) return true;
    } catch (_) {
      /* relative URL or malformed — fall through to substring check */
    }
    return /izooto/i.test(scriptURL);
  }

  // When cutoverMode is on, walk every SW registration the page has and
  // unregister ONLY iZooto's worker (identified by host: cdn.izooto.com /
  // *.izooto.com, or substring 'izooto'). Never unregister on a "not ours"
  // basis — that would also kill the site's own PWA worker. Each registration
  // is inspected across its active/installing/waiting scriptURL; if any of
  // those is iZooto's, that registration is unregistered.
  async function maybeUnregisterForeignWorkers() {
    if (!cfg.cutoverMode) return;
    try {
      var regs = await navigator.serviceWorker.getRegistrations();
      for (var i = 0; i < regs.length; i++) {
        var reg = regs[i];
        var urls = [
          reg.active && reg.active.scriptURL,
          reg.installing && reg.installing.scriptURL,
          reg.waiting && reg.waiting.scriptURL,
        ];
        var matchedUrl = null;
        for (var j = 0; j < urls.length; j++) {
          if (isIzootoWorker(urls[j])) {
            matchedUrl = urls[j];
            break;
          }
        }
        if (!matchedUrl) continue;
        try {
          await reg.unregister();
          // eslint-disable-next-line no-console
          console.log('[taxscan-push] unregistered iZooto service worker:', matchedUrl);
        } catch (_) {
          /* best-effort */
        }
      }
    } catch (_) {
      /* getRegistrations failure: nothing to do */
    }
  }

  /* ---------------- boot ---------------- */

  async function init() {
    var visits = pageCount();
    var isLanding = visits === 1;

    try {
      registration = await navigator.serviceWorker.register(
        cfg.swPath + '?api=' + encodeURIComponent(cfg.apiBase),
      );
      await navigator.serviceWorker.ready;
    } catch (_) {
      return;
    }

    // After OUR worker is live, optionally unregister iZooto's (or any other).
    await maybeUnregisterForeignWorkers();

    try {
      var cfgRes = await fetch(cfg.apiBase + '/api/config');
      var serverCfg = await cfgRes.json();
      vapidKey = serverCfg.vapidPublicKey;
      promptVariant = serverCfg.promptVariant === 'v2' ? 'v2' : 'v1';
      promptRealScroll = serverCfg.promptRealScroll === true;
      promptSecondChance = serverCfg.promptSecondChance === true;
    } catch (_) {
      return;
    }
    if (!vapidKey) return;
    // The card's `landing` tag is about this page, also when the card comes from the site's button and nothing was armed.
    promptLanding = isLanding;

    var perm = Notification.permission;
    if (perm === 'granted') {
      // iZooto migration / recapture path. No prompt.
      await ensureSubscribedSilently('recapture').catch(function () {});
    } else if (perm === 'default' && cfg.autoPrompt !== false) {
      armSoftPrompt(isLanding);
    }
    // 'denied' -> respect the user's choice.
  }

  // Expose a tiny debug API for the demo page.
  window.TaxscanPush = {
    resetDismissed: function () {
      try {
        localStorage.removeItem('txn_push_dismissed');
      } catch (_) {}
    },
    resetPageCounter: function () {
      try {
        sessionStorage.removeItem('txn_push_pages');
      } catch (_) {}
    },
    showPromptNow: function () {
      promptShown = false;
      showSoftPrompt('manual');
    },
    /**
     * For the site's own "Get alerts" button. Opens OUR soft card at once, ignoring the dismissal wait (never the browser's own
     * prompt directly), tracked as trigger 'button'. Resolves 'shown' | 'already_on' (permission already granted, nothing shown) |
     * 'blocked' (denied in the browser, nothing shown: the page should explain how to unblock) | 'unsupported'.
     */
    openAlerts: function () {
      var first = openAlertsOutcome(Notification.permission, cardOpen || permissionPending);
      if (first !== 'show') return Promise.resolve(first);
      return ready.then(function (ok) {
        if (!ok) return 'unsupported';
        // The reader may have answered, or another card may have opened, while init finished: decide again.
        var again = openAlertsOutcome(Notification.permission, cardOpen || permissionPending);
        if (again !== 'show') return again;
        promptShown = false;
        showSoftPrompt('button');
        return 'shown';
      });
    },
    getState: async function () {
      var perm = Notification.permission;
      var sub = registration ? await registration.pushManager.getSubscription() : null;
      return {
        permission: perm,
        registered: !!registration,
        endpoint: sub ? sub.endpoint : null,
        topics: loadStoredTopics() || [],
        dismissed: loadDismissed(),
        pagesThisSession: parseInt(sessionStorage.getItem('txn_push_pages') || '0', 10),
      };
    },
  };

  // Test hook: when window.__TAXSCAN_PUSH_TESTS_ENABLE__ is set BEFORE this
  // script runs, expose internals for unit tests and skip auto-init. Production
  // pages never set that flag, so this is inert at runtime.
  if (window.__TAXSCAN_PUSH_TESTS_ENABLE__) {
    window.__taxscanPushTest__ = {
      isIzootoWorker: isIzootoWorker,
      maybeUnregisterForeignWorkers: maybeUnregisterForeignWorkers,
      promptTriggers: promptTriggers,
      scrollShouldShow: scrollShouldShow,
      isRealScrollInput: isRealScrollInput,
      visibleOk: visibleOk,
      ignoreWait: ignoreWait,
      cardChanceFor: cardChanceFor,
      askedLabel: askedLabel,
      bumpAsked: bumpAsked,
      openAlertsOutcome: openAlertsOutcome,
      cfg: cfg,
      // Runs the real boot (init + `ready`) inside a test sandbox; the hook skips it otherwise.
      boot: boot,
    };
    return;
  }

  // `ready` answers openAlerts(): true once the worker is registered and the config is read, false if init gave up for any reason.
  function boot() {
    var done = function () {
      readyResolve(!!(registration && vapidKey));
    };
    init().then(done, done);
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    boot();
  } else {
    window.addEventListener('DOMContentLoaded', boot);
  }
})();
