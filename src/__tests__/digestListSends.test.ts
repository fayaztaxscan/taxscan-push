import request from 'supertest';
import bcrypt from 'bcrypt';
import type { User, UserRole } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { parseAudienceEnv, parseDigestEnv, type AudienceEnv, type DigestEnv } from '../lib/env';
import { McContactClient } from '../services/audience/mcContacts';
import { resetWriterForTests, flushPending, holdWriter } from '../services/audience/writer';
import { advanceRun, ensureRun } from '../services/digest/runner';
import { createMailercloudSender } from '../services/digest/mailercloud';
import { digestTick, resetDigestTickLogForTests } from '../services/digest/scheduler';
import { sendDigestAlerts } from '../services/digest/alerts';
import {
  awaitListChecks,
  awaitNewsletterPass,
  resetListChecksForTests,
  resetNewsletterPassForTests,
  segmentName,
} from '../services/digest/listSends';
import { createReadOnlyLookupSender, lookupListCampaigns } from '../services/digest/lookup';
import type { EmailSender } from '../lib/email';
import { FakeMailercloud } from './digestMailercloudFake';
import { placeholderContent } from './digestPlaceholderContent';

/**
 * "Send to other lists" (brief 2026-12-23-digest-other-lists), acceptance tests 1–11, 13 and the webhook one. The REAL
 * Mailercloud client and contact client run against the local HTTP fake; users are throwaway @team.test addresses and
 * contacts @example.org. Rows live under unique `test-digest-lists-*` portals and are removed.
 */

jest.spyOn(console, 'log').mockImplementation(() => undefined);
jest.spyOn(console, 'warn').mockImplementation(() => undefined);

const PREFIX = 'test-digest-lists-';
const KEY = 'mc-lists-test-key-0123456789abcdef';
const QUIET = { start: '23:00', end: '07:00' };
const IST_OFFSET_MIN = 5 * 60 + 30;
const PASSWORD = 'Lists-test-pass-1234';
const WEBHOOK_TOKEN = 'lists-webhook-token-0123456789abcdef';

function ist(h: number, min = 0, day = 23): Date {
  return new Date(Date.UTC(2026, 9, day, h, min) - IST_OFFSET_MIN * 60 * 1000);
}

function cfg(over: NodeJS.ProcessEnv = {}): DigestEnv {
  return parseDigestEnv({
    DIGEST_ENABLED: 'true',
    DIGEST_SEND_LIVE: 'true',
    DIGEST_FREE_MANUAL: 'true',
    DIGEST_LIST_SENDS_ENABLED: 'true',
    DIGEST_NEWSLETTER_LIST_ID: 'nl',
    DIGEST_FREE_LIST_IDS: 'list-free',
    DIGEST_FREE_EXCLUDE_LIST_IDS: 'list-premium',
    DIGEST_PREMIUM_LIST_IDS: 'list-premium',
    DIGEST_POSTAL_ADDRESS: 'Test address, Kochi',
    DIGEST_WEBHOOKS_ENABLED: 'true',
    MAILERCLOUD_API_KEY: KEY,
    MAILERCLOUD_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
    MAILERCLOUD_SENDER_NAME: 'Team Taxscan',
    MAILERCLOUD_SENDER_EMAIL: 'digest@news.example.com',
    ...over,
  });
}

function audience(over: NodeJS.ProcessEnv = {}): AudienceEnv {
  return parseAudienceEnv({
    MAILERCLOUD_SYNC_API_KEY: KEY,
    AUDIENCE_MC_LIST_ID: 'sync-list',
    AUDIENCE_MC_TAG_PREMIUM: 't-premium',
    AUDIENCE_MC_TAG_NO_MARKETING: 't-nomkt',
    AUDIENCE_MC_TAG_FORMER: 't-former',
    AUDIENCE_MC_TAG_FREE: 't-free',
    AUDIENCE_MC_TAG_NEWSLETTER: 't-news',
    ...over,
  });
}

const TAGS = [
  { id: 't-premium', tag_name: 'TS Premium (auto)' },
  { id: 't-nomkt', tag_name: 'TS No marketing (auto)' },
  { id: 't-former', tag_name: 'TS Former (auto)' },
  { id: 't-free', tag_name: 'TS Free reader (auto)' },
  { id: 't-news', tag_name: 'TS Newsletter (auto)' },
];
const NEWS = 'TS Newsletter (auto)';

let fake: FakeMailercloud;
let admin: User;
let publisher: User;
let adminCookie: string;
let publisherCookie: string;
const userIds: string[] = [];
const portals: string[] = [];
let now = ist(10, 0);
let n = 0;

async function makeUser(role: UserRole): Promise<User> {
  const email = `digest-lists-${role.toLowerCase()}-${Date.now()}-${Math.floor(Math.random() * 1e9)}@team.test`;
  const u = await prisma.user.create({ data: { email, passwordHash: await bcrypt.hash(PASSWORD, 4), role, isActive: true } });
  userIds.push(u.id);
  return u;
}

const loginApp = createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } });
async function cookieFor(u: User): Promise<string> {
  const res = await request(loginApp).post('/api/auth/login').send({ email: u.email, password: PASSWORD });
  expect(res.status).toBe(200);
  const sc = res.headers['set-cookie'];
  return (Array.isArray(sc) ? sc : [sc as unknown as string]).map((l) => l.split(';')[0]).join('; ');
}

const senderFor = (c: DigestEnv) =>
  createMailercloudSender(c, { baseV1: fake.base.v1, baseV2: fake.base.v2, timeoutMs: 2000, maxRetries: 1, sleep: async () => undefined });
const contactClient = () => new McContactClient({ apiKey: KEY, baseV1: fake.base.v1 });
const noSleep = async () => undefined;

