import request from 'supertest';
import { createApp } from '../app';
import { env } from '../lib/env';
import { prisma } from '../lib/prisma';
import { ensureAdLink, ensureAdLinks, adLinkKey, goUrl } from '../services/whatsapp/adLinks';
import { LIST_DEADLINE_MS, LIST_SLOW_BODY, ListSlowError, SLOW_LIST_LOG_MS, runList } from '../services/whatsapp/deadline';
import { buildPremiumPostText } from '../services/whatsapp/premium';

/**
 * Brief 2026-12-10-whatsapp-lists-speed: the WhatsApp lists never hang. Acceptance 1 (the tracked-link batch), 2 (the Premium / device lists: fewer queries, the
 * same answer), 3 (the 15 s limit → 503 list_slow, and the work stops) and 4 (the slow-load log line, with no id or title in it).
 *
 * Every query goes through a counting wrapper around the real client (`jest.mock` below), so "N queries" is what the database really received. The wrapper can
 * also delay each query (`counter.delayMs`) to stand in for a slow database. Campaigns live under a unique `test-wls-*` portal; devices are global, so they get
 * unique slugs and are removed afterwards. The lists are read with the bearer token (no session queries to count or delay).
 */
jest.mock('../lib/prisma', () => {
  const actual = jest.requireActual('../lib/prisma');
  const counter = { n: 0, delayMs: 0 };
  type Fn = (...a: unknown[]) => unknown;
  const call = (t: object, fn: Fn, a: unknown[]): unknown => {
    counter.n++;
    // A delay needs a real promise; without one the call is passed through untouched (a Prisma promise, so `$transaction([…])` still accepts it).
    return counter.delayMs > 0 ? new Promise((r) => setTimeout(r, counter.delayMs)).then(() => fn.apply(t, a)) : fn.apply(t, a);
  };
  const wrapDelegate = (d: object) =>
    new Proxy(d, {
      get(t, p, r) {
        const v = Reflect.get(t, p, r);
        return typeof v === 'function' ? (...a: unknown[]) => call(t, v as Fn, a) : v;
      },
    });
  const proxy = new Proxy(actual.prisma, {
    get(t, p) {
      const v = (t as Record<string | symbol, unknown>)[p];
      if (typeof p === 'string' && p.startsWith('$')) {
        return typeof v === 'function' ? (...a: unknown[]) => (p.startsWith('$query') || p.startsWith('$execute') || p === '$transaction' ? call(t, v as Fn, a) : (v as Fn).apply(t, a)) : v;
      }
      return v && typeof v === 'object' ? wrapDelegate(v as object) : v;
    },
  });
  return { ...actual, prisma: proxy, __counter: counter };
});
// eslint-disable-next-line @typescript-eslint/no-var-requires
const counter = (require('../lib/prisma') as { __counter: { n: number; delayMs: number } }).__counter;

const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
jest.spyOn(console, 'warn').mockImplementation(() => undefined);
jest.spyOn(console, 'error').mockImplementation(() => undefined);
const logged = (): string[] => log.mock.calls.map((c) => String(c[0]));

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
const PORTAL = `test-wls-${RUN}`;
const BEARER = { Authorization: `Bearer ${process.env.ADMIN_TOKEN}` };
const HOUR = 3_600_000;
const NOW = new Date(Date.UTC(2026, 11, 5, 4, 30)); // Sat 5 Dec 2026 10:00 IST
const FROM = new Date(NOW.getTime() - 10 * 24 * HOUR);
const ago = (h: number) => new Date(NOW.getTime() - h * HOUR);
const J = (r: { body: unknown }) => r.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What the OLD code (origin/develop 65eafb7, one `ensureAdLink` round trip per promo, sequential follow-ups) needed for the same lists on the same data. */
const OLD_QUERIES = { premiumCold: 26, premiumWarm: 21, deviceCold: 30, deviceWarm: 24 };

