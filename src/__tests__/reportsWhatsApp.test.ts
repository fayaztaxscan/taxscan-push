import bcrypt from 'bcrypt';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import type { User, UserRole } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { istDateKey } from '../services/reports';
import { addDays } from '../services/subscriberSnapshot';
import {
  __resetWhatsAppCache,
  bucketOf,
  buildWhatsAppReport,
  describeKey,
  getWhatsAppReport,
  makeBuckets,
  resolveWaRequest,
  WaRequestError,
  type WaReport,
} from '../services/reportsWhatsApp';

/**
 * Brief 2026-12-10-whatsapp-reads-by-device: Reports → WhatsApp. The service is read against a unique portal (so no other suite's
 * CmsArticleView rows can leak in), with `now` injected; the route is read with `env.rss.portal` pointed at a unique portal and
 * dates relative to the real today. Devices are global, so the one made here has a unique slug and is removed afterwards.
 */
jest.spyOn(console, 'log').mockImplementation(() => undefined);
jest.spyOn(console, 'warn').mockImplementation(() => undefined);
jest.spyOn(console, 'error').mockImplementation(() => undefined);

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
const PORTAL = `test-wa-reads-${RUN}`;
const PORTAL_TOP = `test-wa-top-${RUN}`;
const PORTAL_ROUTE = `test-wa-route-${RUN}`;
const PORTAL_EMPTY = `test-wa-empty-${RUN}`;
const BLUE_SLUG = `blue-${RUN}`.slice(0, 30);
const BLUE = `whatsapp-${BLUE_SLUG}`;
const NOW = new Date('2026-12-10T10:00:00Z'); // Thu 10 Dec 2026, 15:30 IST
const OLD_ID = `9${RUN.replace(/\D/g, '').padEnd(7, '1').slice(0, 7)}`; // an 8-digit "old CMS news id"
const PASSWORD = 'wa-reads-test-pw-1';
const AUTH = `Bearer ${process.env.ADMIN_TOKEN}`;
const day = (s: string) => new Date(`${s}T00:00:00Z`);

type Row = { id: string; path: string; ext?: string | null; date: string; views: number; wa: Record<string, number> | null };
const P = {
  a: `/gst/wa-a-${RUN}`,
  b: `/income-tax/wa-b-${RUN}`,
  c: `/gst/wa-c-new-slug-${OLD_ID}`, // the CMS's current address for a migrated story...
  cPushed: `/gst/wa-c-old-slug-${OLD_ID}`, // ...whose Campaign was pushed under the old slug (same trailing id)
};
const ROWS: Row[] = [
  { id: `a-${RUN}`, path: P.a, date: '2026-10-10', views: 500, wa: null }, // before counting began: NOT counted
  { id: `a-${RUN}`, path: P.a, date: '2026-10-15', views: 1000, wa: { 'whatsapp-premium': 40, 'whatsapp-channel': 5 } },
  { id: `b-${RUN}`, path: P.b, date: '2026-10-15', views: 200, wa: {} }, // counted, no WhatsApp views
  { id: `a-${RUN}`, path: P.a, date: '2026-10-16', views: 900, wa: { 'whatsapp-premium': 30, [BLUE]: 7 } },
  { id: `b-${RUN}`, path: P.b, date: '2026-10-16', views: 100, wa: { other: 1 } },
  { id: `a-${RUN}`, path: P.a, date: '2026-11-30', views: 100, wa: { [BLUE]: 10, 'whatsapp-premium': 20 } }, // Monday
  { id: `a-${RUN}`, path: P.a, date: '2026-12-02', views: 100, wa: { [BLUE]: 4, 'whatsapp-xyz': 3 } },
  { id: `b-${RUN}`, path: P.b, date: '2026-12-02', views: 50, wa: { [BLUE]: 6 } },
  { id: `b-${RUN}`, path: P.b, date: '2026-12-03', views: 80, wa: null }, // a day the CMS has not recomputed: NOT counted
  { id: `a-${RUN}`, path: P.a, date: '2026-12-09', views: 300, wa: { [BLUE]: 12 } },
  { id: `c-${RUN}`, path: P.c, ext: OLD_ID, date: '2026-12-09', views: 50, wa: { [BLUE]: 5 } },
];

