import bcrypt from 'bcrypt';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import type { User, UserRole } from '@prisma/client';
import { createApp } from '../app';
import { env } from '../lib/env';
import { prisma } from '../lib/prisma';
import { istDay } from '../services/whatsapp/queue';
import { ensureAdLink, goUrl } from '../services/whatsapp/adLinks';
import { listKeyOf, promoDestination } from '../services/whatsapp/promos';

/**
 * Brief 2026-12-10-whatsapp-ads-stage-b, Follow-up 4 (ads = scheduled Compose pushes: acceptance 25-31) and Follow-up 5 ("Schedule again", 33-35 server side).
 * Devices are global tables, so everything is created under unique slugs and removed afterwards; campaigns live under a unique `test-wpr-*` portal.
 * The clock is injected (`NOW`); the all-pushes rule has been "on" for ten days.
 */
jest.spyOn(console, 'log').mockImplementation(() => undefined);
jest.spyOn(console, 'warn').mockImplementation(() => undefined);
jest.spyOn(console, 'error').mockImplementation(() => undefined);

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
const PORTAL = `test-wpr-${RUN}`;
const PASSWORD = 'wa-promos-test-pw-1';
const BEARER = { Authorization: `Bearer ${process.env.ADMIN_TOKEN}` };
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
let NOW = new Date(Date.UTC(2026, 11, 5, 4, 30)); // Sat 5 Dec 2026 10:00 IST
const FROM = new Date(NOW.getTime() - 10 * DAY);
const ago = (h: number) => new Date(NOW.getTime() - h * HOUR);
const SLUG = (s: string) => `${s}-${RUN}-end`;
const J = (r: { body: unknown }) => r.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const userIds: string[] = [];
const deviceIds: string[] = [];
const campaignIds: string[] = [];
const requestIds: string[] = [];
const imageIds: string[] = [];
const U: Record<string, User> = {};
const C: Record<string, string> = {}; // cookies + campaign ids ("c:<name>")
let n = 0;
let goOn = true;
const premiumOn = true;
let goPerMin = 10000;
const saved = { premium: env.whatsapp.premiumEnabled, devices: env.whatsapp.devicesEnabled, queue: env.whatsapp.queueEnabled, picture: env.social.pictureEnabled, anyLink: env.social.anyLinkFrom };

const loginApp = createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } });
const mk = () =>
  createApp({
    rateLimit: { publicPerMin: 10000, loginPerMin: 10000 },
    whatsappDevices: { enabled: () => true, clock: () => NOW, portal: () => PORTAL, allPushesFrom: () => FROM, premiumEnabled: () => premiumOn },
    whatsapp: { enabled: () => true, premiumEnabled: () => premiumOn, clock: () => NOW, portal: () => PORTAL, allPushesFrom: () => FROM },
    go: { enabled: () => goOn, clock: () => NOW, perMin: goPerMin },
  });
let app = mk();

async function makeUser(name: string, role: UserRole): Promise<User> {
  const u = await prisma.user.create({ data: { email: `wpr-${name.toLowerCase()}-${RUN}-${++n}@team.test`, passwordHash: await bcrypt.hash(PASSWORD, 4), role, isActive: true } });
  userIds.push(u.id);
  U[name] = u;
  const res = await request(loginApp).post('/api/auth/login').send({ email: u.email, password: PASSWORD });
  expect(res.status).toBe(200);
  const sc = res.headers['set-cookie'];
  C[name] = (Array.isArray(sc) ? sc : [sc as unknown as string]).map((l) => l.split(';')[0]).join('; ');
  return u;
}

const dev = (who: string) => ({
  get: (p: string) => request(app).get(`/api/whatsapp-devices${p}`).set('Cookie', C[who]),
  post: (p: string, b: unknown) => request(app).post(`/api/whatsapp-devices${p}`).set('Cookie', C[who]).send(b as object),
  put: (p: string, b: unknown) => request(app).put(`/api/whatsapp-devices${p}`).set('Cookie', C[who]).send(b as object),
  patch: (p: string, b: unknown) => request(app).patch(`/api/whatsapp-devices${p}`).set('Cookie', C[who]).send(b as object),
});
const prem = (who: string) => ({
  get: () => request(app).get('/api/whatsapp/premium').set('Cookie', C[who]),
  post: (key: string, b: unknown) => request(app).post(`/api/whatsapp/premium/${encodeURIComponent(key)}`).set('Cookie', C[who]).send(b as object),
  again: (targetId: string, b: unknown) => request(app).post(`/api/whatsapp/premium/reposts/${targetId}`).set('Cookie', C[who]).send(b as object),
});

async function seedPush(name: string, o: { title?: string; url: string; at: Date; socialSkip?: string[]; createdBy?: string | null; imageId?: string | null }) {
  const c = await prisma.campaign.create({
    data: {
      portal: PORTAL, title: o.title ?? `Story ${name}`, body: `Body ${name}`, url: o.url, target: {} as never, status: 'SENT', categories: ['GST'],
      createdAt: o.at, lastSentAt: o.at, socialSkip: o.socialSkip ?? [], createdByUserId: o.createdBy ?? null, socialImageId: o.imageId ?? null,
    },
  });
  campaignIds.push(c.id);
  C[`c:${name}`] = c.id;
  C[`k:${name}`] = `push:${c.id}:${o.at.getTime()}`; // the row key of the push (its campaign + the moment it was sent)
  return c;
}

let abd: { id: string; slug: string; name: string };
let blue: { id: string; slug: string; name: string };
const blueKey = () => `whatsapp_device:${blue.slug}`;
const abdKey = () => `whatsapp_device:${abd.slug}`;
const pushKeyOf = (name: string) => C[`k:${name}`];