function appFor(portal: string, o: { cfg?: DigestEnv; aud?: AudienceEnv; quiet?: typeof QUIET } = {}) {
  const c = o.cfg ?? cfg();
  return createApp({
    rateLimit: { publicPerMin: 10000, loginPerMin: 10000 },
    digest: {
      cfg: c,
      audience: o.aud ?? audience(),
      clock: () => now,
      portal,
      sender: senderFor(c),
      tagClient: contactClient(),
      sleep: noSleep,
      buildContent: placeholderContent,
      quiet: o.quiet ?? QUIET,
      alerts: false,
    },
  });
}

/** A built and approved run (06:30 IST) with two allowed lists; everything else is left to the test. */
async function setup(o: { approve?: boolean; lists?: boolean } = {}) {
  const portal = `${PREFIX}${Date.now()}-${++n}-${Math.floor(Math.random() * 1e6)}`;
  portals.push(portal);
  const c = cfg();
  const run = await ensureRun({ portal, now: ist(6, 0), cfg: c });
  await advanceRun(run.id, 'cron', { sender: senderFor(c), now: ist(6, 30), cfg: c, quiet: QUIET, buildContent: placeholderContent, alerts: false });
  if (o.approve !== false) await prisma.digestRun.update({ where: { id: run.id }, data: { approval: 'APPROVED', approvedAt: ist(9, 0) } });
  if (o.lists !== false) {
    await prisma.digestAllowedList.createMany({
      data: [
        { portal, mcListId: 'ca', name: 'CA' },
        { portal, mcListId: 'icai', name: 'ICAI Directory' },
        { portal, mcListId: 'shop', name: 'Shopscanpurchasers' },
      ],
    });
  }
  // The digest's own Premium send is not under test here: closed, so a tick below only moves list sends.
  await prisma.digestSend.updateMany({ where: { runId: run.id, audience: 'PREMIUM' }, data: { state: 'SKIPPED', nextAttemptAt: null } });
  fake.requests.length = 0;
  return { portal, run, app: appFor(portal) };
}

type Env = Awaited<ReturnType<typeof setup>>;
const post = (app: Env['app'], path: string, cookie: string, body: object = {}) => request(app).post(`/api/digest${path}`).set('Cookie', cookie).send(body);
const get = (app: Env['app'], path: string, cookie: string) => request(app).get(`/api/digest${path}`).set('Cookie', cookie);

/** Presses Check and polls as the screen would, until it leaves the in-flight states. */
async function check(t: Env, listIds: string[], cookie = publisherCookie) {
  const first = await post(t.app, '/list-sends/check', cookie, { runId: t.run.id, listIds });
  if (first.status !== 202) return first;
  await awaitListChecks();
  let res = await get(t.app, `/list-sends/check/${first.body.check.checkId}`, cookie);
  for (let i = 0; i < 4 && ['preparing', 'tagging', 'counting'].includes(res.body.check?.status); i++) {
    res = await get(t.app, `/list-sends/check/${first.body.check.checkId}`, cookie);
  }
  return res;
}

const confirm = (t: Env, checkId: string, cookie = publisherCookie, app = t.app) => post(app, '/list-sends/confirm', cookie, { checkId, confirm: true });
const sendsOf = (t: Env) => prisma.digestListSend.findMany({ where: { portal: t.portal }, include: { lists: true }, orderBy: { pressedAt: 'asc' } });
const saves = () => fake.to('POST /v2/campaign/save');
const schedules = () => fake.to('POST /v1/campaign/schedule');
const segmentWrites = () => [...fake.to('POST /v1/segments'), ...fake.to('PUT /v1/segments')];

const tick = (t: Env, at: Date, extra: Partial<Parameters<typeof digestTick>[0]> = {}) =>
  digestTick({
    sender: senderFor(cfg()),
    cfg: cfg(),
    audience: audience(),
    tagClient: contactClient(),
    quiet: QUIET,
    now: at,
    portals: [t.portal],
    buildContent: placeholderContent,
    alerts: false,
    log: () => undefined,
    ...extra,
  });

function seed(): void {
  fake.requests.length = 0;
  fake.campaigns.clear();
  fake.lists.clear();
  fake.contacts.clear();
  fake.segments.clear();
  fake.countScript = [];
  fake.ignoreTagWrites = false;
  fake.tags = TAGS;
  fake.addList('ca', 'CA').addList('icai', 'ICAI Directory').addList('shop', 'Shopscanpurchasers').addList('nl', 'TaxscanNewsletterSubscribers');
  fake.addList('list-premium', 'Premium').addList('sync-list', 'Sync').addList('list-free', 'Free');
  fake.addContact('one@example.org', ['ca']);
  fake.addContact('both@example.org', ['ca', 'icai']);
  fake.addContact('paid@example.org', ['icai'], ['TS Premium (auto)']);
  fake.addContact('optout@example.org', ['ca'], ['TS No marketing (auto)']);
}

beforeAll(async () => {
  fake = await new FakeMailercloud().start();
  admin = await makeUser('ADMIN');
  publisher = await makeUser('PUBLISHER');
  adminCookie = await cookieFor(admin);
  publisherCookie = await cookieFor(publisher);
});

beforeEach(async () => {
  await awaitNewsletterPass(); // a pass left running would tag the next test's contacts
  seed();
  now = ist(10, 0);
  resetListChecksForTests();
  resetNewsletterPassForTests();
  resetDigestTickLogForTests();
  resetWriterForTests();
});

