/**
 * Brief 2026-12-03-cms-sso, acceptance 6: the background /status check against a fake CMS. A deactivation ends every session (password
 * and CMS) and closes the password door until an administrator unlinks; every kind of failure changes nothing; batches are ≤ 100 and
 * paced under 20 a minute; no request at all when nobody linked has a live session.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import type { SessionVia } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { createSession } from '../lib/sessions';
import { resetSsoProviderCache, ssoTuning } from '../services/sso/provider';
import { runSsoStatusCheck, STATUS_BATCH, STATUS_MIN_GAP_MS } from '../services/sso/statusJob';
import { FakeCms } from './ssoFakeCms';

const app = createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } });
const PASSWORD = 'CorrectHorseBattery123!';
const TAG = `ssostatus${Date.now()}x${Math.floor(Math.random() * 1e6)}`;
// Subs are unique per file run so a parallel test file's linked users never collide with these.
const SUB_BASE = 700_000_000 + Math.floor(Math.random() * 1_000_000) * 100;
const sub = (n: number): string => String(SUB_BASE + n);
let cms: FakeCms;
let userIds: string[] = [];
let seq = 0;
const originalSso = { ...env.sso };
const originalTuning = { ...ssoTuning };
const warnings: string[] = [];
jest.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => void warnings.push(a.map(String).join(' ')));
jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void warnings.push(a.map(String).join(' ')));

function setSso(mode: 'off' | 'both' | 'sso_only') {
  Object.assign(env.sso, { mode, requested: mode, off: null, issuer: cms.issuer, clientId: cms.clientId, clientSecret: cms.clientSecret, redirectUri: cms.redirectUri, postLogoutUri: cms.postLogoutUri });
}

const passwordHash = bcrypt.hashSync(PASSWORD, 4);
async function linked(n: number, o: { iss?: string; withSession?: SessionVia[]; expiredSession?: boolean; isActive?: boolean } = {}) {
  seq += 1;
  const u = await prisma.user.create({
    data: { email: `${TAG}-${seq}@example.com`, passwordHash, role: 'PUBLISHER', isActive: o.isActive ?? true, cmsIss: o.iss ?? cms.issuer, cmsSub: sub(n), cmsEmail: 'x@taxscan.test', cmsLinkedAt: new Date(), cmsActive: true },
  });
  userIds.push(u.id);
  for (const via of o.withSession ?? ['sso']) await createSession(u.id, { via });
  if (o.expiredSession) await prisma.userSession.updateMany({ where: { userId: u.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  return u;
}
const sessionCount = (userId: string) => prisma.userSession.count({ where: { userId } });
const noSleep = async () => undefined;

async function cleanup() {
  const ids = userIds;
  userIds = [];
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
    if (ids.length) await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "userId" = ANY(${ids}::text[])`;
  });
  await prisma.user.deleteMany({ where: { OR: [{ id: { in: ids } }, { email: { startsWith: TAG } }] } });
}

beforeAll(async () => {
  cms = await FakeCms.start();
});
afterAll(async () => {
  await cms.close();
  Object.assign(env.sso, originalSso);
  Object.assign(ssoTuning, originalTuning);
  await cleanup();
  await prisma.$disconnect();
});
beforeEach(() => {
  Object.assign(ssoTuning, originalTuning, { timeoutMs: 3000 });
  resetSsoProviderCache();
  cms.calls = [];
  cms.statusMode = 'ok';
  cms.statusActive = new Map();
  cms.statusDefault = true;
  cms.keys = cms.keys.slice(0, 1);
  setSso('both');
  warnings.length = 0;
});
afterEach(cleanup);

describe('6: the 10-minute status check', () => {
  it('asks once, for exactly the linked users with a LIVE session; an inactive answer ends BOTH kinds of session, flags the user, audits it', async () => {
    const stays = await linked(1, { withSession: ['sso'] });
    const goes = await linked(2, { withSession: ['sso', 'password'] });
    await linked(3, { withSession: [] }); // linked, no session: not asked
    await linked(4, { expiredSession: true, withSession: ['sso'] }); // session already expired: not asked
    const unlinked = await prisma.user.create({ data: { email: `${TAG}-unlinked@example.com`, passwordHash, role: 'PUBLISHER' } });
    userIds.push(unlinked.id);
    await createSession(unlinked.id, {});
    await linked(5, { iss: 'https://another-issuer.example/oidc', withSession: ['sso'] }); // linked to a different issuer: not ours to ask about
    await linked(6, { isActive: false, withSession: ['sso'] }); // switched off in Push: nothing to end
    cms.statusActive.set(sub(2), false);

    const run = await runSsoStatusCheck({ sleep: noSleep });
    const asks = cms.callsTo('/status');
    expect(asks).toHaveLength(1);
    expect([...(asks[0].subs as string[])].sort()).toEqual([sub(1), sub(2)]);
    expect(asks[0].basicOk).toBe(true);
    expect(run).toMatchObject({ skipped: null, asked: 2, calls: 1, deactivated: 1, failed: null });

    expect(await sessionCount(goes.id)).toBe(0); // password AND sso session both gone
    expect(await sessionCount(stays.id)).toBe(1);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: goes.id } })).toMatchObject({ cmsActive: false });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: goes.id } })).cmsCheckedAt).not.toBeNull();
    const kept = await prisma.user.findUniqueOrThrow({ where: { id: stays.id } });
    expect(kept.cmsActive).toBe(true);
    expect(kept.cmsCheckedAt).not.toBeNull();
    const audit = await prisma.auditLog.findMany({ where: { userId: goes.id, action: 'SSO_STATUS_DEACTIVATED' } });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0].metadata)).not.toMatch(/@|secret|token/i);
    expect(await prisma.auditLog.count({ where: { userId: stays.id, action: 'SSO_STATUS_DEACTIVATED' } })).toBe(0);
  });

  it('while the CMS says "not active" the PASSWORD door is closed too; an ADMIN unlink restores it', async () => {
    const person = await linked(10, { withSession: ['password'] });
    const admin = await prisma.user.create({ data: { email: `${TAG}-admin@example.com`, passwordHash, role: 'ADMIN' } });
    userIds.push(admin.id);
    cms.statusActive.set(sub(10), false);
    await runSsoStatusCheck({ sleep: noSleep });

    for (const mode of ['both', 'sso_only'] as const) {
      setSso(mode);
      const res = await request(app).post('/api/auth/login').send({ email: person.email, password: PASSWORD });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe(mode === 'sso_only' ? 'sso_required' : 'cms_deactivated');
    }
    setSso('both');
    expect(await prisma.auditLog.count({ where: { userId: person.id, action: 'SSO_LOGIN_REFUSED' } })).toBe(1);
    expect(await sessionCount(person.id)).toBe(0);

    const adminAgent = request.agent(app);
    await adminAgent.post('/api/auth/login').send({ email: admin.email, password: PASSWORD });
    expect((await adminAgent.post(`/api/users/${person.id}/cms-unlink`)).status).toBe(200);
    expect((await request(app).post('/api/auth/login').send({ email: person.email, password: PASSWORD })).status).toBe(200);
  });

  it('a person who is still active is untouched (and a later "active" answer keeps them so)', async () => {
    const u = await linked(11, { withSession: ['sso', 'password'] });
    cms.statusActive.set(sub(11), true);
    const run = await runSsoStatusCheck({ sleep: noSleep });
    expect(run.deactivated).toBe(0);
    expect(await sessionCount(u.id)).toBe(2);
  });

  it.each(['503', '429', 'html', 'garbage', 'short', '401'] as const)('the CMS answers %s → NOTHING changes, one log line, the next tick asks again', async (mode) => {
    const u = await linked(20, { withSession: ['sso', 'password'] });
    await linked(21, { withSession: ['sso'] });
    cms.statusActive.set(sub(20), false); // the answer we must NOT act on, because the call failed
    cms.statusMode = mode;
    const run = await runSsoStatusCheck({ sleep: noSleep });
    expect(run.failed).not.toBeNull();
    expect(run.deactivated).toBe(0);
    expect(await sessionCount(u.id)).toBe(2);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(row.cmsActive).toBe(true);
    expect(row.cmsCheckedAt).toBeNull();
    expect(await prisma.auditLog.count({ where: { userId: u.id, action: 'SSO_STATUS_DEACTIVATED' } })).toBe(0);
    const mine = warnings.filter((w) => w.includes('[sso] status check'));
    expect(mine).toHaveLength(1);
    expect(mine[0]).not.toContain(cms.clientSecret);
    // the next tick, with the CMS back, acts on the real answer
    cms.statusMode = 'ok';
    const next = await runSsoStatusCheck({ sleep: noSleep });
    expect(next.deactivated).toBe(1);
    expect(await sessionCount(u.id)).toBe(0);
  });

  it('a request that never answers (timeout) changes nothing either', async () => {
    ssoTuning.timeoutMs = 400;
    const u = await linked(22, { withSession: ['sso'] });
    cms.statusActive.set(sub(22), false);
    cms.statusMode = 'hang';
    const run = await runSsoStatusCheck({ sleep: noSleep });
    expect(run.failed).toBe('network');
    expect(await sessionCount(u.id)).toBe(1);
  });

  it('batches are at most 100, in order, paced by the minimum gap (≤ 20 calls a minute)', async () => {
    const hash = passwordHash;
    const rows = Array.from({ length: 230 }, (_, i) => ({ email: `${TAG}-b${i}@example.com`, passwordHash: hash, role: 'PUBLISHER' as const, cmsIss: cms.issuer, cmsSub: sub(1000 + i), cmsActive: true }));
    await prisma.user.createMany({ data: rows });
    const created = await prisma.user.findMany({ where: { email: { startsWith: `${TAG}-b` } }, select: { id: true } });
    userIds.push(...created.map((c) => c.id));
    const { createHash } = await import('node:crypto');
    await prisma.userSession.createMany({ data: created.map((c, i) => ({ userId: c.id, tokenHash: createHash('sha256').update(`${TAG}-${i}`).digest('hex'), expiresAt: new Date(Date.now() + 3600_000), via: 'sso' as const })) });

    const sleeps: number[] = [];
    const run = await runSsoStatusCheck({ sleep: async (ms) => void sleeps.push(ms) });
    const sizes = cms.callsTo('/status').map((c) => (c.subs as string[]).length);
    expect(STATUS_BATCH).toBe(100);
    expect(sizes).toEqual([100, 100, 30]);
    expect(run).toMatchObject({ asked: 230, calls: 3, failed: null });
    // 2 gaps between 3 calls; at the default gap that is ≤ 20 calls in any 60 s
    expect(sleeps).toEqual([STATUS_MIN_GAP_MS, STATUS_MIN_GAP_MS]);
    expect(STATUS_MIN_GAP_MS * 20).toBeGreaterThanOrEqual(60_000);
  });

  it('a failure partway through keeps the earlier batches\' real answers and stops asking', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({ email: `${TAG}-c${i}@example.com`, passwordHash, role: 'PUBLISHER' as const, cmsIss: cms.issuer, cmsSub: sub(3000 + i), cmsActive: true }));
    await prisma.user.createMany({ data: rows });
    const created = await prisma.user.findMany({ where: { email: { startsWith: `${TAG}-c` } }, orderBy: { id: 'asc' }, select: { id: true, cmsSub: true } });
    userIds.push(...created.map((c) => c.id));
    const { createHash } = await import('node:crypto');
    await prisma.userSession.createMany({ data: created.map((c, i) => ({ userId: c.id, tokenHash: createHash('sha256').update(`${TAG}-c-${i}`).digest('hex'), expiresAt: new Date(Date.now() + 3600_000), via: 'sso' as const })) });
    let n = 0;
    const origFetch = globalThis.fetch;
    // the second /status call fails (a 503 from the CMS)
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(input).endsWith('/status')) {
        n += 1;
        if (n === 2) return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(input, init);
    }) as typeof fetch;
    try {
      cms.statusDefault = false; // everyone in the answered batch is inactive
      const run = await runSsoStatusCheck({ sleep: noSleep });
      expect(run.calls).toBe(2);
      expect(run.deactivated).toBe(100);
      expect(run.failed).toBe('http_503');
      const left = await prisma.userSession.count({ where: { userId: { in: created.map((c) => c.id) } } });
      expect(left).toBe(50);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('no request at all when no linked user has a live session', async () => {
    await linked(30, { withSession: [] });
    await linked(31, { expiredSession: true, withSession: ['sso'] });
    const run = await runSsoStatusCheck({ sleep: noSleep });
    expect(run).toMatchObject({ asked: 0, calls: 0 });
    expect(cms.calls).toEqual([]); // not even discovery
  });

  it('off: no request, skipped', async () => {
    await linked(32, { withSession: ['sso'] });
    setSso('off');
    const run = await runSsoStatusCheck({ sleep: noSleep });
    expect(run.skipped).toBe('off');
    expect(cms.calls).toEqual([]);
  });

  it('single-flight: a second run while one is in progress does nothing', async () => {
    ssoTuning.timeoutMs = 500;
    await linked(33, { withSession: ['sso'] });
    cms.statusMode = 'hang';
    const first = runSsoStatusCheck({ sleep: noSleep });
    await new Promise((r) => setTimeout(r, 100));
    const second = await runSsoStatusCheck({ sleep: noSleep });
    expect(second.skipped).toBe('busy');
    await first;
    expect(cms.callsTo('/status')).toHaveLength(1);
    cms.statusMode = 'ok';
    expect((await runSsoStatusCheck({ sleep: noSleep })).skipped).toBeNull(); // released afterwards
  });

  it('an unlink while the call is in flight is not overwritten (the update is guarded by the link itself)', async () => {
    const u = await linked(34, { withSession: ['sso'] });
    cms.statusActive.set(sub(34), false);
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const res = await origFetch(input, init);
      if (String(input).endsWith('/status')) {
        await prisma.user.update({ where: { id: u.id }, data: { cmsIss: null, cmsSub: null, cmsEmail: null, cmsLinkedAt: null, cmsActive: null } });
      }
      return res;
    }) as typeof fetch;
    try {
      const run = await runSsoStatusCheck({ sleep: noSleep });
      expect(run.deactivated).toBe(0);
      expect(await sessionCount(u.id)).toBe(1);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).cmsActive).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
