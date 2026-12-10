import bcrypt from 'bcrypt';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import type { User, UserRole } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { buildPremiumPostText } from '../services/whatsapp/premium';
import { buildPostText } from '../services/whatsapp/postText';
import { buildDevicePostText, logWhatsAppDevices } from '../services/whatsapp/devices';
import { adLinkFor, adShortId, inWindows, pickAd, type AdRow } from '../services/whatsapp/deviceAds';
import { postFromProblem, quickPicks } from '../services/whatsapp/reposts';
import { WA_UTM_MEDIUM, WA_UTM_SOURCE } from '../services/whatsapp/utm';

/**
 * Brief 2026-12-10-whatsapp-devices, Stage A: per-device lists + marks + UTMs, roles, ads (rotation, caps, windows, bundles), the red mark,
 * the senior's plan, repost requests, audit. Devices / ads are global tables, so everything here is created under unique slugs and removed
 * afterwards; campaigns live under a unique `test-wad-*` portal.
 */
const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
jest.spyOn(console, 'warn').mockImplementation(() => undefined);
jest.spyOn(console, 'error').mockImplementation(() => undefined);

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
const PORTAL = `test-wad-${RUN}`;
const PASSWORD = 'wa-devices-test-pw-1';
const AUTH = `Bearer ${process.env.ADMIN_TOKEN}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let NOW = new Date(Date.UTC(2026, 11, 5, 4, 30)); // Sat 5 Dec 2026 10:00 IST
const FROM = new Date(NOW.getTime() - 10 * DAY); // the all-pushes rule has been on for ten days
let enabled = true;
const ago = (h: number) => new Date(NOW.getTime() - h * HOUR);
const SLUG = (s: string) => `${s}-${RUN}-end`;

const userIds: string[] = [];
const deviceIds: string[] = [];
const adIds: string[] = [];
const campaignIds: string[] = [];
const U: Record<string, User> = {};
const C: Record<string, string> = {}; // cookies
let n = 0;
const loginApp = createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } });
const app = createApp({
  rateLimit: { publicPerMin: 10000, loginPerMin: 10000 },
  whatsappDevices: { enabled: () => enabled, clock: () => NOW, portal: () => PORTAL, allPushesFrom: () => FROM },
});

async function makeUser(name: string, role: UserRole): Promise<User> {
  const u = await prisma.user.create({ data: { email: `wad-${name.toLowerCase()}-${RUN}-${++n}@team.test`, passwordHash: await bcrypt.hash(PASSWORD, 4), role, isActive: true } });
  userIds.push(u.id);
  U[name] = u;
  const res = await request(loginApp).post('/api/auth/login').send({ email: u.email, password: PASSWORD });
  expect(res.status).toBe(200);
  const sc = res.headers['set-cookie'];
  C[name] = (Array.isArray(sc) ? sc : [sc as unknown as string]).map((l) => l.split(';')[0]).join('; ');
  return u;
}

const as = (who: string) => ({
  get: (p: string) => request(app).get(`/api/whatsapp-devices${p}`).set('Cookie', C[who]),
  post: (p: string, b: unknown) => request(app).post(`/api/whatsapp-devices${p}`).set('Cookie', C[who]).send(b as object),
  put: (p: string, b: unknown) => request(app).put(`/api/whatsapp-devices${p}`).set('Cookie', C[who]).send(b as object),
  patch: (p: string, b: unknown) => request(app).patch(`/api/whatsapp-devices${p}`).set('Cookie', C[who]).send(b as object),
});

async function seedPush(name: string, o: { title?: string; url: string; at: Date; portal?: string; target?: unknown; socialSkip?: string[] }) {
  const c = await prisma.campaign.create({
    data: {
      portal: o.portal ?? PORTAL, title: o.title ?? `Story ${name}`, body: `Body ${name}`, url: o.url, target: (o.target ?? {}) as never, status: 'SENT',
      categories: ['GST'], createdAt: o.at, lastSentAt: o.at, socialSkip: o.socialSkip ?? [],
    },
  });
  campaignIds.push(c.id);
  C[`c:${name}`] = c.id;
  return c;
}

let abd: { id: string; slug: string };
let blue: { id: string; slug: string };
const J = (r: { body: unknown }) => r.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const urlOf = (text: string) => text.split('\n\n').filter((p) => p.startsWith('http')).pop()!;
const params = (link: string) => new URL(link).searchParams;

beforeAll(async () => {
  await makeUser('admin', 'ADMIN');
  await makeUser('senior', 'PUBLISHER');
  await makeUser('abdMgr', 'PUBLISHER');
  await makeUser('blueMgr', 'PUBLISHER');
  await makeUser('plain', 'PUBLISHER');

  // Seniors, devices, members: through the API, as the admin screen does.
  expect((await as('admin').put(`/seniors/${U.senior.id}`, { senior: true })).status).toBe(200);
  const a = await as('admin').post('/', { name: `ABD ${RUN}`, slug: `abd-${RUN}` });
  const b = await as('admin').post('/', { name: `Blue ${RUN}`, slug: `blue-${RUN}` });
  expect([a.status, b.status]).toEqual([201, 201]);
  abd = J(a).device;
  blue = J(b).device;
  deviceIds.push(abd.id, blue.id);
  expect((await as('admin').put(`/${abd.id}/members`, { userIds: [U.abdMgr.id] })).status).toBe(200);
  expect((await as('admin').put(`/${blue.id}/members`, { userIds: [U.blueMgr.id] })).status).toBe(200);

  await seedPush('a1', { url: `https://www.taxscan.in/gst/${SLUG('a1')}`, at: ago(1), title: 'First *story*' });
  await seedPush('a2', { url: `https://www.taxscan.in/gst/${SLUG('a2')}`, at: ago(3) });
  await seedPush('a3', { url: `https://www.taxscan.in/income-tax/${SLUG('a3')}`, at: ago(30) }); // the day before, still inside 48 h
  await seedPush('course', { url: `https://academy.taxscan.in/course/${SLUG('course')}`, at: ago(2), title: 'Course push' });
  await seedPush('old', { url: `https://www.taxscan.in/gst/${SLUG('old')}`, at: ago(50) });
  await seedPush('composeSkip', { url: `https://www.taxscan.in/gst/${SLUG('cs')}`, at: ago(4), socialSkip: ['whatsapp'] });
  await seedPush('testOnly', { url: `https://www.taxscan.in/gst/${SLUG('t')}`, at: ago(5), target: { type: 'topics', topics: [require('../lib/env').env.testSegmentTopic] } }); // eslint-disable-line @typescript-eslint/no-var-requires
  await seedPush('otherPortal', { url: `https://www.taxscan.in/gst/${SLUG('op')}`, at: ago(2), portal: `${PORTAL}-x` });
});

