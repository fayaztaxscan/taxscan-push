/**
 * Brief 2026-12-03-cms-sso — the sign-in doors against an in-process fake CMS provider (acceptance 1, 2, 3, 4, 5, 7, 8).
 * Real Express app, real database, real HTTP to a fake provider on 127.0.0.1 (discovery, JWKS from a generated RSA key, /token).
 * Nothing here talks to a real provider. The /status job has its own file (ssoStatus.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import request from 'supertest';
import bcrypt from 'bcrypt';
import type { Response } from 'superagent';
import type { User, UserRole } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { SESSION_TTL_HOURS } from '../lib/sessions';
import { safeErrorLog } from '../lib/httpErrors';
import { createInviteToken } from '../lib/invites';
import { resetSsoProviderCache, ssoTuning } from '../services/sso/provider';
import { SSO_MESSAGES } from '../services/sso/messages';
import { FakeCms, makeSigningKey, type AuthorizeOptions } from './ssoFakeCms';

const app = createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } });
const PASSWORD = 'CorrectHorseBattery123!';
const TAG = `sso${Date.now()}x${Math.floor(Math.random() * 1e6)}`;
const testStart = new Date();
let userIds: string[] = [];
let inviteIds: string[] = [];
let testBegan = new Date();
let cms: FakeCms;
let seq = 0;
const originalSso = { ...env.sso };
const originalTuning = { ...ssoTuning };

// Every console line, rendered the way Node renders it.
const lines: string[] = [];
for (const level of ['log', 'warn', 'error', 'info'] as const) {
  jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 10 }))).join(' '));
  });
}

function setSso(mode: 'off' | 'both' | 'sso_only') {
  Object.assign(env.sso, {
    mode,
    requested: mode,
    off: null,
    issuer: cms.issuer,
    clientId: cms.clientId,
    clientSecret: cms.clientSecret,
    redirectUri: cms.redirectUri,
    postLogoutUri: cms.postLogoutUri,
  });
}

async function makeUser(
  o: { role?: UserRole; isActive?: boolean; sub?: string; email?: string; cmsActive?: boolean | null; iss?: string; passwordResetRequired?: boolean } = {},
): Promise<User> {
  seq += 1;
  const u = await prisma.user.create({
    data: {
      email: o.email ?? `${TAG}-${seq}@example.com`,
      passwordHash: await bcrypt.hash(PASSWORD, 4),
      role: o.role ?? 'PUBLISHER',
      isActive: o.isActive ?? true,
      passwordResetRequired: o.passwordResetRequired ?? false,
      ...(o.sub
        ? { cmsIss: o.iss ?? cms.issuer, cmsSub: o.sub, cmsEmail: 'old@taxscan.test', cmsLinkedAt: new Date(), cmsActive: o.cmsActive ?? null }
        : {}),
    },
  });
  userIds.push(u.id);
  return u;
}

const pathOf = (url: string): string => {
  const u = new URL(url);
  return u.pathname + u.search;
};
const cookieLines = (res: Response): string[] => {
  const sc = res.headers['set-cookie'] as unknown as string[] | string | undefined;
  return !sc ? [] : Array.isArray(sc) ? sc : [sc];
};
const cookieLine = (res: Response, name: string): string | undefined => cookieLines(res).find((l) => l.startsWith(`${name}=`));
/** A Set-Cookie line without its value and Expires (what must be identical between a password and an SSO session cookie). */
const cookieShape = (line: string): string =>
  line
    .split(';')
    .slice(1)
    .map((p) => p.trim())
    .filter((p) => !/^Expires=/i.test(p))
    .join('; ');

type Agent = ReturnType<typeof request.agent>;

/** Browser visits /start, the person signs in at the fake CMS, the browser lands on /callback. */
async function signInVia(agent: Agent, purpose: 'login' | 'link' | 'invite', auth: AuthorizeOptions = {}, extraQuery = ''): Promise<Response> {
  const start = await agent.get(`/api/auth/sso/start?purpose=${purpose}${extraQuery}`);
  expect(start.status).toBe(302);
  return agent.get(pathOf(cms.authorize(start.headers.location, auth)));
}

async function lastRefusal() {
  return prisma.auditLog.findFirst({ where: { action: 'SSO_LOGIN_REFUSED', resourceType: 'sso', createdAt: { gte: testBegan } }, orderBy: { createdAt: 'desc' } });
}
const reasonOf = (r: { metadata: unknown } | null): string | undefined => (r?.metadata as { reason?: string } | null)?.reason;

async function expectRefused(res: Response, code: keyof typeof SSO_MESSAGES, where = '/admin/login'): Promise<void> {
  expect(res.status).toBe(302);
  expect(res.headers.location).toBe(`${where}?sso_error=${code}`);
  expect(cookieLine(res, 'tx_push_session')).toBeUndefined();
}