afterAll(async () => {
  await awaitNewsletterPass();
  await fake.stop();
  await prisma.digestAllowedList.deleteMany({ where: { portal: { startsWith: PREFIX } } });
  await prisma.digestRun.deleteMany({ where: { portal: { startsWith: PREFIX } } });
  await prisma.emailEvent.deleteMany({ where: { mcCampaignId: { startsWith: 'lists-wh-' } } });
  await prisma.emailSuppression.deleteMany({ where: { email: 'lists-webhook@example.org' } });
  await prisma.auditLog.deleteMany({ where: { userId: { in: userIds } } }).catch(() => undefined); // append-only
  await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => undefined);
  await prisma.$disconnect();
});

describe('1. flag off', () => {
  it('routes 404, the run screen and history carry nothing, the tick asks Mailercloud nothing about lists', async () => {
    const t = await setup();
    const off = cfg({ DIGEST_LIST_SENDS_ENABLED: 'false' });
    const app = appFor(t.portal, { cfg: off });
    for (const res of [
      await get(app, '/allowed-lists', adminCookie),
      await post(app, '/allowed-lists', adminCookie, { mcListId: 'ca', consent: true }),
      await get(app, `/list-sends/options?runId=${t.run.id}`, publisherCookie),
      await post(app, '/list-sends/check', publisherCookie, { runId: t.run.id, listIds: ['ca'] }),
      await post(app, '/list-sends/confirm', publisherCookie, { checkId: 'x', confirm: true }),
      await request(app).get('/api/digest/list-sends/options'),
    ]) {
      expect(res.status).toBe(404);
    }
    expect((await get(app, `/runs/${t.run.id}`, publisherCookie)).body).not.toHaveProperty('listSends');
    expect((await get(app, '/runs', publisherCookie)).body.runs[0]).not.toHaveProperty('listSends');
    fake.requests.length = 0;
    await tick(t, ist(10, 0), { cfg: off });
    await awaitNewsletterPass();
    expect(fake.requests.filter((r) => /lists|segment|contact|tags/.test(r.path))).toHaveLength(0);
  });
});

describe('2 and 9. one segment, one campaign', () => {
  it('two lists make one segment with both names and the five tag rules, one campaign on that segment id only', async () => {
    const t = await setup();
    const res = await check(t, ['icai', 'ca']);
    expect(res.body.check).toMatchObject({
      status: 'ready',
      count: 2, // one + both (once); paid and No-marketing left out
      question: "Send today's Free digest to 2 people on CA and ICAI Directory?",
      note: "Paid readers and people who opted out are left out. A sent email can't be recalled.",
      warning: null,
    });
    expect(fake.to('POST /v1/segments')).toHaveLength(1);
    const body = fake.to('POST /v1/segments')[0].body as { name: string; match: string; lists: string[]; rules: { operator: string; filter_type: string; value: string[] }[] };
    expect(body.name).toBe(segmentName(t.portal, ['ca', 'icai']));
    expect(body.match).toBe('all');
    expect([...body.lists].sort()).toEqual(['CA', 'ICAI Directory']);
    expect(body.rules.map((r) => r.value[0])).toEqual(['t-premium', 't-nomkt', 't-former', 't-free', 't-news']);
    expect(body.rules.every((r) => r.filter_type === 'tag' && r.operator === 'is_not_tagged')).toBe(true);

    const sent = await confirm(t, res.body.check.checkId);
    expect(sent.status).toBe(200);
    expect(sent.body.send).toMatchObject({ state: 'SCHEDULED', counted: 2, released: false, sent: null, unsubscribes: null });
    expect(saves()).toHaveLength(1);
    const free = await prisma.digestSend.findUniqueOrThrow({ where: { runId_audience: { runId: t.run.id, audience: 'FREE' } } });
    const segId = [...fake.segments.keys()][0];
    const campaign = saves()[0].body as Record<string, unknown>;
    expect(campaign).toMatchObject({ segments: [segId], list_ids: [], tag_ids: [], html: free.html, subject: free.subject, is_publish: '0' });
    expect(String(campaign.name)).toMatch(new RegExp(`^TS-DIGEST-LISTS-${t.portal}-2026-10-23-[0-9a-f]{10}$`));
    expect(schedules()).toHaveLength(1);
    expect(fake.requests.some((r) => JSON.stringify(r.body ?? '').includes('exclude_segments'))).toBe(false);
    // Send Free, Premium: untouched by a list send.
    expect(free.approvedAt).toBeNull();
    const audit = await prisma.auditLog.findMany({ where: { resourceId: t.run.id, action: 'DIGEST_LIST_SEND_PRESSED' } });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0].metadata)).not.toContain('@');
  });

  it('a second list send the same day warns that people on both get it twice', async () => {
    const t = await setup();
    await confirm(t, (await check(t, ['ca'])).body.check.checkId);
    now = ist(10, 40);
    const second = await check(t, ['shop', 'icai']);
    fake.addContact('buyer@example.org', ['shop']);
    const ready = second.body.check.status === 'ready' ? second : await check(t, ['shop', 'icai']);
    expect(ready.body.check.warning).toBe(
      'Another list send went out at 10:00. Anyone on both gets the digest twice. Tick all lists together next time.',
    );
    await confirm(t, ready.body.check.checkId);
    expect(fake.requests.some((r) => JSON.stringify(r.body ?? '').includes('exclude_segments'))).toBe(false);
    const panel = (await get(t.app, `/runs/${t.run.id}`, publisherCookie)).body.listSends;
    expect(panel.sends).toHaveLength(2);
    expect(panel.sentToday.map((x: { mcListId: string }) => x.mcListId).sort()).toEqual(['ca', 'icai', 'shop']);
  });

  it('the same set on a later run reuses the segment with a PUT', async () => {
    const t = await setup();
    await check(t, ['ca']);
    resetListChecksForTests();
    await check(t, ['ca']);
    expect(fake.to('POST /v1/segments')).toHaveLength(1);
    expect(fake.to('PUT /v1/segments')).toHaveLength(1);
  });
});

