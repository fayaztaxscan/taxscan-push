import bcrypt from 'bcrypt';
import request from 'supertest';
import type { CampaignStatus, SendQueue, User, UserRole } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { buildPremiumPostText, getPremiumList, markPremium, PREMIUM_WINDOW_HOURS } from '../services/whatsapp/premium';
import { WA_PREMIUM_UTM_CAMPAIGN, WA_UTM_CAMPAIGN, withWhatsAppPremiumUtm } from '../services/whatsapp/utm';

/**
 * Brief 2026-12-03-whatsapp-premium-group, acceptance 1–6: the 48-hour list of every captured taxscan.in article (any status),
 * the server-built post text with the `whatsapp-premium` UTMs, "next 2", the team-shared marks, roles and the flag.
 * Rows live under a unique `test-wap-*` portal and unique slugs / ids, and are removed afterwards.
 */
jest.spyOn(console, 'log').mockImplementation(() => undefined);
jest.spyOn(console, 'warn').mockImplementation(() => undefined);
jest.spyOn(console, 'error').mockImplementation(() => undefined);

const RUN = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const PORTAL = `test-wap-${RUN}`;
const PASSWORD = 'wa-premium-test-pw-1';
const AUTH = `Bearer ${process.env.ADMIN_TOKEN}`;
const NOW = new Date(Date.UTC(2026, 11, 3, 14, 30)); // 3 Dec 2026 20:00 IST
const ago = (hours: number, minutes = 0) => new Date(NOW.getTime() - (hours * 60 + minutes) * 60_000);
const ID_BASE = 7_000_000 + Math.floor(Math.random() * 900_000) * 10; // old-shape ids, unique per run
// Ends in letters on purpose: articleKey() reads a trailing run of 4+ digits as an article id, which would merge every slug of this run.
const SLUG = (s: string) => `${s}-${RUN}-end`;

const userIds: string[] = [];
const campaignIds: string[] = [];
let admin: User;
let publisher: User;
let adminCookie: string;
let publisherCookie: string;
let n = 0;
const loginApp = createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } });
/** `queue` is the channel queue's flag (independent), `premium` the new one. */
const app = (premium = true, queue = false) =>
  createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 }, whatsapp: { enabled: () => queue, premiumEnabled: () => premium, clock: () => NOW, portal: () => PORTAL } });

async function makeUser(role: UserRole): Promise<User> {
  const u = await prisma.user.create({ data: { email: `wap-${role.toLowerCase()}-${RUN}-${++n}@team.test`, passwordHash: await bcrypt.hash(PASSWORD, 4), role, isActive: true } });
  userIds.push(u.id);
  return u;
}
async function cookieFor(u: User): Promise<string> {
  const res = await request(loginApp).post('/api/auth/login').send({ email: u.email, password: PASSWORD });
  expect(res.status).toBe(200);
  const sc = res.headers['set-cookie'];
  return (Array.isArray(sc) ? sc : [sc as unknown as string]).map((l) => l.split(';')[0]).join('; ');
}

type Seed = { title: string; url: string; at: Date; status?: CampaignStatus; sendQueue?: SendQueue; portal?: string; target?: unknown; categories?: string[] };
const byName: Record<string, { id: string; url: string }> = {};
async function seed(name: string, s: Seed) {
  const c = await prisma.campaign.create({
    data: {
      portal: s.portal ?? PORTAL,
      title: s.title,
      body: `Body of ${name}`,
      url: s.url,
      target: (s.target ?? {}) as never,
      status: s.status ?? 'DRAFT',
      sendQueue: s.sendQueue ?? null,
      categories: s.categories ?? ['GST', 'Top Stories'],
      createdAt: s.at,
    },
  });
  campaignIds.push(c.id);
  byName[name] = { id: c.id, url: s.url };
  return c;
}
const oldUrl = (idOffset: number, slug: string) => `https://www.taxscan.in/gst/${SLUG(slug)}-${ID_BASE + idOffset}`;
const newUrl = (section: string, slug: string) => `https://www.taxscan.in/${section}/${SLUG(slug)}`;
const keyOf = (name: string) => (byName[name].url.match(/-(\d{4,})$/) ? `article:${byName[name].url.match(/-(\d{4,})$/)![1]}` : byName[name].url);

