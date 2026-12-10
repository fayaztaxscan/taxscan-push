import bcrypt from 'bcrypt';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import type { BackupRun, Prisma, ReportEmailRun, User, UserRole } from '@prisma/client';
import { createApp } from '../app';
import { env } from '../lib/env';
import { prisma } from '../lib/prisma';
import { campaignStats } from '../services/metrics';
import type { DigestStatusPayload } from '../services/digest/status';
import type { PageStatus } from '../services/social/pageStatus';
import type { QueueResult } from '../services/whatsapp/queue';
import type { PremiumResult } from '../services/whatsapp/premium';
import type { BackupStatus } from '../services/backup';
import { buildToday, pushesToday, socialPostsToday, type TodayFlags, type TodaySources } from '../services/today';

/**
 * Brief 2026-12-03-today-screen: `GET /api/today` and the service behind it. Acceptance 1-5. Fixture tests inject every source (so the
 * shared test database's other rows never leak in); the numbers tests write run-unique rows under a private portal and private page names.
 */
const RUN = `${Date.now()}-${randomBytes(3).toString('hex')}`;
const PORTAL = `test-today-${RUN}`;
const LI = `today-li-${RUN}`;
const FB = `today-fb-${RUN}`;
const PASSWORD = 'today-test-pw-1';
const IST_MS = (5 * 60 + 30) * 60_000;
const ist = (h: number, m = 0, day = 3) => new Date(Date.UTC(2026, 11, day, h, m) - IST_MS);
const NOW = ist(10, 42);
const BEARER = { Authorization: `Bearer ${process.env.ADMIN_TOKEN}` };

jest.spyOn(console, 'error').mockImplementation(() => undefined);

/* ---------- fixtures ---------- */
const ALL_ON: TodayFlags = { whatsapp: true, premium: true, backup: true, reports: true, audience: true, freeManual: true, quiet: { start: '23:00', end: '07:00' } };

function digest(over: Partial<DigestStatusPayload> = {}): DigestStatusPayload {
  return {
    enabled: true,
    generatedAt: NOW.toISOString(),
    config: { sendLive: true, approvalRequired: true, sendAt: '09:00', buildAt: '08:00', cutoff: '17:00', providerConfigured: true, alertEmailConfigured: true, webhooksEnabled: true },
    webhook: { enabled: true, alive: true, lastEventAt: null, lastNoAddressAt: null, noAddressCount: 0 },
    today: null,
    attention: null,
    history: [],
    ...over,
  } as DigestStatusPayload;
}
type Variant = NonNullable<DigestStatusPayload['today']>['variants'][number];
const variant = (audience: string, state: Variant['state'], o: Partial<Variant> = {}): Variant => ({
  audience,
  state,
  sendAfter: ist(9, 0),
  scheduledAt: null,
  sentConfirmedAt: null,
  nextAttemptAt: null,
  attempts: 0,
  lastError: null,
  lastErrorKind: null,
  targeted: null,
  reached: null,
  ...o,
});
function digestToday(state: string, variants: Variant[], approval = 'APPROVED'): DigestStatusPayload['today'] {
  return { runId: 'r1', runDate: '2026-12-03', state, build: 'BUILT', approval, skipReason: null, candidateCount: 15, readsUsed: true, readsSource: 'cms', builtAt: ist(8, 0), buildFailure: null, buildError: null, health: { ok: true, checkedAt: null, error: null }, complaintCheck: null, webhookActive: true, variants, alerts: [], resolvedAt: null } as unknown as DigestStatusPayload['today'];
}
const page = (channel: PageStatus['channel'], p: string, status: PageStatus['status'], message: string | null): PageStatus => ({ channel, page: p, status, reason: null, since: null, resumesAt: null, by: null, note: null, detail: null, failures: 0, message });
const queue = (todo: number, posted = 0, skipped = 0): QueueResult => ({ date: '2026-12-03', rows: [], next2: null, counts: { todo, posted, skipped, all: todo + posted + skipped } });
const premium = (todo: number): PremiumResult => ({
  rows: [], next2: null, counts: { todo, posted: 0, skipped: 0, all: todo },
  adCard: { promo: null, text: null, lastPosted: null, articlesSinceAd: 0, due: false, afterMore: 2, message: null },
});
const backupOk: BackupStatus = { enabled: true, overdue: false, lastRun: { ranAt: ist(2, 20), ok: true } as BackupRun };
const emailOk = { period: 'weekly', ranAt: ist(7, 0, 1), recipients: 6, sent: 6, failed: 0, error: null } as ReportEmailRun;
const audienceOk = { enabled: true, ok: true, line: 'ok', breaker: { open: false, plain: null }, errors24h: { writerRetryable: 0, writerFatal: 0, seqConflict: 0, unknownStatus: 0 } } as never;