describe('3. fail closed', () => {
  const reply = (body: object) => ({ status: 200, body });
  const rules = (k: number) => Array.from({ length: k }, () => ({ filter_type: 'tag', operator: 'is_not_tagged' }));

  it.each([
    ['a list missing', reply({ match: 'all', lists: ['CA'], rules: rules(5), count_status: 'ready', active_count: 1 })],
    ['a rule missing', reply({ match: 'all', lists: ['CA', 'ICAI Directory'], rules: rules(4), count_status: 'ready', active_count: 1 })],
    ['match not all', reply({ match: 'any', lists: ['CA', 'ICAI Directory'], rules: rules(5), count_status: 'ready', active_count: 1 })],
    [
      'a rule that includes',
      reply({ match: 'all', lists: ['CA', 'ICAI Directory'], rules: [...rules(4), { filter_type: 'tag', operator: 'is_tagged' }], count_status: 'ready' }),
    ],
  ])('%s in the read-back refuses, no campaign', async (_what, bad) => {
    const t = await setup();
    fake.script('GET /v1/segments', bad);
    const res = await check(t, ['ca', 'icai']);
    expect(res.body.check).toMatchObject({ status: 'refused', code: 'segment_mismatch' });
    expect((await confirm(t, res.body.check.checkId)).status).toBe(409);
    expect(saves()).toHaveLength(0);
  });

  it.each([
    ['AUDIENCE_MC_TAG_PREMIUM', {}, { AUDIENCE_MC_TAG_PREMIUM: '' }],
    ['AUDIENCE_MC_TAG_NO_MARKETING', {}, { AUDIENCE_MC_TAG_NO_MARKETING: '' }],
    ['AUDIENCE_MC_TAG_NEWSLETTER', {}, { AUDIENCE_MC_TAG_NEWSLETTER: '' }],
    ['DIGEST_NEWSLETTER_LIST_ID', { DIGEST_NEWSLETTER_LIST_ID: '' }, {}],
  ])('%s unset refuses before any Mailercloud call', async (name, d, a) => {
    const t = await setup();
    const app = appFor(t.portal, { cfg: cfg(d), aud: audience(a) });
    const res = await post(app, '/list-sends/check', publisherCookie, { runId: t.run.id, listIds: ['ca'] });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('config_invalid');
    expect(res.body.message).toContain(name);
    expect(fake.requests).toHaveLength(0);
  });

  it('Former and Free unset leave those rules out', async () => {
    const t = await setup();
    const app = appFor(t.portal, { aud: audience({ AUDIENCE_MC_TAG_FORMER: '', AUDIENCE_MC_TAG_FREE: '' }) });
    await post(app, '/list-sends/check', publisherCookie, { runId: t.run.id, listIds: ['ca'] });
    await awaitListChecks();
    expect((fake.to('POST /v1/segments')[0].body as { rules: unknown[] }).rules).toHaveLength(3);
  });
});

describe('4. the count', () => {
  it('pending or ready with 0 cannot be confirmed; a later ready count can', async () => {
    const t = await setup();
    fake.countScript = [
      { count_status: 'ready', active_count: 0 }, // the read-back
      { count_status: 'pending', active_count: 0 },
      { count_status: 'ready', active_count: 0 },
      { count_status: 'ready', active_count: 0 },
    ];
    const first = await post(t.app, '/list-sends/check', publisherCookie, { runId: t.run.id, listIds: ['ca'] });
    await awaitListChecks();
    const id = first.body.check.checkId;
    expect((await get(t.app, `/list-sends/check/${id}`, publisherCookie)).body.check.status).toBe('counting');
    const early = await confirm(t, id); // reads the third: ready, 0
    expect(early.status).toBe(409);
    expect(early.body.error).toBe('check_not_ready');
    expect(saves()).toHaveLength(0);
    expect((await get(t.app, `/list-sends/check/${id}`, publisherCookie)).body.check.status).toBe('counting');
    expect((await get(t.app, `/list-sends/check/${id}`, publisherCookie)).body.check).toMatchObject({ status: 'ready', count: 2 });
    expect((await confirm(t, id)).status).toBe(200);
  });

  it('still 0 after 10 minutes says Mailercloud is still counting and sends nothing', async () => {
    const t = await setup();
    fake.countScript = Array.from({ length: 6 }, () => ({ count_status: 'pending', active_count: 0 }));
    const first = await post(t.app, '/list-sends/check', publisherCookie, { runId: t.run.id, listIds: ['ca'] });
    await awaitListChecks();
    now = ist(10, 10);
    const res = await get(t.app, `/list-sends/check/${first.body.check.checkId}`, publisherCookie);
    expect(res.body.check).toMatchObject({ status: 'timed_out', message: 'Mailercloud is still counting. Try again.' });
    expect((await confirm(t, first.body.check.checkId)).body.error).toBe('still_counting');
    expect(saves()).toHaveLength(0);
  });
});