let deadlineMs = LIST_DEADLINE_MS;
let slowMs = SLOW_LIST_LOG_MS;
const limits = { listDeadlineMs: () => deadlineMs, slowListMs: () => slowMs };
const app = createApp({
  rateLimit: { publicPerMin: 10000, loginPerMin: 10000 },
  whatsappDevices: { enabled: () => true, clock: () => NOW, portal: () => PORTAL, allPushesFrom: () => FROM, premiumEnabled: () => true, ...limits },
  whatsapp: { enabled: () => true, premiumEnabled: () => true, clock: () => NOW, portal: () => PORTAL, allPushesFrom: () => FROM, ...limits },
});
const get = (path: string) => request(app).get(path).set(BEARER);

const deviceIds: string[] = [];
const campaignIds: string[] = [];
const linkListKeys: string[] = [];
const C: Record<string, string> = {}; // campaign ids by name
const saved = { premium: env.whatsapp.premiumEnabled, devices: env.whatsapp.devicesEnabled, queue: env.whatsapp.queueEnabled, anyLink: env.social.anyLinkFrom };
let abd: { id: string; slug: string; name: string };
let blue: { id: string; slug: string; name: string };

async function seed(name: string, o: { url: string; at: Date; title: string; skip?: string[] }) {
  const c = await prisma.campaign.create({
    data: { portal: PORTAL, title: o.title, body: 'b', url: o.url, target: {} as never, status: 'SENT', categories: ['GST'], createdAt: o.at, lastSentAt: o.at, socialSkip: o.skip ?? [] },
  });
  campaignIds.push(c.id);
  C[name] = c.id;
  return c;
}

/** The six promos of the main dataset, with the hours ago each was pushed. Premium lists five of them (the page is unticked for Premium); Blue lists five (the product 1 is unticked for Blue). */
const PROMOS = [
  { name: 'course1', url: 'https://academy.taxscan.in/course/gstr-9', h: 2, title: 'GSTR-9 course' },
  { name: 'product1', url: 'https://shop.taxscan.in/products/ebook-one', h: 3, title: 'E-book one' },
  { name: 'page1', url: 'https://www.taxscan.in/subscription', h: 6, title: 'Subscribe' },
  { name: 'course2', url: 'https://academy.taxscan.in/course/tds', h: 9, title: 'TDS course' },
  { name: 'product2', url: 'https://shop.taxscan.in/products/ebook-two', h: 14, title: 'E-book two' },
  { name: 'page2', url: 'https://www.taxscan.in/trackers', h: 20, title: 'Trackers' },
];
const ARTICLES = Array.from({ length: 40 }, (_, i) => ({ name: `a${i}`, url: `https://www.taxscan.in/gst/story-number-${i}`, h: 0.5 + i * 1.1, title: `Story ${i}` }));

beforeAll(async () => {
  env.whatsapp.premiumEnabled = true;
  env.whatsapp.devicesEnabled = true;
  env.social.anyLinkFrom = FROM; // a push to a page counts from this time, as in production
  for (const nm of ['abd', 'blue']) {
    const r = await request(app).post('/api/whatsapp-devices').set(BEARER).send({ name: `Dev ${nm} ${RUN}`, slug: `${nm}-${RUN}` });
    expect(r.status).toBe(201);
    deviceIds.push(J(r).device.id);
  }
  abd = { id: deviceIds[0], slug: `abd-${RUN}`, name: `Dev abd ${RUN}` };
  blue = { id: deviceIds[1], slug: `blue-${RUN}`, name: `Dev blue ${RUN}` };
  for (const a of ARTICLES) await seed(a.name, { url: a.url, at: ago(a.h), title: a.title });
  for (const p of PROMOS) {
    await seed(p.name, { url: p.url, at: ago(p.h), title: p.title, skip: p.name === 'product1' ? [`whatsapp_device:${blue.slug}`] : p.name === 'page1' ? ['whatsapp_premium'] : [] });
  }
});