beforeAll(async () => {
  cms = await FakeCms.start();
});
/** Removes this test's rows: a linked (iss, sub) pair is unique, so every test starts from nothing. */
async function cleanupFixtures(): Promise<void> {
  const ids = userIds;
  const invites = inviteIds;
  userIds = [];
  inviteIds = [];
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
    if (ids.length) await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "userId" = ANY(${ids}::text[])`;
    // "createdAt" is a UTC timestamp without a zone; compare it as one (a bare Date parameter is read in the session's zone and missed the rows).
    await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "resourceType" = 'sso' AND "createdAt" >= (${testStart.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
  });
  if (invites.length) await prisma.userInvite.deleteMany({ where: { id: { in: invites } } });
  await prisma.userInvite.deleteMany({ where: { email: { startsWith: TAG } } });
  await prisma.user.deleteMany({ where: { OR: [{ id: { in: ids } }, { email: { startsWith: TAG } }] } });
}

afterEach(cleanupFixtures);

afterAll(async () => {
  await cms.close();
  Object.assign(env.sso, originalSso);
  Object.assign(ssoTuning, originalTuning);
  await cleanupFixtures();
  await prisma.ssoLoginAttempt.deleteMany({});
  await prisma.$disconnect();
});

beforeEach(async () => {
  Object.assign(ssoTuning, originalTuning, { timeoutMs: 3000 });
  resetSsoProviderCache();
  cms.keys = [makeSigningKey('key-1')];
  cms.calls = [];
  cms.tokenMode = 'ok';
  cms.discoveryMode = 'ok';
  setSso('both');
  await prisma.ssoLoginAttempt.deleteMany({});
  lines.length = 0;
  testBegan = new Date();
});

// ─── 1. SSO_MODE=off ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('1: mode off is today, exactly', () => {
  it('every SSO route is a 404, the methods answer is just {sso:"off"} (and the two e-mail switches, off), /me says off, the password door and everything else is unchanged', async () => {
    setSso('off');
    const user = await makeUser({ sub: '4821' });
    expect((await request(app).get('/api/auth/sso/start?purpose=login')).status).toBe(404);
    expect((await request(app).get('/api/auth/sso/callback?code=x&state=y&iss=z')).status).toBe(404);
    const methods = await request(app).get('/api/auth/methods');
    expect(methods.status).toBe(200);
    // plus the two e-mail sign-in switches (brief 2026-12-10-forgot-password-email-code), both off by default
    expect(methods.body).toEqual({ sso: 'off', forgotPassword: false, emailCode: false });

    const agent = request.agent(app);
    const login = await agent.post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    expect(login.status).toBe(200);
    const me = await agent.get('/api/auth/me');
    expect(me.body.sso).toEqual({ mode: 'off', linked: false, email: null });
    expect((await agent.post(`/api/users/${user.id}/cms-unlink`)).status).toBe(403); // PUBLISHER; for an ADMIN it is a 404 below
    expect(cms.calls).toEqual([]); // the CMS was never contacted
  });

  it('an ADMIN gets 404 from the unlink route while off, and the Users list has no CMS data to show', async () => {
    setSso('off');
    const admin = await makeUser({ role: 'ADMIN' });
    const target = await makeUser({ sub: '4900' });
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: admin.email, password: PASSWORD });
    expect((await agent.post(`/api/users/${target.id}/cms-unlink`)).status).toBe(404);
    const list = await agent.get('/api/users?limit=200&includeInactive=true');
    expect(list.body.ssoMode).toBe('off');
  });

  it('a user the CMS check once flagged is NOT blocked from the password door while SSO is off', async () => {
    setSso('off');
    const user = await makeUser({ sub: '4822', cmsActive: false });
    const res = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    expect(res.status).toBe(200);
  });

  it('index.ts prints the boot line and starts the status job', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'index.ts'), 'utf8');
    expect(src).toContain('ssoBootLine(env.sso)');
    expect(src).toContain('startSsoStatusJob()');
  });
});

// ─── 2. the happy path ───────────────────────────────────────────────────────────────────────────────────────────────────

describe('2: signing in with the CMS (mode both)', () => {
  it('/start sends the browser to the CMS /auth with PKCE S256, state + nonce, the CONFIGURED redirect URI, and an HttpOnly Lax attempt cookie', async () => {
    const res = await request(app)
      .get('/api/auth/sso/start?purpose=login')
      .set('Host', 'evil.example')
      .set('X-Forwarded-Host', 'evil.example')
      .set('X-Forwarded-Proto', 'http');
    expect(res.status).toBe(302);
    expect(res.headers['cache-control']).toBe('no-store');
    const u = new URL(res.headers.location);
    expect(u.origin + u.pathname).toBe(`${cms.issuer}/auth`);
    expect(u.searchParams.get('redirect_uri')).toBe(cms.redirectUri); // never built from Host / X-Forwarded-*
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('scope')).toBe('openid email');
    expect(res.headers.location).not.toContain(cms.clientSecret);
    const c = cookieLine(res, 'tx_push_sso') as string;
    expect(c).toMatch(/HttpOnly/i);
    expect(c).toMatch(/SameSite=Lax/i);
    expect(c).toMatch(/Path=\/api\/auth\/sso/);
    expect(c.startsWith('tx_push_sso=s%3A')).toBe(true); // signed
    expect(await prisma.ssoLoginAttempt.count()).toBe(1);
  });

  it('a linked, active user is signed in: a normal 7-day sliding session marked via=sso, the cookie shaped like a password session\'s, SSO_LOGIN audited', async () => {
    const user = await makeUser({ sub: '4821' });
    const agent = request.agent(app);
    const cb = await signInVia(agent, 'login', { sub: '4821', email: 'Person@Taxscan.test' });
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe('/admin/today');

    const ssoCookie = cookieLine(cb, 'tx_push_session') as string;
    expect(ssoCookie).toBeDefined();
    const pw = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    const pwCookie = cookieLine(pw, 'tx_push_session') as string;
    expect(cookieShape(ssoCookie)).toBe(cookieShape(pwCookie));
    expect(ssoCookie).toContain(`Max-Age=${SESSION_TTL_HOURS * 3600}`);

    const sessions = await prisma.userSession.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } });
    expect(sessions.map((s) => s.via)).toEqual(['sso', 'password']);
    const msLeft = sessions[0].expiresAt.getTime() - Date.now();
    expect(Math.abs(msLeft - SESSION_TTL_HOURS * 3600_000)).toBeLessThan(60_000);

    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.lastLoginAt).not.toBeNull();
    expect(after.cmsEmail).toBe('person@taxscan.test'); // refreshed from the CMS, lower-cased
    expect(after.cmsActive).toBe(true);
    const audit = await prisma.auditLog.findMany({ where: { userId: user.id, action: 'SSO_LOGIN' } });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0].metadata)).not.toMatch(/@|token|secret/i);

    // the attempt is spent and its cookie cleared; the CMS saw exactly one code exchange with the right client credentials
    expect(await prisma.ssoLoginAttempt.count()).toBe(0);
    expect(cookieLine(cb, 'tx_push_sso')).toMatch(/Expires=Thu, 01 Jan 1970/);
    const tokenCalls = cms.callsTo('/token');
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].basicOk).toBe(true);

    // the session works, slides, and the cookie is re-issued on use, exactly like a password session
    const me = await agent.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.sso).toEqual({ mode: 'both', linked: true, email: 'person@taxscan.test' });
    await prisma.userSession.update({ where: { id: sessions[0].id }, data: { expiresAt: new Date(Date.now() + 3600_000) } });
    const again = await agent.get('/api/auth/me');
    expect(cookieLine(again, 'tx_push_session')).toBeDefined();
    const slid = await prisma.userSession.findUniqueOrThrow({ where: { id: sessions[0].id } });
    expect(slid.expiresAt.getTime() - Date.now()).toBeGreaterThan(SESSION_TTL_HOURS * 3600_000 - 60_000);
  });

  it('a fresh CMS sign-in (the CMS says active) clears an earlier "no longer active" so the person can use the password door again', async () => {
    const user = await makeUser({ sub: '4830', cmsActive: false });
    const res = await signInVia(request.agent(app), 'login', { sub: '4830' });
    expect(res.headers.location).toBe('/admin/today');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).cmsActive).toBe(true);
  });

  it('GET /api/auth/methods in both mode lists the doors and the refusal sentences', async () => {
    const res = await request(app).get('/api/auth/methods');
    expect(res.body.sso).toBe('both');
    expect(res.body.messages.not_linked).toBe(
      "This CMS account isn't linked to a Push user. Sign in with your password and link it from Account, or ask an administrator for an invite.",
    );
    expect(res.body.messages.unavailable).toBe('Sign in with Taxscan CMS is not available right now. Please try again in a few minutes.');
  });
});

// ─── 3. every check rejects ──────────────────────────────────────────────────────────────────────────────────────────────

describe('3: a callback that fails any check signs nobody in', () => {
  const tokenCases: [string, AuthorizeOptions, keyof typeof SSO_MESSAGES, string][] = [
    ['wrong iss claim', { mint: { claims: { iss: 'https://evil.example/oidc' } } }, 'token_rejected', 'verify:iss'],
    ['wrong aud', { mint: { claims: { aud: 'taxscan-desk' } } }, 'token_rejected', 'verify:aud'],
    ['an extra audience', { mint: { claims: { aud: ['taxscan-push', 'taxscan-desk'] } } }, 'token_rejected', 'verify:aud'],
    ['expired', { mint: { claims: { exp: Math.floor(Date.now() / 1000) - 3600 } } }, 'token_rejected', 'verify:exp'],
    ['iat in the future', { mint: { claims: { iat: Math.floor(Date.now() / 1000) + 3600 } } }, 'token_rejected', 'verify:iat'],
    ['wrong nonce', { mint: { claims: { nonce: 'not-the-one' } } }, 'token_rejected', 'verify:nonce'],
    ['alg none', { mint: { alg: 'none' } }, 'token_rejected', 'verify:alg'],
    ['alg HS256', { mint: { alg: 'HS256' } }, 'token_rejected', 'verify:alg'],
    ['signed by another key', { mint: { signWith: makeSigningKey('key-1') } }, 'token_rejected', 'verify:signature'],
    ['active false', { mint: { claims: { active: false } } }, 'cms_not_active', 'verify:not_active'],
    ['amr without otp', { mint: { claims: { amr: ['pwd'] } } }, 'cms_not_active', 'verify:amr'],
    ['email not verified', { emailVerified: false }, 'email_unverified', 'verify:email_unverified'],
  ];
  it.each(tokenCases)('ID token: %s → refused (%s), audited %s, no session', async (_n, auth, code, auditReason) => {
    const user = await makeUser({ sub: '4821' });
    const res = await signInVia(request.agent(app), 'login', { sub: '4821', ...auth });
    await expectRefused(res, code);
    expect(reasonOf(await lastRefusal())).toBe(auditReason);
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(0);
  });

  it('an unknown kid re-fetches the keys ONCE and then refuses', async () => {
    ssoTuning.jwksRefetchMinMs = 0;
    await makeUser({ sub: '4821' });
    const res = await signInVia(request.agent(app), 'login', { sub: '4821', mint: { kid: 'key-404' } });
    await expectRefused(res, 'token_rejected');
    expect(reasonOf(await lastRefusal())).toBe('verify:kid_unknown');
    expect(cms.callsTo('/jwks')).toHaveLength(2); // the first load + exactly one re-fetch
  });

  it('…but never more than once a minute: a second unknown-kid sign-in inside the window does not re-fetch', async () => {
    await makeUser({ sub: '4821' });
    await signInVia(request.agent(app), 'login', { sub: '4821', mint: { kid: 'key-404' } });
    expect(cms.callsTo('/jwks')).toHaveLength(1);
    await signInVia(request.agent(app), 'login', { sub: '4821', mint: { kid: 'key-405' } });
    expect(cms.callsTo('/jwks')).toHaveLength(1);
  });

  it('a key rotation needs nothing: a token under a new kid is accepted after one re-fetch', async () => {
    ssoTuning.jwksRefetchMinMs = 0;
    await makeUser({ sub: '4821' });
    expect((await signInVia(request.agent(app), 'login', { sub: '4821' })).headers.location).toBe('/admin/today');
    cms.keys = [makeSigningKey('key-2'), ...cms.keys];
    const res = await signInVia(request.agent(app), 'login', { sub: '4821' });
    expect(res.headers.location).toBe('/admin/today');
    expect(cms.callsTo('/jwks')).toHaveLength(2);
  });

  it('a wrong state, a missing state: refused, the CMS is never asked for tokens', async () => {
    await makeUser({ sub: '4821' });
    const a = await signInVia(request.agent(app), 'login', { sub: '4821', state: 'forged' });
    await expectRefused(a, 'bad_response');
    expect(reasonOf(await lastRefusal())).toBe('state_mismatch');
    const b = await signInVia(request.agent(app), 'login', { sub: '4821', state: null });
    await expectRefused(b, 'bad_response');
    expect(cms.callsTo('/token')).toHaveLength(0);
  });

  it('a reused state (the same callback replayed) finds nothing: no second session', async () => {
    const user = await makeUser({ sub: '4821' });
    const agent = request.agent(app);
    const start = await agent.get('/api/auth/sso/start?purpose=login');
    const cbUrl = pathOf(cms.authorize(start.headers.location, { sub: '4821' }));
    expect((await agent.get(cbUrl)).headers.location).toBe('/admin/today');
    const replay = await agent.get(cbUrl);
    await expectRefused(replay, 'expired');
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(1);
    expect(cms.callsTo('/token')).toHaveLength(1);
  });

  it.each([
    ['a different issuer', 'https://evil.example/oidc'],
    ['no iss at all', null],
  ])('callback iss: %s → refused before the code is exchanged', async (_n, iss) => {
    await makeUser({ sub: '4821' });
    const res = await signInVia(request.agent(app), 'login', { sub: '4821', iss });
    await expectRefused(res, 'bad_response');
    expect(reasonOf(await lastRefusal())).toBe('iss_mismatch');
    expect(cms.callsTo('/token')).toHaveLength(0);
  });

  it.each([
    ['access_denied', 'access_denied'],
    ['login_required', 'access_denied'],
    ['server_error', 'unavailable'],
    ['temporarily_unavailable', 'unavailable'],
    ['invalid_request', 'bad_response'],
  ] as [string, keyof typeof SSO_MESSAGES][])('CMS error=%s on the callback → the plain message %s, no session, no stack trace', async (error, code) => {
    const res = await signInVia(request.agent(app), 'login', { error });
    await expectRefused(res, code);
    expect(cms.callsTo('/token')).toHaveLength(0);
    expect(res.text).not.toMatch(/at \w+ \(/);
  });

  it('a callback from a different browser than the one that started it (login CSRF) → refused, no session', async () => {
    await makeUser({ sub: '4821' });
    const start = await request(app).get('/api/auth/sso/start?purpose=login');
    const cbUrl = pathOf(cms.authorize(start.headers.location, { sub: '4821' }));
    const other = await request.agent(app).get(cbUrl); // no attempt cookie
    await expectRefused(other, 'expired');
    expect(cms.callsTo('/token')).toHaveLength(0);
  });

  it('an expired attempt (older than 10 minutes) is refused and the code is never spent', async () => {
    await makeUser({ sub: '4821' });
    const agent = request.agent(app);
    const start = await agent.get('/api/auth/sso/start?purpose=login');
    await prisma.ssoLoginAttempt.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await agent.get(pathOf(cms.authorize(start.headers.location, { sub: '4821' })));
    await expectRefused(res, 'expired');
    expect(cms.callsTo('/token')).toHaveLength(0);
    expect(await prisma.ssoLoginAttempt.count()).toBe(0);
  });

  it('a new /start from the same browser leaves one live attempt (the old one cannot be completed)', async () => {
    await makeUser({ sub: '4821' });
    const agent = request.agent(app);
    const first = await agent.get('/api/auth/sso/start?purpose=login');
    await agent.get('/api/auth/sso/start?purpose=login');
    expect(await prisma.ssoLoginAttempt.count()).toBe(1);
    const res = await agent.get(pathOf(cms.authorize(first.headers.location, { sub: '4821' })));
    await expectRefused(res, 'bad_response'); // the first attempt's state no longer matches
  });

  it('expired rows are swept when a new attempt starts', async () => {
    await prisma.ssoLoginAttempt.create({
      data: { browserHash: `old-${TAG}`, state: `old-state-${TAG}`, nonce: 'n', codeVerifier: 'v', purpose: 'login', expiresAt: new Date(Date.now() - 60_000) },
    });
    await request(app).get('/api/auth/sso/start?purpose=login');
    expect(await prisma.ssoLoginAttempt.count({ where: { browserHash: `old-${TAG}` } })).toBe(0);
  });
});

// ─── "the CMS is unavailable" ────────────────────────────────────────────────────────────────────────────────────────────

describe('the CMS is unavailable (contract §9): one plain sentence, the password door stays', () => {
  it.each(['404', 'html', 'wrong_issuer'] as const)('discovery %s → /start sends the person back to the login page with "unavailable", nothing stored', async (mode) => {
    cms.discoveryMode = mode;
    const res = await request(app).get('/api/auth/sso/start?purpose=login');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/login?sso_error=unavailable');
    expect(cookieLine(res, 'tx_push_sso')).toBeUndefined();
    expect(await prisma.ssoLoginAttempt.count()).toBe(0);
    expect(cms.callsTo('/.well-known/openid-configuration')).toHaveLength(1); // no retry loop
    const user = await makeUser();
    expect((await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD })).status).toBe(200);
  });

  it.each(['503', 'html', '401'] as const)('the token endpoint answers %s → unavailable, no session, the secret is not logged', async (mode) => {
    await makeUser({ sub: '4821' });
    const agent = request.agent(app);
    const start = await agent.get('/api/auth/sso/start?purpose=login');
    cms.tokenMode = mode;
    const res = await agent.get(pathOf(cms.authorize(start.headers.location, { sub: '4821' })));
    await expectRefused(res, 'unavailable');
    expect(lines.join('\n')).not.toContain(cms.clientSecret);
  });

  it('a code the CMS no longer accepts (invalid_grant) → "took too long or already used"', async () => {
    await makeUser({ sub: '4821' });
    const agent = request.agent(app);
    const start = await agent.get('/api/auth/sso/start?purpose=login');
    const cbUrl = pathOf(cms.authorize(start.headers.location, { sub: '4821' }));
    // spend the code at the CMS first (a prior exchange), so Push's exchange is refused with invalid_grant
    const code = new URL(cbUrl, 'http://x').searchParams.get('code') as string;
    await fetch(`${cms.issuer}/token`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`${cms.clientId}:${cms.clientSecret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: cms.redirectUri, code_verifier: 'x' }).toString(),
    });
    const res = await agent.get(cbUrl);
    await expectRefused(res, 'expired');
  });
});

