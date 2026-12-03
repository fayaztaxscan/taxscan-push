/**
 * Soft-prompt v2 + funnel tracking (2026-10-15).
 *
 * - The SDK's arming rules (`promptTriggers`, a pure function exposed through
 *   the same __TAXSCAN_PUSH_TESTS_ENABLE__ hook cutover.test uses): v1 never
 *   asks on a reader's first page; v2 may, but only after real engagement.
 * - /api/track accepts the new funnel steps with a closed set of context tags
 *   and rejects anything free-form; /api/config tells the SDK which variant.
 */
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import request from 'supertest';
import { createApp } from '../app';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';

type Trigger = { kind: string; ms?: number; ratio?: number };
type ScrollState = { ratio: number; scrollTop: number; clientHeight: number; scrollHeight: number; sawInput: boolean };
type Internals = {
  promptTriggers: (isLanding: boolean, variant: string) => Trigger[];
  scrollShouldShow: (realScroll: boolean, s: ScrollState) => boolean;
  isRealScrollInput: (type: string, isTrusted: boolean, key?: string) => boolean;
  visibleOk: (realScroll: boolean, visibilityState: string) => boolean;
  ignoreWait: (on: boolean, state: string | null, normalDays: number) => { days: number; kind: string | null; nextState: string | null };
  cardChanceFor: (on: boolean, state: string | null, trigger: string) => { chance: string | null; nextState: string | null };
  askedLabel: (n: number) => string;
  bumpAsked: (store: unknown) => string;
  openAlertsOutcome: (permission: string, busy: boolean) => string;
};

function loadSdk(without?: 'Notification' | 'serviceWorker'): Internals {
  return loadSdkSandbox(without).__taxscanPushTest__ as Internals;
}

/** The SDK run in a bare sandbox (no DOM). `without` removes one browser feature, as an unsupported browser would. */
function loadSdkSandbox(without?: 'Notification' | 'serviceWorker'): Record<string, unknown> & { __taxscanPushTest__: unknown; TaxscanPush?: { openAlerts: () => Promise<string> } } {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'taxscan-push.js'), 'utf8');
  const noop = () => undefined;
  const sandbox: Record<string, unknown> = {
    console: { log: noop, warn: noop, error: noop },
    setTimeout, clearTimeout, Promise, URL, JSON, Date, Math, Object, Array, String, Number, Boolean, RegExp, Error,
    __TAXSCAN_PUSH_TESTS_ENABLE__: true,
    TAXSCAN_PUSH_CONFIG: { apiBase: 'http://localhost:3000' },
    PushManager: function () {},
    Notification: { permission: 'default', requestPermission: () => Promise.resolve('default') },
    navigator: { serviceWorker: { register: () => Promise.resolve({}), ready: Promise.resolve({}) } },
    document: { readyState: 'complete', addEventListener: noop },
    location: { origin: 'http://localhost:3000' },
    addEventListener: noop,
  };
  if (without === 'Notification') delete sandbox.Notification;
  if (without === 'serviceWorker') sandbox.navigator = {};
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox as Record<string, unknown> & { __taxscanPushTest__: unknown; TaxscanPush?: { openAlerts: () => Promise<string> } };
}

describe('SDK prompt arming (promptTriggers)', () => {
  const { promptTriggers } = loadSdk();
  const kinds = (t: Trigger[]) => t.map((x) => x.kind);

  it('v1 never asks on the first page of a visit', () => {
    expect(promptTriggers(true, 'v1')).toEqual([]);
  });

  it('v2 asks on a first page only after engagement: 60% scroll or 45 s', () => {
    const t = promptTriggers(true, 'v2');
    expect(kinds(t).sort()).toEqual(['dwell', 'scroll']);
    expect(t.find((x) => x.kind === 'dwell')?.ms).toBe(45000);
    expect(t.find((x) => x.kind === 'scroll')?.ratio).toBe(0.6);
    expect(kinds(t)).not.toContain('second-page');
  });

  it('a later page uses the original triggers in both variants', () => {
    for (const v of ['v1', 'v2']) {
      const t = promptTriggers(false, v);
      expect(kinds(t)).toEqual(['second-page', 'dwell', 'scroll']);
      expect(t[0].ms).toBe(2000);
      expect(t[1].ms).toBe(30000);
      expect(t[2].ratio).toBe(0.5);
    }
  });
});