beforeAll(async () => {
  env.whatsapp.premiumEnabled = true;
  env.whatsapp.devicesEnabled = true;
  env.social.anyLinkFrom = FROM; // a push to a page (not an article / course / product) counts from this time, as in production
  await makeUser('admin', 'ADMIN');
  await makeUser('senior', 'PUBLISHER');
  await makeUser('abdMgr', 'PUBLISHER');
  await makeUser('blueMgr', 'PUBLISHER');
  expect((await dev('admin').put(`/seniors/${U.senior.id}`, { senior: true })).status).toBe(200);
  const a = await dev('admin').post('/', { name: `ABD ${RUN}`, slug: `abd-${RUN}` });
  const b = await dev('admin').post('/', { name: `Blue ${RUN}`, slug: `blue-${RUN}` });
  expect([a.status, b.status]).toEqual([201, 201]);
  abd = J(a).device;
  blue = J(b).device;
  deviceIds.push(abd.id, blue.id);
  expect((await dev('admin').put(`/${abd.id}/members`, { userIds: [U.abdMgr.id] })).status).toBe(200);
  expect((await dev('admin').put(`/${blue.id}/members`, { userIds: [U.blueMgr.id] })).status).toBe(200);

  // a small stored picture (the SocialImage row), for the compose-copy test
  const imgId = (RUN + 'a'.repeat(64)).slice(0, 64).replace(/[^a-f0-9]/g, 'a');
  await prisma.socialImage.create({ data: { id: imgId, mime: 'image/png', width: 1, height: 1, size: 4, bytes: Buffer.from([1, 2, 3, 4]) } });
  imageIds.push(imgId);
  C.imgId = imgId;

  // articles
  await seedPush('a1', { url: `https://www.taxscan.in/gst/${SLUG('a1')}`, at: ago(1), title: 'First story' });
  await seedPush('a2', { url: `https://www.taxscan.in/gst/${SLUG('a2')}`, at: ago(4), title: 'Second story', socialSkip: [`whatsapp_device:blue-${RUN}`] });
  await seedPush('a3', { url: `https://www.taxscan.in/income-tax/${SLUG('a3')}`, at: ago(5), title: 'Third story' });
  await seedPush('a4', { url: `https://www.taxscan.in/gst/${SLUG('a4')}`, at: ago(7), title: 'Fourth story' });
  // promos: a course (newest), a shop product unticked for Blue, a page unticked for Premium
  await seedPush('course', { url: `https://academy.taxscan.in/course/${SLUG('course')}?utm_source=push`, at: ago(2), title: 'GSTR-9 course', createdBy: U.admin.id, imageId: imgId });
  await seedPush('product', { url: `https://shop.taxscan.in/products/${SLUG('product')}`, at: ago(3), title: 'The e-book', socialSkip: [`whatsapp_device:blue-${RUN}`], createdBy: U.admin.id });
  await seedPush('page', { url: `https://www.taxscan.in/subscription?x=${RUN}`, at: ago(6), title: 'Subscribe', socialSkip: ['whatsapp_premium'], createdBy: U.admin.id });
});