describe('5. each list once a day', () => {
  it('a second send with a list already used today is refused at Check and at confirm', async () => {
    const t = await setup();
    const early = await check(t, ['ca', 'icai']); // checked before the other send
    expect((await confirm(t, (await check(t, ['ca'])).body.check.checkId)).status).toBe(200);
    const again = await post(t.app, '/list-sends/check', publisherCookie, { runId: t.run.id, listIds: ['ca'] });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: 'list_sent_today' });
    expect(again.body.message).toContain('CA at 10:00');
    const late = await confirm(t, early.body.check.checkId);
    expect(late.status).toBe(409);
    expect(late.body.error).toBe('list_sent_today');
    expect(saves()).toHaveLength(1);
    const options = (await get(t.app, `/list-sends/options?runId=${t.run.id}`, publisherCookie)).body;
    expect(options.lists.find((l: { mcListId: string }) => l.mcListId === 'ca').sentTodayAt).toBe(now.toISOString());
    expect(options.lists.find((l: { mcListId: string }) => l.mcListId === 'icai')).toMatchObject({ sentTodayAt: null, contactCount: 2 });
  });

  it('two concurrent confirms on overlapping sets: one winner, one campaign (repeated)', async () => {
    for (let round = 0; round < 6; round++) {
      seed();
      resetListChecksForTests();
      const t = await setup();
      const a = (await check(t, ['ca', 'icai'])).body.check.checkId;
      const b = (await check(t, ['icai', 'shop'], adminCookie)).body.check.checkId;
      const same = (await check(t, ['ca', 'icai'])).body.check.checkId;
      fake.requests.length = 0;
      const results = await Promise.all([confirm(t, a), confirm(t, b, adminCookie), confirm(t, same)]);
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.body.error === 'list_sent_today')).toHaveLength(2);
      expect(saves()).toHaveLength(1);
      expect(schedules()).toHaveLength(1);
      expect(await sendsOf(t)).toHaveLength(1);
    }
  }, 120_000);
});

describe('6. every gate again at confirm', () => {
  async function ready() {
    const t = await setup();
    const res = await check(t, ['ca']);
    expect(res.body.check.status).toBe('ready');
    return { t, checkId: res.body.check.checkId as string };
  }
  const setApproval = (t: Env, approval: 'PENDING' | 'HELD') => prisma.digestRun.update({ where: { id: t.run.id }, data: { approval } });
  const refusedWith = async (res: request.Response, code: string, t: Env) => {
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(code);
    expect(saves()).toHaveLength(0);
    expect(await sendsOf(t)).toHaveLength(0);
  };

  it('not approved, and held', async () => {
    const { t, checkId } = await ready();
    await setApproval(t, 'PENDING');
    await refusedWith(await confirm(t, checkId), 'not_approved', t);
    await setApproval(t, 'HELD');
    await refusedWith(await confirm(t, checkId), 'held_by_editor', t);
  });

  it('quiet hours, past the cut-off, the next day, and sending not live', async () => {
    const { t, checkId } = await ready();
    await refusedWith(await confirm(t, checkId, publisherCookie, appFor(t.portal, { quiet: { start: '09:00', end: '12:00' } })), 'quiet_hours', t);
    await refusedWith(await confirm(t, checkId, publisherCookie, appFor(t.portal, { cfg: cfg({ DIGEST_SEND_LIVE: 'false' }) })), 'preview_only', t);
    now = ist(17, 0);
    await refusedWith(await confirm(t, checkId), 'past_cutoff', t);
    now = ist(10, 0, 24);
    await refusedWith(await confirm(t, checkId), 'past_cutoff', t);
  });

  it('the button on the run screen says why, in the same words', async () => {
    const t = await setup({ approve: false });
    const button = async () => (await get(t.app, `/runs/${t.run.id}`, publisherCookie)).body.listSends.button;
    expect(await button()).toEqual({ show: true, enabled: false, reason: "Approve today's digest first." });
    await prisma.digestRun.update({ where: { id: t.run.id }, data: { approval: 'APPROVED' } });
    expect(await button()).toEqual({ show: true, enabled: true, reason: null });
    await prisma.digestAllowedList.updateMany({ where: { portal: t.portal }, data: { active: false } });
    expect((await button()).reason).toBe('No lists are allowed yet. An admin adds them under Other lists.');
    now = ist(10, 0, 24);
    expect((await button()).show).toBe(false);
  });
});