function quiet(over: Partial<TodaySources> = {}): Partial<TodaySources> {
  return {
    digest: async () => digest({ today: digestToday('sent', [variant('PREMIUM', 'SENT', { sentConfirmedAt: ist(9, 2), reached: 1931 }), variant('FREE', 'CREATED')]) }),
    reviewCount: async () => 0,
    pageStatuses: async () => [page('linkedin', 'taxscan', 'ok', null), page('facebook', 'taxscan', 'ok', null)],
    whatsappQueue: async () => queue(0, 12, 2),
    premiumList: async () => premium(0),
    backup: async () => backupOk,
    reportEmail: async () => emailOk,
    audience: async () => audienceOk,
    pushes: async () => ({ count: 14, sent: 42_000, clicked: 2412, latestReach: 3011 }),
    socialPosts: async () => [{ channel: 'linkedin', page: 'taxscan', label: 'LinkedIn · Taxscan', posted: 9 }],
    ...over,
  };
}

/** Every kind of row at once. */
function busy(over: Partial<TodaySources> = {}): Partial<TodaySources> {
  return quiet({
    digest: async () =>
      digest({
        today: digestToday('created', [variant('PREMIUM', 'CREATED'), variant('FREE', 'CREATED')], 'PENDING'),
        attention: { code: 'awaiting_approval', headline: "Today's Premium digest is waiting for approval.", action: 'Approve or hold it in Digests before 17:00, or it is skipped.', link: '/digests' },
      }),
    reviewCount: async () => 3,
    pageStatuses: async () => [
      page('linkedin', 'taxscan', 'ok', null),
      page('linkedin', 'shopscan', 'held', "Held by LinkedIn's daily limit for this page until 05:30 IST tomorrow"),
      page('linkedin', 'academy', 'paused', 'Paused by anagha at 09:10 IST — festival week'),
      page('facebook', 'taxscan', 'failing', 'Last 2 posts failed — HTTP 422'),
      page('telegram', 'taxscan', 'stopped', 'Posting stopped — the platform refused the channel'),
    ],
    whatsappQueue: async () => queue(6, 8),
    premiumList: async () => premium(4),
    backup: async () => ({ enabled: true, overdue: false, lastRun: { ranAt: ist(2, 20), ok: false } as BackupRun }),
    reportEmail: async () => ({ ...emailOk, sent: 0, failed: 6, error: 'plan expired' }),
    audience: async () => ({ ...(audienceOk as object), breaker: { open: true, plain: 'The first complete reader load from the CMS arrived.' }, errors24h: { writerRetryable: 0, writerFatal: 2, seqConflict: 0, unknownStatus: 0 } }) as never,
    ...over,
  });
}

/* ---------- users ---------- */
const userIds: string[] = [];
let adminCookie = '';
let publisherCookie = '';
const loginApp = createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } });
async function makeUser(role: UserRole, local: string): Promise<User> {
  const u = await prisma.user.create({ data: { email: `${local}-${RUN}@today.test`, passwordHash: await bcrypt.hash(PASSWORD, 4), role, isActive: true } });
  userIds.push(u.id);
  return u;
}
async function cookieFor(u: User): Promise<string> {
  const res = await request(loginApp).post('/api/auth/login').send({ email: u.email, password: PASSWORD });
  expect(res.status).toBe(200);
  const sc = res.headers['set-cookie'];
  return (Array.isArray(sc) ? sc : [sc as unknown as string]).map((l) => l.split(';')[0]).join('; ');
}
const appWith = (sources: Partial<TodaySources>, flags: Partial<TodayFlags> = ALL_ON) =>
  createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 }, today: { clock: () => NOW, sources, flags } });

beforeAll(async () => {
  adminCookie = await cookieFor(await makeUser('ADMIN', 'admin'));
  publisherCookie = await cookieFor(await makeUser('PUBLISHER', 'editor'));
});