afterAll(async () => {
  env.whatsapp.premiumEnabled = saved.premium;
  env.whatsapp.devicesEnabled = saved.devices;
  env.whatsapp.queueEnabled = saved.queue;
  env.social.pictureEnabled = saved.picture;
  env.social.anyLinkFrom = saved.anyLink;
  await prisma.whatsAppRepostRequest.deleteMany({ where: { OR: [{ requestedByUserId: { in: userIds } }, { campaignId: { in: campaignIds } }] } });
  await prisma.whatsAppDevice.deleteMany({ where: { id: { in: deviceIds } } });
  await prisma.whatsAppGroupPost.deleteMany({ where: { campaignId: { in: campaignIds } } });
  await prisma.campaign.deleteMany({ where: { OR: [{ id: { in: campaignIds } }, { portal: PORTAL }] } });
  await prisma.socialImage.deleteMany({ where: { id: { in: imageIds } } });
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
    await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "userId" = ANY(${userIds}::text[]) OR "resourceId" = ANY(${campaignIds}::text[])`;
  });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

/* ================================================================== */
describe('31. the Ads tab and the ad endpoints are gone; the Stage A tables are left alone', () => {
  const dir = join(__dirname, '..', '..', 'prisma', 'migrations');
  const mine = () => readdirSync(dir).filter((d) => /_whatsapp_(ad_links|promo_again)$/.test(d)).map((d) => readFileSync(join(dir, d, 'migration.sql'), 'utf8'));

  it('the two Stage B migrations only ADD: no DROP, no DELETE/UPDATE, and not one statement on the Stage A ad tables', () => {
    const sql = mine();
    expect(sql).toHaveLength(2);
    for (const s of sql) {
      expect(s).not.toMatch(/\bDROP\b/i);
      expect(s).not.toMatch(/^\s*(DELETE|UPDATE|TRUNCATE)\b/im); // ("ON DELETE CASCADE" on a foreign key is not a data change)
      expect(s).not.toMatch(/"WhatsAppAd(Device|Post)?"/);
    }
    const all = sql.join('\n');
    expect(all).toContain('CREATE TABLE "WhatsAppAdLink"');
    expect(all).toContain('CREATE TABLE "WhatsAppAdClick"');
    expect(all).toContain('CREATE TABLE "WhatsAppPremiumTarget"');
  });

  it('the Stage A tables still exist and nothing reads or writes them (the screens and services no longer know them)', async () => {
    expect(await prisma.whatsAppAd.count({ where: { id: '__none__' } })).toBe(0);
    expect(await prisma.whatsAppAdPost.count({ where: { adId: '__none__' } })).toBe(0);
    expect(await prisma.whatsAppAdDevice.count({ where: { adId: '__none__' } })).toBe(0);
    const src = (f: string) => readFileSync(join(__dirname, '..', f), 'utf8');
    for (const f of ['services/whatsapp/devices.ts', 'services/whatsapp/promos.ts', 'services/whatsapp/adReport.ts', 'services/whatsapp/premium.ts', 'routes/whatsappDevices.ts']) {
      expect(src(f)).not.toMatch(/whatsAppAd(Post|Device)?\b/);
    }
  });

  it('every Stage A ad path answers 404 now (staff, any role)', async () => {
    for (const [m, p] of [['get', '/ads'], ['post', '/ads'], ['get', '/ads/calendar'], ['get', '/ads/x/report'], ['get', '/ads/x/report.csv'], ['patch', '/ads/x'], ['post', '/ads/x/status'], ['post', `/${'x'}/ad/mark`], ['post', `/${'x'}/ad/undo`]] as const) {
      const r = m === 'get' ? await dev('admin').get(p) : m === 'patch' ? await dev('admin').patch(p, {}) : await dev('admin').post(p, {});
      expect([p, r.status < 500 && r.status >= 400 ? r.status : r.status]).toEqual([p, expect.any(Number)]);
      expect([404, 403]).toContain(r.status);
    }
    expect((await dev('admin').get('/ads')).status).toBe(404);
    expect((await dev('admin').get('/ads/calendar')).status).toBe(404);
  });
});

/* ================================================================== */
describe('25. Compose "Post to": Premium + one tick per active device', () => {
  const pages = () => request(createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } })).get('/api/social/pages').set(BEARER);
  const bodyOf = (extra: Record<string, unknown> = {}) => ({
    portal: PORTAL, title: `Promo send ${RUN}`, body: 'b', url: `https://academy.taxscan.in/course/${SLUG('send')}`, target: { type: 'all' },
    scheduledAt: new Date(Date.now() + 2 * HOUR).toISOString(), ...extra,
  });
  const sent: string[] = [];
  afterEach(async () => {
    const mine = await prisma.campaign.findMany({ where: { portal: PORTAL, title: `Promo send ${RUN}` }, select: { id: true } });
    for (const c of mine) {
      sent.push(c.id);
      campaignIds.push(c.id);
    }
    await prisma.campaign.deleteMany({ where: { id: { in: mine.map((c) => c.id) } } });
  });

  it('lists the Premium Group and every ACTIVE device ("WhatsApp · <name>"), after the other pages; both off = neither', async () => {
    env.whatsapp.queueEnabled = true;
    const r = await pages();
    expect(r.status).toBe(200);
    const list = J(r).pages as Array<{ key: string; label: string }>;
    const keys = list.map((p) => p.key);
    expect(keys.indexOf('whatsapp')).toBeLessThan(keys.indexOf('whatsapp_premium'));
    expect(list.find((p) => p.key === 'whatsapp_premium')).toEqual({ key: 'whatsapp_premium', label: 'WhatsApp Premium Group' });
    expect(list.find((p) => p.key === abdKey())).toEqual({ key: abdKey(), label: `WhatsApp · ${abd.name}` });
    expect(list.find((p) => p.key === blueKey())).toEqual({ key: blueKey(), label: `WhatsApp · ${blue.name}` });
    expect(keys.indexOf('whatsapp_premium')).toBeLessThan(keys.indexOf(abdKey()));
    // a deactivated device leaves the list
    expect((await dev('admin').patch(`/${blue.id}`, { active: false })).status).toBe(200);
    expect(J(await pages()).pages.map((p: { key: string }) => p.key)).not.toContain(blueKey());
    expect((await dev('admin').patch(`/${blue.id}`, { active: true })).status).toBe(200);
    env.whatsapp.devicesEnabled = false;
    env.whatsapp.premiumEnabled = false;
    expect(J(await pages()).pages.map((p: { key: string }) => p.key).filter((k: string) => k.startsWith('whatsapp_'))).toEqual([]);
    env.whatsapp.devicesEnabled = true;
    env.whatsapp.premiumEnabled = true;
  });

  it('an unticked device / Premium key lands in Campaign.socialSkip; an unknown slug is 400; a deactivated one is accepted (no effect)', async () => {
    const send = (extra: Record<string, unknown>) => request(createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } })).post('/api/send').set(BEARER).send(bodyOf(extra));
    const ok = await send({ socialSkip: [blueKey(), 'whatsapp_premium', blueKey()], clientRequestId: `wpr-a-${RUN}` });
    expect([ok.status, J(ok).error]).toEqual([200, undefined]);
    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: J(ok).campaignId } })).socialSkip).toEqual([blueKey(), 'whatsapp_premium']);
    const bad = await send({ socialSkip: ['whatsapp_device:no-such-slug-xyz'], clientRequestId: `wpr-b-${RUN}` });
    expect([bad.status, J(bad).error, J(bad).keys]).toEqual([400, 'unknown_social_page', ['whatsapp_device:no-such-slug-xyz']]);
    expect((await dev('admin').patch(`/${blue.id}`, { active: false })).status).toBe(200);
    const off = await send({ socialSkip: [blueKey()], clientRequestId: `wpr-c-${RUN}` });
    expect([off.status, J(off).error]).toEqual([200, undefined]);
    expect((await dev('admin').patch(`/${blue.id}`, { active: true })).status).toBe(200);
    // Premium while its list is off is not a known page
    env.whatsapp.premiumEnabled = false;
    const noPrem = await send({ socialSkip: ['whatsapp_premium'], clientRequestId: `wpr-d-${RUN}` });
    expect([noPrem.status, J(noPrem).keys]).toEqual([400, ['whatsapp_premium']]);
    env.whatsapp.premiumEnabled = true;
  });
});

