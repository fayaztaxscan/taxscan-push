import request from 'supertest';
import bcrypt from 'bcrypt';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { endpointHint } from '../routes/api';
import type { Sender } from '../services/send';
import { validKeys } from './helpers';
import { quiescentSourceCounts } from './quiescentCounts';

const okSender: Sender = async () => ({ ok: true, statusCode: 201 });
const app = createApp({ sender: okSender });

const TEST_PREFIX = 'https://test-admin.example.com/sub/';
const createdCampaignIds: string[] = [];
const createdSubscriberEndpoints: string[] = [];
const createdUserIds: string[] = [];

function uniquePortal(name: string): string {
  return `test-admin-${name}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

afterAll(async () => {
  if (createdUserIds.length) {
    // Logging in writes audit rows; sweep them with the purge carve-out.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
      await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "userId" = ANY(${createdUserIds}::text[])`;
    });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  if (createdCampaignIds.length) {
    await prisma.event.deleteMany({ where: { campaignId: { in: createdCampaignIds } } });
    await prisma.campaign.deleteMany({ where: { id: { in: createdCampaignIds } } });
  }
  if (createdSubscriberEndpoints.length) {
    const subs = await prisma.subscriber.findMany({
      where: { endpoint: { in: createdSubscriberEndpoints } },
      select: { id: true },
    });
    const ids = subs.map((s) => s.id);
    if (ids.length) {
      await prisma.event.deleteMany({ where: { subscriberId: { in: ids } } });
      await prisma.subscriber.deleteMany({ where: { id: { in: ids } } });
    }
  }
  await prisma.$disconnect();
});

// Legacy POST /api/auth/login (the `{password}` → bearer flow) was retired
// in Phase 2 of USER_MANAGEMENT_PLAN.md. The cookie-session replacement is
// covered comprehensively in src/__tests__/auth.test.ts.

describe('POST /api/send — scheduledAt', () => {
  it('persists a campaign as SCHEDULED when scheduledAt is in the future and does not dispatch', async () => {
    const portal = uniquePortal('scheduled');
    const future = new Date(Date.now() + 60 * 60 * 1000); // +1h
    const res = await request(app)
      .post('/api/send')
      .set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`)
      .send({
        portal,
        title: 'later',
        body: 'b',
        url: 'https://taxscan.in',
        target: { type: 'all' },
        scheduledAt: future.toISOString(),
      });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('SCHEDULED');
    expect(res.body.deferred?.scheduledAt).toBe(future.toISOString());
    expect(res.body.sent).toBe(0);
    createdCampaignIds.push(res.body.campaignId);

    const row = await prisma.campaign.findUnique({ where: { id: res.body.campaignId } });
    expect(row?.status).toBe('SCHEDULED');
    expect(row?.scheduledAt?.toISOString()).toBe(future.toISOString());

    const events = await prisma.event.findMany({
      where: { campaignId: res.body.campaignId, type: 'SENT' },
    });
    expect(events).toHaveLength(0);
  });

  it('dispatches immediately if scheduledAt is in the past', async () => {
    const portal = uniquePortal('scheduled-past');
    const subscription = {
      endpoint: `${TEST_PREFIX}past-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
      keys: validKeys(),
    };
    createdSubscriberEndpoints.push(subscription.endpoint);
    await request(app).post('/api/subscribe').send({ subscription, portal }).expect(201);

    const past = new Date(Date.now() - 5 * 60 * 1000);
    const res = await request(app)
      .post('/api/send')
      .set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`)
      .send({
        portal,
        title: 'past',
        body: 'b',
        url: 'https://taxscan.in',
        target: { type: 'all' },
        breaking: true,
        scheduledAt: past.toISOString(),
      });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('SENT');
    createdCampaignIds.push(res.body.campaignId);
  });
});

describe('GET /api/campaigns', () => {
  it('requires the bearer token', async () => {
    const res = await request(app).get('/api/campaigns');
    expect(res.status).toBe(401);
  });

  it('returns a list with sent/clicked/ctr', async () => {
    const portal = uniquePortal('list');
    const subscription = {
      endpoint: `${TEST_PREFIX}list-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
      keys: validKeys(),
    };
    createdSubscriberEndpoints.push(subscription.endpoint);
    await request(app).post('/api/subscribe').send({ subscription, portal }).expect(201);

    const send = await request(app)
      .post('/api/send')
      .set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`)
      .send({
        portal,
        title: 'list-test',
        body: 'b',
        url: 'https://taxscan.in',
        target: { type: 'all' },
        breaking: true,
      });
    expect(send.status).toBe(200);
    createdCampaignIds.push(send.body.campaignId);

    await request(app)
      .post('/api/track')
      .send({ type: 'CLICKED', campaignId: send.body.campaignId });

    const list = await request(app)
      .get('/api/campaigns')
      .set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`);
    expect(list.status).toBe(200);
    const mine = list.body.campaigns.find(
      (c: { id: string }) => c.id === send.body.campaignId,
    );
    expect(mine).toBeDefined();
    expect(mine.sent).toBeGreaterThanOrEqual(1);
    expect(mine.clicked).toBeGreaterThanOrEqual(1);
    expect(mine.ctr).toBeGreaterThan(0);
  });
});