type Row = { articleKey: string; campaignId: string; capturedAt: string; capturedTime: string; headline: string; category: string | null; status: string; actedBy: { id: string; email: string } | null; actedAt: string | null; text: string };
const list = (a: ReturnType<typeof app>, cookie?: string) => {
  const r = request(a).get('/api/whatsapp/premium');
  return cookie ? r.set('Cookie', cookie) : r.set('Authorization', AUTH);
};
const mark = (a: ReturnType<typeof app>, key: string, status: unknown, cookie = adminCookie) =>
  request(a).post(`/api/whatsapp/premium/${encodeURIComponent(key)}`).set('Cookie', cookie).send({ status });
const mine = (rows: Row[]) => rows.filter((r) => campaignIds.includes(r.campaignId));

beforeAll(async () => {
  admin = await makeUser('ADMIN');
  publisher = await makeUser('PUBLISHER');
  adminCookie = await cookieFor(admin);
  publisherCookie = await cookieFor(publisher);

  // Inside the window, one per status. Old (id) and new (slug) URL shapes.
  await seed('sent', { title: 'Sent story', url: oldUrl(1, 'sent'), at: ago(1), status: 'SENT' }); // 19:00 IST
  await seed('draft', { title: 'Draft story', url: newUrl('income-tax', 'draft'), at: ago(3) }); // 17:00 IST
  await seed('review', { title: 'Review story', url: newUrl('gst', 'review'), at: ago(5), sendQueue: 'REVIEW' });
  await seed('scheduled', { title: 'Scheduled story', url: newUrl('customs', 'scheduled'), at: ago(8), status: 'SCHEDULED' });
  await seed('expired', { title: 'Expired story', url: newUrl('corporate-law', 'expired'), at: ago(12), status: 'EXPIRED' });
  await seed('failed', { title: 'Failed story', url: oldUrl(6, 'failed'), at: ago(20), status: 'FAILED' });
  await seed('edge', { title: 'Edge story', url: newUrl('gst', 'edge'), at: ago(47, 30) }); // 47 h 30 min: still in
  // A backfill clone / re-push of 'sent' (same trailing id, new slug and row, captured later): one row, at the EARLIEST capture.
  await seed('sentclone', { title: 'Sent story (again)', url: `https://www.taxscan.in/top-stories/another-slug-${ID_BASE + 1}`, at: ago(0, 30), status: 'SENT' });
  // Out: older than 48 h; not an article; not this portal; a test send.
  await seed('old', { title: 'Old story', url: newUrl('gst', 'old'), at: ago(49) });
  await seed('academy', { title: 'Academy', url: `https://academy.taxscan.in/course/${SLUG('c')}`, at: ago(2) });
  await seed('shop', { title: 'Shop', url: `https://shop.taxscan.in/products/${SLUG('p')}`, at: ago(2, 5) });
  await seed('home', { title: 'Home', url: 'https://www.taxscan.in/', at: ago(2, 10) });
  await seed('section', { title: 'Section', url: 'https://www.taxscan.in/income-tax', at: ago(2, 15) });
  await seed('otherportal', { title: 'Other portal', url: newUrl('gst', 'otherportal'), at: ago(2, 20), portal: `${PORTAL}-x` });
  await seed('testonly', { title: 'Test send', url: newUrl('gst', 'testonly'), at: ago(2, 25), status: 'SENT', target: { type: 'topics', topics: [env.testSegmentTopic] } });
});