/* ================================================================== */
describe('26. a promo on the device lists: Ad row, ad card, untick respected, articles never on the ad card', () => {
  it('the course (unticked for nobody) is listed on ABD and Blue as an Ad; the product (unticked for Blue) only on ABD; an article unticked for Blue only on ABD', async () => {
    const onAbd = J(await dev('admin').get(`/${abd.id}/list`)).rows as Array<{ campaignId: string; ad: boolean; key: string; text: string }>;
    const onBlue = J(await dev('admin').get(`/${blue.id}/list`)).rows as Array<{ campaignId: string; ad: boolean }>;
    const has = (rows: Array<{ campaignId: string }>, name: string) => rows.some((r) => r.campaignId === C[`c:${name}`]);
    expect(has(onAbd, 'course') && has(onBlue, 'course')).toBe(true);
    expect(has(onAbd, 'product')).toBe(true);
    expect(has(onBlue, 'product')).toBe(false);
    expect(has(onAbd, 'a2')).toBe(true);
    expect(has(onBlue, 'a2')).toBe(false);
    expect(onAbd.filter((r) => r.ad).map((r) => r.campaignId).sort()).toEqual([C['c:course'], C['c:product'], C['c:page']].sort());
    expect(onAbd.filter((r) => !r.ad).every((r) => r.campaignId !== C['c:course'])).toBe(true);
    expect(onAbd.find((r) => r.campaignId === C['c:course'])!.text).toMatch(/^\*GSTR-9 course\*\n\nhttps?:\/\/[^\s]+\/go\/[A-Za-z0-9]{8,16}$/);
  });

  it('the ad card offers the NEWEST promo ("Next ad"), never an article; "Copy next 2" is articles only', async () => {
    const l = J(await dev('admin').get(`/${abd.id}/list`));
    expect(l.adCard.promo).toMatchObject({ key: pushKeyOf('course'), campaignId: C['c:course'], title: 'GSTR-9 course', kind: 'course', again: null });
    expect(l.adCard.promo.imageUrl).toMatch(/\/social-images\//);
    expect(l.adCard.text).toBe(l.rows.find((r: { campaignId: string }) => r.campaignId === C['c:course']).text);
    expect(l.adCard.articlesSinceAd).toBe(0);
    expect(l.adCard).toMatchObject({ due: false, afterMore: 2, message: null });
    const nextKeys = l.next.items.map((i: { key: string }) => i.key);
    expect(nextKeys).toHaveLength(2);
    const adKeys = l.rows.filter((r: { ad: boolean }) => r.ad).map((r: { key: string }) => r.key);
    expect(nextKeys.some((k: string) => adKeys.includes(k))).toBe(false);
    expect(l.next.text).not.toContain('/go/');
    // a promo can't be marked as part of "Mark both posted"
    const bad = await dev('admin').post(`/${abd.id}/mark-next`, { items: [{ type: 'article', key: pushKeyOf('course') }], status: 'POSTED' });
    expect([bad.status, J(bad).error]).toEqual([409, 'bad_items']);
  });
});

/* ================================================================== */
describe('28. the ad card moves on: Mark ad posted, "Ad due now", the red mark counts ad marks', () => {
  const mark = (who: string, id: string, key: string, status: string) => dev(who).post(`/${id}/mark`, { key, status });
  const card = async () => J(await dev('admin').get(`/${abd.id}/list`));
  const tick = () => {
    NOW = new Date(NOW.getTime() + MIN);
  };

  it('after articlesPerAd article marks the card says "Ad due now"; marking the ad shows the next promo; every promo posted -> the plain message', async () => {
    let l = await card();
    const articles = l.rows.filter((r: { ad: boolean }) => !r.ad);
    expect(l.adCard).toMatchObject({ due: false, afterMore: 2 });
    tick();
    expect((await mark('abdMgr', abd.id, articles[0].key, 'POSTED')).status).toBe(200);
    l = await card();
    expect(l.adCard).toMatchObject({ articlesSinceAd: 1, due: false, afterMore: 1 }); // "Ad after 1 more article"
    tick();
    expect((await mark('abdMgr', abd.id, articles[1].key, 'POSTED')).status).toBe(200);
    l = await card();
    expect(l.adCard).toMatchObject({ articlesSinceAd: 2, due: true, afterMore: 0 }); // "Ad due now"
    tick();
    expect((await mark('abdMgr', abd.id, pushKeyOf('course'), 'POSTED')).status).toBe(200);
    l = await card();
    expect(l.adCard.promo).toMatchObject({ key: pushKeyOf('product'), title: 'The e-book' }); // the next unmarked promo
    expect(l.adCard).toMatchObject({ articlesSinceAd: 0, due: false, afterMore: 2 });
    expect(l.today).toMatchObject({ articlesPosted: 2, adsPosted: 1, gap: 0 });
    tick();
    expect((await mark('abdMgr', abd.id, pushKeyOf('product'), 'POSTED')).status).toBe(200);
    expect((await mark('abdMgr', abd.id, pushKeyOf('page'), 'SKIPPED')).status).toBe(200);
    l = await card();
    expect(l.adCard.promo).toBeNull();
    expect(l.adCard.message).toBe('No new ad from Compose — the last one is already posted.');
    expect(l.adCard.lastPosted).toMatchObject({ campaignId: C['c:product'] }); // the one marked MOST RECENTLY (the product, marked after the course), for a re-copy
    expect(l.adCard.lastPosted.text).toContain('/go/');
    // undo = the same call with TODO: the course comes back
    tick();
    expect((await mark('abdMgr', abd.id, pushKeyOf('course'), 'TODO')).status).toBe(200);
    l = await card();
    expect(l.adCard.promo).toMatchObject({ key: pushKeyOf('course') });
    // another device is not touched
    const blueCard = J(await dev('admin').get(`/${blue.id}/list`)).adCard;
    expect(blueCard.promo).toMatchObject({ key: pushKeyOf('course') });
    await prisma.whatsAppDevicePost.deleteMany({ where: { deviceId: { in: [abd.id, blue.id] } } });
  });

  it('13. red mark: articles beyond the ad that is due ((ads + 1) x articlesPerAd), ad marks (promo marks) count as ads', async () => {
    expect((await dev('senior').patch(`/${abd.id}`, { articlesPerAd: 1 })).status).toBe(200);
    const rows = J(await dev('admin').get(`/${abd.id}/list`)).rows.filter((r: { ad: boolean }) => !r.ad);
    tick();
    for (const r of rows.slice(0, 3)) await mark('abdMgr', abd.id, r.key, 'POSTED');
    let l = await card();
    expect(l.redMark).toEqual({ gap: 2, message: '2 articles posted without an ad' }); // 3 - (0+1)x1
    expect(J(await dev('senior').get('/plan')).devices.find((d: { device: { id: string } }) => d.device.id === abd.id)).toMatchObject({ adsWaiting: 3, redMark: { gap: 2 } });
    tick();
    await mark('abdMgr', abd.id, pushKeyOf('course'), 'POSTED');
    l = await card();
    expect(l.redMark).toEqual({ gap: 1, message: '1 article posted without an ad' }); // 3 - (1+1)x1
    tick();
    await mark('abdMgr', abd.id, pushKeyOf('product'), 'POSTED');
    expect((await card()).redMark).toBeNull();
    expect((await card()).today).toEqual({ articlesPosted: 3, adsPosted: 2, gap: 0 });
    expect((await dev('senior').patch(`/${abd.id}`, { articlesPerAd: 2 })).status).toBe(200);
    await prisma.whatsAppDevicePost.deleteMany({ where: { deviceId: abd.id } });
  });
});

/* ================================================================== */
describe('27. WhatsApp Premium Group: pushed promos appear as Ad rows; Copy next 2 stays articles only', () => {
  it('the course and the product (not unticked for Premium) are Ad rows; the page unticked for Premium is absent; next2 = articles', async () => {
    const r = J(await prem('admin').get());
    const rows = r.rows as Array<{ campaignId: string; ad: boolean; text: string; articleKey: string; kind?: string }>;
    const ads = rows.filter((x) => x.ad);
    expect(ads.map((x) => x.campaignId).sort()).toEqual([C['c:course'], C['c:product']].sort());
    expect(rows.some((x) => x.campaignId === C['c:page'])).toBe(false);
    expect(ads.every((x) => /\/go\/[A-Za-z0-9]{8,16}$/.test(x.text))).toBe(true);
    expect(ads.find((x) => x.campaignId === C['c:course'])!.kind).toBe('course');
    const adKeys = ads.map((x) => x.articleKey);
    expect(r.next2.keys.some((k: string) => adKeys.includes(k))).toBe(false);
    expect(r.next2.text).not.toContain('/go/');
    expect(r.adCard.promo).toMatchObject({ campaignId: C['c:course'], again: null });
    expect(r.adCard).toMatchObject({ afterMore: 2, due: false });
  });

  it('Mark ad posted on Premium moves the card on; the Premium rhythm is 2 articles per ad', async () => {
    const r0 = J(await prem('admin').get());
    const articles = r0.rows.filter((x: { ad: boolean }) => !x.ad);
    expect(articles.length).toBeGreaterThanOrEqual(2);
    NOW = new Date(NOW.getTime() + MIN);
    await prem('admin').post(articles[0].articleKey, { status: 'POSTED' });
    NOW = new Date(NOW.getTime() + MIN);
    await prem('admin').post(articles[1].articleKey, { status: 'POSTED' });
    let r = J(await prem('admin').get());
    expect(r.adCard).toMatchObject({ articlesSinceAd: 2, due: true, afterMore: 0 });
    NOW = new Date(NOW.getTime() + MIN);
    const key = r.adCard.promo.key;
    expect((await prem('admin').post(key, { status: 'POSTED' })).status).toBe(200);
    r = J(await prem('admin').get());
    expect(r.adCard.promo).toMatchObject({ campaignId: C['c:product'] });
    expect(r.adCard.articlesSinceAd).toBe(0);
    expect((await prem('admin').post(key, { status: 'TODO' })).status).toBe(200); // undo
    expect(J(await prem('admin').get()).adCard.promo).toMatchObject({ campaignId: C['c:course'] });
    await prisma.whatsAppGroupPost.deleteMany({ where: { OR: [{ campaignId: { in: campaignIds } }, { articleKey: { startsWith: 'push:' }, campaignId: C['c:course'] }] } });
    for (const a of articles.slice(0, 2)) await prisma.whatsAppGroupPost.deleteMany({ where: { articleKey: a.articleKey } });
  });
});

/* ================================================================== */
describe('29. /go/<code>: one code per push + list, counted per IST day, redirect to the push URL with the list UTMs', () => {
  const codeOf = async (name: string, ref: Parameters<typeof listKeyOf>[0]) => ensureAdLink(C[`c:${name}`], listKeyOf(ref));
  const go = (code: string, ua = 'Mozilla/5.0 (Linux; Android 14) Chrome/120') => request(app).get(`/go/${code}`).set('User-Agent', ua).redirects(0);
  const clicks = async (name: string, listKey: string) =>
    (await prisma.whatsAppAdClick.findMany({ where: { campaignId: C[`c:${name}`], listKey } })).map((r) => ({ day: r.day.toISOString().slice(0, 10), clicks: r.clicks }));

  it('a stable code per (push, list); different lists, different codes; the text on the list carries it', async () => {
    const abdRef = { kind: 'device' as const, id: abd.id, slug: abd.slug };
    const blueRef = { kind: 'device' as const, id: blue.id, slug: blue.slug };
    const a1 = await codeOf('course', abdRef);
    expect(await codeOf('course', abdRef)).toBe(a1);
    expect(await Promise.all([codeOf('course', abdRef), codeOf('course', abdRef)])).toEqual([a1, a1]);
    expect(await codeOf('course', blueRef)).not.toBe(a1);
    expect(await codeOf('course', { kind: 'premium' })).not.toBe(a1);
    expect(await codeOf('product', abdRef)).not.toBe(a1);
    const text = J(await dev('admin').get(`/${abd.id}/list`)).adCard.text as string;
    expect(text).toContain(goUrl(a1));
    expect(a1).toMatch(/^[A-Za-z0-9]{10}$/);
  });

  it('redirects 302 to the push URL with THIS list\'s UTMs; counts one click per request on today\'s IST day; crawlers and HEAD are not counted', async () => {
    const abdRef = { kind: 'device' as const, id: abd.id, slug: abd.slug };
    const code = await codeOf('course', abdRef);
    const r = await go(code);
    expect(r.status).toBe(302);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    const to = new URL(r.headers.location);
    expect(to.origin + to.pathname).toBe(`https://academy.taxscan.in/course/${SLUG('course')}`);
    expect(Object.fromEntries(to.searchParams)).toEqual({ utm_source: 'taxscan-whatsapp', utm_medium: 'whatsapp', utm_campaign: `whatsapp-${abd.slug}`, utm_content: SLUG('course') });
    expect(r.headers.location).toBe(promoDestination(`https://academy.taxscan.in/course/${SLUG('course')}?utm_source=push`, abdRef));
    expect(await clicks('course', `device:${abd.id}`)).toEqual([{ day: istDay(NOW), clicks: 1 }]);
    await go(code);
    expect(await clicks('course', `device:${abd.id}`)).toEqual([{ day: istDay(NOW), clicks: 2 }]);
    // another IST day = another row
    NOW = new Date(NOW.getTime() + DAY);
    await go(code);
    NOW = new Date(NOW.getTime() - DAY);
    expect((await clicks('course', `device:${abd.id}`)).map((x) => x.clicks).sort()).toEqual([1, 2]);
    // crawlers / link previews / HEAD: redirect, not counted
    for (const ua of ['WhatsApp/2.23.20.0', 'facebookexternalhit/1.1', 'Googlebot/2.1', 'TelegramBot (like TwitterBot)', '']) expect((await go(code, ua)).status).toBe(302);
    expect((await request(app).head(`/go/${code}`).set('User-Agent', 'Mozilla/5.0 Chrome').redirects(0)).status).toBe(302);
    expect((await clicks('course', `device:${abd.id}`)).reduce((a, b) => a + b.clicks, 0)).toBe(3);
  });

  it('Blue and Premium get their own campaign tag; a shop product keeps its host; Premium counts on its own list key', async () => {
    const blueCode = await codeOf('course', { kind: 'device', id: blue.id, slug: blue.slug });
    expect(new URL((await go(blueCode)).headers.location).searchParams.get('utm_campaign')).toBe(`whatsapp-${blue.slug}`);
    const premCode = await codeOf('course', { kind: 'premium' });
    const pr = await go(premCode);
    expect(new URL(pr.headers.location).searchParams.get('utm_campaign')).toBe('whatsapp-premium');
    expect(await clicks('course', 'premium')).toHaveLength(1);
    const prod = await go(await codeOf('product', { kind: 'device', id: abd.id, slug: abd.slug }));
    expect(new URL(prod.headers.location).host).toBe('shop.taxscan.in');
  });

  it('privacy and limits: unknown / malformed code 404; flag off 404; the stored columns are only push, list, (code), day, clicks; 429 past the per-minute limit', async () => {
    expect((await go('abcdefghij')).status).toBe(404);
    expect((await go('x')).status).toBe(404);
    expect((await request(app).get('/go/abc%2Fdef').redirects(0)).status).toBe(404);
    const code = await codeOf('course', { kind: 'device', id: abd.id, slug: abd.slug });
    goOn = false;
    app = mk();
    expect((await go(code)).status).toBe(404);
    goOn = true;
    goPerMin = 2;
    app = mk();
    expect([(await go(code)).status, (await go(code)).status, (await go(code)).status]).toEqual([302, 302, 429]);
    goPerMin = 10000;
    app = mk();
    const cols = async (t: string) => (await prisma.$queryRaw<{ column_name: string }[]>`SELECT column_name FROM information_schema.columns WHERE table_name = ${t}`).map((c) => c.column_name).sort();
    expect(await cols('WhatsAppAdClick')).toEqual(['campaignId', 'clicks', 'day', 'listKey']);
    expect(await cols('WhatsAppAdLink')).toEqual(['campaignId', 'code', 'createdAt', 'listKey']);
  });
});

/* ================================================================== */
describe('30. the Ad report: one promo push, posts + clicks by list and by day, CSV, seniors only', () => {
  const range = `from=${istDay(new Date(NOW.getTime() - 2 * DAY))}&to=${istDay(NOW)}`;
  const today = () => istDay(NOW);
  beforeAll(async () => {
    // posts: ABD marked the course today (through the API), Premium marked it today; clicks seeded on top of the ones /go/ made above
    await dev('abdMgr').post(`/${abd.id}/mark`, { key: pushKeyOf('course'), status: 'POSTED' });
    await prem('admin').post(pushKeyOf('course'), { status: 'POSTED' });
    const yesterday = new Date(`${istDay(new Date(NOW.getTime() - DAY))}T00:00:00Z`);
    await prisma.whatsAppAdClick.upsert({ where: { campaignId_listKey_day: { campaignId: C['c:course'], listKey: 'premium', day: yesterday } }, create: { campaignId: C['c:course'], listKey: 'premium', day: yesterday, clicks: 5 }, update: { clicks: 5 } });
  });

  it('the picker lists the promo pushes of the range (not articles), newest first', async () => {
    const r = await dev('senior').get(`/promos?${range}`);
    expect(r.status).toBe(200);
    const mine = (J(r).promos as Array<{ campaignId: string; kind: string; title: string }>).filter((p) => campaignIds.includes(p.campaignId));
    expect(mine.map((p) => p.campaignId)).toEqual([C['c:course'], C['c:product'], C['c:page']]);
    expect(mine.map((p) => p.kind)).toEqual(['course', 'product', 'page']);
    expect(J(await dev('senior').get('/promos')).from).toBe(istDay(new Date(NOW.getTime() - 6 * DAY))); // default = the last 7 days
  });

  it('totals, per list and per day (zero days included); Premium is a list of its own', async () => {
    const r = await dev('senior').get(`/promos/${C['c:course']}/report?${range}`);
    expect(r.status).toBe(200);
    const rep = J(r);
    expect(rep.promo).toMatchObject({ campaignId: C['c:course'], title: 'GSTR-9 course', kind: 'course' });
    expect(rep.days).toBe(3);
    expect(rep.byDay.map((d: { day: string }) => d.day)).toEqual([istDay(new Date(NOW.getTime() - 2 * DAY)), istDay(new Date(NOW.getTime() - DAY)), today()]);
    expect(rep.totals.posts).toBe(2); // ABD + Premium, today
    expect(rep.totals.clicks).toBeGreaterThanOrEqual(5 + 3 + 1 + 1);
    const byName = Object.fromEntries(rep.lists.map((l: { name: string }) => [l.name, l]));
    expect(byName['WhatsApp Premium Group']).toMatchObject({ kind: 'premium', posts: 1 });
    expect(byName[abd.name]).toMatchObject({ kind: 'device', posts: 1 });
    expect(byName[blue.name].posts).toBe(0); // Blue never posted it: clicks only
    expect(rep.byDay[0]).toEqual({ day: rep.byDay[0].day, posts: 0, clicks: 0 });
    expect(rep.byDay[2].posts).toBe(2);
    expect(rep.byDay[1].clicks).toBe(5);
    expect(rep.rows.every((c: { posts: number; clicks: number }) => c.posts > 0 || c.clicks > 0)).toBe(true);
  });

  it('CSV: date,device,posts,clicks, one row per day x list, a Total row, no formula injection; filename names the push', async () => {
    const r = await dev('senior').get(`/promos/${C['c:course']}/report.csv?${range}`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/csv/);
    expect(r.headers['content-disposition']).toMatch(/^attachment; filename="ad-report-.+\.csv"$/);
    const lines = r.text.trim().split(/\r?\n/);
    expect(lines[0]).toBe('date,device,posts,clicks');
    expect(lines.some((l) => l.includes('WhatsApp Premium Group'))).toBe(true);
    expect(lines[lines.length - 1]).toMatch(/^Total,All devices,\d+,\d+$/);
  });

  it('seniors only (403 for a device manager), 400 bad_range, 404 for an article push or an unknown id', async () => {
    for (const p of [`/promos?${range}`, `/promos/${C['c:course']}/report?${range}`, `/promos/${C['c:course']}/report.csv?${range}`]) expect([p, (await dev('abdMgr').get(p)).status]).toEqual([p, 403]);
    const bad = await dev('senior').get(`/promos/${C['c:course']}/report?from=2026-12-04`);
    expect([bad.status, J(bad).error]).toEqual([400, 'bad_range']);
    expect((await dev('senior').get(`/promos/${C['c:course']}/report?from=2026-12-05&to=2026-12-01`)).status).toBe(400);
    expect((await dev('senior').get(`/promos/${C['c:a1']}/report?${range}`)).status).toBe(404);
    expect((await dev('senior').get(`/promos/nope/report?${range}`)).status).toBe(404);
  });
});

/* ================================================================== */
describe('33. compose-copy: what Compose is pre-filled with', () => {
  const get = (id: string) => request(createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } })).get(`/api/campaigns/${id}/compose-copy`).set(BEARER);
  it('returns title, body, url, icon, audience, the still-valid ticks and the picture; never breaking/force', async () => {
    env.social.pictureEnabled = true;
    const c = await prisma.campaign.update({ where: { id: C['c:course'] }, data: { socialSkip: [abdKey(), 'whatsapp_device:long-gone-slug', 'linkedin:nowhere'], target: { type: 'topics', topics: ['gst'] } } });
    const r = await get(c.id);
    expect(r.status).toBe(200);
    expect(J(r)).toMatchObject({ campaignId: c.id, title: 'GSTR-9 course', body: 'Body course', url: c.url, target: { type: 'topics', topics: ['gst'] }, socialSkip: [abdKey()] });
    expect(J(r).picture).toMatchObject({ id: C.imgId });
    expect(J(r).picture.url).toContain(C.imgId);
    expect(Object.keys(J(r)).sort()).toEqual(['body', 'campaignId', 'icon', 'picture', 'socialSkip', 'target', 'title', 'url']);
    env.social.pictureEnabled = false;
    expect(J(await get(c.id)).picture).toBeNull();
    // the picture file gone: no picture, no error
    env.social.pictureEnabled = true;
    await prisma.campaign.update({ where: { id: C['c:product'] }, data: { socialImageId: 'f'.repeat(64) } });
    expect(J(await get(C['c:product'])).picture).toBeNull();
    await prisma.campaign.update({ where: { id: C['c:course'] }, data: { socialSkip: [], target: {} as never } });
    await prisma.campaign.update({ where: { id: C['c:product'] }, data: { socialImageId: null } });
  });
  it('404 for a push nobody composed (the pacer / RSS captures) and for an unknown id; 401 without a login', async () => {
    expect((await get(C['c:a1'])).status).toBe(404);
    expect((await get('nope')).status).toBe(404);
    expect((await request(createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } })).get(`/api/campaigns/${C['c:course']}/compose-copy`)).status).toBe(401);
  });
});