async function wipe() {
  const ids = (await prisma.campaign.findMany({ where: { portal: PORTAL }, select: { id: true } })).map((c) => c.id);
  await prisma.event.deleteMany({ where: { campaignId: { in: ids } } });
  await prisma.linkedInPost.deleteMany({ where: { page: LI } });
  await prisma.facebookPost.deleteMany({ where: { page: FB } });
  await prisma.campaign.deleteMany({ where: { portal: PORTAL } });
}
afterAll(async () => {
  await wipe();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
    await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "userId" = ANY(${userIds}::text[])`;
  });
  await prisma.userSession.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

/* ---------- acceptance 1: all quiet ---------- */
describe('acceptance 1: all quiet', () => {
  it('no rows, every check ok, the numbers block filled', async () => {
    const res = await request(appWith(quiet())).get('/api/today').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.attention).toEqual([]);
    expect(res.body.checks).toEqual({ digest: 'ok', review: 'ok', social: 'ok', whatsapp: 'ok', premium: 'ok', backup: 'ok', reportEmail: 'ok', audience: 'ok', pushes: 'ok', socialPosts: 'ok' });
    expect(Object.values(res.body.checks).every((v) => v === 'ok')).toBe(true);
    expect(res.body.checkedAt).toBe(NOW.toISOString());
    expect(res.body.today.pushes).toEqual({ count: 14, sent: 42_000, clicked: 2412, latestReach: 3011, note: null });
    expect(res.body.today.digest).toBe('Premium sent 09:02 · 1,931 · Free not pressed');
    expect(res.body.today.whatsapp).toEqual({ marked: 14, all: 14 });
    expect(res.body.today.social).toEqual([{ channel: 'linkedin', page: 'taxscan', label: 'LinkedIn · Taxscan', posted: 9 }]);
  });

  it('a channel switched off neither runs its check nor lists it', async () => {
    const wa = jest.fn(async () => queue(5));
    const r = await buildToday({ role: 'ADMIN', now: NOW, sources: quiet({ whatsappQueue: wa }), flags: { ...ALL_ON, whatsapp: false, premium: false, backup: false, reports: false, audience: false } });
    expect(wa).not.toHaveBeenCalled();
    expect(Object.keys(r.checks).sort()).toEqual(['digest', 'pushes', 'review', 'social', 'socialPosts']);
    expect(r.today.whatsapp).toBeNull();
  });

  it('auth: no session 401, bearer answered as ADMIN', async () => {
    const app = appWith(busy());
    expect((await request(app).get('/api/today')).status).toBe(401);
    const res = await request(app).get('/api/today').set(BEARER);
    expect(res.status).toBe(200);
    expect(res.body.checks.backup).toBe('ok');
  });
});

/* ---------- acceptance 2: one of each kind ---------- */
describe('acceptance 2: every row kind', () => {
  it('ADMIN: each row once, ordered red → time-bound → amber → navy → muted, with its button', async () => {
    const res = await request(appWith(busy())).get('/api/today').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    const rows = res.body.attention as { key: string; tone: string; text: string; action: { label: string; to: string } | null }[];
    expect(rows.map((r) => [r.key, r.tone])).toEqual([
      ['page:facebook:taxscan', 'red'],
      ['page:telegram:taxscan', 'red'],
      ['backup', 'red'],
      ['reportEmail', 'red'],
      ['audience:breaker', 'red'],
      ['digest:awaiting_approval', 'red'],
      ['page:linkedin:shopscan', 'amber'],
      ['review', 'navy'],
      ['whatsapp', 'navy'],
      ['audience:refused', 'navy'],
      ['page:linkedin:academy', 'muted'],
    ]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
    const by = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(by['digest:awaiting_approval'].text).toBe("Today's Premium digest is waiting for approval. Approve or hold it in Digests before 17:00, or it is skipped.");
    expect(by['digest:awaiting_approval'].action).toEqual({ label: 'Open Digests', to: '/digests' });
    expect(by['page:facebook:taxscan'].text).toBe('Facebook · Taxscan: Last 2 posts failed — HTTP 422.');
    expect(by['page:facebook:taxscan'].action).toEqual({ label: 'Open Facebook', to: '/facebook' });
    expect(by['page:telegram:taxscan'].action).toEqual({ label: 'Open Telegram', to: '/telegram' });
    expect(by['page:linkedin:shopscan'].text).toBe("LinkedIn · Shopscan: Held by LinkedIn's daily limit for this page until 05:30 IST tomorrow. Clears itself.");
    expect(by['page:linkedin:shopscan'].action).toEqual({ label: 'Open LinkedIn', to: '/linkedin' });
    expect(by['page:linkedin:academy'].action).toEqual({ label: 'Open LinkedIn', to: '/linkedin' });
    expect(by.review).toMatchObject({ text: '3 articles in the Review queue.', action: { label: 'Open Review', to: '/review' } });
    expect(by.whatsapp).toMatchObject({ text: '6 WhatsApp Channel posts not marked yet · 4 WhatsApp Premium Group stories waiting.', action: { label: 'Open WhatsApp Channel', to: '/whatsapp' } });
    expect(by.backup.text).toMatch(/^The last off-site backup failed \(02:20 IST today\)\./);
    expect(by.backup.action).toBeNull();
    expect(by.reportEmail).toMatchObject({ text: 'The weekly report email did not reach anyone.', action: { label: 'Open Reports', to: '/reports' } });
    expect(by['audience:breaker'].text).toBe('Audience sync is paused for review. The first complete reader load from the CMS arrived.');
    expect(by['audience:refused'].text).toBe('Mailercloud refused 2 readers in the last 24 hours (see the Audience card).');
  });

  it('PUBLISHER: no backup / report-email / audience rows (those checks never run); a paused page is a muted line with no button', async () => {
    const backup = jest.fn(async () => backupOk);
    const audience = jest.fn(async () => audienceOk);
    const res = await request(appWith(busy({ backup, audience }))).get('/api/today').set('Cookie', publisherCookie);
    expect(res.status).toBe(200);
    const keys = (res.body.attention as { key: string }[]).map((r) => r.key);
    expect(keys).not.toEqual(expect.arrayContaining(['backup']));
    expect(keys.some((k) => k === 'backup' || k === 'reportEmail' || k.startsWith('audience:'))).toBe(false);
    expect(backup).not.toHaveBeenCalled();
    expect(audience).not.toHaveBeenCalled();
    expect(Object.keys(res.body.checks)).not.toEqual(expect.arrayContaining(['backup', 'reportEmail', 'audience']));
    const paused = (res.body.attention as { key: string; tone: string; text: string; action: unknown }[]).find((r) => r.key === 'page:linkedin:academy')!;
    expect(paused).toEqual({ key: 'page:linkedin:academy', tone: 'muted', text: 'LinkedIn · Academy is paused by an administrator.', action: null });
  });

  it('digest retrying is amber; before the send time a run waiting for approval is a time-bound red row', async () => {
    const retry = await buildToday({ role: 'ADMIN', now: NOW, flags: ALL_ON, sources: quiet({ digest: async () => digest({ today: digestToday('created', []), attention: { code: 'retrying', headline: 'Mailercloud is not answering; today’s digest is retrying.', action: 'Retries continue automatically until 17:00. Nothing to do yet.', link: '/digests' } }) }) });
    expect(retry.attention).toEqual([expect.objectContaining({ key: 'digest:retrying', tone: 'amber' })]);
    const early = await buildToday({ role: 'PUBLISHER', now: ist(8, 20), flags: ALL_ON, sources: quiet({ digest: async () => digest({ today: digestToday('created', [variant('PREMIUM', 'CREATED')], 'PENDING') }) }) });
    expect(early.attention).toEqual([
      { key: 'digest:approval_due', tone: 'red', text: 'Premium digest is waiting for approval. Sends at 09:00 IST once approved; unsent by 17:00 IST it is skipped.', action: { label: 'Open Digests', to: '/digests' } },
    ]);
    expect(early.today.digest).toBe('Premium waiting for approval');
  });

  it('WhatsApp: premium only → the row opens the WhatsApp Premium Group; the digest switched off → no row and no line', async () => {
    const r = await buildToday({ role: 'ADMIN', now: NOW, flags: ALL_ON, sources: quiet({ premiumList: async () => premium(1), digest: async () => digest({ enabled: false }) }) });
    expect(r.attention).toEqual([{ key: 'whatsapp', tone: 'navy', text: '1 WhatsApp Premium Group story waiting.', action: { label: 'Open WhatsApp Premium Group', to: '/whatsapp-premium' } }]);
    expect(r.today.digest).toBeNull();
  });
});

/* ---------- acceptance 3: one check throws ---------- */
describe('acceptance 3: a failing check', () => {
  it('that check is failed with its own navy row, the rest intact, HTTP 200', async () => {
    const boom = async (): Promise<never> => {
      throw new Error('relation does not exist');
    };
    const res = await request(appWith(quiet({ digest: boom }))).get('/api/today').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.checks.digest).toBe('failed');
    expect(Object.entries(res.body.checks).filter(([, v]) => v === 'failed')).toEqual([['digest', 'failed']]);
    expect(res.body.attention).toEqual([{ key: 'check:digest', tone: 'navy', text: "Couldn't check the digest. Open Digests.", action: { label: 'Open Digests', to: '/digests' } }]);
    expect(res.body.today.digest).toBeNull();
    expect(res.body.today.pushes.count).toBe(14);
    // Never the error's own words.
    expect(JSON.stringify(res.body)).not.toMatch(/relation/);
  });

  it('a failed numbers check leaves its line empty and says so', async () => {
    const r = await buildToday({ role: 'ADMIN', now: NOW, flags: ALL_ON, sources: quiet({ pushes: async () => Promise.reject(new Error('x')) }) });
    expect(r.today.pushes).toBeNull();
    expect(r.attention).toEqual([expect.objectContaining({ key: 'check:pushes', tone: 'navy', text: "Couldn't check today's pushes. Open Campaigns." })]);
  });
});

/* ---------- acceptance 4: today's numbers ---------- */
describe("acceptance 4: today's numbers", () => {
  let n = 0;
  const camp = (lastSentAt: Date, o: { target?: unknown; rolledSent?: number; rolledClicked?: number } = {}) =>
    prisma.campaign.create({
      data: {
        portal: PORTAL,
        title: `Story ${++n}`,
        body: 'b',
        url: `https://www.taxscan.in/gst/story-${RUN}-${n}`,
        target: (o.target ?? { type: 'all' }) as Prisma.InputJsonValue,
        status: 'SENT',
        lastSentAt,
        rolledSent: o.rolledSent ?? 0,
        rolledClicked: o.rolledClicked ?? 0,
      },
    });
  const events = (campaignId: string, type: 'SENT' | 'CLICKED', count: number, at: Date) =>
    prisma.event.createMany({ data: Array.from({ length: count }, () => ({ campaignId, type, createdAt: at })) });

  beforeEach(wipe);

  it('pushes + clicks equal campaignStats() over today’s campaigns (IST day, TEST-segment sends left out)', async () => {
    const a = await camp(ist(7, 5));
    const b = await camp(ist(10, 0), { rolledSent: 100, rolledClicked: 7 });
    const yesterday = await camp(ist(23, 50, 2)); // 23:50 IST on 2 Dec: not today
    const testOnly = await camp(ist(9, 0), { target: { type: 'topics', topics: [env.testSegmentTopic] } });
    const early = await camp(ist(0, 10)); // 00:10 IST today (18:40 UTC yesterday): today
    await events(a.id, 'SENT', 5, ist(7, 5));
    await events(a.id, 'CLICKED', 2, ist(7, 30));
    await events(b.id, 'SENT', 3, ist(10, 0));
    await events(b.id, 'CLICKED', 1, ist(10, 5));
    await events(yesterday.id, 'SENT', 9, ist(23, 50, 2));
    await events(testOnly.id, 'SENT', 1, ist(9, 0));
    await events(early.id, 'SENT', 4, ist(0, 10));

    const got = await pushesToday(PORTAL, NOW);
    const stats = await campaignStats([a.id, b.id, early.id]);
    const sum = (k: 'sent' | 'clicked') => [...stats.values()].reduce((s, c) => s + c[k], 0);
    expect(got).toEqual({ count: 3, sent: sum('sent'), clicked: sum('clicked'), latestReach: stats.get(b.id)!.sent });
    expect(got).toEqual({ count: 3, sent: 112, clicked: 10, latestReach: 103 });
  });

  it('social counts equal POSTED rows by IST day, per page', async () => {
    const c = await camp(ist(9, 0));
    const li = (k: string, status: 'POSTED' | 'FAILED', postedAt: Date | null) => prisma.linkedInPost.create({ data: { page: LI, articleKey: `${k}-${RUN}`, campaignId: c.id, status, postedAt } });
    await li('a', 'POSTED', ist(7, 10));
    await li('b', 'POSTED', ist(0, 5)); // 00:05 IST today
    await li('c', 'POSTED', ist(23, 55, 2)); // yesterday IST
    await li('d', 'FAILED', null);
    await prisma.facebookPost.create({ data: { page: FB, articleKey: `x-${RUN}`, campaignId: c.id, status: 'POSTED', postedAt: ist(10, 1) } });
    const got = await socialPostsToday(NOW, [
      { channel: 'linkedin', page: LI },
      { channel: 'facebook', page: FB },
    ]);
    const direct = await prisma.linkedInPost.count({ where: { page: LI, status: 'POSTED', postedAt: { gte: ist(0, 0), lt: ist(0, 0, 4) } } });
    expect(got.map((g) => [g.channel, g.posted])).toEqual([
      ['linkedin', direct],
      ['facebook', 1],
    ]);
    expect(direct).toBe(2);
  });

  it('quiet hours before the first push → "No pushes yet today (quiet hours until 07:00)"; after 07:00 the plain line', async () => {
    const zero = { pushes: async () => pushesToday(PORTAL, ist(5, 30)) };
    const dawn = await buildToday({ role: 'PUBLISHER', now: ist(5, 30), flags: ALL_ON, sources: quiet(zero) });
    expect(dawn.today.pushes).toEqual({ count: 0, sent: 0, clicked: 0, latestReach: null, note: 'No pushes yet today (quiet hours until 07:00)' });
    const later = await buildToday({ role: 'PUBLISHER', now: ist(7, 20), flags: ALL_ON, sources: quiet({ pushes: async () => pushesToday(PORTAL, ist(7, 20)) }) });
    expect(later.today.pushes?.note).toBe('No pushes yet today');
  });
});