describe('SDK real-scroll rules (SOFT_PROMPT_REAL_SCROLL)', () => {
  const { scrollShouldShow, isRealScrollInput, visibleOk } = loadSdk();
  // A 800px window on a 4000px page, scrolled to 2800px (70%).
  const base: ScrollState = { ratio: 0.6, scrollTop: 2800, clientHeight: 800, scrollHeight: 4000, sawInput: true };

  it('flag off: today\'s rule exactly (ratio only, no input needed, tiny pages pass)', () => {
    expect(scrollShouldShow(false, { ...base, sawInput: false })).toBe(true);
    // 1.2 windows tall, scrolled to the bottom: ratio 1.0 passes today.
    expect(scrollShouldShow(false, { ratio: 0.6, scrollTop: 160, clientHeight: 800, scrollHeight: 960, sawInput: false })).toBe(true);
    expect(scrollShouldShow(false, { ...base, scrollTop: 1000 })).toBe(false); // 31% < 60%
    expect(scrollShouldShow(false, { ...base, scrollHeight: 800 })).toBe(false); // nothing to scroll
  });

  it('flag on: no show without a prior trusted input', () => {
    expect(scrollShouldShow(true, { ...base, sawInput: false })).toBe(false);
  });

  it('flag on: after input, shows at >=60% AND >=1 window AND page >=2 windows', () => {
    expect(scrollShouldShow(true, base)).toBe(true);
    expect(scrollShouldShow(true, { ...base, scrollTop: 1500 })).toBe(false); // 47% < 60%
    // 60% reached but under one window scrolled: 1.9-window page, top 700 < 800... ratio 700/(1520-800)=0.97
    expect(scrollShouldShow(true, { ratio: 0.6, scrollTop: 700, clientHeight: 800, scrollHeight: 1520, sawInput: true })).toBe(false);
    // exactly 2 windows tall, scrolled one full window (= bottom): allowed
    expect(scrollShouldShow(true, { ratio: 0.6, scrollTop: 800, clientHeight: 800, scrollHeight: 1600, sawInput: true })).toBe(true);
  });

  it('flag on: a page 1.2 windows tall never shows by scroll', () => {
    for (let top = 0; top <= 160; top += 20) {
      expect(scrollShouldShow(true, { ratio: 0.6, scrollTop: top, clientHeight: 800, scrollHeight: 960, sawInput: true })).toBe(false);
    }
  });

  it('counts only trusted wheel / touchmove / pointerdown and scroll keys', () => {
    expect(isRealScrollInput('wheel', true)).toBe(true);
    expect(isRealScrollInput('touchmove', true)).toBe(true);
    expect(isRealScrollInput('pointerdown', true)).toBe(true);
    for (const k of ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', ' ', 'Home', 'End']) expect(isRealScrollInput('keydown', true, k)).toBe(true);
    expect(isRealScrollInput('keydown', true, 'a')).toBe(false);
    expect(isRealScrollInput('wheel', false)).toBe(false); // dispatchEvent / script
    expect(isRealScrollInput('scroll', true)).toBe(false);
  });

  it('hidden tab: flag on blocks every trigger until visible; flag off never blocks', () => {
    expect(visibleOk(true, 'hidden')).toBe(false);
    expect(visibleOk(true, 'prerender')).toBe(false);
    expect(visibleOk(true, 'visible')).toBe(true);
    expect(visibleOk(false, 'hidden')).toBe(true);
  });
});

describe('SDK second chance, times asked and the button entry (brief 2026-12-03-prompt-second-chance)', () => {
  const sdk = loadSdk();
  /** A localStorage look-alike. */
  const memoryStore = (seed: Record<string, string> = {}) => {
    const m = new Map(Object.entries(seed));
    return { getItem: (k: string) => (m.has(k) ? m.get(k)! : null), setItem: (k: string, v: string) => void m.set(k, v), dump: () => Object.fromEntries(m) };
  };

  it('ignoreWait: flag on and never ignored before = ONE day, once; a second ignore and the flag off = the normal wait', () => {
    expect(sdk.ignoreWait(true, null, 7)).toEqual({ days: 1, kind: 'ignored', nextState: 'pending' });
    expect(sdk.ignoreWait(true, 'pending', 7)).toEqual({ days: 7, kind: null, nextState: 'pending' });
    expect(sdk.ignoreWait(true, 'used', 7)).toEqual({ days: 7, kind: null, nextState: 'used' });
    expect(sdk.ignoreWait(true, 'garbage', 7).days).toBe(1); // an unreadable marker counts as "never ignored"
    expect(sdk.ignoreWait(false, null, 7)).toEqual({ days: 7, kind: null, nextState: null }); // flag off: exactly today
    expect(sdk.ignoreWait(false, 'pending', 7)).toEqual({ days: 7, kind: null, nextState: 'pending' });
    expect(sdk.ignoreWait(true, null, 3).days).toBe(1);
    expect(sdk.ignoreWait(true, 'used', 3).days).toBe(3); // the site's own dismissDays setting still rules the normal wait
  });

  it('cardChanceFor: only the first AUTOMATIC card after an ignore is the second chance; the site button never uses it up', () => {
    for (const trigger of ['second-page', 'dwell', 'scroll', 'manual']) {
      expect(sdk.cardChanceFor(true, 'pending', trigger)).toEqual({ chance: 'second', nextState: 'used' });
    }
    expect(sdk.cardChanceFor(true, 'pending', 'button')).toEqual({ chance: null, nextState: 'pending' });
    expect(sdk.cardChanceFor(true, null, 'dwell')).toEqual({ chance: null, nextState: null });
    expect(sdk.cardChanceFor(true, 'used', 'dwell')).toEqual({ chance: null, nextState: 'used' });
    expect(sdk.cardChanceFor(false, 'pending', 'dwell')).toEqual({ chance: null, nextState: 'pending' }); // flag off: never a second-chance card
  });

  it('askedLabel and bumpAsked: 1, 2, then 3+ (and 3+ for ever after)', () => {
    expect([0, 1, 2, 3, 4, 99].map(sdk.askedLabel)).toEqual(['1', '1', '2', '3+', '3+', '3+']);
    const store = memoryStore();
    expect([1, 2, 3, 4, 5].map(() => sdk.bumpAsked(store))).toEqual(['1', '2', '3+', '3+', '3+']);
    expect(store.dump()).toEqual({ txn_push_asked: '5' }); // one small integer: no id, no list of times
  });

  it('bumpAsked: missing, unreadable or corrupt storage counts as the first card', () => {
    expect(sdk.bumpAsked(null)).toBe('1');
    expect(sdk.bumpAsked(undefined)).toBe('1');
    const throwingRead = { getItem: () => { throw new Error('SecurityError'); }, setItem: () => undefined };
    expect(sdk.bumpAsked(throwingRead)).toBe('1');
    const throwingWrite = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } };
    expect([1, 2, 3].map(() => sdk.bumpAsked(throwingWrite))).toEqual(['1', '1', '1']); // cannot persist, so cannot count: stays '1'
    expect(sdk.bumpAsked(memoryStore({ txn_push_asked: 'abc' }))).toBe('1');
    expect(sdk.bumpAsked(memoryStore({ txn_push_asked: '-5' }))).toBe('1');
    expect(sdk.bumpAsked(memoryStore({ txn_push_asked: '' }))).toBe('1');
    expect(sdk.bumpAsked(memoryStore({ txn_push_asked: '2' }))).toBe('3+');
  });

  it('openAlertsOutcome: granted = already_on, denied = blocked, otherwise show (or shown when a card or the browser prompt is already up)', () => {
    expect(sdk.openAlertsOutcome('granted', false)).toBe('already_on');
    expect(sdk.openAlertsOutcome('granted', true)).toBe('already_on');
    expect(sdk.openAlertsOutcome('denied', false)).toBe('blocked');
    expect(sdk.openAlertsOutcome('denied', true)).toBe('blocked');
    expect(sdk.openAlertsOutcome('default', false)).toBe('show');
    expect(sdk.openAlertsOutcome('default', true)).toBe('shown');
  });

  it('a browser with no Notification or no service worker still gets TaxscanPush.openAlerts(), which answers "unsupported"', async () => {
    for (const missing of ['Notification', 'serviceWorker'] as const) {
      const sb = loadSdkSandbox(missing);
      expect(typeof sb.TaxscanPush?.openAlerts).toBe('function');
      await expect(sb.TaxscanPush!.openAlerts()).resolves.toBe('unsupported');
    }
  });

  it('the debug calls are still there', () => {
    const sb = loadSdkSandbox();
    // supported browser, test hook on: init is skipped, but the public object is built
    const api = sb.TaxscanPush as unknown as Record<string, unknown>;
    for (const name of ['resetDismissed', 'resetPageCounter', 'showPromptNow', 'getState', 'openAlerts']) expect(typeof api[name]).toBe('function');
  });
});