/* ================================================================== */
describe('34. Schedule again -> WhatsApp lists only: no push, appears on the ad cards from its time, per list marks, cancel', () => {
  let reqView: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const fromAt = () => new Date(NOW.getTime() + 3 * HOUR);
  const before = async () => ({ campaigns: await prisma.campaign.count({ where: { portal: PORTAL } }), events: await prisma.event.count({ where: { campaign: { portal: PORTAL } } }) });

  it('again-options: a promo is offered with every active device and the Premium Group; an article is not a promo; non-senior 403', async () => {
    const r = J(await dev('senior').get(`/promos/${C['c:course']}/again-options`));
    expect(r).toMatchObject({ promo: true, kind: 'course', title: 'GSTR-9 course' });
    const lists = r.lists as Array<{ listKey: string; name: string; kind: string }>;
    expect(lists.filter((l) => l.kind === 'device').some((l) => l.listKey === `device:${abd.id}`)).toBe(true);
    expect(lists[lists.length - 1]).toMatchObject({ listKey: 'premium', name: 'WhatsApp Premium Group', kind: 'premium' });
    expect(J(await dev('senior').get(`/promos/${C['c:a1']}/again-options`)).promo).toBe(false);
    expect((await dev('abdMgr').get(`/promos/${C['c:course']}/again-options`)).status).toBe(403);
    expect((await dev('senior').get('/promos/nope/again-options')).status).toBe(404);
  });

  it('refusals: an article, a time in the past or beyond 14 days, no lists, an unknown device, a non-senior', async () => {
    const ok = { deviceIds: [abd.id], premium: false, postFrom: fromAt().toISOString() };
    const code = async (b: unknown, id = C['c:course'], who = 'senior') => { const r = await dev(who).post(`/promos/${id}/again`, b); return [r.status, J(r).error]; };
    expect(await code(ok, C['c:a1'])).toEqual([400, 'not_a_promo']);
    expect(await code({ ...ok, postFrom: new Date(NOW.getTime() - 2 * HOUR).toISOString() })).toEqual([400, 'invalid_time']);
    expect(await code({ ...ok, postFrom: new Date(NOW.getTime() + 15 * DAY).toISOString() })).toEqual([400, 'invalid_time']);
    expect(await code({ deviceIds: [], premium: false, postFrom: ok.postFrom })).toEqual([400, 'no_lists']);
    expect(await code({ deviceIds: ['nope'], postFrom: ok.postFrom })).toEqual([400, 'unknown_device']);
    expect(await code(ok, C['c:course'], 'abdMgr')).toEqual([403, 'forbidden']);
    expect(await code({ ...ok, extra: 1 })).toEqual([400, 'invalid_request']);
    expect((await dev('senior').post('/promos/nope/again', ok)).status).toBe(404);
  });

  it('creates ONE request (a promo repost), no Campaign, no push; nothing on any ad card before its time', async () => {
    const b0 = await before();
    const r = await dev('senior').post(`/promos/${C['c:course']}/again`, { deviceIds: [abd.id, blue.id], premium: true, postFrom: fromAt().toISOString(), note: 'Offer ends tonight' });
    expect([r.status, J(r).error]).toEqual([201, undefined]);
    reqView = J(r).request;
    requestIds.push(reqView.id);
    expect(reqView).toMatchObject({ promo: { campaignId: C['c:course'], kind: 'course' }, note: 'Offer ends tonight', cancelled: false });
    expect(reqView.targets.map((t: { deviceName: string }) => t.deviceName).sort()).toEqual([abd.name, blue.name, 'WhatsApp Premium Group'].sort());
    expect(reqView.targets.find((t: { premium: boolean }) => t.premium)).toMatchObject({ deviceId: null, status: 'TODO' });
    expect(await before()).toEqual(b0); // no Campaign, no Event: no push, no social post
    for (const id of [abd.id, blue.id]) {
      const l = J(await dev('admin').get(`/${id}/list`));
      expect(l.adCard.promo.again).toBeNull();
      expect(l.reposts).toEqual([]);
    }
    expect(J(await prem('admin').get()).adCard.promo.again).toBeNull();
  });

  it('from its time: first on each chosen list\'s ad card with the SAME /go/ code as the original; ABD marks it, Blue stays open; Premium marks its own part', async () => {
    NOW = new Date(NOW.getTime() + 3 * HOUR + MIN);
    const abdCode = await ensureAdLink(C['c:course'], `device:${abd.id}`);
    const l = J(await dev('admin').get(`/${abd.id}/list`));
    expect(l.adCard.promo).toMatchObject({ campaignId: C['c:course'], title: 'GSTR-9 course', again: { askedBy: U.senior.email, note: 'Offer ends tonight' } });
    expect(l.adCard.promo.again.targetId).toBeTruthy();
    expect(l.adCard.text).toContain(goUrl(abdCode));
    expect(l.reposts).toEqual([]); // not an article repost: it never shows in the article repost cards, nor in Copy next 2
    expect(JSON.stringify(l.next ?? {})).not.toContain('/go/');
    const abdTarget = l.adCard.promo.again.targetId as string;
    const blueTarget = J(await dev('admin').get(`/${blue.id}/list`)).adCard.promo.again.targetId as string;
    expect(blueTarget).not.toBe(abdTarget);
    // ABD marks it posted
    expect((await dev('abdMgr').post(`/${abd.id}/repost-mark`, { targetId: abdTarget, status: 'POSTED' })).status).toBe(200);
    expect(J(await dev('admin').get(`/${abd.id}/list`)).adCard.promo.again).toBeNull(); // moves on to the ordinary promo
    expect(J(await dev('admin').get(`/${blue.id}/list`)).adCard.promo.again.targetId).toBe(blueTarget); // Blue is still open
    expect(J(await dev('admin').get(`/${abd.id}/list`)).today.adsPosted).toBe(2); // the ordinary mark of the course + the repeat's: both are ad marks (for the red mark)
    // Premium
    const p = J(await prem('admin').get());
    expect(p.adCard.promo.again).toMatchObject({ askedBy: U.senior.email });
    expect((await prem('admin').again(p.adCard.promo.again.targetId, { status: 'POSTED' })).status).toBe(200);
    expect(J(await prem('admin').get()).adCard.promo.again).toBeNull();
    expect((await prem('admin').again('nope', { status: 'POSTED' })).status).toBe(404);
    // the requester sees done / not yet per list
    const mine = (J(await dev('senior').get('/reposts')).requests as Array<{ id: string; targets: Array<{ deviceName: string; status: string; premium: boolean }> }>).find((x) => x.id === reqView.id)!;
    expect(Object.fromEntries(mine.targets.map((t) => [t.deviceName, t.status]))).toEqual({ [abd.name]: 'POSTED', [blue.name]: 'TODO', 'WhatsApp Premium Group': 'POSTED' });
  });

  it('the report counts the repeat\'s marks as posts; cancel removes the open part (Blue) and keeps the done ones', async () => {
    const rep = J(await dev('senior').get(`/promos/${C['c:course']}/report?from=${istDay(NOW)}&to=${istDay(NOW)}`));
    const byName = Object.fromEntries(rep.lists.map((l: { name: string; posts: number }) => [l.name, l.posts]));
    expect(byName[abd.name]).toBeGreaterThanOrEqual(2); // the ordinary mark + the repeat's
    expect(byName['WhatsApp Premium Group']).toBeGreaterThanOrEqual(2);
    expect((await dev('abdMgr').post(`/reposts/${reqView.id}/cancel`, {})).status).toBe(403);
    const c = await dev('senior').post(`/reposts/${reqView.id}/cancel`, {});
    expect([c.status, J(c).removed]).toEqual([200, 1]);
    expect(J(await dev('admin').get(`/${blue.id}/list`)).adCard.promo.again).toBeNull();
    expect((await dev('senior').post(`/reposts/${reqView.id}/cancel`, {})).status).toBe(409); // nothing open any more
  });
});