describe('admin test-segment helpers', () => {
  it('GET /api/admin/subscribers returns recent ACTIVE rows + the test topic', async () => {
    const portal = uniquePortal('list-subs');
    const subscription = {
      endpoint: `${TEST_PREFIX}list-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
      keys: validKeys(),
    };
    createdSubscriberEndpoints.push(subscription.endpoint);
    await request(app).post('/api/subscribe').send({ subscription, portal }).expect(201);

    const res = await request(app)
      .get('/api/admin/subscribers?limit=10')
      .set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.subscribers)).toBe(true);
    expect(typeof res.body.testSegmentTopic).toBe('string');
    // The endpoint is a delivery credential: only a hint leaves the server.
    for (const s of res.body.subscribers) expect(s.endpoint).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(subscription.endpoint);
    const mine = res.body.subscribers.find(
      (s: { endpointHint: string }) => s.endpointHint === endpointHint(subscription.endpoint),
    );
    expect(mine).toBeDefined();
    expect(mine.endpointHint).toBe(`test-admin.example.com…${subscription.endpoint.slice(-6)}`);
    // Default-topics rule: a subscribe with no topics lands as ['all'].
    expect(mine.topics).toEqual(['all']);
  });

  it('POST /api/admin/subscribers/:id/test-segment appends the test topic', async () => {
    const portal = uniquePortal('add-test');
    const subscription = {
      endpoint: `${TEST_PREFIX}add-test-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
      keys: validKeys(),
    };
    createdSubscriberEndpoints.push(subscription.endpoint);
    const create = await request(app)
      .post('/api/subscribe')
      .send({ subscription, portal, topics: ['gst'] });
    expect(create.status).toBe(201);
    const id = create.body.id as string;

    const first = await request(app)
      .post(`/api/admin/subscribers/${id}/test-segment`)
      .set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`);
    expect(first.status).toBe(200);
    expect(first.body.added).toBe(true);
    expect(first.body.subscriber.topics).toContain('test');
    expect(first.body.subscriber.topics).toContain('gst');

    // Idempotent — second call doesn't duplicate.
    const second = await request(app)
      .post(`/api/admin/subscribers/${id}/test-segment`)
      .set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`);
    expect(second.status).toBe(200);
    expect(second.body.added).toBe(false);
    const reloaded = await prisma.subscriber.findUnique({ where: { id } });
    expect(reloaded?.topics.filter((t) => t === 'test').length).toBe(1);
  });

  it('POST /api/admin/subscribers/:id/test-segment returns 404 for unknown ids', async () => {
    const res = await request(app)
      .post('/api/admin/subscribers/does-not-exist/test-segment')
      .set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`);
    expect(res.status).toBe(404);
  });

  it('a logged-in PUBLISHER gets 403 from both helpers (ADMIN only)', async () => {
    const email = `admin-subs-pub-${Date.now()}-${Math.floor(Math.random() * 1e9)}@example.com`;
    const user = await prisma.user.create({
      data: { email, passwordHash: await bcrypt.hash('AdminSubsPw1Aa', 4), role: 'PUBLISHER', isActive: true },
    });
    createdUserIds.push(user.id);
    const login = await request(app).post('/api/auth/login').send({ email, password: 'AdminSubsPw1Aa' });
    expect(login.status).toBe(200);
    const sc = login.headers['set-cookie'];
    const cookie = (Array.isArray(sc) ? sc : [sc as string]).map((l) => l.split(';')[0]).join('; ');

    const a = await request(app).get('/api/admin/subscribers').set('Cookie', cookie);
    expect(a.status).toBe(403);
    const b = await request(app).post('/api/admin/subscribers/x/test-segment').set('Cookie', cookie);
    expect(b.status).toBe(403);
  });

  it('endpointHint keeps the push-service host and the last 6 chars only', () => {
    expect(endpointHint('https://fcm.googleapis.com/fcm/send/abcdefghijklmnop123456')).toBe(
      'fcm.googleapis.com…123456',
    );
    expect(endpointHint('not-a-url-xyz789')).toBe('unknown…xyz789');
  });

  it('admin endpoints require the bearer token', async () => {
    const a = await request(app).get('/api/admin/subscribers');
    expect(a.status).toBe(401);
    const b = await request(app).post('/api/admin/subscribers/x/test-segment');
    expect(b.status).toBe(401);
  });
});

describe('GET /api/metrics', () => {
  it('requires the bearer token', async () => {
    const res = await request(app).get('/api/metrics');
    expect(res.status).toBe(401);
  });

  it('returns the dashboard shape with non-negative numbers', async () => {
    const res = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`);
    expect(res.status).toBe(200);
    expect(typeof res.body.activeSubscribers).toBe('number');
    expect(res.body.activeSubscribers).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(res.body.growth)).toBe(true);
    expect(res.body.growth.length).toBe(30);
    expect(res.body.funnel).toEqual(
      expect.objectContaining({
        promptShown: expect.any(Number),
        promptAccepted: expect.any(Number),
        subscribed: expect.any(Number),
      }),
    );
    expect(res.body.totals).toEqual(
      expect.objectContaining({
        sent: expect.any(Number),
        clicked: expect.any(Number),
        expired: expect.any(Number),
        failed: expect.any(Number),
      }),
    );
    // optInRate and deliveryRate are number | null (null when denominator is 0).
    expect(['number', 'object']).toContain(typeof res.body.optInRate);
    expect(['number', 'object']).toContain(typeof res.body.deliveryRate);
    expect(res.body.subscribersBySource).toEqual(
      expect.objectContaining({
        'soft-prompt': expect.any(Number),
        recapture: expect.any(Number),
        pushsubscriptionchange: expect.any(Number),
        import: expect.any(Number),
      }),
    );
    expect(Array.isArray(res.body.campaigns)).toBe(true);
  });

  it('reports subscribersBySource with all known source slugs', async () => {
    // Seed a DIFFERENT number of each known source, so a swapped slug fails as well as a missed one.
    const seeded = { 'soft-prompt': 1, recapture: 2, pushsubscriptionchange: 3, import: 4 } as const;
    const sources = Object.keys(seeded) as Array<keyof typeof seeded>;
    const portal = uniquePortal('source-mix');
    async function makeRecord(source: string) {
      const sub = await prisma.subscriber.create({
        data: {
          endpoint: `${TEST_PREFIX}src-${source}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
          p256dh: validKeys().p256dh,
          auth: validKeys().auth,
          portal,
          topics: ['all'],
        },
      });
      createdSubscriberEndpoints.push(sub.endpoint);
      await prisma.event.create({
        data: { type: 'SUBSCRIBED', subscriberId: sub.id, meta: { source } },
      });
    }
    // The figure is site-wide and other suites change it in parallel, so never "before + n": compare the route with a
    // direct count taken in a window where nothing moved (see quiescentCounts.ts) — once before seeding and once after,
    // so a cached / stale answer fails too.
    const bySource = () =>
      quiescentSourceCounts(sources, async () => {
        const res = await request(app).get('/api/metrics').set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`);
        expect(res.status).toBe(200);
        return res.body.subscribersBySource;
      });
    const before = await bySource();
    expect(before.reported).toEqual(before.direct);

    for (const s of sources) for (let i = 0; i < seeded[s]; i++) await makeRecord(s);

    const { direct, reported } = await bySource();
    expect(reported).toEqual(direct);
    for (const s of sources) {
      const ours = await prisma.event.count({
        where: { type: 'SUBSCRIBED', subscriber: { portal }, meta: { path: ['source'], equals: s } },
      });
      expect(ours).toBe(seeded[s]);
      expect(direct[s]).toBeGreaterThanOrEqual(seeded[s]);
    }
  });

  it('reports deliveryRate from SENT and FAILED event counts', async () => {
    // Create a campaign + a SENT and a FAILED event to push the totals up by a
    // known amount, then verify both totals.failed and the per-campaign
    // deliveryRate field show our data.
    const portal = uniquePortal('delivery-rate');
    const sub = await prisma.subscriber.create({
      data: {
        endpoint: `${TEST_PREFIX}delivery-${Date.now()}`,
        p256dh: validKeys().p256dh,
        auth: validKeys().auth,
        portal,
        topics: [],
      },
    });
    createdSubscriberEndpoints.push(sub.endpoint);

    const campaign = await prisma.campaign.create({
      data: {
        portal,
        title: 'delivery-rate-test',
        body: 'b',
        url: 'https://taxscan.in',
        target: { type: 'all' },
        status: 'SENT',
      },
    });
    createdCampaignIds.push(campaign.id);
    await prisma.event.create({
      data: { type: 'SENT', campaignId: campaign.id, subscriberId: sub.id },
    });
    await prisma.event.create({
      data: {
        type: 'FAILED',
        campaignId: campaign.id,
        subscriberId: sub.id,
        meta: { reason: 'expired', statusCode: 410 },
      },
    });

    const res = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`);
    expect(res.status).toBe(200);
    const ours = res.body.campaigns.find(
      (c: { id: string }) => c.id === campaign.id,
    );
    expect(ours).toBeDefined();
    expect(ours.sent).toBe(1);
    expect(ours.failed).toBe(1);
    expect(ours.deliveryRate).toBe(0.5); // 1 / (1 + 1)
    // sentAt = the earliest SENT event time (when the push fired).
    expect(typeof ours.sentAt).toBe('string');
    expect(Number.isNaN(Date.parse(ours.sentAt))).toBe(false);
  });

  it('campaigns never pushed report sentAt = null', async () => {
    const portal = uniquePortal('sentat-null');
    const campaign = await prisma.campaign.create({
      data: {
        portal,
        title: 'draft-never-sent',
        body: 'b',
        url: 'https://taxscan.in',
        target: { type: 'all' },
        status: 'DRAFT',
        sendQueue: 'QUALIFIED',
      },
    });
    createdCampaignIds.push(campaign.id);

    const res = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`);
    const ours = res.body.campaigns.find((c: { id: string }) => c.id === campaign.id);
    expect(ours).toBeDefined();
    expect(ours.sentAt).toBeNull();
  });

  it('funnel.subscribed only counts SUBSCRIBED events with meta.source = "soft-prompt"', async () => {
    // Site-wide, moved by other suites in parallel: compare with a direct soft-prompt count from a quiet window
    // (quiescentCounts.ts), before and after, never "after - before".
    const funnel = () =>
      quiescentSourceCounts(['soft-prompt'], async () => {
        const res = await request(app).get('/api/metrics').set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`);
        expect(res.status).toBe(200);
        return { 'soft-prompt': res.body.funnel.subscribed as number };
      });
    const before = await funnel();
    expect(before.reported).toEqual(before.direct);

    const subSoftPrompt = await prisma.subscriber.create({
      data: {
        endpoint: `${TEST_PREFIX}funnel-sp-${Date.now()}`,
        p256dh: validKeys().p256dh,
        auth: validKeys().auth,
        portal: 'taxscan',
        topics: [],
      },
    });
    createdSubscriberEndpoints.push(subSoftPrompt.endpoint);

    const subRecapture = await prisma.subscriber.create({
      data: {
        endpoint: `${TEST_PREFIX}funnel-rc-${Date.now()}`,
        p256dh: validKeys().p256dh,
        auth: validKeys().auth,
        portal: 'taxscan',
        topics: [],
      },
    });
    createdSubscriberEndpoints.push(subRecapture.endpoint);

    await prisma.event.create({
      data: { type: 'SUBSCRIBED', subscriberId: subSoftPrompt.id, meta: { source: 'soft-prompt' } },
    });
    await prisma.event.create({
      data: { type: 'SUBSCRIBED', subscriberId: subRecapture.id, meta: { source: 'recapture' } },
    });

    // Only the soft-prompt row counts toward the funnel; the recapture row would make it exceed the direct count.
    const after = await funnel();
    expect(after.reported).toEqual(after.direct);
  });
});