afterAll(async () => {
  await prisma.whatsAppGroupPost.deleteMany({ where: { OR: [{ campaignId: { in: campaignIds } }, { actedByUserId: { in: userIds } }] } });
  await prisma.campaign.deleteMany({ where: { portal: { startsWith: PORTAL } } });
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
    await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "userId" = ANY(${userIds}::text[])`;
  });
  await prisma.userSession.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

afterEach(async () => {
  await prisma.whatsAppGroupPost.deleteMany({ where: { campaignId: { in: campaignIds } } });
});

describe('1. the 48-hour list', () => {
  it('lists each captured article once, newest first; a clone or re-push adds no row; 49 h ago is out', async () => {
    const res = await list(app(), adminCookie);
    expect(res.status).toBe(200);
    const rows = mine(res.body.rows);
    expect(rows.map((r) => r.headline)).toEqual(['Sent story', 'Draft story', 'Review story', 'Scheduled story', 'Expired story', 'Failed story', 'Edge story']);
    // the same article pushed again lists once, at its FIRST capture (19:00 IST), under the first campaign's id and headline
    const sent = rows.filter((r) => r.articleKey === `article:${ID_BASE + 1}`);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ campaignId: byName.sent.id, headline: 'Sent story', capturedTime: '19:00' });
    expect(rows.map((r) => r.articleKey)).toEqual(['sent', 'draft', 'review', 'scheduled', 'expired', 'failed', 'edge'].map(keyOf));
    // newest first, by capture time
    const stamps = rows.map((r) => Date.parse(r.capturedAt));
    expect([...stamps].sort((a, b) => b - a)).toEqual(stamps);
    expect(rows.find((r) => r.headline === 'Old story')).toBeUndefined();
    expect(PREMIUM_WINDOW_HOURS).toBe(48);
  });

  it('every row carries its capture time in IST, category and no mark yet; the counts add up', async () => {
    const res = await list(app(), adminCookie);
    const rows = mine(res.body.rows);
    expect(rows[1]).toMatchObject({ headline: 'Draft story', capturedTime: '17:00', category: 'GST', status: 'TODO', actedBy: null, actedAt: null });
    expect(rows[0].capturedAt).toBe(ago(1).toISOString());
    expect(res.body.counts).toEqual({ todo: res.body.rows.length, posted: 0, skipped: 0, all: res.body.rows.length });
    expect(res.body.counts.all).toBe(7); // only this test's portal is read
  });
});

describe('2. which captures count', () => {
  it('DRAFT, REVIEW, SCHEDULED, SENT, EXPIRED (and FAILED) all appear: the list is "published", not "pushed"', async () => {
    const heads = mine((await list(app(), adminCookie)).body.rows).map((r) => r.headline);
    for (const h of ['Sent story', 'Draft story', 'Review story', 'Scheduled story', 'Expired story', 'Failed story']) expect(heads).toContain(h);
  });
  it('academy, shop, the home page, a section page, a test-segment send and another portal never appear', async () => {
    const heads = (await list(app(), adminCookie)).body.rows.map((r: Row) => r.headline);
    for (const h of ['Academy', 'Shop', 'Home', 'Section', 'Test send', 'Other portal']) expect(heads).not.toContain(h);
  });
  it('a dead-link EXPIRED is not told apart: the pacer records no reason, so it stays (the REPORT says so)', async () => {
    expect((await list(app(), adminCookie)).body.rows.map((r: Row) => r.headline)).toContain('Expired story');
  });
});

describe('3. the ready post', () => {
  it('is `*headline*`, a blank line, then the link tagged taxscan-whatsapp / social / whatsapp-premium / <id or slug>', async () => {
    const rows = mine((await list(app(), adminCookie)).body.rows);
    const sent = rows.find((r) => r.headline === 'Sent story')!;
    expect(sent.text).toBe(`*Sent story*\n\nhttps://www.taxscan.in/gst/${SLUG('sent')}-${ID_BASE + 1}?utm_source=taxscan-whatsapp&utm_medium=whatsapp&utm_campaign=whatsapp-premium&utm_content=${ID_BASE + 1}`);
    const draft = rows.find((r) => r.headline === 'Draft story')!;
    const [head, blank, link, ...rest] = draft.text.split('\n');
    expect([head, blank, rest]).toEqual(['*Draft story*', '', []]);
    const u = new URL(link);
    expect(u.origin + u.pathname).toBe(newUrl('income-tax', 'draft'));
    expect(Object.fromEntries(u.searchParams)).toEqual({ utm_source: 'taxscan-whatsapp', utm_medium: 'whatsapp', utm_campaign: 'whatsapp-premium', utm_content: SLUG('draft') }); // no id in today's URLs: the slug
    expect(draft.text).not.toContain('Body of'); // no short line (the old sheet: title + link)
  });

  it('keeps other query parameters, replaces any UTM it already had (never a duplicate), and cleans * _ ~ ` from the headline', () => {
    const text = buildPremiumPostText({
      title: '*Bold* _italic_ ~strike~ `code` headline  with   spaces',
      url: 'https://www.taxscan.in/gst/some-slug?page=2&utm_source=taxscan-push&utm_medium=push&UTM_CAMPAIGN=old&utm_content=old#frag',
    })!;
    const [head, blank, link] = text.split('\n');
    expect(head).toBe('*Bold italic strike code headline with spaces*');
    expect(blank).toBe('');
    const u = new URL(link);
    expect(u.searchParams.get('page')).toBe('2');
    expect(u.hash).toBe('#frag');
    expect([...u.searchParams.keys()].filter((k) => k.toLowerCase().startsWith('utm_')).sort()).toEqual(['utm_campaign', 'utm_content', 'utm_medium', 'utm_source']);
    expect(u.searchParams.getAll('utm_source')).toEqual(['taxscan-whatsapp']);
    expect(u.searchParams.get('utm_campaign')).toBe('whatsapp-premium');
    expect(u.searchParams.get('utm_content')).toBe('some-slug');
  });

  it('the new campaign is its own constant; the channel queue keeps whatsapp-channel; nothing else about the link changes', () => {
    expect(WA_PREMIUM_UTM_CAMPAIGN).toBe('whatsapp-premium');
    expect(WA_UTM_CAMPAIGN).toBe('whatsapp-channel');
    expect(withWhatsAppPremiumUtm('https://www.taxscan.in/gst/x', 'x')).toBe('https://www.taxscan.in/gst/x?utm_source=taxscan-whatsapp&utm_medium=whatsapp&utm_campaign=whatsapp-premium&utm_content=x');
  });

  it('is null for what is not a post: not an article, an empty headline, an off-allowlist host', () => {
    expect(buildPremiumPostText({ title: 'Home', url: 'https://www.taxscan.in/' })).toBeNull();
    expect(buildPremiumPostText({ title: 'Academy', url: 'https://academy.taxscan.in/course/x' })).toBeNull();
    expect(buildPremiumPostText({ title: '*_~*', url: 'https://www.taxscan.in/gst/x' })).toBeNull();
    expect(buildPremiumPostText({ title: 'T', url: 'not a url' })).toBeNull();
  });
});

