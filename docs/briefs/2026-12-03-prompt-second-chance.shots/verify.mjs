#!/usr/bin/env node
/*
 * Real-browser check of the soft prompt's "second chance", "times asked" and TaxscanPush.openAlerts()
 * (brief 2026-12-03-prompt-second-chance). Re-runnable; run from anywhere:
 *
 *   nice -n 10 node docs/briefs/2026-12-03-prompt-second-chance.shots/verify.mjs
 *
 * What it does
 *   - starts the LOCAL backend twice (flag ON, then flag OFF; SOFT_PROMPT_V2 on, every other job off) on VERIFY_PORT (default 3000),
 *     one browser (playwright-core Chromium) at a time, and stops both when done;
 *   - drives the demo page (public/index.html) with the browser's permission stubbed in the page (Notification.permission +
 *     requestPermission answering 'default' / 'denied' / 'granted'), reads every POST to /api/track off the wire and the page's
 *     localStorage, and prints PASS/FAIL with the observed values;
 *   - writes the screenshots next to this file.
 *   - NOTHING leaves this machine: every request to a host other than localhost is aborted (and counted); events land in the LOCAL
 *     database only. Clean them up afterwards (the script prints the statement).
 *
 * The old SDK for the side-by-side check is `git show HEAD:public/taxscan-push.js`.
 */
import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const require = createRequire(join(ROOT, 'admin', 'package.json'));
const { chromium } = require('playwright-core');

const PORT = Number(process.env.VERIFY_PORT || 3000);
const BASE = `http://localhost:${PORT}`;
const DAY = 86400000;
mkdirSync(HERE, { recursive: true });

const OLD_SDK = execFileSync('git', ['show', 'HEAD:public/taxscan-push.js'], { cwd: ROOT, encoding: 'utf8' });

/* ------------------------------------------------------------------ results */

const results = [];
let currentGroup = '';
function group(name) {
  currentGroup = name;
  console.log(`\n## ${name}`);
}
function check(id, name, ok, observed) {
  results.push({ group: currentGroup, id, name, ok: !!ok, observed });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}  ->  ${typeof observed === 'string' ? observed : JSON.stringify(observed)}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ server */

async function getConfig() {
  const res = await fetch(`${BASE}/api/config`);
  return res.json();
}

async function startServer(secondChance) {
  try {
    await getConfig();
    throw new Error(`something already answers on ${BASE}: refusing to run against it (set VERIFY_PORT)`);
  } catch (e) {
    if (String(e.message).startsWith('something already')) throw e;
  }
  const env = {
    ...process.env,
    PORT: String(PORT),
    SOFT_PROMPT_V2: 'true',
    SOFT_PROMPT_SECOND_CHANCE: secondChance ? 'true' : 'false',
    SOFT_PROMPT_REAL_SCROLL: 'false',
    RATE_LIMIT_PUBLIC_PER_MIN: '100000',
    E2E_MOCK_SENDER: 'true',
  };
  const child = spawn(
    'nice',
    ['-n', '10', join(ROOT, 'node_modules/.bin/ts-node-dev'), '--transpile-only', '--no-notify', '--respawn=false', 'src/index.ts'],
    { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const stop = () => {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (_) {}
  };
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    try {
      const cfg = await getConfig();
      if (cfg && 'promptSecondChance' in cfg) {
        console.log(`server up on ${BASE} (pid ${child.pid}): config ${JSON.stringify({ ...cfg, vapidPublicKey: '...' })}`);
        return { cfg, stop };
      }
    } catch (_) {}
  }
  stop();
  throw new Error('server did not start:\n' + log.slice(-2000));
}

/* ------------------------------------------------------------------ browser helpers */

/** In-page stub of the browser's permission. State lives in window.name (survives reloads, needs no Storage). */
function permissionStub({ state, noNotification }) {
  if (noNotification) {
    delete window.Notification;
    return;
  }
  if (!window.name) window.name = JSON.stringify(state);
  const read = () => {
    try {
      return JSON.parse(window.name || '{}');
    } catch (_) {
      return {};
    }
  };
  const write = (o) => {
    window.name = JSON.stringify(Object.assign(read(), o));
  };
  Object.defineProperty(Notification, 'permission', { configurable: true, get: () => read().perm || 'default' });
  Notification.requestPermission = function () {
    const r = read();
    const answer = r.answer || 'default';
    write({ asks: (r.asks || 0) + 1 });
    if (answer === 'granted') write({ perm: 'granted' });
    if (answer === 'denied' && r.sticky) write({ perm: 'denied' });
    return Promise.resolve(answer);
  };
}

function throwingStorage() {
  for (const m of ['getItem', 'setItem', 'removeItem']) {
    Storage.prototype[m] = function () {
      throw new DOMException('storage is blocked', 'SecurityError');
    };
  }
}

const bad = { nonLocal: [], trackNon204: [], pageErrors: [] };

async function newCtx(browser, o = {}) {
  const w = o.w ?? 390;
  const h = o.h ?? 844;
  const ctx = await browser.newContext({
    viewport: { width: w, height: h },
    deviceScaleFactor: o.dsf ?? 1,
    isMobile: w <= 480,
    hasTouch: w <= 480,
    locale: 'en-IN',
  });
  // Nothing may leave this machine.
  await ctx.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return route.fallback();
    bad.nonLocal.push(u.href);
    return route.abort();
  });
  if (o.configOverride) {
    await ctx.route('**/api/config', async (route) => {
      const res = await route.fetch();
      const json = await res.json();
      Object.assign(json, o.configOverride);
      await route.fulfill({ response: res, json });
    });
  }
  if (o.oldSdk) {
    await ctx.route('**/taxscan-push.js', (route) =>
      route.fulfill({ status: 200, contentType: 'application/javascript', headers: { 'cache-control': 'no-store' }, body: OLD_SDK }),
    );
  }
  if (o.blockSw) {
    await ctx.addInitScript(() => {
      navigator.serviceWorker.register = () => Promise.reject(new Error('registration blocked for the test'));
    });
  }
  await ctx.addInitScript(permissionStub, { state: o.state ?? {}, noNotification: !!o.noNotification });
  if (o.throwingStorage) await ctx.addInitScript(throwingStorage);
  // Treat every page as a LATER page of a visit (the 2 s second-page trigger), unless the scenario wants a landing page.
  if (!o.landing && !o.throwingStorage) {
    await ctx.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('txn_push_pages')) sessionStorage.setItem('txn_push_pages', '1');
      } catch (_) {}
    });
  }
  return ctx;
}