const deviceIds: string[] = [];
const campaignIds: string[] = [];
const userIds: string[] = [];
const cookies: Record<string, string> = {};
const loginApp = createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } });
const app = createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } });
const savedPortal = env.rss.portal;

const seed = (portal: string, rows: Row[]) =>
  prisma.cmsArticleView.createMany({
    data: rows.map((r) => ({
      portal,
      articleId: r.id,
      canonicalPath: r.path,
      externalId: r.ext ?? null,
      date: day(r.date),
      views: r.views,
      whatsappViews: r.wa === null ? undefined : r.wa,
      cmsUpdatedAt: new Date('2026-12-10T05:00:00Z'),
      fetchedAt: new Date(),
    })),
  });
const report = async (request: { from?: string; to?: string; group?: string }, over: { portal?: string; now?: Date } = {}): Promise<WaReport> => {
  const r = await buildWhatsAppReport({ portal: over.portal ?? PORTAL, request, now: over.now ?? NOW });
  if (!r.ready) throw new Error(`not ready: ${r.message}`);
  return r;
};
const keyOf = (r: WaReport, k: string) => r.keys.find((x) => x.key === k)!;

async function login(role: UserRole, name: string): Promise<User> {
  const u = await prisma.user.create({ data: { email: `wa-reads-${name}-${RUN}@team.test`, passwordHash: await bcrypt.hash(PASSWORD, 4), role, isActive: true } });
  userIds.push(u.id);
  const res = await request(loginApp).post('/api/auth/login').send({ email: u.email, password: PASSWORD });
  expect(res.status).toBe(200);
  const sc = res.headers['set-cookie'];
  cookies[name] = (Array.isArray(sc) ? sc : [sc as unknown as string]).map((l) => l.split(';')[0]).join('; ');
  return u;
}

beforeAll(async () => {
  await seed(PORTAL, ROWS);
  const dev = await prisma.whatsAppDevice.create({ data: { name: 'Blue', slug: BLUE_SLUG } });
  deviceIds.push(dev.id);
  // Headlines: article A was pushed (title wins over its slug); C was pushed under its OLD slug (same trailing id) — matched by id.
  for (const [title, path] of [
    [`Headline A ${RUN}`, P.a],
    [`Headline C ${RUN}`, P.cPushed],
  ] as const) {
    const c = await prisma.campaign.create({ data: { portal: 'test-wa-reads-camp', title, body: 'b', url: `https://www.taxscan.in${path}?utm_source=x`, target: { type: 'all' }, status: 'SENT' } });
    campaignIds.push(c.id);
  }
  await login('PUBLISHER', 'pub');
});

afterEach(() => {
  env.cmsViews.source = 'ga';
  env.rss.portal = savedPortal;
});

