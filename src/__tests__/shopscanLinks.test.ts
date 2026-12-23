import bcrypt from 'bcrypt';
import request from 'supertest';
import type { User } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { DOUBLED_LINK_MESSAGE, MOVED_SHOP_MESSAGE, isAllowedPushUrl, isDoubledUrl, toNewShopUrl } from '../lib/urlAllowlist';
import { isAllPushesCampaign, storeLinkOf } from '../services/social/allPushes';
import { fetchStorePage } from '../services/social/storePage';
import { isAllowedImageUrl } from '../services/linkedin/image';
import { buildPushPostText } from '../services/whatsapp/pushText';
import { buildStorePost } from '../services/linkedin/post';
import { buildFacebookStorePost } from '../services/facebook/post';
import { buildTelegramPost } from '../services/telegram/post';
import { isArticleUrl } from '../services/reports';
import { isPageGone } from '../services/linkCheck';
import { sweepScheduledCampaigns } from '../services/sweeper';
import type { EmailMessage, EmailSender } from '../lib/email';
import type { Sender } from '../services/send';
import { validKeys } from './helpers';

/** shopscan.in as the shop, no doubled links, link on campaign details, cancel, dead-page check (brief 2026-12-23-shopscan-links). */

const RUN = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const PORTAL = `test-shopscan-${RUN}`;
const AUTH = { Authorization: `Bearer ${env.adminToken}` };
const GOOD = 'https://www.taxscan.in/top-stories/some-ruling-123456';
const DOUBLED = [
  'https://www.taxscan.in/https://shopscan.in/products/x',
  'https://www.taxscan.in/http://shopscan.in/products/x',
  'https://www.taxscan.in/HTTPS%3A//shopscan.in/products/x',
  'https://www.taxscan.in/https%3a%2F%2Fshop.taxscan.in/products/x',
];
const hosts = [...env.allowedPushHosts];
const userIds: string[] = [];
let user: User;
let cookie: string;

let pushes = 0;
const sender: Sender = async () => {
  pushes++;
  return { ok: true, statusCode: 201 };
};
const app = (opts: Parameters<typeof createApp>[0] = {}) => createApp({ sender, rateLimit: { publicPerMin: 10000, loginPerMin: 10000 }, ...opts });

const body = (url: string, extra: Record<string, unknown> = {}) => ({ portal: PORTAL, title: 't', body: 'b', url, target: { type: 'all' }, ...extra });
const send = (a: ReturnType<typeof app>, url: string, extra: Record<string, unknown> = {}) => request(a).post('/api/send').set(AUTH).send(body(url, extra));
const rows = () => prisma.campaign.findMany({ where: { portal: PORTAL } });
const scheduled = (over: Record<string, unknown> = {}) =>
  prisma.campaign.create({
    data: { portal: PORTAL, title: 'Sched', body: 'b', url: GOOD, target: { type: 'all' }, status: 'SCHEDULED', scheduledAt: new Date(noon.getTime() - 60_000), ...over },
  });
const noon = new Date('2026-12-23T06:30:00Z'); // 12:00 IST: outside quiet hours

beforeAll(async () => {
  env.allowedPushHosts.splice(0, env.allowedPushHosts.length, 'www.taxscan.in', 'academy.taxscan.in', 'shop.taxscan.in', 'shopscan.in', 'www.shopscan.in');
  const keys = validKeys();
  await prisma.subscriber.create({ data: { endpoint: `https://test.example.com/${PORTAL}`, p256dh: keys.p256dh, auth: keys.auth, portal: PORTAL, topics: [] } });
  user = await prisma.user.create({ data: { email: `shopscan-${RUN}@team.test`, passwordHash: await bcrypt.hash('correct-horse-battery', 4), role: 'PUBLISHER', isActive: true } });
  userIds.push(user.id);
  const res = await request(app()).post('/api/auth/login').send({ email: user.email, password: 'correct-horse-battery' });
  expect(res.status).toBe(200);
  cookie = (res.headers['set-cookie'] as unknown as string[]).map((l) => l.split(';')[0]).join('; ');
});

beforeEach(async () => {
  pushes = 0;
  const ids = (await rows()).map((c) => c.id);
  await prisma.event.deleteMany({ where: { campaignId: { in: ids } } });
  await prisma.campaign.deleteMany({ where: { id: { in: ids } } });
});