describe('7. a lost reply never makes a second campaign or a second schedule', () => {
  async function pressed(route: string, how: 'applyThenReset' | 'reset') {
    const t = await setup();
    const checkId = (await check(t, ['ca'])).body.check.checkId;
    fake.script(route, how);
    const res = await confirm(t, checkId);
    return { t, res };
  }

  it('create applied, reply lost: the tick adopts the same draft and schedules it once', async () => {
    const { t, res } = await pressed('POST /v2/campaign/save', 'applyThenReset');
    expect(res.status).toBe(200);
    expect(res.body.send.state).toBe('PENDING');
    await tick(t, ist(10, 2));
    expect(saves()).toHaveLength(1);
    expect(schedules()).toHaveLength(1);
    expect((await sendsOf(t))[0]).toMatchObject({ state: 'SCHEDULED', mcCampaignId: [...fake.campaigns.values()].at(-1)!.id });
  });

  it('schedule applied, reply lost: status says so and schedule is not called again', async () => {
    const { t, res } = await pressed('POST /v1/campaign/schedule', 'applyThenReset');
    expect(res.body.send.state).toBe('CREATED');
    await tick(t, ist(10, 2));
    expect(schedules()).toHaveLength(1);
    expect(saves()).toHaveLength(1);
    expect((await sendsOf(t))[0].state).toBe('SCHEDULED');
  });

  it('schedule never arrived: only a DRAFT status allows a second call', async () => {
    const { t } = await pressed('POST /v1/campaign/schedule', 'reset');
    // A status that cannot be read: nothing is called.
    fake.script('GET /v1/campaign', { status: 500 }, { status: 500 });
    await tick(t, ist(10, 2));
    expect(schedules()).toHaveLength(1);
    await tick(t, ist(10, 8));
    expect(schedules()).toHaveLength(2);
    expect(saves()).toHaveLength(1);
    expect((await sendsOf(t))[0].state).toBe('SCHEDULED');
  });

  it('a crash after create (claim left, id not saved) resumes the same campaign once the claim is stale', async () => {
    const { t } = await pressed('POST /v2/campaign/save', 'applyThenReset');
    await prisma.digestListSend.updateMany({ where: { portal: t.portal }, data: { stepClaimedAt: ist(10, 0), nextAttemptAt: null } });
    await tick(t, ist(10, 2));
    expect(schedules()).toHaveLength(0);
    await tick(t, ist(10, 15));
    expect(saves()).toHaveLength(1);
    expect(schedules()).toHaveLength(1);
  });

  it('FATAL before schedule releases the lists; pressing again reuses the row and our own draft', async () => {
    const { t, res } = await pressed('POST /v1/campaign/schedule', 'reset');
    expect(res.status).toBe(200);
    fake.script('POST /v1/campaign/schedule', { status: 400, body: { message: 'bad request' } });
    await tick(t, ist(10, 2));
    let sends = await sendsOf(t);
    expect(sends[0]).toMatchObject({ state: 'FAILED' });
    expect(sends[0].lists).toHaveLength(0);
    const panel = (await get(t.app, `/runs/${t.run.id}`, publisherCookie)).body.listSends;
    expect(panel.sends[0]).toMatchObject({ released: true, lists: ['CA'] });

    const again = await confirm(t, (await check(t, ['ca'])).body.check.checkId);
    expect(again.status).toBe(200);
    expect(again.body.send.state).toBe('SCHEDULED');
    sends = await sendsOf(t);
    expect(sends).toHaveLength(1);
    expect(saves()).toHaveLength(1);
  });

  it('after a release, an old draft is not sent once the subject has changed', async () => {
    const { t } = await pressed('POST /v1/campaign/schedule', 'reset');
    fake.script('POST /v1/campaign/schedule', { status: 400, body: { message: 'bad request' } });
    await tick(t, ist(10, 2));
    await prisma.digestSend.updateMany({ where: { runId: t.run.id, audience: 'FREE' }, data: { subject: 'A new subject' } });
    const before = schedules().length;

    const again = await confirm(t, (await check(t, ['ca'])).body.check.checkId);
    expect([again.status, again.body.error]).toEqual([409, 'send_failed']);
    expect(again.body.message).toContain('earlier subject');
    expect(schedules()).toHaveLength(before);
    expect((await sendsOf(t))[0].lists).toHaveLength(0);
  });

  it('a send never handed over is released at the cut-off', async () => {
    const { t } = await pressed('POST /v1/campaign/schedule', 'reset');
    await tick(t, ist(17, 1));
    const [send] = await sendsOf(t);
    expect(send).toMatchObject({ state: 'FAILED' });
    expect(send.lists).toHaveLength(0);
    expect(schedules()).toHaveLength(1);
  });

  it('a foreign draft with our name is never scheduled', async () => {
    const t = await setup();
    const checkId = (await check(t, ['ca'])).body.check.checkId;
    const { listCampaignName } = await import('../services/digest/listSends');
    fake.addCampaign(listCampaignName(t.portal, t.run.runDate, ['ca']), 'Draft');
    const res = await confirm(t, checkId);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('did not make');
    expect(saves()).toHaveLength(0);
    expect(schedules()).toHaveLength(0);
  });
});

describe('8. who may do what', () => {
  it('a publisher gets 403 on the allowed lists; the bearer cannot send; a list not allowed or off is refused', async () => {
    const t = await setup({ lists: false });
    expect((await get(t.app, '/allowed-lists', publisherCookie)).status).toBe(403);
    expect((await get(t.app, '/allowed-lists/search?q=c', publisherCookie)).status).toBe(403);
    expect((await post(t.app, '/allowed-lists', publisherCookie, { mcListId: 'ca', consent: true })).status).toBe(403);
    expect((await post(t.app, '/allowed-lists/x/off', publisherCookie)).status).toBe(403);
    expect((await post(t.app, '/allowed-lists/x/on', publisherCookie)).status).toBe(403);
    for (const path of ['/list-sends/check', '/list-sends/confirm']) {
      const res = await request(t.app).post(`/api/digest${path}`).set('Authorization', `Bearer ${process.env.ADMIN_TOKEN}`).send({ runId: t.run.id, listIds: ['ca'], confirm: true });
      expect([401, 403]).toContain(res.status);
    }

    expect((await post(t.app, '/allowed-lists', adminCookie, { mcListId: 'ca' })).body.error).toBe('consent_required');
    for (const id of ['list-free', 'list-premium', 'sync-list', 'nl']) {
      const res = await post(t.app, '/allowed-lists', adminCookie, { mcListId: id, consent: true });
      expect(res.body.error).toBe('list_reserved');
    }
    expect((await post(t.app, '/allowed-lists', adminCookie, { mcListId: 'gone', consent: true })).body.error).toBe('list_missing');
    const found = (await get(t.app, '/allowed-lists/search?q=ica', adminCookie)).body.lists;
    expect(found).toEqual([{ mcListId: 'icai', name: 'ICAI Directory', contactCount: 2, reserved: null, added: false, active: null }]);

    const added = await post(t.app, '/allowed-lists', adminCookie, { mcListId: 'ca', consent: true });
    expect(added.status).toBe(201);
    expect((await post(t.app, '/allowed-lists', adminCookie, { mcListId: 'ca', consent: true })).body.error).toBe('already_listed');

    const notAllowed = await post(t.app, '/list-sends/check', publisherCookie, { runId: t.run.id, listIds: ['ca', 'icai'] });
    expect(notAllowed.body.error).toBe('list_not_allowed');
    const ready = await check(t, ['ca']);
    expect((await post(t.app, `/allowed-lists/${added.body.list.id}/off`, adminCookie)).body.list).toMatchObject({ active: false });
    expect((await confirm(t, ready.body.check.checkId)).body.error).toBe('list_not_allowed');
    expect((await post(t.app, '/list-sends/check', publisherCookie, { runId: t.run.id, listIds: ['ca'] })).body.error).toBe('list_not_allowed');
    expect(saves()).toHaveLength(0);
    await post(t.app, `/allowed-lists/${added.body.list.id}/on`, adminCookie);
    const actions = await prisma.auditLog.findMany({ where: { resourceId: added.body.list.id }, orderBy: { createdAt: 'asc' } });
    expect(actions.map((a) => a.action)).toEqual(['DIGEST_LIST_ALLOWED', 'DIGEST_LIST_OFF', 'DIGEST_LIST_ON']);
  });

  it('a renamed list takes the new name; a deleted one refuses', async () => {
    const t = await setup();
    fake.addList('ca', 'CA 2026');
    fake.contacts.get('one@example.org')!.listIds = ['ca'];
    const res = await check(t, ['ca']);
    expect(res.body.check.lists).toEqual([{ mcListId: 'ca', name: 'CA 2026' }]);
    expect((await prisma.digestAllowedList.findFirstOrThrow({ where: { portal: t.portal, mcListId: 'ca' } })).name).toBe('CA 2026');
    fake.lists.delete('icai');
    const gone = await post(t.app, '/list-sends/check', publisherCookie, { runId: t.run.id, listIds: ['icai'] });
    expect(gone.body).toMatchObject({ error: 'list_missing' });
  });
});