afterAll(async () => {
  counter.delayMs = 0;
  await sleep(100);
  env.whatsapp.premiumEnabled = saved.premium;
  env.whatsapp.devicesEnabled = saved.devices;
  env.whatsapp.queueEnabled = saved.queue;
  env.social.anyLinkFrom = saved.anyLink;
  await prisma.whatsAppAdLink.deleteMany({ where: { OR: [{ campaignId: { in: campaignIds } }, { listKey: { in: linkListKeys } }] } });
  await prisma.whatsAppDevice.deleteMany({ where: { id: { in: deviceIds } } });
  await prisma.campaign.deleteMany({ where: { OR: [{ id: { in: campaignIds } }, { portal: PORTAL }] } });
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
    await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "resourceId" = ANY(${deviceIds}::text[])`;
  });
  await prisma.$disconnect();
});

const codeOf = async (campaignId: string, listKey: string) => (await prisma.whatsAppAdLink.findUnique({ where: { campaignId_listKey: { campaignId, listKey } } }))?.code;
const measure = async <T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }> => {
  counter.n = 0;
  const result = await fn();
  return { result, queries: counter.n };
};
const freshKey = (label: string) => {
  const k = `lst-${label}-${RUN}`;
  linkListKeys.push(k);
  return k;
};

/* ================================================================== */
describe('1. ensureAdLinks: ONE find, ONE createMany, ONE read-back, however many pairs', () => {
  it('10 new pairs = 3 queries and every pair gets a code of its own; asking again = 1 query and the same codes', async () => {
    const listKey = freshKey('ten');
    const pairs = ARTICLES.slice(0, 10).map((a) => ({ campaignId: C[a.name], listKey }));
    const first = await measure(() => ensureAdLinks(pairs));
    expect(first.queries).toBe(3);
    expect(first.result.size).toBe(10);
    const codes = pairs.map((p) => first.result.get(adLinkKey(p))!);
    expect(codes.every((c) => /^[A-Za-z0-9]{10}$/.test(c))).toBe(true);
    expect(new Set(codes).size).toBe(10);
    const again = await measure(() => ensureAdLinks(pairs));
    expect(again.queries).toBe(1);
    expect(pairs.map((p) => again.result.get(adLinkKey(p)))).toEqual(codes);
    expect(await prisma.whatsAppAdLink.count({ where: { listKey } })).toBe(10);
  });

  it('a mix of old and new pairs: the old ones keep their codes (the links sit in WhatsApp groups for good); an empty batch asks nothing', async () => {
    const listKey = freshKey('mix');
    const old = await ensureAdLinks(ARTICLES.slice(10, 13).map((a) => ({ campaignId: C[a.name], listKey })));
    const pairs = ARTICLES.slice(10, 20).map((a) => ({ campaignId: C[a.name], listKey }));
    const mixed = await measure(() => ensureAdLinks(pairs));
    expect(mixed.queries).toBe(3);
    for (const [k, code] of old) expect(mixed.result.get(k)).toBe(code);
    expect(mixed.result.size).toBe(10);
    const none = await measure(() => ensureAdLinks([]));
    expect(none.queries).toBe(0);
    expect(none.result.size).toBe(0);
    // the same pair listed twice in one batch is one link
    const dup = await ensureAdLinks([pairs[0], pairs[0]]);
    expect(dup.size).toBe(1);
  });

  it('two calls at once for the same pairs end with exactly ONE code per pair, and both callers got that code', async () => {
    const listKey = freshKey('race');
    const pairs = ARTICLES.slice(20, 30).map((a) => ({ campaignId: C[a.name], listKey }));
    const [a, b] = await Promise.all([ensureAdLinks(pairs), ensureAdLinks(pairs)]);
    expect(await prisma.whatsAppAdLink.count({ where: { listKey } })).toBe(10);
    for (const p of pairs) {
      const stored = await codeOf(p.campaignId, p.listKey);
      expect(a.get(adLinkKey(p))).toBe(stored);
      expect(b.get(adLinkKey(p))).toBe(stored);
    }
    // and one pair at a time, many at once (the old one-by-one callers, now the thin wrapper)
    const one = { campaignId: C.a30, listKey };
    const codes = await Promise.all(Array.from({ length: 6 }, () => ensureAdLink(one.campaignId, one.listKey)));
    expect(new Set(codes).size).toBe(1);
    expect(await prisma.whatsAppAdLink.count({ where: { listKey, campaignId: C.a30 } })).toBe(1);
  });

  it('a code that collides with another pair\'s code is drawn again for THAT pair only (second round), the other pair keeps its code', async () => {
    const listKey = freshKey('collide');
    const taken = freshKey('collide-taken');
    await prisma.whatsAppAdLink.create({ data: { campaignId: C.a31, listKey: taken, code: 'AAAAAAAAAA' } });
    // the draws, ten characters each: A…A (the taken code) for the first pair, B…B for the second, then C…C for the redraw
    const seq = [...Array(10).fill(0), ...Array(10).fill(1), ...Array(10).fill(2)];
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nodeCrypto = require('node:crypto') as { randomInt: (n: number) => number };
    const real = nodeCrypto.randomInt;
    let i = 0;
    const spy = jest.spyOn(nodeCrypto, 'randomInt').mockImplementation(((n: number) => (i < seq.length ? seq[i++] : real(n))) as never);
    try {
      const p1 = { campaignId: C.a32, listKey };
      const p2 = { campaignId: C.a33, listKey };
      const r = await measure(() => ensureAdLinks([p1, p2]));
      expect(r.result.get(adLinkKey(p2))).toBe('BBBBBBBBBB');
      expect(r.result.get(adLinkKey(p1))).toBe('CCCCCCCCCC');
      expect(r.queries).toBe(1 + 2 + 2); // find, then two rounds of create + read-back
    } finally {
      spy.mockRestore();
    }
  });

  it('ensureAdLink (one pair) is the batch for a single pair and keeps the code that exists', async () => {
    const listKey = freshKey('one');
    const code = await ensureAdLink(C.a34, listKey);
    expect(code).toMatch(/^[A-Za-z0-9]{10}$/);
    expect(await ensureAdLink(C.a34, listKey)).toBe(code);
    expect(goUrl(code)).toMatch(/\/go\/[A-Za-z0-9]{10}$/);
  });
});

/* ================================================================== */
describe('2. the Premium and device lists: fewer queries, the same answer', () => {
  const orderOfPremium = () =>
    [...ARTICLES.map((a) => ({ name: a.name, h: a.h })), ...PROMOS.filter((p) => p.name !== 'page1').map((p) => ({ name: p.name, h: p.h }))].sort((a, b) => a.h - b.h).map((x) => x.name);

  it('Premium on an EMPTY link table: 6 promos + 40 articles, built in the order, with the texts and the ad card the data says', async () => {
    expect(await prisma.whatsAppAdLink.count({ where: { listKey: 'premium', campaignId: { in: campaignIds } } })).toBe(0);
    const cold = await measure(() => get('/api/whatsapp/premium'));
    expect(cold.result.status).toBe(200);
    const body = J(cold.result);
    const nameOf = new Map(Object.entries(C).map(([n, id]) => [id, n]));
    // rows: newest first, the page unticked for Premium absent
    expect(body.rows.map((r: { campaignId: string }) => nameOf.get(r.campaignId))).toEqual(orderOfPremium());
    expect(body.counts).toEqual({ todo: 45, posted: 0, skipped: 0, all: 45 });
    // texts: an article's tagged link; a promo's title + THIS list's tracked link (codes read back from the table)
    for (const r of body.rows as Array<{ campaignId: string; ad: boolean; text: string; headline: string }>) {
      const n = nameOf.get(r.campaignId)!;
      if (r.ad) {
        const code = await codeOf(r.campaignId, 'premium');
        expect(code).toBeTruthy();
        expect(r.text).toBe(`*${r.headline}*\n\n${goUrl(code!)}`);
      } else {
        const a = ARTICLES.find((x) => x.name === n)!;
        expect(r.text).toBe(buildPremiumPostText({ title: a.title, url: a.url }));
      }
    }
    expect(await prisma.whatsAppAdLink.count({ where: { listKey: 'premium', campaignId: { in: campaignIds } } })).toBe(5);
    expect(await prisma.whatsAppAdLink.count({ where: { campaignId: C.page1, listKey: 'premium' } })).toBe(0);
    // next2 = the two newest articles; the ad card = the newest promo (the course), not due yet
    const articles = body.rows.filter((r: { ad: boolean }) => !r.ad);
    expect(body.next2).toEqual({ keys: [articles[0].articleKey, articles[1].articleKey], text: `${articles[0].text}\n\n${articles[1].text}` });
    expect(body.adCard.promo).toMatchObject({ campaignId: C.course1, title: 'GSTR-9 course', kind: 'course', again: null });
    expect(body.adCard.text).toBe(`*GSTR-9 course*\n\n${goUrl((await codeOf(C.course1, 'premium'))!)}`);
    expect(body.adCard).toMatchObject({ due: false, afterMore: 2, articlesSinceAd: 0, message: null, lastPosted: null });
    // the query count: fewer than before, and the links cost exactly two more queries than a warm page, whatever the number of new promos
    expect(cold.queries).toBeLessThanOrEqual(OLD_QUERIES.premiumCold);
    const warm = await measure(() => get('/api/whatsapp/premium'));
    expect(warm.result.status).toBe(200);
    expect(J(warm.result)).toEqual(body); // the second page is the same page: codes unchanged
    expect(warm.queries).toBeLessThanOrEqual(OLD_QUERIES.premiumWarm);
    expect(cold.queries - warm.queries).toBe(2);
    expect(cold.queries).toBeLessThanOrEqual(19); // measured 19 (old path: 26)
  });

  it('a device list on an empty link table: the same rows as the data says, the links in one batch, a warm page is the same page', async () => {
    const cold = await measure(() => get(`/api/whatsapp-devices/${abd.id}/list`));
    expect(cold.result.status).toBe(200);
    const body = J(cold.result);
    const nameOf = new Map(Object.entries(C).map(([n, id]) => [id, n]));
    expect(body.rows).toHaveLength(46); // 40 articles + 6 promos (the page is ticked for ABD)
    for (const r of body.rows as Array<{ campaignId: string; ad: boolean; text: string; headline: string }>) {
      if (!r.ad) continue;
      const code = await codeOf(r.campaignId, `device:${abd.id}`);
      expect(code).toBeTruthy();
      expect(r.text).toBe(`*${r.headline}*\n\n${goUrl(code!)}`);
      expect(PROMOS.map((p) => p.name)).toContain(nameOf.get(r.campaignId));
    }
    expect(body.adCard.promo).toMatchObject({ campaignId: C.course1 });
    expect(cold.queries).toBeLessThanOrEqual(OLD_QUERIES.deviceCold);
    expect(cold.queries).toBeLessThanOrEqual(21); // measured 21 (old path: 30)
    const warm = await measure(() => get(`/api/whatsapp-devices/${abd.id}/list`));
    expect(J(warm.result)).toEqual(body);
    expect(warm.queries).toBeLessThanOrEqual(OLD_QUERIES.deviceWarm);
    expect(cold.queries - warm.queries).toBe(2);
    // Blue: the product unticked for Blue is not on its list and has no link for it
    const blueList = J(await get(`/api/whatsapp-devices/${blue.id}/list`));
    expect(blueList.rows).toHaveLength(45);
    expect(await codeOf(C.product1, `device:${blue.id}`)).toBeUndefined();
  });

  it('the number of queries does not grow with the number of new promos (6 more promos: still find + create + read-back)', async () => {
    const warmBefore = (await measure(() => get('/api/whatsapp/premium'))).queries;
    for (let i = 0; i < 6; i++) await seed(`bulk${i}`, { url: `https://academy.taxscan.in/course/bulk-${i}-${RUN}`, at: ago(1 + i * 0.1), title: `Bulk course ${i}` });
    const cold = await measure(() => get('/api/whatsapp/premium'));
    expect(J(cold.result).rows.filter((r: { ad: boolean }) => r.ad)).toHaveLength(11);
    expect(cold.queries).toBe(warmBefore + 2);
    const warm = await measure(() => get('/api/whatsapp/premium'));
    expect(warm.queries).toBe(warmBefore);
  });

  it('the plan, the channel and "me" answer as before (same shape, no extra queries)', async () => {
    const plan = await measure(() => get('/api/whatsapp-devices/plan'));
    expect(plan.result.status).toBe(200);
    expect(J(plan.result).devices.map((d: { adsWaiting: number }) => d.adsWaiting)).toEqual(expect.arrayContaining([expect.any(Number)]));
    expect(plan.queries).toBeLessThanOrEqual(15);
    const me = await measure(() => get('/api/whatsapp-devices/me'));
    expect(J(me.result).devices.length).toBeGreaterThanOrEqual(2);
    expect(me.queries).toBeLessThanOrEqual(3);
    const channel = await measure(() => get('/api/whatsapp/queue?date=2026-12-05'));
    expect(channel.result.status).toBe(200);
    expect(channel.queries).toBeLessThanOrEqual(4);
  });
});