afterAll(async () => {
  await prisma.whatsAppRepostRequest.deleteMany({ where: { OR: [{ requestedByUserId: { in: userIds } }, { articleKey: { contains: RUN } }] } });
  await prisma.whatsAppAd.deleteMany({ where: { id: { in: adIds } } });
  await prisma.whatsAppDevice.deleteMany({ where: { id: { in: deviceIds } } });
  await prisma.campaign.deleteMany({ where: { id: { in: campaignIds } } });
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
    await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "userId" = ANY(${userIds}::text[])`;
  });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe('1–2. migration and flag', () => {
  it('the migration only adds (no DROP, no column change, no data change)', () => {
    const dir = join(__dirname, '../../prisma/migrations');
    const m = readdirSync(dir).find((d) => d.endsWith('_whatsapp_devices'))!;
    const sql = readFileSync(join(dir, m, 'migration.sql'), 'utf8').replace(/--.*$/gm, '');
    expect(sql).not.toMatch(/\bDROP\b|ALTER COLUMN|DELETE FROM|UPDATE "|RENAME/i);
    expect(sql).toMatch(/CREATE TABLE "WhatsAppDevice"/);
  });

  it('flag off: every path is 404, before any auth; the boot line says so', async () => {
    enabled = false;
    try {
      for (const p of ['/me', '/manage', '/ads', '/reposts', '/plan', `/${abd.id}/list`]) {
        expect([p, (await request(app).get(`/api/whatsapp-devices${p}`)).status]).toEqual([p, 404]);
        expect([p, (await request(app).get(`/api/whatsapp-devices${p}`).set('Authorization', AUTH)).status]).toEqual([p, 404]);
      }
      expect((await as('admin').post('/', { name: 'x', slug: 'x' })).status).toBe(404);
    } finally {
      enabled = true;
    }
    logSpy.mockClear();
    logWhatsAppDevices();
    expect(logSpy).toHaveBeenCalledWith('[whatsapp] devices off');
  });

  it('needs a login: no cookie = 401', async () => {
    expect((await request(app).get('/api/whatsapp-devices/me')).status).toBe(401);
  });
});

describe('3. the list: the channel queue rows of 48 h, tagged per device, marks per device', () => {
  it('lists every push of the last 48 hours newest first, not a Compose-skipped / test / old / other-portal one', async () => {
    const r = await as('admin').get(`/${abd.id}/list`);
    expect(r.status).toBe(200);
    const heads = J(r).rows.map((x: { campaignId: string }) => x.campaignId);
    expect(heads).toEqual([C['c:a1'], C['c:course'], C['c:a2'], C['c:a3']]);
    expect(J(r).rows.every((x: { status: string }) => x.status === 'TODO')).toBe(true);
    expect(J(r).rows[1].kind).toBe('course');
  });

  it('each post is `*headline*` + blank line + a link tagged taxscan-whatsapp / whatsapp / whatsapp-<slug>', async () => {
    const r = await as('admin').get(`/${abd.id}/list`);
    const a1 = J(r).rows[0];
    expect(a1.text.startsWith('*First story*\n\n')).toBe(true); // WhatsApp's formatting characters are cleaned out of the headline
    const q = params(urlOf(a1.text));
    expect(Object.fromEntries(q)).toEqual({ utm_source: 'taxscan-whatsapp', utm_medium: 'whatsapp', utm_campaign: `whatsapp-abd-${RUN}`, utm_content: SLUG('a1') });
    // the same row on Blue differs only in the campaign
    const b = J(await as('admin').get(`/${blue.id}/list`)).rows[0];
    expect(params(urlOf(b.text)).get('utm_campaign')).toBe(`whatsapp-blue-${RUN}`);
    // a course carries its slug as the content, like the channel queue
    const course = J(r).rows[1];
    expect(params(urlOf(course.text)).get('utm_content')).toBe(SLUG('course'));
  });

  it("one device's Posted does not change another's list", async () => {
    const key = J(await as('admin').get(`/${abd.id}/list`)).rows[0].key;
    expect((await as('abdMgr').post(`/${abd.id}/mark`, { key, status: 'POSTED' })).status).toBe(200);
    const onAbd = J(await as('abdMgr').get(`/${abd.id}/list`));
    const onBlue = J(await as('blueMgr').get(`/${blue.id}/list`));
    expect(onAbd.rows[0]).toMatchObject({ status: 'POSTED', actedBy: { email: U.abdMgr.email } });
    expect(onBlue.rows[0].status).toBe('TODO');
    expect(onAbd.counts).toMatchObject({ posted: 1, todo: 3 });
    // undo
    expect((await as('abdMgr').post(`/${abd.id}/mark`, { key, status: 'TODO' })).status).toBe(200);
    expect(J(await as('abdMgr').get(`/${abd.id}/list`)).rows[0].status).toBe('TODO');
    // a key that is not in the current list is not found
    expect((await as('abdMgr').post(`/${abd.id}/mark`, { key: 'https://nope.example/x', status: 'POSTED' })).status).toBe(404);
  });

  it('17. channel, premium and device post texts all carry utm_source=taxscan-whatsapp&utm_medium=whatsapp', () => {
    const c = { id: 'x', title: 'T', body: 'B', url: 'https://www.taxscan.in/gst/some-slug' };
    for (const text of [buildPostText(c)!, buildPremiumPostText(c)!, buildDevicePostText(c, 'abd')!]) {
      const q = params(urlOf(text));
      expect([q.get('utm_source'), q.get('utm_medium')]).toEqual([WA_UTM_SOURCE, WA_UTM_MEDIUM]);
      expect(q.get('utm_source')).toBe('taxscan-whatsapp');
      expect(q.get('utm_medium')).toBe('whatsapp');
    }
  });
});

describe('4. who sees and marks what', () => {
  it('/me: a manager sees only their device; ADMIN every active device; an unassigned publisher none', async () => {
    const mine = (r: { body: unknown }) => J(r).devices.filter((d: { id: string }) => deviceIds.includes(d.id)).map((d: { id: string }) => d.id);
    expect(mine(await as('abdMgr').get('/me'))).toEqual([abd.id]);
    expect(mine(await as('blueMgr').get('/me'))).toEqual([blue.id]);
    expect(mine(await as('admin').get('/me')).sort()).toEqual([abd.id, blue.id].sort());
    const plain = J(await as('plain').get('/me'));
    expect(plain).toMatchObject({ isAdmin: false, senior: false, devices: [] });
    expect(J(await as('senior').get('/me')).senior).toBe(true);
  });

  it("a manager gets 403 on another device's list and marks; ADMIN may mark any; the bearer is ADMIN", async () => {
    const key = J(await as('admin').get(`/${blue.id}/list`)).rows[0].key;
    expect((await as('abdMgr').get(`/${blue.id}/list`)).status).toBe(403);
    expect((await as('abdMgr').post(`/${blue.id}/mark`, { key, status: 'POSTED' })).status).toBe(403);
    expect((await as('plain').get(`/${abd.id}/list`)).status).toBe(403);
    expect((await as('admin').post(`/${blue.id}/mark`, { key, status: 'SKIPPED' })).status).toBe(200);
    expect((await as('admin').post(`/${blue.id}/mark`, { key, status: 'TODO' })).status).toBe(200);
    expect((await request(app).get(`/api/whatsapp-devices/${abd.id}/list`).set('Authorization', AUTH)).status).toBe(200);
  });

  it('device management, Senior ticks, ads, plans and reposts are not for a manager (403), and a senior is not an ADMIN', async () => {
    expect((await as('abdMgr').get('/manage')).status).toBe(403);
    expect((await as('senior').get('/manage')).status).toBe(403);
    expect((await as('senior').post('/', { name: 'Z', slug: 'zz' })).status).toBe(403);
    expect((await as('abdMgr').put(`/${abd.id}/members`, { userIds: [] })).status).toBe(403);
    expect((await as('abdMgr').put(`/seniors/${U.abdMgr.id}`, { senior: true })).status).toBe(403);
    for (const g of ['/ads', '/plan', '/reposts', '/reposts/quick-picks', '/reposts/search?q=abc']) expect([g, (await as('abdMgr').get(g)).status]).toEqual([g, 403]);
    expect((await as('abdMgr').put(`/${abd.id}/plan`, { note: 'x' })).status).toBe(403);
    expect((await as('abdMgr').patch(`/${abd.id}`, { articlesPerAd: 2 })).status).toBe(403);
    expect((await as('senior').patch(`/${abd.id}`, { name: 'Renamed' })).status).toBe(403); // rename is the ADMIN's
  });
});

describe('5. devices: slug rules, immutable, deactivate', () => {
  it('slug format and uniqueness; a slug never changes; names are unique', async () => {
    for (const slug of ['Abd', 'a b', '-ab', 'ab-', '', 'a'.repeat(31), 'ab_c']) expect([slug, (await as('admin').post('/', { name: `N ${slug}`, slug })).status]).toEqual([slug, 400]);
    const dup = await as('admin').post('/', { name: `Other ${RUN}`, slug: abd.slug });
    expect([dup.status, J(dup).error]).toEqual([409, 'slug_taken']);
    const dupName = await as('admin').post('/', { name: `abd ${RUN}`, slug: `other-${RUN}` });
    expect([dupName.status, J(dupName).error]).toEqual([409, 'name_taken']);
    expect((await as('admin').patch(`/${abd.id}`, { slug: 'new' })).status).toBe(400); // strict: no slug key
    const ren = await as('admin').patch(`/${abd.id}`, { name: `ABD ${RUN}` });
    expect(ren.status).toBe(200);
    expect(J(ren).device.slug).toBe(abd.slug);
  });

  it('a deactivated device disappears from lists, /me and repost targets; its history stays', async () => {
    const d = J(await as('admin').post('/', { name: `Gone ${RUN}`, slug: `gone-${RUN}` })).device;
    deviceIds.push(d.id);
    await as('admin').put(`/${d.id}/members`, { userIds: [U.plain.id] });
    const key = J(await as('admin').get(`/${d.id}/list`)).rows[0].key;
    await as('plain').post(`/${d.id}/mark`, { key, status: 'POSTED' });
    expect((await as('admin').patch(`/${d.id}`, { active: false })).status).toBe(200);
    expect((await as('plain').get(`/${d.id}/list`)).status).toBe(404);
    expect(J(await as('plain').get('/me')).devices).toEqual([]);
    expect(J(await as('admin').get('/me')).devices.some((x: { id: string }) => x.id === d.id)).toBe(false);
    const rp = await as('admin').post('/reposts', { url: `https://www.taxscan.in/gst/${SLUG('a1')}`, deviceIds: [d.id], postFrom: new Date(NOW.getTime() + HOUR).toISOString() });
    expect([rp.status, J(rp).error]).toEqual([400, 'unknown_device']);
    expect(await prisma.whatsAppDevicePost.count({ where: { deviceId: d.id } })).toBe(1); // history kept
    expect(J(await as('admin').get('/manage')).devices.find((x: { id: string }) => x.id === d.id).active).toBe(false);
    await as('admin').put(`/${d.id}/members`, { userIds: [] });
  });
});