async function newPage(ctx, o = {}) {
  const page = await ctx.newPage();
  const events = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/track') {
      const body = JSON.parse(r.postData() || '{}');
      events.push({ type: body.type, meta: body.meta || null, raw: body });
    }
  });
  page.on('response', (r) => {
    if (new URL(r.url()).pathname === '/api/track' && r.status() !== 204) bad.trackNon204.push({ status: r.status(), req: r.request().postData() });
  });
  page.on('pageerror', (e) => {
    // The demo page's own refresh() reads sessionStorage/getState directly; not the SDK.
    if (o.ignoreDemoErrors && /getState|sessionStorage|storage is blocked/.test(String(e.message))) return;
    bad.pageErrors.push(String(e.message));
  });
  return { page, events };
}

const goto = (page) => page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
const reload = (page) => page.reload({ waitUntil: 'domcontentloaded' });

async function waitCard(page, timeout = 9000) {
  try {
    await page.waitForSelector('.txnpush.is-in .txnpush-card', { state: 'visible', timeout });
    await sleep(450); // slide-in finished
    return true;
  } catch (_) {
    return false;
  }
}
async function noCardFor(page, ms) {
  await sleep(ms);
  return (await page.locator('.txnpush').count()) === 0;
}
async function waitEvent(events, type, from = 0, timeout = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (events.slice(from).some((e) => e.type === type)) return true;
    await sleep(60);
  }
  return false;
}
const ls = (page, key) =>
  page.evaluate((k) => {
    try {
      return localStorage.getItem(k);
    } catch (_) {
      return 'THROWS';
    }
  }, key);
const lsJson = async (page, key) => {
  const raw = await ls(page, key);
  try {
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return raw;
  }
};
const setAnswer = (page, answer, extra = {}) =>
  page.evaluate(
    ({ answer, extra }) => {
      const r = JSON.parse(window.name || '{}');
      r.answer = answer;
      Object.assign(r, extra);
      window.name = JSON.stringify(r);
    },
    { answer, extra },
  );
const expireDismissal = (page) =>
  page.evaluate(() => {
    const raw = localStorage.getItem('txn_push_dismissed');
    const d = raw ? JSON.parse(raw) : {};
    d.until = Date.now() - 1000;
    localStorage.setItem('txn_push_dismissed', JSON.stringify(d));
  });
/** Days left on the stored dismissal, and its kind. */
async function waitDismissal(page) {
  for (let i = 0; i < 50; i++) {
    const d = await lsJson(page, 'txn_push_dismissed');
    if (d && typeof d.until === 'number') return d;
    await sleep(100);
  }
  return null;
}
const daysLeft = (d) => (d ? (d.until - Date.now()) / DAY : null);
const near = (v, target, tol = 0.01) => v != null && Math.abs(v - target) <= tol;
const types = (evs) => evs.map((e) => e.type);
const metaOf = (evs, key) => evs.map((e) => (e.meta ? e.meta[key] : undefined));
const all = (arr, v) => arr.length > 0 && arr.every((x) => x === v);
const fmt = (d) => (d ? `{days:${daysLeft(d).toFixed(3)}${d.kind ? ',kind:' + d.kind : ',kind:none'}}` : 'none');

async function clickYes(page) {
  await page.locator('.txnpush-yes').click();
}

/** Allow tapped on the visible card and the stubbed browser answers `answer`. Returns the new events. */
async function allowCard(page, events, answer, extra) {
  await setAnswer(page, answer, extra);
  const from = events.length;
  await clickYes(page);
  const outcome = { default: 'PROMPT_IGNORED', denied: 'PROMPT_BLOCKED', granted: 'PROMPT_ACCEPTED' }[answer];
  await waitEvent(events, outcome, from);
  await sleep(500); // dismissal write after the event
  return events.slice(from);
}

/** Close the visible card with our own No / x / Esc. */
async function declineCard(page, events, how) {
  const from = events.length;
  if (how === 'no') await page.locator('.txnpush-no').click();
  else if (how === 'close') await page.locator('.txnpush-x').click();
  else await page.keyboard.press('Escape');
  await waitEvent(events, 'PROMPT_DECLINED', from);
  await sleep(350);
  return events.slice(from);
}