describe('35. the repeat never touches the article repost flow', () => {
  it('an ARTICLE repost still goes to Copy next 2 / the reposts list, and a promo request does not', async () => {
    const r = await dev('senior').post('/reposts', { campaignId: C['c:a1'], deviceIds: [abd.id], postFrom: new Date(NOW.getTime() + HOUR).toISOString() });
    expect(r.status).toBe(201);
    requestIds.push(J(r).request.id);
    expect(J(r).request.promo).toBeNull();
    NOW = new Date(NOW.getTime() + 2 * HOUR);
    const l = J(await dev('admin').get(`/${abd.id}/list`));
    expect(l.reposts).toHaveLength(1);
    expect(l.next.items[0]).toMatchObject({ type: 'repost' });
    expect(l.adCard.promo?.again ?? null).toBeNull();
  });
});

describe('36. "the last ad" offered for a re-copy is the one marked MOST RECENTLY (a repeat included), not the one pushed last', () => {
  it('every ordinary promo posted, then a repeat of the oldest one posted last: the card names that repeat', async () => {
    await prisma.whatsAppDevicePost.deleteMany({ where: { deviceId: abd.id } });
    const tick = (m = 1) => {
      NOW = new Date(NOW.getTime() + m * MIN);
    };
    for (const name of ['course', 'product', 'page']) {
      tick();
      expect((await dev('abdMgr').post(`/${abd.id}/mark`, { key: pushKeyOf(name), status: 'POSTED' })).status).toBe(200);
    }
    tick();
    const asked = await dev('senior').post(`/promos/${C['c:page']}/again`, { deviceIds: [abd.id], premium: false, postFrom: new Date(NOW.getTime() + 5 * MIN).toISOString() });
    expect(asked.status).toBe(201);
    requestIds.push(J(asked).request.id);
    tick(10);
    const before = J(await dev('admin').get(`/${abd.id}/list`)).adCard;
    expect(before.promo.again).toMatchObject({ askedBy: U.senior.email });
    tick();
    expect((await dev('abdMgr').post(`/${abd.id}/repost-mark`, { targetId: before.promo.again.targetId, status: 'POSTED' })).status).toBe(200);
    const after = J(await dev('admin').get(`/${abd.id}/list`)).adCard;
    expect(after.promo).toBeNull();
    expect(after.message).toBe('No new ad from Compose — the last one is already posted.');
    expect(after.lastPosted).toMatchObject({ campaignId: C['c:page'] }); // the repeat marked last, not the course (pushed last)
    expect(after.lastPosted.key).toMatch(/^again:/);
    expect(after.lastPosted.text).toContain('/go/');
  });
});