describe('ads: validation, rhythm, rotation, caps, windows, targets, bundles (6, 11, 12, 16)', () => {
  const base = () => ({
    title: 'Ad one', advertiser: 'Acme', text: 'Buy the *thing*', url: 'https://example.com/offer?x=1',
    startsAt: new Date(NOW.getTime() - HOUR).toISOString(), endsAt: new Date(NOW.getTime() + 8 * HOUR).toISOString(), allDevices: false, deviceIds: [abd.id],
  });
  const newAd = async (over: Record<string, unknown> = {}, status: string | null = 'SCHEDULED') => {
    const r = await as('senior').post('/ads', { ...base(), ...over });
    expect([r.status, J(r).error]).toEqual([201, undefined]);
    adIds.push(J(r).ad.id);
    if (status) expect((await as('senior').post(`/ads/${J(r).ad.id}/status`, { status })).status).toBe(200);
    return J(r).ad.id as string;
  };

  it('16. refuses http://, user:pass@, a long link, start >= end, unknown devices, no devices; accepts any host (Stage A)', async () => {
    const bad = async (over: Record<string, unknown>, code: string) => {
      const r = await as('senior').post('/ads', { ...base(), ...over });
      expect([JSON.stringify(over).slice(0, 40), r.status, J(r).error]).toEqual([JSON.stringify(over).slice(0, 40), 400, code]);
    };
    await bad({ url: 'http://example.com/x' }, 'invalid_url');
    await bad({ url: 'https://user:pw@example.com/x' }, 'invalid_url');
    await bad({ url: `https://example.com/${'a'.repeat(2000)}` }, 'invalid_url');
    await bad({ startsAt: base().endsAt, endsAt: base().startsAt }, 'invalid_dates');
    await bad({ deviceIds: ['nope'] }, 'unknown_device');
    await bad({ deviceIds: [], allDevices: false }, 'no_devices');
    expect((await as('senior').post('/ads', { ...base(), windows: [{ from: '21:00', to: '17:00' }] })).status).toBe(400);
    expect((await as('senior').post('/ads', { ...base(), dailyCap: 0 })).status).toBe(400);
    const ok = await as('senior').post('/ads', { ...base(), url: 'https://some-other-site.example/landing' });
    expect(ok.status).toBe(201);
    adIds.push(J(ok).ad.id);
    expect(J(ok).ad).toMatchObject({ status: 'DRAFT', displayStatus: 'DRAFT' });
  });

  it('6. the bundle = the newest To do article + a blank line + the live ad text + its link (device-tagged only on a Taxscan host)', async () => {
    const id = await newAd();
    const list = J(await as('admin').get(`/${abd.id}/list`));
    expect(list.bundle.items).toEqual([{ type: 'article', key: list.rows[0].key }]); // articlesPerAd = 1
    expect(list.bundle.ad).toMatchObject({ id, advertiser: 'Acme' });
    expect(list.bundle.warning).toBeNull();
    expect(list.bundle.text).toBe(`${list.rows[0].text}\n\nBuy the *thing*\n\nhttps://example.com/offer?x=1`); // other host: exactly as saved
    // a Taxscan destination is tagged for the device with utm_content=ad-<short id>
    const id2 = await newAd({ title: 'Ad tx', url: 'https://shop.taxscan.in/products/x', deviceIds: [blue.id] });
    const q = params(urlOf(J(await as('admin').get(`/${blue.id}/list`)).bundle.text));
    expect(Object.fromEntries(q)).toEqual({ utm_source: 'taxscan-whatsapp', utm_medium: 'whatsapp', utm_campaign: `whatsapp-blue-${RUN}`, utm_content: `ad-${adShortId(id2)}` });
    expect(adLinkFor({ id: 'abcdefghijkl', url: null }, 'x')).toBeNull();
    // an ad that does not target Blue never appears on Blue; Blue has only its own
    expect(J(await as('admin').get(`/${blue.id}/list`)).bundle.ad.id).toBe(id2);
    await as('senior').post(`/ads/${id}/status`, { status: 'ENDED' });
    await as('senior').post(`/ads/${id2}/status`, { status: 'ENDED' });
  });

  it('11. articlesPerAd 1 → 1 article + ad; 2 → 2 + ad; marking the bundle posts the article marks and ONE ad post', async () => {
    const id = await newAd();
    expect((await as('abdMgr').patch(`/${abd.id}`, { articlesPerAd: 2 })).status).toBe(403); // a manager may not
    expect((await as('senior').patch(`/${abd.id}`, { articlesPerAd: 2 })).status).toBe(200);
    let list = J(await as('abdMgr').get(`/${abd.id}/list`));
    expect(list.bundle.items).toHaveLength(2);
    expect(list.bundle.text).toBe(`${list.rows[0].text}\n\n${list.rows[1].text}\n\nBuy the *thing*\n\nhttps://example.com/offer?x=1`);
    const done = await as('abdMgr').post(`/${abd.id}/bundle`, { items: list.bundle.items, adId: list.bundle.ad.id });
    expect(done.status).toBe(200);
    expect(await prisma.whatsAppAdPost.count({ where: { deviceId: abd.id, adId: id } })).toBe(1);
    list = J(await as('abdMgr').get(`/${abd.id}/list`));
    expect(list.rows.slice(0, 2).map((r: { status: string }) => r.status)).toEqual(['POSTED', 'POSTED']);
    expect(list.today).toEqual({ articlesPosted: 2, adsPosted: 1, gap: 0 });
    expect(list.redMark).toBeNull();
    // undo within 10 minutes returns both articles and removes the ad post; after 10 minutes the ad post stays (409)
    const undo = await as('abdMgr').post(`/${abd.id}/bundle/undo`, { items: [{ type: 'article', key: list.rows[0].key }, { type: 'article', key: list.rows[1].key }], adPostId: J(done).adPostId });
    expect(undo.status).toBe(200);
    expect(await prisma.whatsAppAdPost.count({ where: { deviceId: abd.id, adId: id } })).toBe(0);
    expect(J(await as('abdMgr').get(`/${abd.id}/list`)).rows[0].status).toBe('TODO');
    const again = J(await as('abdMgr').post(`/${abd.id}/bundle`, { items: [{ type: 'article', key: list.rows[0].key }], adId: id }));
    NOW = new Date(NOW.getTime() + 11 * 60_000);
    try {
      const late = await as('abdMgr').post(`/${abd.id}/bundle/undo`, { items: [{ type: 'article', key: list.rows[0].key }], adPostId: again.adPostId });
      expect([late.status, J(late).error]).toEqual([409, 'too_late']);
      expect(await prisma.whatsAppAdPost.count({ where: { deviceId: abd.id, adId: id } })).toBe(1);
      expect(J(await as('abdMgr').get(`/${abd.id}/list`)).rows[0].status).toBe('POSTED'); // nothing changed
    } finally {
      NOW = new Date(NOW.getTime() - 11 * 60_000);
    }
    // another device's ad / bad items are refused
    expect((await as('abdMgr').post(`/${abd.id}/bundle`, { items: [{ type: 'article', key: 'nope' }], adId: null })).status).toBe(409);
    expect((await as('abdMgr').post(`/${abd.id}/bundle`, { items: [{ type: 'article', key: list.rows[2].key }], adId: 'not-an-ad' })).status).toBe(409);
    await as('senior').patch(`/${abd.id}`, { articlesPerAd: 1 });
    await as('senior').post(`/ads/${id}/status`, { status: 'ENDED' });
    await prisma.whatsAppDevicePost.deleteMany({ where: { deviceId: abd.id } });
    await prisma.whatsAppAdPost.deleteMany({ where: { deviceId: abd.id } });
  });

  it('12. two live ads alternate (least posted today, then oldest); a capped ad drops out; a window ad appears only in its window; no live ad = article-only + warning', async () => {
    const a1 = await newAd({ title: 'R1', text: 'Ad R1' });
    const a2 = await newAd({ title: 'R2', text: 'Ad R2', dailyCap: 1 });
    const rows = J(await as('admin').get(`/${abd.id}/list`)).rows;
    const next = async () => J(await as('admin').get(`/${abd.id}/list`)).bundle.ad?.id as string | undefined;
    const post = async (adId: string, k: number) => as('abdMgr').post(`/${abd.id}/bundle`, { items: [{ type: 'article', key: rows[k].key }], adId });
    const first = await next();
    expect([a1, a2]).toContain(first);
    await post(first!, 0);
    const second = await next();
    expect(second).not.toBe(first); // the other one takes its turn
    await post(second!, 1);
    // a2 is capped at 1 per day on this device: from now on only a1 is live
    expect(await next()).toBe(a1);
    await post(a1, 2);
    expect(await next()).toBe(a1);
    for (const id of [a1, a2]) await as('senior').post(`/ads/${id}/status`, { status: 'PAUSED' });
    const none = J(await as('admin').get(`/${abd.id}/list`)).bundle;
    expect(none.ad).toBeNull();
    expect(none.warning).toBe(`No ad scheduled for ABD ${RUN} now — tell a senior`);
    expect(none.text).toBe(none.items.length === 1 ? rows.find((r: { key: string }) => r.key === none.items[0].key).text : none.text);
    // windows (IST): NOW is 10:00 IST
    const w = await newAd({ title: 'Win', text: 'Ad W', windows: [{ from: '17:00', to: '21:00' }], endsAt: new Date(NOW.getTime() + 20 * HOUR).toISOString() });
    expect(J(await as('admin').get(`/${abd.id}/list`)).bundle.ad).toBeNull();
    NOW = new Date(NOW.getTime() + 8 * HOUR); // 18:00 IST
    try {
      expect(J(await as('admin').get(`/${abd.id}/list`)).bundle.ad.id).toBe(w);
    } finally {
      NOW = new Date(NOW.getTime() - 8 * HOUR);
    }
    await as('senior').post(`/ads/${w}/status`, { status: 'ENDED' });
    await prisma.whatsAppDevicePost.deleteMany({ where: { deviceId: abd.id } });
    await prisma.whatsAppAdPost.deleteMany({ where: { deviceId: abd.id } });
  });

  it('rotation and window rules, as pure functions', () => {
    const mk = (id: string) => ({ id } as unknown as AdRow);
    const [x, y, z] = [mk('a'), mk('b'), mk('c')];
    expect(pickAd([x, y, z], new Map([['a', 2], ['b', 1]]), new Map())!.id).toBe('c'); // fewest today
    expect(pickAd([x, y], new Map(), new Map([['a', new Date(5)], ['b', new Date(3)]]))!.id).toBe('b'); // oldest last post
    expect(pickAd([x, y], new Map(), new Map([['a', new Date(5)]]))!.id).toBe('b'); // never posted = oldest
    expect(pickAd([], new Map(), new Map())).toBeNull();
    expect(inWindows([], NOW)).toBe(true);
    expect(inWindows([{ from: '09:00', to: '10:00' }], NOW)).toBe(false); // [from, to): 10:00 is out
    expect(inWindows([{ from: '09:00', to: '10:01' }], NOW)).toBe(true);
  });

  it('13. red mark: posted articles beyond ads × articlesPerAd today; clears when ads catch up', async () => {
    const id = await newAd();
    const rows = J(await as('admin').get(`/${abd.id}/list`)).rows;
    await as('abdMgr').post(`/${abd.id}/mark`, { key: rows[0].key, status: 'POSTED' });
    await as('abdMgr').post(`/${abd.id}/mark`, { key: rows[1].key, status: 'POSTED' });
    await as('abdMgr').post(`/${abd.id}/mark`, { key: rows[2].key, status: 'POSTED' });
    let l = J(await as('abdMgr').get(`/${abd.id}/list`));
    expect(l.redMark).toEqual({ gap: 3, message: '3 articles posted without an ad' });
    let plan = J(await as('senior').get('/plan')).devices.find((d: { device: { id: string } }) => d.device.id === abd.id);
    expect(plan.redMark.gap).toBe(3);
    expect(plan.liveAds).toBe(1);
    await as('abdMgr').post(`/${abd.id}/bundle`, { items: [{ type: 'article', key: rows[3].key }], adId: id }); // 4 articles, 1 ad
    expect(J(await as('abdMgr').get(`/${abd.id}/list`)).redMark.message).toBe('3 articles posted without an ad'); // 4 - 1×1
    await prisma.whatsAppAdPost.createMany({ data: [{ adId: id, deviceId: abd.id, postedAt: NOW }, { adId: id, deviceId: abd.id, postedAt: NOW }, { adId: id, deviceId: abd.id, postedAt: NOW }] });
    l = J(await as('abdMgr').get(`/${abd.id}/list`));
    expect(l.redMark).toBeNull();
    expect(l.today).toEqual({ articlesPosted: 4, adsPosted: 4, gap: 0 });
    plan = J(await as('senior').get('/plan')).devices.find((d: { device: { id: string } }) => d.device.id === abd.id);
    expect(plan.redMark).toBeNull();
    await as('senior').post(`/ads/${id}/status`, { status: 'ENDED' });
    await prisma.whatsAppDevicePost.deleteMany({ where: { deviceId: abd.id } });
    await prisma.whatsAppAdPost.deleteMany({ where: { deviceId: abd.id } });
  });

  it('ads are for seniors only; allDevices covers every active device; ad status moves; a past end cannot be scheduled', async () => {
    expect((await as('abdMgr').post('/ads', base())).status).toBe(403);
    expect((await as('plain').post('/ads/x/status', { status: 'PAUSED' })).status).toBe(403);
    const id = await newAd({ allDevices: true, deviceIds: [] }, 'SCHEDULED');
    for (const d of [abd, blue]) expect(J(await as('admin').get(`/${d.id}/list`)).bundle.ad.id).toBe(id);
    const listed = J(await as('senior').get('/ads'));
    expect(listed.ads.find((a: { id: string }) => a.id).allDevices).toBeDefined();
    expect(listed.ads.find((a: { id: string }) => a.id === id)).toMatchObject({ status: 'SCHEDULED', displayStatus: 'LIVE', allDevices: true });
    const past = await newAd({ startsAt: new Date(NOW.getTime() - 3 * HOUR).toISOString(), endsAt: new Date(NOW.getTime() - HOUR).toISOString() }, null);
    const r = await as('senior').post(`/ads/${past}/status`, { status: 'SCHEDULED' });
    expect([r.status, J(r).error]).toEqual([409, 'ad_in_past']);
    const edit = await as('senior').patch(`/ads/${id}`, { text: 'Changed', dailyCap: 5 });
    expect(J(edit).ad).toMatchObject({ text: 'Changed', dailyCap: 5, allDevices: true });
    expect((await as('senior').patch(`/ads/${id}`, { startsAt: base().endsAt })).status).toBe(400); // validated as a whole
    await as('senior').post(`/ads/${id}/status`, { status: 'ENDED' });
    expect(J(await as('admin').get(`/${abd.id}/list`)).bundle.ad).toBeNull();
  });
});