/**
 * The SDK's real boot (init + `ready`) in a sandbox with a stub DOM: records the window listeners and timers that arming
 * adds, every fetch the SDK makes, and what it appends to <body>. Timers are recorded, never run. A later page of the visit
 * (pages counter already 1), so both variants arm second-page + dwell + scroll.
 */
function bootSdk(opts: { permission: string; config: Record<string, unknown> }) {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'taxscan-push.js'), 'utf8');
  const noop = () => undefined;
  const store = (init: Record<string, string> = {}) => {
    const m = new Map(Object.entries(init));
    return { getItem: (k: string) => (m.has(k) ? m.get(k)! : null), setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k) };
  };
  const el = (): Record<string, unknown> => ({
    classList: { add: noop, remove: noop }, style: {}, innerHTML: '', textContent: '',
    setAttribute: noop, getAttribute: () => null, addEventListener: noop, removeEventListener: noop, appendChild: noop,
    querySelector: () => el(), querySelectorAll: () => [], focus: noop, remove: noop,
  });
  const windowListeners: string[] = [];
  const timers: number[] = [];
  const fetches: { url: string; body: Record<string, unknown> | null }[] = [];
  const appended: unknown[] = [];
  const subscribed: unknown[] = [];
  const registration = {
    pushManager: {
      getSubscription: () => Promise.resolve(null),
      subscribe: (o: unknown) => { subscribed.push(o); return Promise.resolve({ toJSON: () => ({ endpoint: 'https://push.example/x' }) }); },
    },
  };
  const sandbox: Record<string, unknown> = {
    console: { log: noop, warn: noop, error: noop },
    setTimeout: (_fn: unknown, ms: number) => { timers.push(ms); return timers.length; }, clearTimeout: noop,
    Promise, URL, JSON, Date, Math, Object, Array, String, Number, Boolean, RegExp, Error, Uint8Array,
    atob: (s: string) => Buffer.from(s, 'base64').toString('binary'),
    __TAXSCAN_PUSH_TESTS_ENABLE__: true,
    TAXSCAN_PUSH_CONFIG: { apiBase: 'http://localhost:3000', ...opts.config },
    PushManager: function () {},
    Notification: { permission: opts.permission, requestPermission: () => Promise.resolve('default') },
    navigator: { userAgent: 'jest', serviceWorker: { register: () => Promise.resolve(registration), ready: Promise.resolve(registration) } },
    document: {
      readyState: 'complete', visibilityState: 'visible', addEventListener: noop, removeEventListener: noop,
      getElementById: () => null, createElement: () => el(), head: el(), activeElement: null,
      body: { appendChild: (x: unknown) => void appended.push(x) },
      documentElement: { scrollTop: 0, clientHeight: 800, scrollHeight: 4000 },
    },
    location: { origin: 'http://localhost:3000' },
    localStorage: store(),
    sessionStorage: store({ txn_push_pages: '1' }),
    requestAnimationFrame: noop,
    innerWidth: 1280,
    addEventListener: (name: string) => void windowListeners.push(name),
    removeEventListener: noop,
    fetch: (url: string, init?: { body?: string }) => {
      fetches.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      const json = url.endsWith('/api/config')
        ? { vapidPublicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U', promptVariant: 'v2' }
        : {};
      return Promise.resolve({ json: () => Promise.resolve(json) });
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const hook = sandbox.__taxscanPushTest__ as { boot: () => void };
  const api = sandbox.TaxscanPush as { openAlerts: () => Promise<string> };
  const tracked = (type: string) => fetches.filter((f) => f.url.endsWith('/api/track') && f.body?.type === type);
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  return { hook, api, windowListeners, timers, fetches, appended, subscribed, tracked, settle };
}

describe('SDK autoPrompt: false (brief 2026-12-03-sdk-auto-prompt-off)', () => {
  it('default (key absent) arms the automatic card as before: scroll listener + second-page and dwell timers', async () => {
    const sb = bootSdk({ permission: 'default', config: {} });
    sb.hook.boot();
    await sb.settle();
    expect(sb.windowListeners).toContain('scroll');
    expect(sb.timers).toEqual(expect.arrayContaining([2000, 30000]));
  });

  it('only the exact value false switches it off: "false", 0 and null still arm', async () => {
    for (const v of ['false', 0, null]) {
      const sb = bootSdk({ permission: 'default', config: { autoPrompt: v } });
      sb.hook.boot();
      await sb.settle();
      expect(sb.windowListeners).toContain('scroll');
    }
  });

  it('autoPrompt: false arms nothing and shows nothing on its own', async () => {
    const sb = bootSdk({ permission: 'default', config: { autoPrompt: false } });
    sb.hook.boot();
    await sb.settle();
    expect(sb.windowListeners).not.toContain('scroll');
    expect(sb.timers).toEqual([]);
    expect(sb.tracked('PROMPT_SHOWN')).toHaveLength(0);
    expect(sb.appended).toHaveLength(0);
  });

  it('autoPrompt: false — openAlerts() still answers "shown", puts the card on screen and tracks trigger "button"', async () => {
    const sb = bootSdk({ permission: 'default', config: { autoPrompt: false } });
    sb.hook.boot();
    await expect(sb.api.openAlerts()).resolves.toBe('shown');
    expect(sb.appended).toHaveLength(1);
    const shown = sb.tracked('PROMPT_SHOWN');
    expect(shown).toHaveLength(1);
    expect((shown[0].body!.meta as Record<string, unknown>).trigger).toBe('button');
    expect(sb.windowListeners).not.toContain('scroll');
  });

  it('autoPrompt: false on a granted browser still runs the silent recapture', async () => {
    const sb = bootSdk({ permission: 'granted', config: { autoPrompt: false } });
    sb.hook.boot();
    await sb.settle();
    expect(sb.subscribed).toHaveLength(1);
    const sub = sb.fetches.filter((f) => f.url.endsWith('/api/subscribe'));
    expect(sub).toHaveLength(1);
    expect(sub[0].body!.source).toBe('recapture');
    expect(sb.tracked('PROMPT_SHOWN')).toHaveLength(0);
    await expect(sb.api.openAlerts()).resolves.toBe('already_on');
  });
});

describe('funnel tracking API', () => {
  const app = createApp();
  const created: string[] = [];
  afterAll(async () => {
    if (created.length) await prisma.event.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
  });

  it('stores each new funnel step with its context tags', async () => {
    const since = new Date();
    const steps = ['PROMPT_ALLOW_CLICKED', 'PROMPT_DECLINED', 'PROMPT_BLOCKED', 'PROMPT_IGNORED'] as const;
    for (const type of steps) {
      const meta = { device: 'mobile', landing: true, variant: 'v2', trigger: 'scroll', ...(type === 'PROMPT_DECLINED' ? { how: 'no' } : {}) };
      await request(app).post('/api/track').send({ type, meta }).expect(204);
    }
    const rows = await prisma.event.findMany({ where: { type: { in: [...steps] }, createdAt: { gte: since } } });
    created.push(...rows.map((r) => r.id));
    expect(rows.map((r) => r.type).sort()).toEqual([...steps].sort());
    const declined = rows.find((r) => r.type === 'PROMPT_DECLINED');
    expect(declined?.meta).toEqual({ device: 'mobile', landing: true, variant: 'v2', trigger: 'scroll', how: 'no' });
  });

  it('rejects free-form or out-of-set context (public endpoint)', async () => {
    await request(app).post('/api/track').send({ type: 'PROMPT_SHOWN', meta: { page: '/some/url' } }).expect(400);
    await request(app).post('/api/track').send({ type: 'PROMPT_SHOWN', meta: { device: 'tablet' } }).expect(400);
    await request(app).post('/api/track').send({ type: 'PROMPT_DECLINED', meta: { how: 'swipe' } }).expect(400);
  });

  it('still accepts the original bare events (older SDKs in browser caches)', async () => {
    const t0 = new Date(Date.now() - 5000);
    await request(app).post('/api/track').send({ type: 'PROMPT_SHOWN' }).expect(204);
    // QA 2026-10-23: a bare PROMPT_SHOWN (no subscriber, no campaign) was left in the dev DB on every run.
    await prisma.event.deleteMany({ where: { type: 'PROMPT_SHOWN', subscriberId: null, campaignId: null, meta: { equals: Prisma.DbNull }, createdAt: { gte: t0 } } });
  });

  it('/api/config tells the SDK which prompt to show (v1 unless SOFT_PROMPT_V2)', async () => {
    const res = await request(app).get('/api/config').expect(200);
    expect(res.body.promptVariant).toBe(process.env.SOFT_PROMPT_V2 === 'true' ? 'v2' : 'v1');
    expect(typeof res.body.vapidPublicKey).toBe('string');
  });

  it('/api/config carries promptRealScroll (boolean, off unless SOFT_PROMPT_REAL_SCROLL)', async () => {
    const res = await request(app).get('/api/config').expect(200);
    expect(res.body.promptRealScroll).toBe(process.env.SOFT_PROMPT_REAL_SCROLL === 'true');
    expect(typeof res.body.promptRealScroll).toBe('boolean');
  });

  it('/api/track trigger enum is unchanged: no new value for the real-scroll rule', async () => {
    await request(app).post('/api/track').send({ type: 'PROMPT_SHOWN', meta: { trigger: 'real-scroll' } }).expect(400);
    await request(app).post('/api/track').send({ type: 'PROMPT_SHOWN', meta: { trigger: 'scroll-real' } }).expect(400);
  });

  it('/api/config carries promptSecondChance (boolean, off unless SOFT_PROMPT_SECOND_CHANCE)', async () => {
    const res = await request(app).get('/api/config').expect(200);
    expect(res.body.promptSecondChance).toBe(process.env.SOFT_PROMPT_SECOND_CHANCE === 'true');
    expect(typeof res.body.promptSecondChance).toBe('boolean');
  });

  it('/api/config follows the flag in BOTH directions, and does not leak into the other two prompt fields', async () => {
    const before = env.softPrompt.secondChance;
    try {
      env.softPrompt.secondChance = true;
      const on = await request(app).get('/api/config').expect(200);
      expect(on.body.promptSecondChance).toBe(true);
      env.softPrompt.secondChance = false;
      const off = await request(app).get('/api/config').expect(200);
      expect(off.body.promptSecondChance).toBe(false);
      // the flags are independent: v2 and real-scroll answer as before
      expect(off.body.promptVariant).toBe(process.env.SOFT_PROMPT_V2 === 'true' ? 'v2' : 'v1');
      expect(off.body.promptRealScroll).toBe(process.env.SOFT_PROMPT_REAL_SCROLL === 'true');
    } finally {
      env.softPrompt.secondChance = before;
    }
  });

  it('SOFT_PROMPT_SECOND_CHANCE is read as exactly "true" (default off; "1", "TRUE", "yes" stay off)', () => {
    const read = (value: string | undefined): boolean => {
      const saved = { ...process.env };
      if (value === undefined) delete process.env.SOFT_PROMPT_SECOND_CHANCE;
      else process.env.SOFT_PROMPT_SECOND_CHANCE = value;
      try {
        let out = false;
        jest.isolateModules(() => {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          out = (require('../lib/env') as typeof import('../lib/env')).env.softPrompt.secondChance;
        });
        return out;
      } finally {
        process.env = saved;
      }
    };
    expect(read(undefined)).toBe(false);
    expect(read('')).toBe(false);
    expect(read('false')).toBe(false);
    expect(read('1')).toBe(false);
    expect(read('TRUE')).toBe(false);
    expect(read('true')).toBe(true);
  });

  it('/api/track accepts trigger "button", chance "second" and asked 1 / 2 / 3+ (brief 2026-12-03-prompt-second-chance)', async () => {
    const since = new Date();
    const sent = [
      { type: 'PROMPT_SHOWN', meta: { device: 'mobile', landing: false, variant: 'v2', trigger: 'button', asked: '1' } },
      { type: 'PROMPT_ALLOW_CLICKED', meta: { device: 'mobile', landing: true, variant: 'v2', trigger: 'dwell', chance: 'second', asked: '2' } },
      { type: 'PROMPT_IGNORED', meta: { device: 'desktop', landing: false, variant: 'v1', trigger: 'scroll', chance: 'second', asked: '3+' } },
    ] as const;
    for (const body of sent) await request(app).post('/api/track').send(body).expect(204);
    const rows = await prisma.event.findMany({ where: { type: { in: ['PROMPT_SHOWN', 'PROMPT_ALLOW_CLICKED', 'PROMPT_IGNORED'] }, createdAt: { gte: since }, meta: { path: ['asked'], not: Prisma.DbNull } } });
    created.push(...rows.map((r) => r.id));
    // Compared by event type: Postgres JSONB hands the keys back in its own order, so sorting on the JSON text would not line up.
    const byType = (t: string) => rows.filter((r) => r.type === t).map((r) => r.meta);
    for (const body of sent) expect(byType(body.type)).toEqual([body.meta]);
    expect(rows).toHaveLength(sent.length);
  });

  it('/api/track still rejects anything outside the new set (acceptance 6): trigger "other", asked "4" / 1 / "0", chance "first" / "third"', async () => {
    const bad = [
      { trigger: 'other' },
      { trigger: 'Button' },
      { asked: '4' },
      { asked: '0' },
      { asked: 1 },
      { asked: '3' },
      { asked: '' },
      { chance: 'first' },
      { chance: 'third' },
      { chance: true },
      { chance: '' },
      { how: 'button' },
    ];
    for (const meta of bad) {
      await request(app).post('/api/track').send({ type: 'PROMPT_SHOWN', meta }).expect(400);
    }
  });
});