/* ================================================================== */
describe('3. the time limit: a list that is too slow answers 503 list_slow, on time, and stops working', () => {
  const lists = [
    ['channel', '/api/whatsapp/queue?date=2026-12-05'],
    ['premium', '/api/whatsapp/premium'],
    ['me', '/api/whatsapp-devices/me'],
    ['device', () => `/api/whatsapp-devices/${abd.id}/list`],
    ['plan', '/api/whatsapp-devices/plan'],
  ] as const;

  afterEach(async () => {
    counter.delayMs = 0;
    deadlineMs = LIST_DEADLINE_MS;
    await sleep(1100); // let the work that was already under way run out (the slowest round below is 1,000 ms)
    log.mockClear();
  });

  it('the limit is 15 s and the slow-load threshold 2 s', () => {
    expect(LIST_DEADLINE_MS).toBe(15_000);
    expect(SLOW_LIST_LOG_MS).toBe(2_000);
    expect(LIST_SLOW_BODY).toEqual({ error: 'list_slow', message: 'Taking too long — tap Refresh' });
  });

  it.each(lists)('%s: every database round takes longer than the limit → 503 list_slow right at the limit, with the body the screen shows', async (name, path) => {
    deadlineMs = 300;
    counter.delayMs = 1_000;
    const t0 = Date.now();
    const res = await get(typeof path === 'function' ? path() : path);
    const took = Date.now() - t0;
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'list_slow', message: 'Taking too long — tap Refresh' });
    expect(took).toBeGreaterThanOrEqual(280);
    expect(took).toBeLessThan(800); // at the limit (300 ms), not after the slow round (1,000 ms); 500 ms of room for a busy machine
    expect(logged().some((l) => new RegExp(`^\\[whatsapp\\] slow list=${name} ms=\\d+ rows=n/a timed_out=1$`).test(l))).toBe(true);
  });

  it('Premium: once the limit has passed the work STOPS (no further rounds are started for nobody)', async () => {
    deadlineMs = 250;
    counter.delayMs = 120; // many short rounds: the unaborted list would need ~10 sequential ones
    const res = await get('/api/whatsapp/premium');
    expect(res.status).toBe(503);
    const atAnswer = counter.n;
    await sleep(1500);
    expect(counter.n - atAnswer).toBeLessThanOrEqual(3); // only what was already in flight finishes; with no limit it would run to ~19 queries
  });

  it('a list that is fast enough is untouched by the limit', async () => {
    deadlineMs = 5_000;
    counter.delayMs = 0;
    const res = await get('/api/whatsapp/premium');
    expect(res.status).toBe(200);
    expect(res.body.rows.length).toBeGreaterThan(40);
  });

  it('runList: the answer when it is in time, ListSlowError at the limit (never an unhandled rejection), deadline.check() and .expired follow the clock', async () => {
    expect(await runList('me', async () => 7, { deadlineMs: 200 })).toBe(7);
    let seen: { check: () => void; expired: boolean } | null = null;
    await expect(
      runList(
        'me',
        (d) => {
          seen = d;
          return new Promise<number>(() => undefined); // never answers
        },
        { deadlineMs: 60 },
      ),
    ).rejects.toBeInstanceOf(ListSlowError);
    expect(seen!.expired).toBe(true);
    expect(() => seen!.check()).toThrow(ListSlowError);
    // work that fails AFTER the limit passed has nobody to tell: no unhandled rejection
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    await expect(runList('me', async (d) => { await sleep(80); d.check(); return 1; }, { deadlineMs: 30 })).rejects.toBeInstanceOf(ListSlowError);
    await sleep(150);
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
  });

  // Release check 48551120789: the timer rejected, but `expired` (computed from Date.now()) still said "not yet" for an instant, because a timer
  // can fire a millisecond before the wall clock reaches the limit. The rejection now marks the deadline in the same step. The clock is injected
  // here, so this does not depend on how the machine is feeling.
  it('runList: the deadline agrees with the rejection even when the timer fires BEFORE the clock reaches the limit', async () => {
    let clock = 1_000;
    let seen: { check: () => void; expired: boolean } | null = null;
    const run = runList(
      'me',
      (d) => {
        seen = d;
        return new Promise<number>(() => undefined); // never answers
      },
      { deadlineMs: 50, now: () => clock },
    );
    clock = 1_049; // one millisecond short of the limit, and it stays there while the real timer fires
    expect(seen!.expired).toBe(false); // the clock decides until the timer has fired
    expect(() => seen!.check()).not.toThrow();
    await expect(run).rejects.toBeInstanceOf(ListSlowError);
    expect(clock).toBe(1_049); // the clock never reached the limit...
    expect(seen!.expired).toBe(true); // ...and still, right after the rejection, the deadline says so
    expect(() => seen!.check()).toThrow(ListSlowError);
  });

  it('runList: with no timer involved the clock alone decides, and exactly at the limit counts as expired', async () => {
    let clock = 5_000;
    let seen: { check: () => void; expired: boolean } | null = null;
    const run = runList('me', async (d) => { seen = d; return 1; }, { deadlineMs: 100, now: () => clock });
    expect(await run).toBe(1);
    expect(seen!.expired).toBe(false);
    clock = 5_099;
    expect(seen!.expired).toBe(false);
    expect(() => seen!.check()).not.toThrow();
    clock = 5_100; // exactly the limit
    expect(seen!.expired).toBe(true);
    expect(() => seen!.check()).toThrow(ListSlowError);
  });
});