afterAll(async () => {
  env.allowedPushHosts.splice(0, env.allowedPushHosts.length, ...hosts);
  const ids = (await rows()).map((c) => c.id);
  await prisma.event.deleteMany({ where: { OR: [{ campaignId: { in: ids } }, { subscriber: { portal: PORTAL } }] } });
  await prisma.campaign.deleteMany({ where: { portal: PORTAL } });
  await prisma.subscriber.deleteMany({ where: { portal: PORTAL } });
  await prisma.digestAd.deleteMany({ where: { portal: PORTAL } });
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
    await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "userId" = ANY(${userIds}::text[])`;
  });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe('doubled links and the moved shop', () => {
  it('spots a second address in the path, not in the query', () => {
    for (const u of DOUBLED) expect([u, isDoubledUrl(u), isAllowedPushUrl(u)]).toEqual([u, true, false]);
    expect(isAllowedPushUrl('https://www.taxscan.in/a/b?next=https://x.com')).toBe(true);
  });

  it('answers 400 with its own message on both send doors and creates nothing', async () => {
    for (const url of DOUBLED) {
      const res = await send(app(), url);
      expect([res.status, res.body.message]).toEqual([400, DOUBLED_LINK_MESSAGE]);
      const test = await request(app())
        .post('/api/send/test-device')
        .set(AUTH)
        .send({ subscription: { endpoint: 'https://x.example/1', keys: validKeys() }, title: 't', body: 'b', url });
      expect([test.status, test.body.message]).toEqual([400, DOUBLED_LINK_MESSAGE]);
    }
    expect(await rows()).toHaveLength(0);
    expect(pushes).toBe(0);
  });

  it('refuses a new shop.taxscan.in push, scheduled push and test push', async () => {
    const url = 'https://shop.taxscan.in/products/x';
    for (const extra of [{}, { scheduledAt: new Date(Date.now() + 3600_000).toISOString() }]) {
      const res = await send(app(), url, extra);
      expect([res.status, res.body.message]).toEqual([400, MOVED_SHOP_MESSAGE]);
    }
    const test = await request(app())
      .post('/api/send/test-device')
      .set(AUTH)
      .send({ subscription: { endpoint: 'https://x.example/1', keys: validKeys() }, title: 't', body: 'b', url });
    expect([test.status, test.body.message]).toEqual([400, MOVED_SHOP_MESSAGE]);
    expect(await rows()).toHaveLength(0);
  });

  it('keeps an old shop link working for what already exists', () => {
    const url = 'https://shop.taxscan.in/products/x';
    expect(isAllowedPushUrl(url)).toBe(true);
    expect(storeLinkOf(url)?.kind).toBe('product');
    expect(isAllPushesCampaign({ url })).toBe(true);
    expect(buildPushPostText({ id: 'c', title: 'T', body: 'B', url })).toContain('shop.taxscan.in/products/x');
    expect(toNewShopUrl('https://shop.taxscan.in/products/x?a=1&b=2')).toBe('https://shopscan.in/products/x?a=1&b=2');
    expect(toNewShopUrl(GOOD)).toBe(GOOD);
  });

  it('"Schedule again" pre-fills an old shop push on shopscan.in', async () => {
    const c = await prisma.campaign.create({
      data: { portal: PORTAL, title: 't', body: 'b', url: 'https://shop.taxscan.in/products/x?v=1', target: { type: 'all' }, status: 'SENT', createdByUserId: user.id },
    });
    const res = await request(app()).get(`/api/campaigns/${c.id}/compose-copy`).set('Cookie', cookie);
    expect(res.body.url).toBe('https://shopscan.in/products/x?v=1');
  });
});

describe('shopscan.in is the shop', () => {
  it.each(['https://shopscan.in/products/x?utm_source=a', 'https://www.shopscan.in/products/x?utm_source=a'])('%s is a product everywhere', async (url) => {
    expect(isAllowedPushUrl(url)).toBe(true);
    expect(storeLinkOf(url)).toMatchObject({ kind: 'product', base: 'https://shopscan.in/products/x' });
    expect(isAllPushesCampaign({ url })).toBe(true);
    expect(buildPushPostText({ id: 'c', title: 'T', body: 'B', url })).toBeTruthy();
    expect(isArticleUrl(url)).toBe(false);
    const asked: string[] = [];
    const page = await fetchStorePage(url, (async (u: string) => {
      asked.push(u);
      return new Response('<meta property="og:image:secure_url" content="https://shopscan.in/cdn/shop/files/a.jpg">');
    }) as unknown as typeof fetch);
    expect(asked[0].startsWith('https://shopscan.in/products/x')).toBe(true);
    expect(page.ok && page.tags.imageUrl && isAllowedImageUrl(page.tags.imageUrl)).toBe(true);
  });

  it.each(['https://shopscan.in/products/x', 'https://www.shopscan.in/products/x'])('%s builds a LinkedIn (with picture), Facebook and Telegram product post', async (url) => {
    const c = { id: 'c', title: 'T', body: 'B', url };
    const picture = 'https://shopscan.in/cdn/shop/files/a.jpg';
    const linkedin = await buildStorePost(c, 'taxscan', async () => ({ ok: true, tags: { title: 'x', description: null, imageUrl: picture, imageReason: null } }));
    expect(JSON.stringify(linkedin)).toContain(picture);
    expect(buildFacebookStorePost(c, 'taxscan')?.link).toContain('shopscan.in/products/x?');
    expect((await buildTelegramPost(c))?.kind).toBe('product');
  });

  it('accepts a shopscan.in product on the send door', async () => {
    const res = await send(app(), 'https://shopscan.in/products/x?utm_source=a', { breaking: true });
    expect(res.status).toBe(200);
  });
});

describe('cancel a scheduled push', () => {
  const cancel = (id: string, who: 'bearer' | 'cookie' | 'none' = 'cookie') => {
    const r = request(app()).post(`/api/campaigns/${id}/cancel`);
    return who === 'bearer' ? r.set(AUTH) : who === 'cookie' ? r.set('Cookie', cookie) : r;
  };

  it('cancels once, audits once, and the sweeper then sends nothing', async () => {
    const c = await scheduled();
    expect((await cancel(c.id, 'none')).status).toBe(401);
    expect((await cancel(c.id)).status).toBe(200);
    expect((await cancel(c.id, 'bearer')).status).toBe(409);
    await sweepScheduledCampaigns({ sender, now: noon });
    expect((await prisma.campaign.findUnique({ where: { id: c.id } }))!.status).toBe('CANCELLED');
    expect(pushes).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'CAMPAIGN_CANCELLED', resourceId: c.id } })).toBe(1);
  });

  it.each([
    ['sent', { status: 'SENT' as const }],
    ['draft', { status: 'DRAFT' as const, scheduledAt: null }],
    ['pacer-claimed', { scheduledAt: null, claimedAt: new Date() }],
  ])('refuses a %s push and leaves it unchanged', async (_name, over) => {
    const c = await scheduled(over);
    const res = await cancel(c.id);
    expect([res.status, res.body.error]).toEqual([409, 'not_cancellable']);
    expect((await prisma.campaign.findUnique({ where: { id: c.id } }))!.status).toBe(c.status);
  });

  it('racing the sweeper, exactly one wins', async () => {
    for (let i = 0; i < 6; i++) {
      pushes = 0;
      // one subscriber for every round: clear its last delivery so the cooldown does not skip it
      await prisma.event.deleteMany({ where: { subscriber: { portal: PORTAL } } });
      const c = await scheduled();
      const [res] = await Promise.all([cancel(c.id), sweepScheduledCampaigns({ sender, now: noon, cap: Infinity })]);
      const after = (await prisma.campaign.findUnique({ where: { id: c.id } }))!;
      expect([res.status === 200, after.status, pushes > 0]).toEqual(res.status === 200 ? [true, 'CANCELLED', false] : [false, 'SENT', true]);
    }
  });
});

describe('an already scheduled old-shop push', () => {
  it('still sends and lists', async () => {
    const c = await scheduled({ url: 'https://shop.taxscan.in/products/x' });
    await sweepScheduledCampaigns({ sender, now: noon, cap: Infinity });
    expect((await prisma.campaign.findUnique({ where: { id: c.id } }))!.status).toBe('SENT');
    const list = await request(app()).get('/api/campaigns').set(AUTH);
    expect(list.body.campaigns.some((x: { id: string }) => x.id === c.id)).toBe(true);
  });
});

describe('a page that is not there', () => {
  const dead = async (u: string) => u.includes('gone');
  const GONE = 'https://www.taxscan.in/top-stories/gone';
  const mails: EmailMessage[] = [];
  const emailSender: EmailSender = async (m) => {
    mails.push(m);
    return { ok: true };
  };
  beforeEach(() => (mails.length = 0));

  it.each([
    ['immediate', {}],
    ['Breaking', { breaking: true }],
    ['Force', { force: true, breaking: true }],
    ['scheduled', { scheduledAt: new Date(Date.now() + 3600_000).toISOString() }],
  ])('%s: 410, nothing created, and the same one-time id then works', async (_name, extra) => {
    const a = app({ linkCheck: true, isUrlDead: dead });
    const id = `req-${RUN}-${Math.floor(Math.random() * 1e9)}`;
    const res = await send(a, GONE, { ...extra, clientRequestId: id });
    expect([res.status, res.body.error]).toEqual([410, 'dead_link']);
    expect(await rows()).toHaveLength(0);
    expect(pushes).toBe(0);
    expect((await send(a, GOOD, { ...extra, clientRequestId: id })).status).toBe(200);
  });

  it('checks only a 404 / 410: a timeout, a 500, a 403 or a throwing check goes out', async () => {
    const answers = [500, 403].map((status) => async () => new Response(null, { status }));
    const real = global.fetch;
    try {
      for (const f of [...answers, async () => Promise.reject(new Error('timeout'))]) {
        global.fetch = f as unknown as typeof fetch;
        expect(await isPageGone(GOOD, { linkCheck: true })).toBe(false);
      }
      for (const status of [404, 410]) {
        global.fetch = (async () => new Response(null, { status })) as unknown as typeof fetch;
        expect(await isPageGone(GOOD, { linkCheck: true })).toBe(true);
      }
    } finally {
      global.fetch = real;
    }
    const throwing = async (): Promise<boolean> => {
      throw new Error('boom');
    };
    expect((await send(app({ linkCheck: true, isUrlDead: throwing }), GOOD, { breaking: true })).status).toBe(200);
    const c = await scheduled();
    await sweepScheduledCampaigns({ sender, now: noon, linkCheck: true, isUrlDead: throwing });
    expect((await prisma.campaign.findUnique({ where: { id: c.id } }))!.status).toBe('SENT');
  });

  it('sweeper: not sent, audited, one email, the other due push still goes, and no second email', async () => {
    const gone = await scheduled({ url: GONE, title: 'A <b>title</b>', createdByUserId: user.id });
    const ok = await scheduled();
    const deps = { sender, now: noon, linkCheck: true, isUrlDead: dead, emailSender };
    await sweepScheduledCampaigns(deps);
    await sweepScheduledCampaigns(deps);
    const after = (await prisma.campaign.findUnique({ where: { id: gone.id } }))!;
    expect([after.status, after.notSentReason]).toEqual(['EXPIRED', 'dead_link']);
    expect(await prisma.event.count({ where: { campaignId: gone.id } })).toBe(0);
    expect((await prisma.campaign.findUnique({ where: { id: ok.id } }))!.status).toBe('SENT');
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe(user.email);
    expect(mails[0].text).toContain('It was not sent because the page was not found.');
    expect(mails[0].text).toContain(GONE);
    expect(mails[0].html).not.toContain('<b>title</b>');
    expect(await prisma.auditLog.count({ where: { action: 'CAMPAIGN_DISPATCH_FAILED', resourceId: gone.id } })).toBe(1);
    const list = await request(app()).get('/api/campaigns').set(AUTH);
    expect(list.body.campaigns.find((c: { id: string }) => c.id === gone.id)).toMatchObject({ url: GONE, notSentReason: 'dead_link' });
  });

  it('a failing email changes nothing', async () => {
    const c = await scheduled({ url: GONE, createdByUserId: user.id });
    const boom: EmailSender = async () => {
      throw new Error('mail down');
    };
    const r = await sweepScheduledCampaigns({ sender, now: noon, linkCheck: true, isUrlDead: dead, emailSender: boom });
    expect(r.deadLinks).toBeGreaterThanOrEqual(1);
    expect((await prisma.campaign.findUnique({ where: { id: c.id } }))!.status).toBe('EXPIRED');
  });

  it('with the setting off nothing is checked', async () => {
    const a = app({ linkCheck: false, isUrlDead: dead });
    expect((await send(a, GONE, { breaking: true })).status).toBe(200);
    const c = await scheduled({ url: GONE });
    await sweepScheduledCampaigns({ sender, now: noon, linkCheck: false, isUrlDead: dead });
    expect((await prisma.campaign.findUnique({ where: { id: c.id } }))!.status).toBe('SENT');
  });
});