describe('4. "Copy next 2"', () => {
  it('is the two newest To do articles, their posts joined by one blank line', async () => {
    const res = await list(app(), adminCookie);
    const rows = mine(res.body.rows);
    expect(res.body.next2.keys).toEqual([rows[0].articleKey, rows[1].articleKey]);
    expect(res.body.next2.text).toBe(`${rows[0].text}\n\n${rows[1].text}`);
  });
  it('skips what is already Posted or Skipped; holds one when only one is left; is null when none is', async () => {
    const a = app();
    const rows = mine((await list(a, adminCookie)).body.rows);
    expect((await mark(a, rows[0].articleKey, 'POSTED')).status).toBe(200);
    expect((await mark(a, rows[2].articleKey, 'SKIPPED')).status).toBe(200);
    const after = await list(a, adminCookie);
    expect(after.body.next2.keys).toEqual([rows[1].articleKey, rows[3].articleKey]); // 0 posted, 2 skipped
    expect(after.body.counts).toMatchObject({ posted: 1, skipped: 1, todo: rows.length - 2 });
    // leave exactly one To do (the portal holds only this test's rows)
    for (const r of rows.slice(0, -1)) await mark(a, r.articleKey, 'POSTED');
    const one = await list(a, adminCookie);
    expect(one.body.next2.keys).toEqual([rows[rows.length - 1].articleKey]);
    expect(one.body.next2.text).toBe(rows[rows.length - 1].text);
    await mark(a, rows[rows.length - 1].articleKey, 'SKIPPED');
    const none = await list(a, adminCookie);
    expect(none.body.next2).toBeNull();
    expect(none.body.counts.todo).toBe(0);
  });
});