describe('results and 10. the complaint brake', () => {
  async function sent(summary: Record<string, number>) {
    const t = await setup();
    await confirm(t, (await check(t, ['ca', 'icai'])).body.check.checkId);
    const campaign = [...fake.campaigns.values()].at(-1)!;
    campaign.status = 'Finished';
    Object.assign(campaign.summary, { queued_total: 100, sent: 100, ...summary });
    const emails: string[] = [];
    const emailSender: EmailSender = async (m) => {
      emails.push(m.subject);
      return { ok: true };
    };
    const alerts = (runId: string) =>
      sendDigestAlerts(runId, { cfg: cfg(), emailSender, isConfigured: () => true, recipients: async () => ['a@team.test'], staffPush: false });
    const at = (h: number, day = 23) => tick(t, ist(h, 30, day), { alerts });
    const listEmails = () => emails.filter((s) => s.includes('spam complaints'));
    const active = async () => (await prisma.digestAllowedList.findMany({ where: { portal: t.portal, active: true } })).map((l) => l.mcListId).sort();
    return { t, at, campaign, listEmails, active };
  }

  it('above the limit: the lists in the send are switched off and the admins are mailed once; an ADMIN can switch one on', async () => {
    const s = await sent({ spam_complaints_count: 2, unsubscribe: 3, hard_bounce: 1 });
    await s.at(10);
    await s.at(12);
    await s.at(11, 24);
    expect(s.listEmails()).toHaveLength(1);
    expect(await s.active()).toEqual(['shop']);
    const [send] = await sendsOf(s.t);
    expect(send).toMatchObject({ state: 'SENT', reached: 100, unsubscribes: 3, bounces: 1, complaints: 2 });
    expect((await get(s.t.app, '/runs', publisherCookie)).body.runs[0].listSends[0]).toMatchObject({ complaintBrake: true, complaints: 2 });
    const off = await prisma.digestAllowedList.findFirstOrThrow({ where: { portal: s.t.portal, mcListId: 'ca' } });
    expect(off.offReason).toContain('spam complaints 2%');
    await post(s.t.app, `/allowed-lists/${off.id}/on`, adminCookie);
    await s.at(11, 25);
    expect(await s.active()).toEqual(['ca', 'shop']); // the brake fires once per send
  });

  it('an unknown rate neither switches off nor mails; results are read once a day for 3 days and then stop', async () => {
    const s = await sent({});
    await s.at(10);
    await s.at(11);
    expect((await sendsOf(s.t))[0]).toMatchObject({ state: 'SENT', complaints: null, unsubscribes: null });
    expect(s.listEmails()).toHaveLength(0);
    expect(await s.active()).toEqual(['ca', 'icai', 'shop']);
    const reads = () => fake.to('GET /v1/campaign').filter((r) => r.path.endsWith(`/${s.campaign.id}`)).length;
    const before = reads();
    for (const day of [24, 25, 26, 27, 28]) await s.at(12, day);
    expect(reads() - before).toBe(3);
    expect((await sendsOf(s.t))[0].nextAttemptAt).toBeNull();
  });
});