describe('plan notes', () => {
  it("a senior writes today's (or tomorrow's) note; it shows on that device's list; 'copy to all'; empty clears; other days refused", async () => {
    expect((await as('senior').put(`/${abd.id}/plan`, { note: 'Post the GST ones first' })).status).toBe(200);
    expect(J(await as('abdMgr').get(`/${abd.id}/list`)).plan.note).toBe('Post the GST ones first');
    expect(J(await as('blueMgr').get(`/${blue.id}/list`)).plan).toBeNull();
    expect((await as('senior').put(`/${abd.id}/plan`, { note: 'Everyone: ads between articles', copyToAll: true })).status).toBe(200);
    expect(J(await as('blueMgr').get(`/${blue.id}/list`)).plan.note).toBe('Everyone: ads between articles');
    expect((await as('senior').put(`/${abd.id}/plan`, { note: 'x'.repeat(301) })).status).toBe(400);
    expect((await as('senior').put(`/${abd.id}/plan`, { note: 'old', day: '2026-12-01' })).status).toBe(400);
    expect((await as('senior').put(`/${abd.id}/plan`, { note: 'tomorrow', day: '2026-12-06' })).status).toBe(200);
    expect(J(await as('senior').get('/plan?day=2026-12-06')).devices.find((d: { device: { id: string } }) => d.device.id === abd.id).note).toBe('tomorrow');
    expect((await as('senior').get('/plan?day=2026-12-09')).status).toBe(400);
    expect((await as('senior').put(`/${abd.id}/plan`, { note: '' })).status).toBe(200);
    expect(J(await as('abdMgr').get(`/${abd.id}/list`)).plan).toBeNull();
    await prisma.whatsAppDevicePlan.deleteMany({ where: { deviceId: { in: deviceIds } } });
  });
});