/* ---------- acceptance 5: no outbound HTTP ---------- */
describe('acceptance 5: Postgres only', () => {
  it('the real sources, every flag on, make no fetch / http / https call', async () => {
    const realFetch = global.fetch;
    const trap = jest.fn(() => {
      throw new Error('outbound call');
    });
    global.fetch = trap as unknown as typeof fetch;
    const h = jest.spyOn(http, 'request');
    const hs = jest.spyOn(https, 'request');
    const hg = jest.spyOn(http, 'get');
    const hsg = jest.spyOn(https, 'get');
    const saved = { digest: env.digest.enabled, audience: env.audience.enabled };
    env.digest.enabled = true; // so the digest status really reads its tables
    env.audience.enabled = true;
    try {
      const r = await buildToday({ role: 'ADMIN', now: NOW, flags: ALL_ON });
      expect(r.checks.digest).toBe('ok');
      expect(r.checks.pushes).toBe('ok');
      expect(r.checks.backup).toBe('ok');
      expect(r.checks.audience).toBe('ok');
      expect(r.checks.whatsapp).toBe('ok');
      expect(r.checks.premium).toBe('ok');
    } finally {
      env.digest.enabled = saved.digest;
      env.audience.enabled = saved.audience;
      global.fetch = realFetch;
    }
    expect(trap).not.toHaveBeenCalled();
    expect(h).not.toHaveBeenCalled();
    expect(hs).not.toHaveBeenCalled();
    expect(hg).not.toHaveBeenCalled();
    expect(hsg).not.toHaveBeenCalled();
  });

  it('source scan: the route and the service import no HTTP client, provider client or sender', () => {
    for (const f of ['services/today.ts', 'routes/today.ts']) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
      expect(src).not.toMatch(/\bfetch\(/);
      const imports = src.split('\n').filter((l) => /^import /.test(l)).join('\n');
      expect(imports).not.toMatch(/['"](node:)?(http|https)['"]/);
      expect(imports).not.toMatch(/mailercloud|linkedin\/client|facebook\/client|telegram\/client|gaReads|searchSurfaces|cmsViews|lib\/email|lib\/push|lib\/r2|\/sender/i);
    }
  });
});

/* ---------- the shared backup rule (GET /api/backup-status and Today read one function) ---------- */
describe('backupStatus()', () => {
  it('off → the old "enabled:false" shape; on → overdue iff no run or the newest is over 50 hours old', async () => {
    const { backupStatus, lastBackupRun, BACKUP_STALE_AFTER_MS } = await import('../services/backup');
    expect(await backupStatus(NOW, false)).toEqual({ enabled: false, overdue: false, lastRun: null });
    const last = await lastBackupRun();
    const at = (ms: number) => new Date((last ? last.ranAt.getTime() : 0) + ms);
    const st = await backupStatus(at(BACKUP_STALE_AFTER_MS - 1000), true);
    expect(st).toEqual({ enabled: true, overdue: !last, lastRun: last });
    expect((await backupStatus(at(BACKUP_STALE_AFTER_MS + 1000), true)).overdue).toBe(true);
    const res = await request(createApp()).get('/api/backup-status').set(BEARER);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['enabled', 'lastRun', 'overdue']);
  });
});