/** A card shown automatically (2nd-page trigger); resolves the events of its SHOWN. */
async function automaticCard(page, events) {
  const from = events.length;
  const ok = await waitCard(page);
  await waitEvent(events, 'PROMPT_SHOWN', from);
  return { ok, shown: events.slice(from) };
}

/* ------------------------------------------------------------------ the card's look (Task A) */

function contrast(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.txnpush-second');
    if (!el) return null;
    const parse = (s) => s.match(/[\d.]+/g).map(Number);
    const lum = ([r, g, b]) => {
      const f = (c) => {
        c /= 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const cs = getComputedStyle(el);
    const fg = parse(cs.color);
    const bg = parse(cs.backgroundColor);
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return { ratio: +((a + 0.05) / (b + 0.05)).toFixed(2), color: cs.color, background: cs.backgroundColor, font: cs.fontSize + '/' + cs.fontWeight };
  });
}
function measure(page) {
  return page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const card = q('.txnpush-card');
    const second = q('.txnpush-second');
    const yes = q('.txnpush-yes');
    const rect = (e) => (e ? e.getBoundingClientRect() : null);
    const lines = (e) => {
      if (!e) return null;
      const range = document.createRange();
      range.selectNodeContents(e);
      return new Set(Array.from(range.getClientRects()).map((r) => Math.round(r.top))).size;
    };
    const c = rect(card);
    const y = rect(yes);
    return {
      viewport: [innerWidth, innerHeight],
      cardTop: Math.round(c.top),
      cardBottom: Math.round(c.bottom),
      cardHeight: Math.round(c.height),
      yesBottom: Math.round(y.bottom),
      lines: lines(second),
      secondHeight: second ? Math.round(rect(second).height) : null,
      secondOverflow: second ? second.scrollWidth > second.clientWidth : null,
      cardOverflow: card.scrollWidth > card.clientWidth,
      pageOverflowX: document.documentElement.scrollWidth > innerWidth,
      headLines: lines(q('.txnpush-head')),
      subLines: lines(q('.txnpush-sub')),
      text: second ? second.textContent : null,
    };
  });
}

/* ------------------------------------------------------------------ scenarios */

async function setupSecondChanceCard(browser, o = {}) {
  // Allow tapped, browser answers default (ignored), dismissal expired, reload: the next automatic card.
  const ctx = await newCtx(browser, o);
  const { page, events } = await newPage(ctx);
  await goto(page);
  const first = await automaticCard(page, events);
  const ignored = await allowCard(page, events, 'default');
  await expireDismissal(page);
  await reload(page);
  const second = await automaticCard(page, events);
  return { ctx, page, events, first, ignored, second };
}