describe('13. the newsletter tag', () => {
  beforeEach(() => {
    fake.addContact('news-ca@example.org', ['nl', 'ca'], ['Own tag']);
    fake.addContact('news-shop@example.org', ['nl', 'shop']);
    fake.addContact('news-only@example.org', ['nl']);
    fake.addContact('news-done@example.org', ['nl', 'ca'], [NEWS]);
  });
  const tagWrites = () => fake.to('PUT /v1/contacts');

  it('tags only the untagged people on a ticked list, keeps their other tags, and a second pass writes nothing', async () => {
    const t = await setup();
    const res = await check(t, ['ca']);
    expect(res.body.check).toMatchObject({ status: 'ready', toTag: 1, count: 2 });
    expect(tagWrites()).toHaveLength(1);
    expect(tagWrites()[0].body).toEqual({ tags: ['Own tag', NEWS] });
    expect(fake.contacts.get('news-ca@example.org')!.tags).toEqual(['Own tag', NEWS]);
    expect(fake.contacts.get('news-shop@example.org')!.tags).toEqual([]);
    resetListChecksForTests();
    await check(t, ['ca']);
    expect(tagWrites()).toHaveLength(1);
  });

  it('the daily pass covers every allowed, active list, runs once and stays out of 07:10–09:30', async () => {
    const t = await setup();
    await tick(t, ist(7, 30));
    await awaitNewsletterPass();
    expect(tagWrites()).toHaveLength(0);
    await tick(t, ist(9, 30));
    await awaitNewsletterPass();
    expect(tagWrites().map((r) => r.path).sort()).toEqual(['/v1/contacts/news-ca%40example.org', '/v1/contacts/news-shop%40example.org']);
    fake.addContact('late@example.org', ['nl', 'icai']);
    await tick(t, ist(11, 0));
    await awaitNewsletterPass();
    expect(tagWrites()).toHaveLength(2);
    // Joined since the daily pass: Check's top-up tags them before the count.
    now = ist(11, 0);
    const res = await check(t, ['icai']);
    expect(res.body.check.status).toBe('ready');
    expect(fake.contacts.get('late@example.org')!.tags).toEqual([NEWS]);
    expect(res.body.check.count).toBe(1);
  });

  it('the daily pass does not run while the audience writer runs, and the writer holds off while tagging', async () => {
    const t = await setup();
    const release = holdWriter();
    expect((await flushPending({ cfg: audience() })).skipped).toBe('busy');
    release();
    expect((await flushPending({ cfg: audience() })).skipped).not.toBe('busy');
    await tick(t, ist(12, 0));
    await awaitNewsletterPass();
    expect(tagWrites()).toHaveLength(2);
  });

  async function refusedBy(t: Env, code: string) {
    const res = await check(t, ['ca']);
    expect(res.body.check).toMatchObject({ status: 'refused', code });
    expect(res.body.check.message).not.toContain('@');
    expect((await confirm(t, res.body.check.checkId)).status).toBe(409);
    expect(segmentWrites()).toHaveLength(0);
    expect(saves()).toHaveLength(0);
  }

  it('an incomplete read refuses', async () => {
    const t = await setup();
    fake.lists.get('nl')!.count = 500;
    await refusedBy(t, 'tags_incomplete');
    expect(tagWrites()).toHaveLength(0);
  });

  it('a failed page refuses', async () => {
    const t = await setup();
    fake.script('POST /v1/contact/search', { status: 500 }, { status: 500 }, { status: 500 });
    await refusedBy(t, 'tags_incomplete');
  });

  it('a refused write refuses and names the list', async () => {
    const t = await setup();
    fake.script('PUT /v1/contacts', { status: 400, body: { message: 'Invalid email' } });
    const res = await check(t, ['ca']);
    expect(res.body.check).toMatchObject({ status: 'refused', code: 'tags_refused' });
    expect(res.body.check.message).toContain('1 on CA');
    expect(segmentWrites()).toHaveLength(0);
  });

  it('a re-read without the tag refuses', async () => {
    const t = await setup();
    fake.ignoreTagWrites = true;
    await refusedBy(t, 'tags_incomplete');
  });

  it('more than 200 to tag: says about how many minutes while it goes on', async () => {
    const t = await setup();
    for (let i = 0; i < 205; i++) fake.addContact(`bulk${i}@example.org`, ['nl', 'ca']);
    let releaseWrite: () => void = () => undefined;
    const held = new Promise<void>((r) => (releaseWrite = r));
    const c = cfg();
    const inner = contactClient();
    const app = createApp({
      rateLimit: { publicPerMin: 10000, loginPerMin: 10000 },
      digest: {
        cfg: c,
        audience: audience(),
        clock: () => now,
        portal: t.portal,
        sender: senderFor(c),
        tagClient: {
          listTags: () => inner.listTags(),
          searchListContacts: (id, p) => inner.searchListContacts(id, p),
          putTags: async (e, tags) => {
            await held;
            await inner.putTags(e, tags);
          },
        },
        sleep: noSleep,
        quiet: QUIET,
        alerts: false,
      },
    });
    const first = await post(app, '/list-sends/check', publisherCookie, { runId: t.run.id, listIds: ['ca'] });
    let body = first.body.check;
    for (let i = 0; i < 50 && body.status !== 'tagging'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      body = (await get(app, `/list-sends/check/${body.checkId}`, publisherCookie)).body.check;
    }
    expect(body).toMatchObject({ status: 'tagging', toTag: 206, message: 'Getting newsletter subscribers ready, about 1 minute.' });
    releaseWrite();
    await awaitListChecks();
    expect(tagWrites()).toHaveLength(206);
  }, 60_000);
});

describe('after a restore, and the webhook', () => {
  it('digest:lookup finds the day’s list campaigns', async () => {
    const t = await setup();
    await confirm(t, (await check(t, ['ca'])).body.check.checkId);
    const ro = createReadOnlyLookupSender(cfg(), { baseV1: fake.base.v1, baseV2: fake.base.v2, sleep: noSleep });
    const rows = await lookupListCampaigns(ro, { runDate: t.run.runDate, portal: t.portal, cfg: cfg() });
    expect(rows).toHaveLength(1);
    expect(rows[0].found[0]).toMatchObject({ state: 'SCHEDULED' });
  });

  it('an unsubscribe on a TS-DIGEST-LISTS campaign still writes the suppression', async () => {
    const app = createApp({ webhooks: { cfg: cfg() } });
    const res = await request(app)
      .post(`/api/webhooks/mailercloud/${WEBHOOK_TOKEN}`)
      .send({ event: 'unsubscribe', campaign_id: `lists-wh-${Date.now()}`, campaign_name: 'TS-DIGEST-LISTS-2026-10-23-abcdef0123', email: 'lists-webhook@example.org' });
    expect(res.status).toBe(200);
    expect(await prisma.emailSuppression.count({ where: { email: 'lists-webhook@example.org', reason: 'UNSUBSCRIBE' } })).toBe(1);
  });
});