describe('repost requests (7, 8)', () => {
  const at = (h: number) => new Date(NOW.getTime() + h * HOUR).toISOString();
  const ask = (over: Record<string, unknown> = {}, who = 'senior') =>
    as(who).post('/reposts', { url: `https://www.taxscan.in/income-tax/${SLUG('a3')}`, deviceIds: [abd.id, blue.id], postFrom: at(1), note: 'Evening readers', ...over });

  it('a non-senior publisher gets 403; past and >14 days refused; the note is limited to 140', async () => {
    expect((await ask({}, 'abdMgr')).status).toBe(403);
    expect(J(await ask({ postFrom: at(-1) })).error).toBe('invalid_time');
    expect(J(await ask({ postFrom: at(14 * 24 + 1) })).error).toBe('invalid_time');
    expect((await ask({ postFrom: at(14 * 24 - 1) })).status).toBe(201);
    expect((await ask({ note: 'x'.repeat(141) })).status).toBe(400);
    expect((await ask({ deviceIds: [] })).status).toBe(400);
    expect(postFromProblem(new Date(NOW.getTime() - 60_000), NOW)).toBeNull(); // a minute of slack for a minute-resolution field
  });

  it('7. quick picks: Saturday → Monday 08:00 IST; after 18:00 “this evening” is gone; Sunday → Monday is tomorrow', () => {
    const p = quickPicks(NOW); // Sat 10:00 IST
    expect(p.evening!.at).toBe('2026-12-05T12:30:00.000Z'); // 18:00 IST
    expect(p.tomorrowMorning.at).toBe('2026-12-06T02:30:00.000Z'); // Sun 08:00 IST
    expect(p.mondayMorning.at).toBe('2026-12-07T02:30:00.000Z'); // Mon 08:00 IST
    expect(quickPicks(new Date('2026-12-05T13:00:00Z')).evening).toBeNull(); // 18:30 IST
    expect(quickPicks(new Date('2026-12-06T10:00:00Z')).mondayMorning.at).toBe('2026-12-07T02:30:00.000Z'); // Sunday: Monday is tomorrow
    expect(quickPicks(new Date('2026-12-07T10:00:00Z')).mondayMorning.at).toBe('2026-12-14T02:30:00.000Z'); // Monday: the NEXT Monday
  });

  it('absent before its time; at the top (with who asked and the note) after it; done on ABD leaves Blue open; a second request is a second row; cancel removes undone targets only', async () => {
    const first = await ask({ postFrom: at(1) });
    expect(first.status).toBe(201);
    const reqId = J(first).request.id;
    expect(J(first).request.targets.map((t: { status: string }) => t.status)).toEqual(['TODO', 'TODO']);
    expect(J(await as('abdMgr').get(`/${abd.id}/list`)).reposts).toEqual([]); // not due yet
    NOW = new Date(NOW.getTime() + 2 * HOUR);
    try {
      const l = J(await as('abdMgr').get(`/${abd.id}/list`));
      expect(l.reposts).toHaveLength(1);
      expect(l.reposts[0]).toMatchObject({ note: 'Evening readers', askedBy: { email: U.senior.email }, status: 'TODO', headline: expect.any(String) });
      // device-tagged like a normal row
      expect(params(urlOf(l.reposts[0].text)).get('utm_campaign')).toBe(`whatsapp-abd-${RUN}`);
      // the bundle takes due reposts first, then the newest To do
      expect(l.bundle.items[0]).toEqual({ type: 'repost', targetId: l.reposts[0].targetId });
      expect(l.counts.repostsTodo).toBe(1);
      // ABD posts it; Blue's target stays open
      expect((await as('abdMgr').post(`/${abd.id}/repost-mark`, { targetId: l.reposts[0].targetId, status: 'POSTED' })).status).toBe(200);
      const blueL = J(await as('blueMgr').get(`/${blue.id}/list`));
      expect(blueL.reposts[0].status).toBe('TODO');
      // a device cannot mark another device's target
      expect((await as('abdMgr').post(`/${abd.id}/repost-mark`, { targetId: blueL.reposts[0].targetId, status: 'POSTED' })).status).toBe(404);
      // the same article again later is its own request
      const second = await ask({ postFrom: at(0) });
      expect(second.status).toBe(201);
      expect(J(second).request.id).not.toBe(reqId);
      expect(J(await as('abdMgr').get(`/${abd.id}/list`)).reposts).toHaveLength(2);
      // the requester sees per-device done / not yet
      const mineList = J(await as('senior').get('/reposts')).requests.find((x: { id: string }) => x.id === reqId);
      expect(mineList.targets.map((t: { deviceName: string; status: string }) => [t.deviceName.split(' ')[0], t.status])).toEqual([['ABD', 'POSTED'], ['Blue', 'TODO']]);
      // cancel: only the person who asked or an ADMIN; removes Blue's open target, keeps ABD's done one
      expect((await as('abdMgr').post(`/reposts/${reqId}/cancel`, {})).status).toBe(403);
      const other = await makeUser('senior2', 'PUBLISHER');
      await as('admin').put(`/seniors/${other.id}`, { senior: true });
      expect((await as('senior2').post(`/reposts/${reqId}/cancel`, {})).status).toBe(403);
      const c = await as('senior').post(`/reposts/${reqId}/cancel`, {});
      expect([c.status, J(c).removed]).toEqual([200, 1]);
      expect(J(await as('blueMgr').get(`/${blue.id}/list`)).reposts.some((r: { requestId: string }) => r.requestId === reqId)).toBe(false);
      expect(await prisma.whatsAppRepostTarget.count({ where: { requestId: reqId } })).toBe(1);
      expect((await as('senior').post(`/reposts/${reqId}/cancel`, {})).status).toBe(409);
      // ADMIN sees every request; another senior sees only their own
      expect(J(await as('admin').get('/reposts')).requests.some((x: { id: string }) => x.id === reqId)).toBe(true);
      expect(J(await as('senior2').get('/reposts')).requests.some((x: { id: string }) => x.id === reqId)).toBe(false);
    } finally {
      NOW = new Date(NOW.getTime() - 2 * HOUR);
    }
  });

  it('8. a pasted link: another host / a non-article path is refused; an unknown article needs a typed headline; a known one takes the captured title', async () => {
    const bad = async (url: string) => J(await ask({ url }));
    expect((await bad('https://example.com/gst/some-story')).error).toBe('not_an_article');
    expect((await bad('https://academy.taxscan.in/course/x')).error).toBe('not_an_article');
    expect((await bad('https://www.taxscan.in/income-tax')).error).toBe('not_an_article'); // a section page
    expect((await bad('https://www.taxscan.in/')).error).toBe('not_an_article');
    expect((await bad('not a link')).error).toBe('not_an_article');
    const unknown = `https://www.taxscan.in/gst/never-captured-${RUN}-zz`;
    expect((await ask({ url: unknown })).status).toBe(400);
    expect(J(await ask({ url: unknown })).error).toBe('headline_required');
    const typed = await ask({ url: `${unknown}?utm_source=x#frag`, headline: 'Typed *headline*' });
    expect(typed.status).toBe(201);
    expect(J(typed).request).toMatchObject({ headline: 'Typed headline', url: unknown });
    const known = await ask({ url: `https://taxscan.in/gst/${SLUG('a1')}` });
    expect(J(known).request.headline).toBe('First story'); // the captured campaign's title
  });

  it('search finds captured articles by headline (any age, one per article), not courses or other pages', async () => {
    await seedPush('searchHit', { url: `https://www.taxscan.in/gst/${SLUG('sh')}`, at: ago(24 * 90), title: `Zebra ruling ${RUN}` });
    await seedPush('searchCourse', { url: `https://academy.taxscan.in/course/${SLUG('sc')}`, at: ago(2), title: `Zebra course ${RUN}` });
    expect(J(await as('senior').get(`/reposts/search?q=${encodeURIComponent('zebra')}`)).results.some((r: { headline: string }) => r.headline.includes(RUN))).toBe(true);
    const r = J(await as('senior').get(`/reposts/search?q=${encodeURIComponent(`zebra ruling ${RUN}`)}`)).results;
    expect(r).toHaveLength(1);
    expect(r[0].headline).toBe(`Zebra ruling ${RUN}`);
    expect(J(await as('senior').get(`/reposts/search?q=${encodeURIComponent(`zebra course ${RUN}`)}`)).results).toEqual([]);
    expect(J(await as('senior').get('/reposts/search?q=ab')).results).toEqual([]);
    // creating a request from the hit
    const made = await as('senior').post('/reposts', { campaignId: r[0].campaignId, deviceIds: 'all', postFrom: at(3) });
    expect(made.status).toBe(201);
    expect(J(made).request.targets.map((t: { deviceId: string }) => t.deviceId)).toEqual(expect.arrayContaining([abd.id, blue.id]));
  });
});