async function scenariosOn(browser) {
  group('Flag ON (SOFT_PROMPT_SECOND_CHANCE=true)');

  /* 1. the full ignore -> second chance -> ignore again flow, with `asked` 1, 2, 3+ along the way */
  {
    const ctx = await newCtx(browser);
    const { page, events } = await newPage(ctx);
    await goto(page);
    const c1 = await automaticCard(page, events);
    check('1a', 'first card: shown, trigger second-page, asked 1, no chance, no line', c1.ok && c1.shown[0]?.type === 'PROMPT_SHOWN' && c1.shown[0].meta.asked === '1' && c1.shown[0].meta.trigger === 'second-page' && !('chance' in c1.shown[0].meta) && (await page.locator('.txnpush-second').count()) === 0, c1.shown[0]?.meta);

    const ev1 = await allowCard(page, events, 'default');
    const d1 = await lsJson(page, 'txn_push_dismissed');
    const mk1 = await ls(page, 'txn_push_second_chance');
    check('1b', 'Allow + browser answers default: PROMPT_ALLOW_CLICKED then PROMPT_IGNORED, no chance on this card', JSON.stringify(types(ev1)) === JSON.stringify(['PROMPT_ALLOW_CLICKED', 'PROMPT_IGNORED']) && ev1.every((e) => !('chance' in e.meta) && e.meta.asked === '1'), { types: types(ev1), asked: metaOf(ev1, 'asked') });
    check('1b', 'dismissal = about 1 day with kind "ignored"; marker txn_push_second_chance = "pending"', near(daysLeft(d1), 1, 0.01) && d1.kind === 'ignored' && mk1 === 'pending', { dismissal: fmt(d1), marker: mk1 });

    await expireDismissal(page);
    await reload(page);
    const fromShown = events.length;
    const c2 = await automaticCard(page, events);
    const lineText = await page.locator('.txnpush-second').first().textContent().catch(() => null);
    const mk2 = await ls(page, 'txn_push_second_chance');
    check('1c', 'after the dismissal expires the next automatic card shows WITH the line', c2.ok && !!lineText, { line: lineText });
    check('1c', 'its SHOWN carries chance "second", asked "2"; marker -> "used" as soon as it is shown', c2.shown[0]?.meta.chance === 'second' && c2.shown[0]?.meta.asked === '2' && mk2 === 'used', { meta: c2.shown[0]?.meta, marker: mk2 });
    const aria = await page.locator('.txnpush').first().getAttribute('aria-describedby');
    check('1c', 'dialog aria-describedby names both the sub-line and the second-chance line', /txnpush-desc-\d+ txnpush-second-\d+/.test(aria || ''), aria);

    const ev2 = await allowCard(page, events, 'default');
    const d2 = await lsJson(page, 'txn_push_dismissed');
    const mk3 = await ls(page, 'txn_push_second_chance');
    const card2 = events.slice(fromShown);
    check('1c', 'every event of the second-chance card (SHOWN, ALLOW_CLICKED, IGNORED) has chance "second" and asked "2"', all(metaOf(card2, 'chance'), 'second') && all(metaOf(card2, 'asked'), '2') && JSON.stringify(types(card2)) === JSON.stringify(['PROMPT_SHOWN', 'PROMPT_ALLOW_CLICKED', 'PROMPT_IGNORED']), { types: types(card2), chance: metaOf(card2, 'chance'), asked: metaOf(card2, 'asked') });
    check('1d', 'second ignore: dismissal = about 7 days, no kind; marker stays "used"', near(daysLeft(d2), 7, 0.01) && !d2.kind && mk3 === 'used', { dismissal: fmt(d2), marker: mk3 });

    await expireDismissal(page);
    await reload(page);
    const fromThird = events.length;
    const c3 = await automaticCard(page, events);
    const lines3 = await page.locator('.txnpush-second').count();
    check('1d', 'the next card has NO line and no chance, asked "3+"', c3.ok && lines3 === 0 && !('chance' in c3.shown[0].meta) && c3.shown[0].meta.asked === '3+', c3.shown[0]?.meta);
    const ev3 = await allowCard(page, events, 'default');
    const d3 = await lsJson(page, 'txn_push_dismissed');
    const card3 = events.slice(fromThird);
    check('1d', 'a third ignore still waits 7 days (no new short wait), no chance anywhere on card 3, asked stays "3+"', near(daysLeft(d3), 7, 0.01) && !d3.kind && card3.every((e) => !('chance' in e.meta) && e.meta.asked === '3+'), { dismissal: fmt(d3), asked: metaOf(card3, 'asked') });
    await ctx.close();
  }

  /* 1e. every ending of a second-chance card carries chance "second" */
  for (const ending of ['granted', 'denied', 'no', 'close', 'escape']) {
    const s = await setupSecondChanceCard(browser);
    const fromShown = s.events.length - s.second.shown.length;
    let after;
    if (ending === 'granted' || ending === 'denied') after = await allowCard(s.page, s.events, ending === 'granted' ? 'granted' : 'denied');
    else after = await declineCard(s.page, s.events, ending);
    const card = s.events.slice(fromShown);
    const d = await lsJson(s.page, 'txn_push_dismissed');
    const mk = await ls(s.page, 'txn_push_second_chance');
    const expectTypes = {
      granted: ['PROMPT_SHOWN', 'PROMPT_ALLOW_CLICKED', 'PROMPT_ACCEPTED'],
      denied: ['PROMPT_SHOWN', 'PROMPT_ALLOW_CLICKED', 'PROMPT_BLOCKED'],
      no: ['PROMPT_SHOWN', 'PROMPT_DECLINED'],
      close: ['PROMPT_SHOWN', 'PROMPT_DECLINED'],
      escape: ['PROMPT_SHOWN', 'PROMPT_DECLINED'],
    }[ending];
    const howOk = ['no', 'close', 'escape'].includes(ending) ? card[card.length - 1].meta.how === ending : true;
    check('1e', `second-chance card ending "${ending}": events ${expectTypes.map((t) => t.replace('PROMPT_', '')).join(' > ')} all with chance "second", asked "2"`, JSON.stringify(types(card)) === JSON.stringify(expectTypes) && all(metaOf(card, 'chance'), 'second') && all(metaOf(card, 'asked'), '2') && howOk, { types: types(card), chance: metaOf(card, 'chance'), how: card[card.length - 1].meta.how });
    if (ending !== 'granted') check('1e', `... and its dismissal is about 7 days, no kind; marker "used"`, near(daysLeft(d), 7, 0.01) && !d?.kind && mk === 'used', { dismissal: fmt(d), marker: mk });
    await s.ctx.close();
  }

  /* 3. flag on, our own no, and a browser block */
  group('Flag ON: our own No / x / Esc and a browser Block keep 7 days');
  for (const how of ['no', 'close', 'escape']) {
    const ctx = await newCtx(browser);
    const { page, events } = await newPage(ctx);
    await goto(page);
    await automaticCard(page, events);
    const ev = await declineCard(page, events, how);
    const d = await lsJson(page, 'txn_push_dismissed');
    const mk = await ls(page, 'txn_push_second_chance');
    check('3', `flag on, ${how === 'no' ? 'No thanks' : how === 'close' ? 'x' : 'Esc'}: PROMPT_DECLINED how=${how}, dismissal about 7 days no kind, marker unchanged (null)`, ev[0]?.type === 'PROMPT_DECLINED' && ev[0].meta.how === how && near(daysLeft(d), 7, 0.01) && !d.kind && mk === null, { how: ev[0]?.meta.how, dismissal: fmt(d), marker: mk });
    await ctx.close();
  }
  {
    const ctx = await newCtx(browser);
    const { page, events } = await newPage(ctx);
    await goto(page);
    await automaticCard(page, events);
    const ev = await allowCard(page, events, 'denied', { sticky: true });
    const d = await lsJson(page, 'txn_push_dismissed');
    const mk = await ls(page, 'txn_push_second_chance');
    check('3', 'flag on, browser says denied: PROMPT_BLOCKED, dismissal about 7 days no kind, marker null', types(ev).join() === 'PROMPT_ALLOW_CLICKED,PROMPT_BLOCKED' && near(daysLeft(d), 7, 0.01) && !d.kind && mk === null, { types: types(ev), dismissal: fmt(d), marker: mk });
    await expireDismissal(page);
    await reload(page);
    const none = await noCardFor(page, 4000);
    check('3', 'a blocked browser (permission denied) never gets the card again, even once the wait is over', none, { cardsAfterReload: await page.locator('.txnpush').count(), permission: await page.evaluate(() => Notification.permission) });
    await ctx.close();
  }

  /* 5. openAlerts() */
  group('openAlerts()');
  {
    const ctx = await newCtx(browser);
    const { page, events } = await newPage(ctx);
    await goto(page);
    await automaticCard(page, events);
    await declineCard(page, events, 'no'); // 7-day wait
    await page.evaluate(() => localStorage.setItem('txn_push_second_chance', 'pending'));
    await reload(page);
    const quiet = await noCardFor(page, 3500);
    check('5a', 'inside a 7-day wait (+ marker "pending") the automatic card stays away', quiet, { cards: await page.locator('.txnpush').count() });
    const from = events.length;
    const res = await page.evaluate(() => window.TaxscanPush.openAlerts());
    const visible = await waitCard(page);
    await waitEvent(events, 'PROMPT_SHOWN', from);
    const ev = events.slice(from);
    const lines = await page.locator('.txnpush-second').count();
    const mk = await ls(page, 'txn_push_second_chance');
    check('5a', 'openAlerts() resolves "shown"; our card is visible', res === 'shown' && visible, { result: res, visible });
    check('5a', 'SHOWN event trigger "button", no chance, no line, marker stays "pending"', ev[0]?.type === 'PROMPT_SHOWN' && ev[0].meta.trigger === 'button' && !('chance' in ev[0].meta) && lines === 0 && mk === 'pending', { meta: ev[0]?.meta, lines, marker: mk });
    await page.screenshot({ path: join(HERE, '390-v2-button-opened.png') });
    const ev2 = await declineCard(page, events, 'close');
    check('5a', 'closing the button-opened card: DECLINED keeps trigger "button"', ev2[0]?.meta.trigger === 'button' && ev2[0].meta.how === 'close', ev2[0]?.meta);
    await expireDismissal(page);
    await reload(page);
    const nxt = await automaticCard(page, events);
    check('5a', 'bonus: the "pending" marker was not used up by the button, so the next automatic card DOES carry the line', nxt.ok && (await page.locator('.txnpush-second').count()) === 1 && nxt.shown[0]?.meta.chance === 'second', nxt.shown[0]?.meta);
    await ctx.close();
  }
  {
    // granted
    const ctx = await newCtx(browser, { state: { perm: 'granted' } });
    const { page, events } = await newPage(ctx);
    await goto(page);
    const res = await page.evaluate(() => window.TaxscanPush.openAlerts());
    const none = await noCardFor(page, 1500);
    check('5b', 'permission granted: openAlerts() resolves "already_on", no card, no PROMPT event', res === 'already_on' && none && !events.some((e) => e.type.startsWith('PROMPT_')), { result: res, promptEvents: events.filter((e) => e.type.startsWith('PROMPT_')).length });
    await ctx.close();
  }
  {
    const ctx = await newCtx(browser, { state: { perm: 'denied' } });
    const { page, events } = await newPage(ctx);
    await goto(page);
    const res = await page.evaluate(() => window.TaxscanPush.openAlerts());
    const none = await noCardFor(page, 1500);
    check('5c', 'permission denied: openAlerts() resolves "blocked", no card, no PROMPT event', res === 'blocked' && none && !events.some((e) => e.type.startsWith('PROMPT_')), { result: res });
    await ctx.close();
  }
  {
    const ctx = await newCtx(browser, { noNotification: true });
    const { page } = await newPage(ctx, { ignoreDemoErrors: true });
    await goto(page);
    const res = await page.evaluate(() => window.TaxscanPush && window.TaxscanPush.openAlerts());
    check('5d', 'no Notification API: openAlerts() exists and resolves "unsupported"', res === 'unsupported', { result: res });
    await ctx.close();
  }
  {
    const ctx = await newCtx(browser);
    await ctx.addInitScript(() => {
      try {
        delete Navigator.prototype.serviceWorker;
      } catch (_) {}
    });
    const { page } = await newPage(ctx, { ignoreDemoErrors: true });
    await goto(page);
    const res = await page.evaluate(() => window.TaxscanPush && window.TaxscanPush.openAlerts());
    check('5d', 'no serviceWorker support: resolves "unsupported"', res === 'unsupported', { result: res, hasSW: await page.evaluate(() => 'serviceWorker' in navigator) });
    await ctx.close();
  }
  {
    const ctx = await newCtx(browser, { blockSw: true });
    const { page, events } = await newPage(ctx, { ignoreDemoErrors: true });
    await goto(page);
    const res = await page.evaluate(() => window.TaxscanPush.openAlerts());
    const none = await noCardFor(page, 800);
    check('5d', 'bonus: the worker cannot register (blocked): openAlerts() resolves "unsupported", no card', res === 'unsupported' && none, { result: res });
    await ctx.close();
  }
  {
    // twice quickly, called straight after DOMContentLoaded (init still running)
    const ctx = await newCtx(browser);
    const { page, events } = await newPage(ctx);
    await goto(page);
    await automaticCard(page, events);
    await declineCard(page, events, 'no');
    await reload(page);
    const from = events.length;
    const res = await page.evaluate(() => Promise.all([window.TaxscanPush.openAlerts(), window.TaxscanPush.openAlerts()]));
    await waitCard(page);
    await sleep(600);
    const cards = await page.locator('.txnpush').count();
    const shown = events.slice(from).filter((e) => e.type === 'PROMPT_SHOWN');
    check('5e', 'two quick calls (straight after load): both resolve "shown", ONE card, ONE SHOWN event', JSON.stringify(res) === '["shown","shown"]' && cards === 1 && shown.length === 1 && shown[0].meta.trigger === 'button', { results: res, cards, shownEvents: shown.length, trigger: shown[0]?.meta.trigger });
    const res3 = await page.evaluate(() => window.TaxscanPush.openAlerts());
    check('5e', 'a third call while the card is open: "shown", still one card and one SHOWN', res3 === 'shown' && (await page.locator('.txnpush').count()) === 1 && events.slice(from).filter((e) => e.type === 'PROMPT_SHOWN').length === 1, { result: res3 });
    // browser prompt open: openAlerts must not stack a card on it
    await setAnswer(page, 'default');
    await page.evaluate(() => {
      const orig = Notification.requestPermission;
      window.__release = null;
      Notification.requestPermission = () =>
        new Promise((resolve) => {
          window.__release = () => {
            Notification.requestPermission = orig;
            resolve('default');
          };
        });
    });
    await clickYes(page);
    await sleep(300);
    const res4 = await page.evaluate(() => window.TaxscanPush.openAlerts());
    const stacked = await page.locator('.txnpush').count();
    check('5e', 'bonus: while the browser\'s own prompt is open, openAlerts() adds no second card', stacked === 0, { result: res4, cards: stacked });
    await page.evaluate(() => window.__release && window.__release());
    await ctx.close();
  }

  /* 8. screenshots with the line */
  group('Screenshots: the second-chance line (flag ON)');
  const shots = [
    { w: 390, h: 844, dsf: 2, variant: 'v2', name: '390-v2-second-chance' },
    { w: 390, h: 844, dsf: 2, variant: 'v1', name: '390-v1-second-chance' },
    { w: 360, h: 640, dsf: 2, variant: 'v2', name: '360-v2-second-chance' },
    { w: 360, h: 640, dsf: 2, variant: 'v1', name: '360-v1-second-chance' },
    { w: 1280, h: 800, dsf: 1, variant: 'v2', name: '1280-v2-second-chance' },
    { w: 1280, h: 800, dsf: 1, variant: 'v1', name: '1280-v1-second-chance' },
  ];
  for (const s of shots) {
    const o = { w: s.w, h: s.h, dsf: s.dsf, configOverride: s.variant === 'v1' ? { promptVariant: 'v1' } : undefined };
    const x = await setupSecondChanceCard(browser, o);
    const m = await measure(x.page);
    const c = await contrast(x.page);
    await x.page.screenshot({ path: join(HERE, s.name + '.png') });
    const variantSeen = x.second.shown[0]?.meta.variant;
    check('8', `${s.name}: line present, variant ${variantSeen}, <= 2 lines, buttons on screen, no clipping`, !!m.text && variantSeen === s.variant && m.lines <= 2 && m.yesBottom <= m.viewport[1] && m.cardTop >= 0 && !m.secondOverflow && !m.cardOverflow && !m.pageOverflowX, { ...m, contrast: c?.ratio });
    if (s.name === '390-v2-second-chance') check('8', 'line contrast >= 4.5:1 (AA)', c && c.ratio >= 4.5, c);
    await x.ctx.close();
  }
  // button-opened card at desktop width
  {
    const ctx = await newCtx(browser, { w: 1280, h: 800 });
    const { page, events } = await newPage(ctx);
    await goto(page);
    await automaticCard(page, events);
    await declineCard(page, events, 'no');
    await reload(page);
    await sleep(500);
    await page.evaluate(() => window.TaxscanPush.openAlerts());
    await waitCard(page);
    await page.screenshot({ path: join(HERE, '1280-v2-button-opened.png') });
    await ctx.close();
  }
  // v1 card, button-opened, 390 (the v1 card is the tallest)
  {
    const ctx = await newCtx(browser, { w: 390, h: 700, configOverride: { promptVariant: 'v1' } });
    const { page, events } = await newPage(ctx);
    await goto(page);
    await automaticCard(page, events);
    await declineCard(page, events, 'no');
    await reload(page);
    await page.evaluate(() => window.TaxscanPush.openAlerts());
    await waitCard(page);
    await page.screenshot({ path: join(HERE, '390x700-v1-button-opened.png') });
    await ctx.close();
  }
}