// ─── 4. linking ──────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('4: linking is explicit, on (iss, sub), never on e-mail alone', () => {
  it('Account → "Link my CMS account" links the signed-in user, audits it, and leaves the session alone', async () => {
    const user = await makeUser();
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    const before = await prisma.userSession.findMany({ where: { userId: user.id } });
    const res = await signInVia(agent, 'link', { sub: '5001', email: 'linked@taxscan.test' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/account?sso=linked');
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row).toMatchObject({ cmsIss: cms.issuer, cmsSub: '5001', cmsEmail: 'linked@taxscan.test', cmsActive: true });
    expect(row.cmsLinkedAt).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { userId: user.id, action: 'SSO_LINKED' } })).toBe(1);
    const after = await prisma.userSession.findMany({ where: { userId: user.id } });
    expect(after.map((s) => s.id)).toEqual(before.map((s) => s.id)); // no new session, none replaced
    expect((await agent.get('/api/auth/me')).body.sso).toEqual({ mode: 'both', linked: true, email: 'linked@taxscan.test' });
  });

  it('linking again with the SAME CMS account is a harmless no-op (no second audit row)', async () => {
    const user = await makeUser();
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    await signInVia(agent, 'link', { sub: '5002' });
    const res = await signInVia(agent, 'link', { sub: '5002' });
    expect(res.headers.location).toBe('/admin/account?sso=linked');
    expect(await prisma.auditLog.count({ where: { userId: user.id, action: 'SSO_LINKED' } })).toBe(1);
  });

  it('a CMS account already linked to ANOTHER Push user is refused; neither user changes', async () => {
    const owner = await makeUser({ sub: '5003' });
    const user = await makeUser();
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    const res = await signInVia(agent, 'link', { sub: '5003' });
    await expectRefused(res, 'link_taken', '/admin/account');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).cmsSub).toBeNull();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).cmsSub).toBe('5003');
  });

  it('a user already linked to a DIFFERENT CMS account is refused (an administrator unlinks first)', async () => {
    const user = await makeUser({ sub: '5004' });
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    const res = await signInVia(agent, 'link', { sub: '5005' });
    await expectRefused(res, 'already_linked', '/admin/account');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).cmsSub).toBe('5004');
  });

  it('/start?purpose=link without a signed-in session is refused, nothing stored', async () => {
    const res = await request(app).get('/api/auth/sso/start?purpose=link');
    expect(res.headers.location).toBe('/admin/login?sso_error=link_session');
    expect(await prisma.ssoLoginAttempt.count()).toBe(0);
  });

  it('a link must finish in the session that started it: another user\'s session at the callback links nothing and spends no code', async () => {
    const a = await makeUser();
    const b = await makeUser();
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: a.email, password: PASSWORD });
    const start = await agent.get('/api/auth/sso/start?purpose=link');
    await agent.post('/api/auth/login').send({ email: b.email, password: PASSWORD }); // the browser switches user mid-flow
    const res = await agent.get(pathOf(cms.authorize(start.headers.location, { sub: '5006' })));
    await expectRefused(res, 'link_session', '/admin/account');
    expect(cms.callsTo('/token')).toHaveLength(0);
    for (const u of [a, b]) expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).cmsSub).toBeNull();
  });

  it('an unlinked CMS sign-in is refused with the brief\'s sentence — never auto-created, and a matching e-mail alone never links', async () => {
    const byEmail = await makeUser({ email: `${TAG}-match@example.com` });
    const res = await signInVia(request.agent(app), 'login', { sub: '5100', email: `${TAG}-match@example.com` });
    await expectRefused(res, 'not_linked');
    expect(SSO_MESSAGES.not_linked).toBe(
      "This CMS account isn't linked to a Push user. Sign in with your password and link it from Account, or ask an administrator for an invite.",
    );
    expect((await prisma.user.findUniqueOrThrow({ where: { id: byEmail.id } })).cmsSub).toBeNull();
    expect(await prisma.user.count({ where: { cmsSub: '5100' } })).toBe(0);
    expect(await prisma.userSession.count({ where: { userId: byEmail.id } })).toBe(0);
  });

  it('a linked user who is switched off in Push is refused', async () => {
    const user = await makeUser({ sub: '5101', isActive: false });
    const res = await signInVia(request.agent(app), 'login', { sub: '5101' });
    await expectRefused(res, 'user_inactive');
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(0);
  });

  describe('an invite accepted with Taxscan CMS', () => {
    async function invite(email: string, over: { expired?: boolean; accepted?: boolean } = {}) {
      const { token, tokenHash, expiresAt } = createInviteToken();
      const row = await prisma.userInvite.create({
        data: { email, role: 'PUBLISHER', tokenHash, expiresAt: over.expired ? new Date(Date.now() - 1000) : expiresAt, acceptedAt: over.accepted ? new Date() : null },
      });
      inviteIds.push(row.id);
      return { token, row };
    }

    it('creates the user, links the CMS account, signs them in (via=sso), accepts the invite, and audits all three', async () => {
      const email = `${TAG}-invitee@example.com`;
      const { token, row } = await invite(email);
      const agent = request.agent(app);
      const res = await signInVia(agent, 'invite', { sub: '6001', email, emailVerified: true }, `&token=${encodeURIComponent(token)}`);
      expect(res.headers.location).toBe('/admin/today');
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      userIds.push(user.id);
      expect(user).toMatchObject({ role: 'PUBLISHER', isActive: true, passwordResetRequired: false, cmsIss: cms.issuer, cmsSub: '6001', cmsActive: true });
      expect((await prisma.userInvite.findUniqueOrThrow({ where: { id: row.id } }))).toMatchObject({ acceptedUserId: user.id });
      expect((await prisma.userInvite.findUniqueOrThrow({ where: { id: row.id } })).acceptedAt).not.toBeNull();
      expect((await prisma.userSession.findMany({ where: { userId: user.id } })).map((s) => s.via)).toEqual(['sso']);
      const actions = (await prisma.auditLog.findMany({ where: { userId: user.id } })).map((a) => a.action).sort();
      expect(actions).toEqual(['SSO_LINKED', 'SSO_LOGIN', 'USER_INVITE_ACCEPTED']);
      // nobody knows the password it was created with
      expect((await request(app).post('/api/auth/login').send({ email, password: PASSWORD })).status).toBe(401);
      expect((await agent.get('/api/auth/me')).status).toBe(200);
      // the invite is single use
      const again = await request(app).get(`/api/auth/sso/start?purpose=invite&token=${encodeURIComponent(token)}`);
      expect(again.headers.location).toBe('/admin/login?sso_error=invite_invalid');
    });

    it('the CMS address must equal the invited one (lower-cased): a different one is refused and the invite stays open', async () => {
      const email = `${TAG}-invitee2@example.com`;
      const { token, row } = await invite(email);
      const res = await signInVia(request.agent(app), 'invite', { sub: '6002', email: `${TAG}-someone-else@example.com` }, `&token=${encodeURIComponent(token)}`);
      await expectRefused(res, 'invite_email');
      expect(await prisma.user.count({ where: { email } })).toBe(0);
      expect((await prisma.userInvite.findUniqueOrThrow({ where: { id: row.id } })).acceptedAt).toBeNull();
    });

    it('a CMS e-mail that is not verified (email_verified false) is refused, nothing is created', async () => {
      const email = `${TAG}-invitee3@example.com`;
      const { token, row } = await invite(email);
      const res = await signInVia(request.agent(app), 'invite', { sub: '6003', email, emailVerified: false }, `&token=${encodeURIComponent(token)}`);
      await expectRefused(res, 'email_unverified');
      expect(await prisma.user.count({ where: { email } })).toBe(0);
      expect((await prisma.userInvite.findUniqueOrThrow({ where: { id: row.id } })).acceptedAt).toBeNull();
    });

    it.each([
      ['an unknown token', async () => 'no-such-token'],
      ['an expired invite', async () => (await invite(`${TAG}-exp@example.com`, { expired: true })).token],
      ['an already accepted invite', async () => (await invite(`${TAG}-acc@example.com`, { accepted: true })).token],
    ])('/start with %s → refused, nothing stored', async (_n, getToken) => {
      const res = await request(app).get(`/api/auth/sso/start?purpose=invite&token=${encodeURIComponent(await getToken())}`);
      expect(res.headers.location).toBe('/admin/login?sso_error=invite_invalid');
      expect(await prisma.ssoLoginAttempt.count()).toBe(0);
    });

    it('a CMS account that is already linked to someone else cannot take a second Push user', async () => {
      await makeUser({ sub: '6004' });
      const email = `${TAG}-invitee4@example.com`;
      const { token } = await invite(email);
      const res = await signInVia(request.agent(app), 'invite', { sub: '6004', email }, `&token=${encodeURIComponent(token)}`);
      await expectRefused(res, 'link_taken');
      expect(await prisma.user.count({ where: { email } })).toBe(0);
    });

    it('password acceptance still works in both mode (unchanged), and is closed in sso_only', async () => {
      const email = `${TAG}-pw@example.com`;
      const { token } = await invite(email);
      setSso('sso_only');
      const closed = await request(app).post('/api/auth/accept-invite').send({ token, password: 'AnotherLongPassw0rd!' });
      expect(closed.status).toBe(403);
      expect(closed.body.error).toBe('sso_required');
      setSso('both');
      const open = await request(app).post('/api/auth/accept-invite').send({ token, password: 'AnotherLongPassw0rd!' });
      expect(open.status).toBe(201);
      userIds.push(open.body.user.id);
    });
  });

  describe('an ADMIN unlinks', () => {
    it('clears the link, audits it, and only an ADMIN may; a person who is not linked is a 409', async () => {
      const admin = await makeUser({ role: 'ADMIN' });
      const sub = `9${String(Math.floor(Math.random() * 1e17)).padStart(17, '0')}`; // 18 digits: a short number can turn up by chance in an id or e-mail
      const target = await makeUser({ sub, cmsActive: false });
      const publisher = await makeUser();
      const adminAgent = request.agent(app);
      await adminAgent.post('/api/auth/login').send({ email: admin.email, password: PASSWORD });
      const pubAgent = request.agent(app);
      await pubAgent.post('/api/auth/login').send({ email: publisher.email, password: PASSWORD });

      expect((await pubAgent.post(`/api/users/${target.id}/cms-unlink`)).status).toBe(403);
      const list = await adminAgent.get('/api/users?limit=200&includeInactive=true');
      expect(list.body.ssoMode).toBe('both');
      const item = list.body.items.find((i: { id: string }) => i.id === target.id);
      expect(item.cms).toMatchObject({ linked: true, active: false });
      expect(JSON.stringify(list.body)).not.toContain(sub); // never the CMS sub

      const res = await adminAgent.post(`/api/users/${target.id}/cms-unlink`);
      expect(res.status).toBe(200);
      expect(res.body.user.cms).toMatchObject({ linked: false, email: null, active: null });
      expect(await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ cmsIss: null, cmsSub: null, cmsEmail: null, cmsLinkedAt: null, cmsActive: null, cmsCheckedAt: null });
      const audit = await prisma.auditLog.findFirst({ where: { action: 'SSO_UNLINKED', resourceId: target.id } });
      expect(audit?.userId).toBe(admin.id);
      expect(JSON.stringify(audit?.metadata)).not.toMatch(/@/);
      expect((await adminAgent.post(`/api/users/${target.id}/cms-unlink`)).status).toBe(409);
      expect((await adminAgent.post('/api/users/does-not-exist/cms-unlink')).status).toBe(404);

      // the password door is back for the person who was flagged "not active", and the CMS sign-in no longer finds a link
      expect((await request(app).post('/api/auth/login').send({ email: target.email, password: PASSWORD })).status).toBe(200);
      await expectRefused(await signInVia(request.agent(app), 'login', { sub }), 'not_linked');
    });
  });
});