/* ================================================================== */
describe('4. the slow-load log line', () => {
  beforeEach(() => log.mockClear());
  afterEach(async () => {
    counter.delayMs = 0;
    slowMs = SLOW_LIST_LOG_MS;
    await sleep(50);
  });

  it('a list that takes longer than the threshold leaves ONE line: list name, milliseconds, rows; no id, no title, no address', async () => {
    slowMs = 60;
    counter.delayMs = 25;
    const res = await get('/api/whatsapp/premium');
    expect(res.status).toBe(200);
    const slow = logged().filter((l) => l.includes('slow list='));
    expect(slow).toHaveLength(1);
    expect(slow[0]).toMatch(/^\[whatsapp\] slow list=premium ms=\d+ rows=\d+$/);
    expect(Number(/ms=(\d+)/.exec(slow[0])![1])).toBeGreaterThan(60);
    expect(Number(/rows=(\d+)/.exec(slow[0])![1])).toBe(res.body.rows.length);
    for (const l of logged()) {
      for (const id of campaignIds) expect(l).not.toContain(id);
      expect(l).not.toMatch(/Story|GSTR|course|@|taxscan\.in|\/go\//i);
    }
  });

  it.each([
    ['channel', '/api/whatsapp/queue?date=2026-12-05'],
    ['me', '/api/whatsapp-devices/me'],
    ['plan', '/api/whatsapp-devices/plan'],
  ])('%s: the same line with its own name', async (name, path) => {
    slowMs = 20;
    counter.delayMs = 30;
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(logged().filter((l) => new RegExp(`^\\[whatsapp\\] slow list=${name} ms=\\d+ rows=\\d+$`).test(l))).toHaveLength(1);
  });

  it('the device list says list=device; a fast list says nothing', async () => {
    slowMs = 20;
    counter.delayMs = 30;
    const res = await get(`/api/whatsapp-devices/${abd.id}/list`);
    expect(res.status).toBe(200);
    expect(logged().filter((l) => new RegExp(`^\\[whatsapp\\] slow list=device ms=\\d+ rows=${res.body.rows.length}$`).test(l))).toHaveLength(1);
    log.mockClear();
    slowMs = SLOW_LIST_LOG_MS;
    counter.delayMs = 0;
    expect((await get('/api/whatsapp/premium')).status).toBe(200);
    expect(logged().filter((l) => l.includes('slow list='))).toEqual([]);
  });
});