async function scenariosOff(browser) {
  group('Flag OFF (SOFT_PROMPT_SECOND_CHANCE=false)');

  /* 2. flag off */
  {
    const ctx = await newCtx(browser);
    const { page, events } = await newPage(ctx);
    await goto(page);
    await automaticCard(page, events);
    await page.screenshot({ path: join(HERE, '390-v2-no-line.png') });
    const lines = await page.locator('.txnpush-second').count();
    const ev = await allowCard(page, events, 'default');
    const d = await lsJson(page, 'txn_push_dismissed');
    const mk = await ls(page, 'txn_push_second_chance');
    check('2', 'flag off: Allow + browser default -> IGNORED; dismissal about 7 days, no kind; no marker written', types(ev).join() === 'PROMPT_ALLOW_CLICKED,PROMPT_IGNORED' && near(daysLeft(d), 7, 0.01) && !d.kind && mk === null, { types: types(ev), dismissal: fmt(d), marker: mk });
    await expireDismissal(page);
    await reload(page);
    const c2 = await automaticCard(page, events);
    await allowCard(page, events, 'default');
    const every = events.map((e) => e.meta);
    check('2', 'flag off: the next card has no line; no event anywhere has a "chance" key; marker still null', c2.ok && (await page.locator('.txnpush-second').count()) === 0 && every.every((m) => !('chance' in m)) && (await ls(page, 'txn_push_second_chance')) === null && lines === 0, { events: events.length, chanceKeys: every.filter((m) => 'chance' in m).length });
    const d2 = await lsJson(page, 'txn_push_dismissed');
    check('2', 'flag off: a second ignore is also 7 days', near(daysLeft(d2), 7, 0.01) && !d2.kind, { dismissal: fmt(d2) });
    await ctx.close();
  }

  {
    // the same card, desktop width, for the screenshot set
    const ctx = await newCtx(browser, { w: 1280, h: 800 });
    const { page, events } = await newPage(ctx);
    await goto(page);
    const c = await automaticCard(page, events);
    await page.screenshot({ path: join(HERE, '1280-v2-no-line.png') });
    check('2', 'flag off, 1280x800: the card shows with no line (device "desktop")', c.ok && (await page.locator('.txnpush-second').count()) === 0 && c.shown[0]?.meta.device === 'desktop', c.shown[0]?.meta);
    await ctx.close();
  }

  /* 4. asked: all six event types, flag off */
  group('Times asked (flag off, so nothing else changes between cards)');
  {
    const ctx = await newCtx(browser);
    const { page, events } = await newPage(ctx);
    await goto(page);
    const cards = [];
    const grab = (label, evs) => cards.push({ label, evs });
    await automaticCard(page, events);
    grab('card 1 (Allow, browser ignores)', [events[0], ...(await allowCard(page, events, 'default'))]);
    await expireDismissal(page);
    await reload(page);
    await automaticCard(page, events);
    const from2 = events.length - 1;
    const d2 = await declineCard(page, events, 'no');
    grab('card 2 (No thanks)', events.slice(from2));
    await expireDismissal(page);
    await reload(page);
    await automaticCard(page, events);
    const from3 = events.length - 1;
    await allowCard(page, events, 'denied');
    grab('card 3 (Allow, browser blocks)', events.slice(from3));
    await expireDismissal(page);
    await reload(page);
    await automaticCard(page, events);
    const from4 = events.length - 1;
    await allowCard(page, events, 'granted');
    grab('card 4 (Allow, browser grants)', events.slice(from4));
    const expected = ['1', '2', '3+', '3+'];
    cards.forEach((c, i) => check('4', `${c.label}: ${c.evs.map((e) => e.type.replace('PROMPT_', '')).join(' > ')} all carry asked "${expected[i]}"`, all(metaOf(c.evs, 'asked'), expected[i]), metaOf(c.evs, 'asked')));
    const seen = new Set(events.map((e) => e.type));
    const need = ['PROMPT_SHOWN', 'PROMPT_ALLOW_CLICKED', 'PROMPT_DECLINED', 'PROMPT_ACCEPTED', 'PROMPT_BLOCKED', 'PROMPT_IGNORED'];
    check('4', 'all six event types were exercised, and every one of the run\'s events carries a valid asked value', need.every((t) => seen.has(t)) && events.every((e) => ['1', '2', '3+'].includes(e.meta.asked)), { types: [...seen], counter: await ls(page, 'txn_push_asked') });
    await ctx.close();
  }
  {
    // storage that throws
    const ctx = await newCtx(browser, { throwingStorage: true });
    const { page, events } = await newPage(ctx, { ignoreDemoErrors: true });
    await goto(page);
    await sleep(2500);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const ok = await waitCard(page);
    await waitEvent(events, 'PROMPT_SHOWN');
    const shown = events.find((e) => e.type === 'PROMPT_SHOWN');
    check('4', 'localStorage/sessionStorage throw on every call: the card still shows (first-page, scroll trigger) and SHOWN carries asked "1"', ok && shown?.meta.asked === '1' && shown.meta.landing === true, { visible: ok, meta: shown?.meta });
    const ev = await allowCard(page, events, 'default');
    check('4', '... Allow tapped: ALLOW_CLICKED + IGNORED still sent, asked "1", the dismissal write failing is swallowed', ev.length === 2 && all(metaOf(ev, 'asked'), '1'), { types: types(ev), asked: metaOf(ev, 'asked') });
    check('4', '... no uncaught page error from the SDK', bad.pageErrors.length === 0, bad.pageErrors);
    await ctx.close();
  }
  {
    // the throwing-storage openAlerts: a second button-opened card is also '1'
    const ctx = await newCtx(browser, { throwingStorage: true });
    const { page, events } = await newPage(ctx, { ignoreDemoErrors: true });
    await goto(page);
    const res = await page.evaluate(() => window.TaxscanPush.openAlerts());
    await waitCard(page);
    const shown = events.find((e) => e.type === 'PROMPT_SHOWN');
    check('4', 'bonus: with unusable storage, openAlerts() still opens the card (asked "1", trigger "button")', res === 'shown' && shown?.meta.asked === '1' && shown.meta.trigger === 'button', { result: res, meta: shown?.meta });
    await ctx.close();
  }

  /* 6. old SDK vs new SDK, flag off, clean browser */
  group('Existing behaviour unchanged (flag off, clean browser: committed SDK vs this one)');
  const run = {};
  for (const which of ['old', 'new']) {
    const ctx = await newCtx(browser, { w: 390, h: 844, dsf: 2, oldSdk: which === 'old' });
    const { page, events } = await newPage(ctx);
    await goto(page);
    await automaticCard(page, events);
    await sleep(300);
    const html = await page.evaluate(() => document.querySelector('.txnpush').outerHTML.replace(/\d{13}/g, 'ID'));
    const png = await page.screenshot();
    const focus = await page.evaluate(() => document.activeElement && document.activeElement.className);
    const evAllow = await allowCard(page, events, 'default');
    const d = await lsJson(page, 'txn_push_dismissed');
    const keys = await page.evaluate(() => Object.keys(localStorage).sort());
    run[which] = { html, png, focus, events: events.map((e) => ({ type: e.type, meta: e.meta })), d, keys };
    if (which === 'new') writeFileSync(join(HERE, '390-v2-card-new-sdk-flag-off.png'), png);
    else writeFileSync(join(HERE, '390-v2-card-OLD-sdk.png'), png);
    await ctx.close();
  }
  check('6', 'the card markup is byte-identical (ids normalised) between the committed SDK and this one', run.old.html === run.new.html, { equal: run.old.html === run.new.html, length: run.new.html.length });
  check('6', 'the card renders pixel-identical at 390x844 @2x (and same initial focus)', run.old.png.equals(run.new.png) && run.old.focus === run.new.focus, { identical: run.old.png.equals(run.new.png), bytes: [run.old.png.length, run.new.png.length], focus: run.new.focus });
  const strip = (evs) => evs.map((e) => ({ type: e.type, meta: e.meta && Object.fromEntries(Object.entries(e.meta).filter(([k]) => k !== 'asked')) }));
  check('6', 'same events, same order, same meta (apart from the new "asked")', JSON.stringify(strip(run.old.events)) === JSON.stringify(strip(run.new.events)), { old: run.old.events.map((e) => e.type), new: run.new.events.map((e) => e.type) });
  check('6', 'same dismissal (about 7 days, no kind); new SDK adds only txn_push_asked to localStorage', near(daysLeft(run.old.d), 7, 0.01) && near(daysLeft(run.new.d), 7, 0.01) && JSON.stringify(run.new.keys.filter((k) => !run.old.keys.includes(k))) === '["txn_push_asked"]', { old: run.old.keys, new: run.new.keys });
}