describe('audit: ids and counts only', () => {
  it('records device, member, senior, ad, plan and repost actions', async () => {
    const rows = await prisma.auditLog.findMany({ where: { userId: { in: userIds }, action: { in: [
      'WHATSAPP_DEVICE_CREATED', 'WHATSAPP_DEVICE_UPDATED', 'WHATSAPP_DEVICE_MEMBERS_SET', 'WHATSAPP_SENIOR_SET', 'WHATSAPP_AD_CREATED', 'WHATSAPP_AD_UPDATED',
      'WHATSAPP_AD_STATUS_CHANGED', 'WHATSAPP_PLAN_SET', 'WHATSAPP_REPOST_REQUESTED', 'WHATSAPP_REPOST_CANCELLED',
    ] } } });
    const seen = new Set(rows.map((r) => r.action));
    for (const a of ['WHATSAPP_DEVICE_CREATED', 'WHATSAPP_DEVICE_UPDATED', 'WHATSAPP_DEVICE_MEMBERS_SET', 'WHATSAPP_SENIOR_SET', 'WHATSAPP_AD_CREATED', 'WHATSAPP_AD_UPDATED', 'WHATSAPP_AD_STATUS_CHANGED', 'WHATSAPP_PLAN_SET', 'WHATSAPP_REPOST_REQUESTED', 'WHATSAPP_REPOST_CANCELLED']) expect(seen.has(a as never)).toBe(true);
    const blob = JSON.stringify(rows.map((r) => r.metadata));
    for (const u of Object.values(U)) if (u.email) expect(blob).not.toContain(u.email);
    const created = rows.find((r) => r.action === 'WHATSAPP_REPOST_REQUESTED')!;
    expect(Object.keys(created.metadata as object).sort()).toEqual(['deviceCount', 'postFrom']);
  });
});

describe('the post text builder', () => {
  it('article, course, shop product, other page; off-allowlist and non-links give null', () => {
    expect(buildDevicePostText({ title: 'A', url: 'https://www.taxscan.in/gst/a-slug' }, 'abd')).toBe('*A*\n\nhttps://www.taxscan.in/gst/a-slug?utm_source=taxscan-whatsapp&utm_medium=whatsapp&utm_campaign=whatsapp-abd&utm_content=a-slug');
    expect(buildDevicePostText({ title: 'C', url: 'https://academy.taxscan.in/course/c1?utm_source=push' }, 'blue')).toContain('utm_campaign=whatsapp-blue&utm_content=c1');
    expect(buildDevicePostText({ title: 'P', url: 'https://shop.taxscan.in/products/p1' }, 'blue')).toContain('utm_content=p1');
    expect(buildDevicePostText({ title: 'X', url: 'https://evil.example/x' }, 'abd')).toBeNull();
    expect(buildDevicePostText({ title: '***', url: 'https://www.taxscan.in/gst/a-slug' }, 'abd')).toBeNull();
  });
});