describe('5. marks', () => {
  it('POSTED / SKIPPED / TODO work; the mark shows who and when, and is shared with the other users', async () => {
    const a = app();
    const key = keyOf('draft'); // a URL key (today's shape): it travels URL-encoded in the path
    const res = await mark(a, key, 'POSTED');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, status: 'POSTED' });
    const seen = mine((await list(a, publisherCookie)).body.rows).find((r) => r.articleKey === key)!;
    expect(seen).toMatchObject({ status: 'POSTED', actedBy: { id: admin.id, email: admin.email }, actedAt: NOW.toISOString() });
    // another user changes it: last write wins, the actor follows
    expect((await mark(a, key, 'SKIPPED', publisherCookie)).status).toBe(200);
    expect(mine((await list(a, adminCookie)).body.rows).find((r) => r.articleKey === key)).toMatchObject({ status: 'SKIPPED', actedBy: { id: publisher.id } });
    // undo deletes the row: To do again
    expect((await mark(a, key, 'TODO')).body).toEqual({ ok: true, status: 'TODO' });
    expect(await prisma.whatsAppGroupPost.count({ where: { articleKey: key } })).toBe(0);
    expect(mine((await list(a, adminCookie)).body.rows).find((r) => r.articleKey === key)).toMatchObject({ status: 'TODO', actedBy: null, actedAt: null });
    expect((await mark(a, key, 'TODO')).status).toBe(200); // undoing nothing is fine
  });

  it('an old-shape key (`article:<id>`) marks too, and the mark is kept under the earliest capture', async () => {
    const a = app();
    const key = keyOf('sent');
    expect(key).toBe(`article:${ID_BASE + 1}`);
    expect((await mark(a, key, 'POSTED')).status).toBe(200);
    expect(await prisma.whatsAppGroupPost.findUnique({ where: { articleKey: key } })).toMatchObject({ status: 'POSTED', campaignId: byName.sent.id, actedByUserId: admin.id });
  });

  it('a key outside the 48-hour list is 404 (49 h old, academy, another portal, nonsense); a bad status is 400; nothing is written', async () => {
    const a = app();
    for (const key of [keyOf('old'), keyOf('academy'), keyOf('otherportal'), keyOf('testonly'), 'article:1', 'nope']) {
      expect([key, (await mark(a, key, 'POSTED')).status]).toEqual([key, 404]);
    }
    expect((await mark(a, keyOf('draft'), 'DONE')).status).toBe(400);
    expect((await mark(a, keyOf('draft'), undefined)).status).toBe(400);
    expect((await request(a).post(`/api/whatsapp/premium/${encodeURIComponent(keyOf('draft'))}`).set('Cookie', adminCookie).send({ status: 'POSTED', extra: 1 })).status).toBe(400);
    expect(await prisma.whatsAppGroupPost.count({ where: { campaignId: { in: campaignIds } } })).toBe(0);
  });

  it('two people pressing at once: both succeed, one row remains (last write wins, no error)', async () => {
    const a = app();
    const key = keyOf('review');
    const [r1, r2] = await Promise.all([mark(a, key, 'POSTED', adminCookie), mark(a, key, 'SKIPPED', publisherCookie)]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    const rows = await prisma.whatsAppGroupPost.findMany({ where: { articleKey: key } });
    expect(rows).toHaveLength(1);
    expect(['POSTED', 'SKIPPED']).toContain(rows[0].status);
  });

  it('a mark outlives the window only as a row; an article that left the list is not marked or counted', async () => {
    // the service with a later clock: 'edge' (47 h 30 min old) falls out two hours on, so its key is refused
    const later = new Date(NOW.getTime() + 2 * 60 * 60_000);
    expect((await markPremium(PORTAL, keyOf('edge'), 'POSTED', admin.id, later)).ok).toBe(false);
    expect((await getPremiumList(PORTAL, later)).rows.map((r) => r.headline)).not.toContain('Edge story');
    expect((await markPremium(PORTAL, keyOf('edge'), 'POSTED', admin.id, NOW)).ok).toBe(true);
  });
});