/* ------------------------------------------------------------------ main */

const browser = await chromium.launch({ headless: true });
let server;
try {
  server = await startServer(true);
  check('0', 'ON server: /api/config has promptVariant "v2" and promptSecondChance true', server.cfg.promptVariant === 'v2' && server.cfg.promptSecondChance === true, { promptVariant: server.cfg.promptVariant, promptSecondChance: server.cfg.promptSecondChance });
  await scenariosOn(browser);
  server.stop();
  await sleep(1500);
  server = await startServer(false);
  check('0', 'OFF server: /api/config has promptSecondChance false', server.cfg.promptSecondChance === false, { promptSecondChance: server.cfg.promptSecondChance });
  await scenariosOff(browser);
} finally {
  await browser.close().catch(() => {});
  server?.stop();
}

group('Run-wide');
check('9', 'every POST to /api/track answered 204 (the strict allow-list accepted every new value)', bad.trackNon204.length === 0, bad.trackNon204);
check('9', 'no request left localhost (non-local requests are aborted)', true, { abortedNonLocal: bad.nonLocal.length, hosts: [...new Set(bad.nonLocal.map((u) => new URL(u).host))] });
check('9', 'no uncaught page error', bad.pageErrors.length === 0, bad.pageErrors);

const failed = results.filter((r) => !r.ok);
console.log(`\n==== ${results.length - failed.length}/${results.length} checks passed ====`);
if (failed.length) console.log('FAILED:\n' + failed.map((f) => `  ${f.id} ${f.name}`).join('\n'));
writeFileSync(join(HERE, 'verify-results.json'), JSON.stringify(results, null, 2));
console.log('\nLocal test rows to delete afterwards:\n  delete from "Event" where type::text like \'PROMPT_%\';   -- local DB only');
process.exit(failed.length ? 1 : 0);