// ─── 5. the switch ───────────────────────────────────────────────────────────────────────────────────────────────────────

describe('5: sso_only closes the password form; the bearer token and the break-glass are untouched', () => {
  it('password refused with the message, SSO works, the bearer works, back to both restores the password', async () => {
    const user = await makeUser({ sub: '8001' });
    setSso('sso_only');
    const refused = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: 'sso_required', message: 'Use Sign in with Taxscan CMS.' });
    expect(cookieLine(refused, 'tx_push_session')).toBeUndefined();
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(0);
    // refused even for a wrong password: the form is simply closed
    expect((await request(app).post('/api/auth/login').send({ email: user.email, password: 'wrong-password' })).status).toBe(403);

    expect((await request(app).get('/api/auth/methods')).body.sso).toBe('sso_only');
    const res = await signInVia(request.agent(app), 'login', { sub: '8001' });
    expect(res.headers.location).toBe('/admin/today');

    const bearer = await request(app).get('/api/campaigns').set('Authorization', `Bearer ${env.adminToken}`);
    expect(bearer.status).toBe(200);

    setSso('both');
    expect((await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD })).status).toBe(200);
  });
});

// ─── 7. logout ───────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('7: logout', () => {
  it('an SSO session ends in Push and then points at the CMS session/end with the exact registered post-logout URI', async () => {
    const user = await makeUser({ sub: '9001' });
    const agent = request.agent(app);
    await signInVia(agent, 'login', { sub: '9001' });
    const res = await agent.post('/api/auth/logout');
    expect(res.status).toBe(200);
    const u = new URL(res.body.redirectTo);
    expect(u.origin + u.pathname).toBe(`${cms.issuer}/session/end`);
    expect(u.searchParams.get('client_id')).toBe(cms.clientId);
    expect(u.searchParams.get('post_logout_redirect_uri')).toBe(cms.postLogoutUri);
    expect((u.searchParams.get('state') ?? '').length).toBeGreaterThanOrEqual(16);
    expect(u.searchParams.has('id_token_hint')).toBe(false); // the no-hint form (contract §8)
    expect(res.body.redirectTo).not.toContain(cms.clientSecret);
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(0);
    expect((await agent.get('/api/auth/me')).status).toBe(401);
    expect(await prisma.auditLog.count({ where: { userId: user.id, action: 'LOGOUT' } })).toBe(1);
  });

  it('a password session logs out exactly as before: 204, no redirect', async () => {
    const user = await makeUser({ sub: '9002' });
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    const res = await agent.post('/api/auth/logout');
    expect(res.status).toBe(204);
    expect(res.body).toEqual({});
    expect(cms.calls).toEqual([]);
  });

  it('an SSO session still logs out of Push when the CMS cannot be reached: 204, session gone', async () => {
    const user = await makeUser({ sub: '9003' });
    const agent = request.agent(app);
    await signInVia(agent, 'login', { sub: '9003' });
    resetSsoProviderCache();
    cms.discoveryMode = '404';
    const res = await agent.post('/api/auth/logout');
    expect(res.status).toBe(204);
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(0);
  });

  it('with SSO off, even a session opened by the CMS logs out with a plain 204', async () => {
    const user = await makeUser({ sub: '9004' });
    const agent = request.agent(app);
    await signInVia(agent, 'login', { sub: '9004' });
    setSso('off');
    expect((await agent.post('/api/auth/logout')).status).toBe(204);
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(0);
  });
});