afterAll(async () => {
  await prisma.cmsArticleView.deleteMany({ where: { portal: { in: [PORTAL, PORTAL_TOP, PORTAL_ROUTE, PORTAL_EMPTY] } } });
  await prisma.whatsAppDevice.deleteMany({ where: { id: { in: deviceIds } } });
  await prisma.campaign.deleteMany({ where: { id: { in: campaignIds } } });
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
    await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "userId" = ANY(${userIds}::text[])`;
  });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe('2. the migration is one nullable column', () => {
  it('only adds CmsArticleView.whatsappViews JSONB (no default, no drop, no data change)', () => {
    const dir = readdirSync(join(__dirname, '../../prisma/migrations')).find((d) => d.endsWith('_cms_whatsapp_views'));
    expect(dir).toBeDefined();
    const sql = readFileSync(join(__dirname, '../../prisma/migrations', dir as string, 'migration.sql'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() && !l.trim().startsWith('--'))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    expect(sql).toBe('ALTER TABLE "CmsArticleView" ADD COLUMN "whatsappViews" JSONB;');
  });
});

describe('3. buckets by IST day / week / month; null is not zero; labels', () => {
  it('day: one bucket per day, counted days carry the sums, uncounted days are null (never 0), countedFrom / countedThrough', async () => {
    const r = await report({ from: '2026-10-14', to: '2026-10-17', group: 'day' });
    expect(r.buckets.map((b) => [b.key, b.counted, b.days])).toEqual([
      ['2026-10-14', 0, 1],
      ['2026-10-15', 1, 1],
      ['2026-10-16', 1, 1],
      ['2026-10-17', 0, 1],
    ]);
    expect(r.keys.map((k) => k.key)).toEqual(['whatsapp-premium', BLUE, 'whatsapp-channel', 'other']); // largest total first
    expect(keyOf(r, 'whatsapp-premium')).toMatchObject({ total: 70, cells: [null, 40, 30, null] });
    expect(keyOf(r, 'whatsapp-channel')).toMatchObject({ total: 5, cells: [null, 5, 0, null] }); // 0 on a counted day, null on an uncounted one
    expect(keyOf(r, 'other')).toMatchObject({ total: 1, cells: [null, 0, 1, null] });
    expect(r.counted).toBe(2);
    expect(r.days).toBe(4);
    expect(r.countedFrom).toBe('2026-10-15'); // 10 Oct has a row with no map: not counted
    expect(r.countedThrough).toBe('2026-12-09');
    expect(r.totals.whatsapp).toBe(83);
    expect(r.totals.allViews).toBe(2200); // 1000 + 200 + 900 + 100: only the counted days
  });

  it('uncounted rows add nothing: the 10 Oct row (500 views, map null) and 3 Dec (80 views) are in no total and not in the denominator', async () => {
    const r = await report({ from: '2026-10-01', to: '2026-10-31', group: 'day' });
    expect(r.totals.allViews).toBe(2200);
    expect(r.counted).toBe(2);
    const dec = await report({ from: '2026-12-01', to: '2026-12-10', group: 'day' });
    expect(dec.totals.allViews).toBe(100 + 50 + 300 + 50); // not the 80 of 3 Dec
    expect(dec.buckets.find((b) => b.key === '2026-12-03')).toMatchObject({ counted: 0 });
    expect(dec.keys.every((k) => k.cells[2] === null)).toBe(true); // 3 Dec is index 2: null for every key
  });

  it('week: Monday weeks, clipped to the range, partial when not every day is counted or it reaches today', async () => {
    const r = await report({ from: '2026-11-30', to: '2026-12-09', group: 'week' });
    expect(r.buckets.map((b) => [b.key, b.start, b.end, b.days, b.counted, b.partial])).toEqual([
      ['2026-11-30', '2026-11-30', '2026-12-06', 7, 2, true], // 30 Nov and 2 Dec are counted; 3 Dec is not
      ['2026-12-07', '2026-12-07', '2026-12-09', 3, 1, true], // clipped at the range's end
    ]);
    expect(keyOf(r, BLUE).cells).toEqual([20, 17]); // 10 + 4 + 6 ; 12 + 5
    expect(keyOf(r, 'whatsapp-premium').cells).toEqual([20, 0]); // counted but none in week 2: 0, not null
    expect(keyOf(r, 'whatsapp-xyz')).toMatchObject({ total: 3, cells: [3, 0] });
    expect(r.buckets[0].label).toBe('30 Nov');
    expect(r.buckets[0].title).toBe('30 Nov – 6 Dec 2026');
  });

  it('week: a Sunday belongs to the week that started the Monday before; a Monday starts a new one', () => {
    expect(bucketOf('2026-12-06', 'week')).toEqual({ key: '2026-11-30', start: '2026-11-30', end: '2026-12-06' });
    expect(bucketOf('2026-12-07', 'week')).toEqual({ key: '2026-12-07', start: '2026-12-07', end: '2026-12-13' });
  });

  it('month: calendar months, labelled with the year; a month with no counted day is all null', async () => {
    const r = await report({ from: '2026-09-15', to: '2026-12-10', group: 'month' });
    expect(r.buckets.map((b) => [b.key, b.label, b.counted > 0])).toEqual([
      ['2026-09', 'Sep 2026', false],
      ['2026-10', 'Oct 2026', true],
      ['2026-11', 'Nov 2026', true],
      ['2026-12', 'Dec 2026', true],
    ]);
    expect(r.buckets[1].title).toBe('October 2026');
    expect(keyOf(r, 'whatsapp-premium').cells).toEqual([null, 70, 20, 0]);
    expect(keyOf(r, BLUE).cells).toEqual([null, 7, 10, 27]); // Dec: 4 + 6 + 12 + 5
    expect(r.buckets[0]).toMatchObject({ start: '2026-09-15', days: 16, counted: 0 }); // clipped at the range's start
  });

  it('the day label carries the year only when it is not the current IST year', async () => {
    const r = await report({ from: '2025-12-30', to: '2026-01-02', group: 'day' });
    expect(r.buckets.map((b) => b.label)).toEqual(['30 Dec 2025', '31 Dec 2025', '1 Jan', '2 Jan']);
  });

  it('a total is the sum of its cells (counted buckets only); the whole range ties out across groups', async () => {
    for (const group of ['day', 'week', 'month']) {
      const r = await report({ from: '2026-10-01', to: '2026-12-10', group });
      for (const k of r.keys) expect(k.cells.reduce<number>((s, v) => s + (v ?? 0), 0)).toBe(k.total);
      expect(r.totals.whatsapp).toBe(r.keys.reduce((s, k) => s + k.total, 0));
    }
  });

  it('labels: channel, premium, a known device slug → its NAME, an unknown slug → the raw slug, other', async () => {
    const r = await report({ from: '2026-10-01', to: '2026-12-10', group: 'month' });
    expect(keyOf(r, 'whatsapp-channel')).toMatchObject({ label: 'WhatsApp Channel', kind: 'channel' });
    expect(keyOf(r, 'whatsapp-premium')).toMatchObject({ label: 'WhatsApp Premium Group', kind: 'premium' });
    expect(keyOf(r, BLUE)).toMatchObject({ label: 'Blue', kind: 'device' });
    expect(keyOf(r, 'whatsapp-xyz')).toMatchObject({ label: 'xyz', kind: 'tag' });
    expect(keyOf(r, 'other')).toMatchObject({ label: 'Other / mistyped tags', kind: 'other' });
    // A device slug that collides with a fixed group never overrides it.
    expect(describeKey('whatsapp-channel', new Map([['channel', 'My device']]))).toEqual({ label: 'WhatsApp Channel', kind: 'channel' });
    expect(describeKey('whatsapp-abd', new Map([['abd', 'ABD']]))).toEqual({ label: 'ABD', kind: 'device' });
  });

  it('shares: of all article views on the counted days, and of all WhatsApp views; a window with nothing counted has none', async () => {
    const r = await report({ from: '2026-10-14', to: '2026-10-17', group: 'day' });
    expect(keyOf(r, 'whatsapp-premium').shareOfAll).toBeCloseTo(70 / 2200, 4);
    expect(keyOf(r, 'whatsapp-premium').shareOfWhatsApp).toBeCloseTo(70 / 83, 4);
    expect(r.totals.shareOfAll).toBeCloseTo(83 / 2200, 4);
    const none = await report({ from: '2026-09-01', to: '2026-09-30', group: 'day' });
    expect(none.keys).toEqual([]);
    expect(none.totals).toMatchObject({ whatsapp: 0, allViews: null, shareOfAll: null, previous: null, change: null, changePct: null });
    expect(none.counted).toBe(0);
    expect(none.buckets.every((b) => b.counted === 0)).toBe(true);
  });

  it('compare: the equally long span before; its total is null when none of its days is counted, otherwise change and changePct', async () => {
    const early = await report({ from: '2026-10-14', to: '2026-10-17', group: 'day' }); // previous = 10–13 Oct: nothing counted
    expect(early.compare).toEqual({ from: '2026-10-10', to: '2026-10-13', days: 4, counted: 0 });
    expect(early.totals).toMatchObject({ previous: null, change: null, changePct: null });
    expect(keyOf(early, BLUE)).toMatchObject({ previous: null, change: null });

    const dec = await report({ from: '2026-12-01', to: '2026-12-10', group: 'week' }); // previous = 21–30 Nov: only 30 Nov counted
    expect(dec.compare).toEqual({ from: '2026-11-21', to: '2026-11-30', days: 10, counted: 1 });
    expect(dec.totals.whatsapp).toBe(4 + 3 + 6 + 12 + 5);
    expect(dec.totals.previous).toBe(30);
    expect(dec.totals.change).toBe(30 - 30);
    expect(dec.totals.changePct).toBe(0);
    expect(keyOf(dec, BLUE)).toMatchObject({ total: 27, previous: 10, change: 17 });
    expect(keyOf(dec, 'whatsapp-xyz')).toMatchObject({ previous: 0, change: 3 }); // counted in the previous span, none of it
    const dropped = await report({ from: '2026-12-01', to: '2026-12-02', group: 'day' }); // previous = 29–30 Nov
    expect(dropped.totals).toMatchObject({ whatsapp: 13, previous: 30, change: -17 });
    expect(dropped.totals.changePct).toBeCloseTo(-17 / 30, 4);
  });

  it('default range = the last 30 IST days, by day; a `to` after today is clamped to today', async () => {
    const r = await report({});
    expect([r.from, r.to, r.group, r.days]).toEqual(['2026-11-11', '2026-12-10', 'day', 30]);
    const clamped = await report({ from: '2026-12-01', to: '2026-12-31', group: 'day' });
    expect(clamped.to).toBe('2026-12-10');
    expect(clamped.compare).toMatchObject({ from: '2026-11-21', to: '2026-11-30' });
  });

  it('makeBuckets handles an IST day boundary at the edge: 01:30 IST on the 11th is still 10 Dec UTC, and the IST day is what is used', () => {
    expect(istDateKey(new Date('2026-12-10T20:00:00Z'))).toBe('2026-12-11');
    const b = makeBuckets('2026-12-10', '2026-12-11', 'day', new Set(['2026-12-10']), '2026-12-11');
    expect(b.map((x) => [x.key, x.counted, x.partial])).toEqual([
      ['2026-12-10', 1, false],
      ['2026-12-11', 0, true],
    ]);
  });
});

describe('4. top 10 per key', () => {
  it('ordered by views; the headline is our Campaign title (by path, or by the old id), else the slug read as words', async () => {
    const r = await report({ from: '2026-10-01', to: '2026-12-10', group: 'month' });
    const blue = keyOf(r, BLUE).top;
    expect(blue.map((t) => [t.path, t.views])).toEqual([
      [P.a, 7 + 10 + 4 + 12],
      [P.b, 6],
      [P.c, 5],
    ]);
    expect(blue[0]).toMatchObject({ headline: `Headline A ${RUN}`, fromCampaign: true, url: `https://www.taxscan.in${P.a}` });
    expect(blue[1]).toMatchObject({ fromCampaign: false, headline: expect.stringMatching(/Wa B/i) }); // no Campaign: the slug as words
    expect(blue[2]).toMatchObject({ headline: `Headline C ${RUN}`, fromCampaign: true }); // matched through the old numeric id
    expect(keyOf(r, 'whatsapp-premium').top.map((t) => t.views)).toEqual([90]);
    expect(keyOf(r, 'other').top).toEqual([{ path: P.b, url: `https://www.taxscan.in${P.b}`, headline: expect.any(String), fromCampaign: false, views: 1 }]);
  });

  it('is limited to the range, and to 10 per key', async () => {
    const day1 = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}-${RUN}`, path: `/gst/top-${i}-${RUN}`, date: '2026-11-10', views: 10, wa: { 'whatsapp-premium': i + 1 } }));
    await seed(PORTAL_TOP, [...day1, { id: `late-${RUN}`, path: `/gst/top-late-${RUN}`, date: '2026-11-20', views: 10, wa: { 'whatsapp-premium': 500 } }]);
    const r = await report({ from: '2026-11-01', to: '2026-11-15', group: 'week' }, { portal: PORTAL_TOP });
    const top = keyOf(r, 'whatsapp-premium').top;
    expect(top).toHaveLength(10);
    expect(top.map((t) => t.views)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]); // the 500 on 20 Nov is outside the range
    expect(keyOf(r, 'whatsapp-premium').total).toBe(78); // the total still counts every article
  });

  it('one article is one row even when its address changed between days (the newest address is shown)', async () => {
    await seed(PORTAL_TOP, [
      { id: `mv-${RUN}`, path: `/gst/old-address-${RUN}`, date: '2026-11-02', views: 5, wa: { 'whatsapp-channel': 2 } },
      { id: `mv-${RUN}`, path: `/gst/new-address-${RUN}`, date: '2026-11-03', views: 5, wa: { 'whatsapp-channel': 3 } },
    ]);
    const r = await report({ from: '2026-11-01', to: '2026-11-15', group: 'day' }, { portal: PORTAL_TOP });
    expect(keyOf(r, 'whatsapp-channel').top).toEqual([expect.objectContaining({ path: `/gst/new-address-${RUN}`, views: 5 })]);
  });
});

describe('3. the route: auth, validation, source, cache', () => {
  const today = istDateKey(new Date());
  const d = (n: number) => addDays(today, n);
  beforeAll(async () => {
    await seed(PORTAL_ROUTE, [
      { id: `r1-${RUN}`, path: `/gst/route-${RUN}`, date: d(-3), views: 100, wa: { 'whatsapp-channel': 4, [BLUE]: 9 } },
      { id: `r1-${RUN}`, path: `/gst/route-${RUN}`, date: d(-2), views: 100, wa: {} },
    ]);
  });
  const get = (qs = '', as: 'bearer' | 'pub' | 'none' = 'bearer') => {
    const r = request(app).get(`/api/reports/whatsapp${qs}`);
    if (as === 'bearer') r.set('Authorization', AUTH);
    if (as === 'pub') r.set('Cookie', cookies.pub);
    return r;
  };

  it('unauthenticated → 401; the bearer and a PUBLISHER session → 200', async () => {
    env.cmsViews.source = 'cms';
    env.rss.portal = PORTAL_ROUTE;
    expect((await get('', 'none')).status).toBe(401);
    const bearer = await get(`?from=${d(-5)}&to=${d(-1)}`);
    expect(bearer.status).toBe(200);
    expect(bearer.body).toMatchObject({ ready: true, source: 'cms', group: 'day', from: d(-5), to: d(-1) });
    expect(bearer.body.keys.map((k: { key: string; total: number }) => [k.key, k.total])).toEqual([
      [BLUE, 9],
      ['whatsapp-channel', 4],
    ]);
    const pub = await get(`?from=${d(-5)}&to=${d(-1)}&group=week`, 'pub');
    expect(pub.status).toBe(200);
    expect(pub.body.group).toBe('week');
    expect(pub.body.keys[0]).toMatchObject({ key: BLUE, label: 'Blue' });
  });

  it('no query → the last 30 days; the response states the range it used', async () => {
    env.cmsViews.source = 'cms';
    env.rss.portal = PORTAL_ROUTE;
    const res = await get();
    expect(res.status).toBe(200);
    expect([res.body.from, res.body.to, res.body.days]).toEqual([d(-29), today, 30]);
  });

  it('a range over 400 days, a reversed or impossible one, one end only, a bad group → 400 with a plain message', async () => {
    env.cmsViews.source = 'cms';
    env.rss.portal = PORTAL_ROUTE;
    const over = await get(`?from=${d(-400)}&to=${today}`); // 401 days
    expect(over.status).toBe(400);
    expect(over.body).toMatchObject({ error: 'bad_range', message: expect.stringMatching(/limited to 400 days/) });
    expect((await get(`?from=${d(-399)}&to=${today}`)).status).toBe(200); // exactly 400
    expect((await get(`?from=${d(-1)}&to=${d(-5)}`)).body.error).toBe('bad_range');
    expect((await get('?from=2026-02-31&to=2026-03-05')).body.error).toBe('bad_range');
    expect((await get('?from=nope&to=2026-03-05')).body.error).toBe('bad_range');
    expect((await get(`?from=${d(1)}&to=${d(3)}`)).body.error).toBe('bad_range'); // starts in the future
    expect((await get(`?from=${d(-5)}`)).body.error).toBe('bad_range');
    expect((await get(`?to=${d(-5)}`)).body.error).toBe('bad_range');
    const group = await get(`?from=${d(-5)}&to=${d(-1)}&group=year`);
    expect(group.status).toBe(400);
    expect(group.body.error).toBe('bad_group');
  });

  it('READS_SOURCE is not cms → ready:false with the plain line (a bad range is still a 400)', async () => {
    env.cmsViews.source = 'ga';
    env.rss.portal = PORTAL_ROUTE;
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ready: false, reason: 'source', message: 'WhatsApp reads come from the CMS feed.' });
    expect((await get(`?from=${d(-500)}&to=${today}`)).status).toBe(400);
  });

  it('cms source but no counted day anywhere → ready:false, reason no_data', async () => {
    env.cmsViews.source = 'cms';
    env.rss.portal = PORTAL_EMPTY;
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ready: false, reason: 'no_data' });
  });

  it('the route never calls the CMS: the report module imports no CMS client or fetch', () => {
    const src = readFileSync(join(__dirname, '../services/reportsWhatsApp.ts'), 'utf8');
    expect(src).not.toMatch(/cmsViews\/client|createViewsClient|CmsListClient|\bfetch\(/);
  });
});

describe('the 60 s cache', () => {
  it('serves the same report inside the window, rebuilds after it, and is keyed by range + group', async () => {
    __resetWhatsAppCache();
    const opts = { portal: PORTAL, request: { from: '2026-10-14', to: '2026-10-17', group: 'day' } };
    const cfg = { ttlMs: 60_000, now: NOW, source: 'cms' };
    const first = (await getWhatsAppReport(opts, cfg)) as WaReport;
    await prisma.cmsArticleView.create({ data: { portal: PORTAL, articleId: `late-${RUN}`, canonicalPath: `/gst/late-${RUN}`, date: day('2026-10-15'), views: 7, whatsappViews: { 'whatsapp-premium': 100 }, cmsUpdatedAt: NOW } });
    try {
      expect(await getWhatsAppReport(opts, { ...cfg, now: new Date(NOW.getTime() + 30_000) })).toBe(first); // cached
      const other = (await getWhatsAppReport({ ...opts, request: { ...opts.request, group: 'week' } }, { ...cfg, now: new Date(NOW.getTime() + 30_000) })) as WaReport;
      expect(other.group).toBe('week'); // another group is another entry
      const fresh = (await getWhatsAppReport(opts, { ...cfg, now: new Date(NOW.getTime() + 61_000) })) as WaReport;
      expect(fresh.totals.whatsapp).toBe(first.totals.whatsapp + 100);
    } finally {
      await prisma.cmsArticleView.deleteMany({ where: { portal: PORTAL, articleId: `late-${RUN}` } });
      __resetWhatsAppCache();
    }
  });

  it('resolveWaRequest rejects with typed errors the route turns into a 400', () => {
    expect(() => resolveWaRequest({ group: 'x' }, NOW)).toThrow(WaRequestError);
    expect(() => resolveWaRequest({ from: '2025-11-01', to: '2026-12-10' }, NOW)).toThrow(/limited to 400 days/);
    expect(resolveWaRequest({ from: '2025-11-06', to: '2026-12-10' }, NOW).previous).toEqual({ from: '2024-10-02', to: '2025-11-05' }); // 400 days, then the 400 before it
  });
});