describe('6. roles and the flag', () => {
  it('ADMIN, PUBLISHER and the bearer can read; no session is 401 on both endpoints', async () => {
    const a = app();
    for (const cookie of [adminCookie, publisherCookie]) expect((await list(a, cookie)).status).toBe(200);
    expect((await list(a)).status).toBe(200); // the bearer
    expect((await request(a).get('/api/whatsapp/premium')).status).toBe(401);
    expect((await request(a).post(`/api/whatsapp/premium/${encodeURIComponent(keyOf('draft'))}`).send({ status: 'POSTED' })).status).toBe(401);
    expect(await prisma.whatsAppGroupPost.count({ where: { campaignId: { in: campaignIds } } })).toBe(0);
  });
  it('flag off: 404 on both endpoints, even with a valid session or the bearer, and nothing is written', async () => {
    const a = app(false);
    expect((await list(a, adminCookie)).status).toBe(404);
    expect((await list(a)).status).toBe(404);
    expect((await request(a).get('/api/whatsapp/premium').expect(404)).body).toEqual({ error: 'not_found' }); // before auth: no 401
    expect((await mark(a, keyOf('draft'), 'POSTED')).status).toBe(404);
    expect(await prisma.whatsAppGroupPost.count({ where: { campaignId: { in: campaignIds } } })).toBe(0);
  });
  it('the two flags are independent: the queue stays as it was whichever way the new one is set', async () => {
    const queueOnly = app(false, true);
    expect((await request(queueOnly).get('/api/whatsapp/queue').set('Cookie', adminCookie)).status).toBe(200);
    expect((await list(queueOnly, adminCookie)).status).toBe(404);
    const premiumOnly = app(true, false);
    expect((await request(premiumOnly).get('/api/whatsapp/queue').set('Cookie', adminCookie)).status).toBe(404);
    expect((await list(premiumOnly, adminCookie)).status).toBe(200);
    const both = app(true, true);
    expect((await request(both).get('/api/whatsapp/queue').set('Cookie', adminCookie)).status).toBe(200);
    expect((await list(both, adminCookie)).status).toBe(200);
  });
  it('default off: with no override the endpoints follow WHATSAPP_PREMIUM_ENABLED', async () => {
    const res = await request(createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } })).get('/api/whatsapp/premium').set('Cookie', adminCookie);
    expect(res.status).toBe(env.whatsapp.premiumEnabled ? 200 : 404);
    expect(env.whatsapp.premiumEnabled).toBe(false);
  });
  it('/api/auth/me tells the SPA whether the tab shows (the configured flag)', async () => {
    const me = await request(loginApp).get('/api/auth/me').set('Cookie', adminCookie);
    expect(me.body.features.whatsappPremium).toBe(env.whatsapp.premiumEnabled);
    expect(me.body.features.whatsappQueue).toBe(env.whatsapp.queueEnabled); // unchanged beside it
  });
});