// ─── 8. nothing sensitive in any log or audit row ────────────────────────────────────────────────────────────────────────

describe('8: no token, code, secret or address in any log line or audit row', () => {
  it('after a success, refusals, an unavailable CMS and a failed status read', async () => {
    const email = `${TAG}-logs@example.com`;
    await makeUser({ sub: '9100', email });
    const codes: string[] = [];
    const run = async (auth: AuthorizeOptions) => {
      const agent = request.agent(app);
      const start = await agent.get('/api/auth/sso/start?purpose=login');
      const cb = cms.authorize(start.headers.location, auth);
      codes.push(new URL(cb).searchParams.get('code') ?? '');
      return agent.get(pathOf(cb));
    };
    await run({ sub: '9100', email: 'logs.person@taxscan.test' });
    await run({ sub: '9999', email: 'stranger@taxscan.test' }); // not linked
    await run({ sub: '9100', mint: { claims: { aud: 'other' } } });
    cms.tokenMode = '503';
    await run({ sub: '9100' });
    cms.tokenMode = '401';
    await run({ sub: '9100' });
    cms.tokenMode = 'ok';
    cms.discoveryMode = '404';
    resetSsoProviderCache();
    await request(app).get('/api/auth/sso/start?purpose=login');

    const everything = lines.join('\n');
    for (const secret of [cms.clientSecret, 'FAKE-access-token', 'logs.person@taxscan.test', 'stranger@taxscan.test', email, ...codes.filter(Boolean)]) {
      expect(everything).not.toContain(secret);
    }
    const audits = await prisma.auditLog.findMany({ where: { action: { in: ['SSO_LOGIN', 'SSO_LOGIN_REFUSED', 'SSO_LINKED'] }, createdAt: { gte: testStart }, resourceType: { in: ['sso', 'user'] } } });
    const dump = JSON.stringify(audits.map((a) => a.metadata));
    for (const secret of [cms.clientSecret, 'FAKE-access-token', 'taxscan.test', email, ...codes.filter(Boolean)]) {
      expect(dump).not.toContain(secret);
    }
  });

  it('safeErrorLog masks the client secret even inside an error message (it is in logSecrets)', () => {
    const out = safeErrorLog(new Error(`token endpoint said no for ${cms.clientSecret}`), { stack: true });
    expect(JSON.stringify(out)).not.toContain(cms.clientSecret);
    expect(JSON.stringify(out)).toContain('[secret]');
  });

  it('the SSO sources never hand a secret, a token, a code or an address to console.*', () => {
    const files = [
      'src/routes/sso.ts',
      ...fs.readdirSync(path.resolve(__dirname, '..', 'services', 'sso')).map((f) => `src/services/sso/${f}`),
    ];
    for (const f of files) {
      const src = fs.readFileSync(path.resolve(__dirname, '..', '..', f), 'utf8');
      for (const [i, line] of src.split('\n').entries()) {
        if (!/console\.(log|warn|error|info)/.test(line)) continue;
        const call = src.split('\n').slice(i, i + 3).join(' ');
        expect(call).not.toMatch(/clientSecret|idToken|id_token|access_token|\bcode\b[^`"']*[,)]|\.email|claims|\bsub\b/);
        // an error is only ever passed through safeErrorLog
        expect(call).not.toMatch(/,\s*(err|e|error)\s*\)/);
      }
    }
  });
});
