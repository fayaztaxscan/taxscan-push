/**
 * Brief 2026-12-10-forgot-password-email-code — "Forgot password?" (a reset link) and "Email me a code" (a 6-digit sign-in code).
 * Real Express app, real database, a stub e-mail sender; nothing here talks to a real provider.
 *
 *   1 forgot: same answer for everyone, only an active user is mailed, hashed token, a new request retires the old one
 *   2 reset: password rule, sessions ended, new cookie, spent / expired / unknown links, the check says nothing else
 *   3 code: sent + hashed, sign-in with method=email_code, 5 wrong tries, expired / used, a new code retires the old one, inactive
 *   4 limits: 5 sends an hour per address, per client, verify attempts; 429s say nothing about the address
 *   5 modes: sso_only → 403 sso_required on every door; flags off → 404 and the links hidden in /methods
 *   6 no code, token, link or address in any log line or audit row
 *   + the sweeper, the boot lines, the e-mail builders
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import bcrypt from 'bcrypt';
import type { User, UserRole } from '@prisma/client';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { createSession } from '../lib/sessions';
import { buildLoginCodeEmail, buildPasswordResetEmail, type EmailMessage, type EmailSender } from '../lib/email';
import {
  AUTH_TOKEN_KEEP_DAYS,
  WindowCounter,
  authBootLines,
  buildResetUrl,
  hashLoginCode,
  normaliseLoginCode,
  sweepAuthTokens,
} from '../lib/emailAuth';
import type { EmailAuthRouterOptions } from '../routes/emailAuth';

const PASSWORD = 'Old-Password-123';
const NEW_PASSWORD = 'Brand-New-Password-456';
const APP_BASE = 'https://reach.example.test';

const userIds: string[] = [];
const sent: EmailMessage[] = [];
const background: Promise<unknown>[] = [];
let senderResult: Awaited<ReturnType<EmailSender>> = { ok: true };
const sender: EmailSender = async (msg) => {
  sent.push(msg);
  return senderResult;
};

const originalAuth = { ...env.auth };
const originalSso = { ...env.sso };
const originalBase = env.appBaseUrl;
const originalNodeEnv = env.nodeEnv;

function makeApp(over: EmailAuthRouterOptions = {}) {
  return createApp({
    emailSender: sender,
    rateLimit: { publicPerMin: 10000, loginPerMin: 10000 },
    emailAuth: { minResponseMs: 0, onBackground: (p) => background.push(p), ...over },
  });
}

/** Waits for the e-mail send + audit write that finish after the response. */
async function settle(): Promise<void> {
  await Promise.all(background.splice(0));
}

async function makeUser(
  suffix: string,
  opts: { role?: UserRole; isActive?: boolean; passwordResetRequired?: boolean; cmsActive?: boolean | null } = {},
): Promise<User> {
  const email = `esi-${suffix}-${Date.now()}-${Math.floor(Math.random() * 1e9)}@example.com`.toLowerCase();
  const u = await prisma.user.create({
    data: {
      email,
      passwordHash: await bcrypt.hash(PASSWORD, 4),
      role: opts.role ?? 'PUBLISHER',
      isActive: opts.isActive ?? true,
      passwordResetRequired: opts.passwordResetRequired ?? false,
      cmsActive: opts.cmsActive ?? null,
    },
  });
  userIds.push(u.id);
  return u;
}

function cookieOf(setCookie: string | string[] | undefined): string {
  const arr = !setCookie ? [] : Array.isArray(setCookie) ? setCookie : [setCookie];
  return arr
    .filter((l) => l.startsWith('tx_push_session='))
    .map((l) => l.split(';')[0])
    .join('; ');
}

const tokenFrom = (m: EmailMessage): string => /token=([A-Za-z0-9_-]+)/.exec(m.text)![1];
const codeFrom = (m: EmailMessage): string => /code: (\d{6})$/.exec(m.subject)![1];
const lastMail = (): EmailMessage => sent[sent.length - 1];

async function auditRows(userId: string, action: string) {
  return prisma.auditLog.findMany({ where: { userId, action: action as never }, orderBy: { createdAt: 'asc' } });
}

beforeEach(() => {
  sent.length = 0;
  background.length = 0;
  senderResult = { ok: true };
  Object.assign(env.auth, { forgotPasswordEnabled: true, emailCodeEnabled: true });
  Object.assign(env.sso, originalSso);
  env.appBaseUrl = APP_BASE;
  env.nodeEnv = originalNodeEnv;
});

afterAll(async () => {
  Object.assign(env.auth, originalAuth);
  Object.assign(env.sso, originalSso);
  env.appBaseUrl = originalBase;
  env.nodeEnv = originalNodeEnv;
  if (userIds.length) {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
      await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "userId" = ANY(${userIds}::text[])`;
    });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }); // sessions, tokens and codes go with them (cascade)
  }
  await prisma.$disconnect();
});

// ───────────────────────────────────────────────────────────────────────────────────────────────

describe('1: forgot password', () => {
  it('answers the same 200 for an unknown address, a closed account and an active one; only the active one is mailed', async () => {
    const app = makeApp();
    const active = await makeUser('forgot-active');
    const inactive = await makeUser('forgot-inactive', { isActive: false });

    const bodies: unknown[] = [];
    for (const email of ['nobody-here@example.com', inactive.email, active.email]) {
      const res = await request(app).post('/api/auth/forgot-password').send({ email });
      expect(res.status).toBe(200);
      bodies.push(res.body);
    }
    await settle();
    expect(bodies).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(active.email);
    expect(sent[0].subject).toBe('Reset your Taxscan Reach password');
    expect(sent[0].text).toContain(`${APP_BASE}/admin/reset-password?token=`);
    expect(sent[0].html).toContain('30 minutes');
    expect(sent[0].text).toContain("If you didn't ask for this, ignore this email");
    expect(await prisma.passwordResetToken.count({ where: { userId: inactive.id } })).toBe(0);
  });

  it('stores only the SHA-256 of the token, valid 30 minutes', async () => {
    const t0 = new Date('2026-12-10T10:00:00Z');
    const app = makeApp({ now: () => t0 });
    const user = await makeUser('forgot-hash');
    await request(app).post('/api/auth/forgot-password').send({ email: user.email });
    await settle();
    const token = tokenFrom(lastMail());
    expect(token.length).toBeGreaterThanOrEqual(43); // 32 random bytes, base64url
    const rows = await prisma.passwordResetToken.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(rows[0].expiresAt.getTime() - t0.getTime()).toBe(30 * 60_000);
    expect(rows[0].usedAt).toBeNull();
  });

  it('a second request retires the first link', async () => {
    const app = makeApp();
    const user = await makeUser('forgot-second');
    await request(app).post('/api/auth/forgot-password').send({ email: user.email });
    await request(app).post('/api/auth/forgot-password').send({ email: user.email });
    await settle();
    expect(sent).toHaveLength(2);
    const [first, second] = [tokenFrom(sent[0]), tokenFrom(sent[1])];
    expect((await request(app).get('/api/auth/reset-password/check').query({ token: first })).body).toEqual({ status: 'invalid' });
    expect((await request(app).get('/api/auth/reset-password/check').query({ token: second })).body).toEqual({ status: 'valid' });
    expect(await prisma.passwordResetToken.count({ where: { userId: user.id, usedAt: null } })).toBe(1);
    expect((await auditRows(user.id, 'PASSWORD_RESET_REQUESTED')).map((r) => r.metadata)).toEqual([{ sent: true }, { sent: true }]);
  });

  it('every request door takes at least the response floor, known address or not', async () => {
    const app = makeApp({ minResponseMs: 200 });
    const user = await makeUser('forgot-timing');
    const timed = async (email: string) => {
      const t = Date.now();
      const res = await request(app).post('/api/auth/forgot-password').send({ email });
      expect(res.status).toBe(200);
      return Date.now() - t;
    };
    const [stranger, real] = [await timed('stranger-timing@example.com'), await timed(user.email)];
    expect(stranger).toBeGreaterThanOrEqual(190);
    expect(real).toBeGreaterThanOrEqual(190);
    const code = await (async () => {
      const t = Date.now();
      await request(app).post('/api/auth/email-code').send({ email: 'stranger-timing@example.com' });
      return Date.now() - t;
    })();
    expect(code).toBeGreaterThanOrEqual(190);
    await settle();
  });

  it('a provider failure still answers the generic 200, logs without the address, and the audit row says sent=false', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      senderResult = { ok: false, error: 'ElasticEmail responded 402: plan expired for someone@example.com' };
      const app = makeApp();
      const user = await makeUser('forgot-fail');
      const res = await request(app).post('/api/auth/forgot-password').send({ email: user.email });
      await settle();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      const lines = warn.mock.calls.map((c) => c.join(' ')).filter((l) => l.startsWith('[auth]'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('402');
      expect(lines[0]).not.toContain('someone@example.com');
      expect((await auditRows(user.id, 'PASSWORD_RESET_REQUESTED'))[0].metadata).toEqual({ sent: false });
    } finally {
      warn.mockRestore();
    }
  });

  it('answers 503 email_unavailable when no e-mail sender is configured (both doors), and in production with no APP_BASE_URL for the link', async () => {
    const down = makeApp({ isEmailConfigured: () => false });
    const user = await makeUser('forgot-unavailable');
    for (const url of ['/api/auth/forgot-password', '/api/auth/email-code']) {
      const res = await request(down).post(url).send({ email: user.email });
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('email_unavailable');
      expect(res.body.message).toMatch(/can't send email/i);
    }
    // The link must never be built from the request's Host header in production.
    env.nodeEnv = 'production';
    env.appBaseUrl = '';
    const noBase = makeApp();
    const res = await request(noBase).post('/api/auth/forgot-password').set('Host', 'evil.example').send({ email: user.email });
    expect(res.status).toBe(503);
    expect(sent).toHaveLength(0);
    // The code e-mail carries no link, so it does not need the base.
    expect((await request(noBase).post('/api/auth/email-code').send({ email: user.email })).status).toBe(200);
    await settle();
  });

  it('with SSO on, a person the CMS deactivated gets nothing (and the same 200)', async () => {
    Object.assign(env.sso, { mode: 'both', requested: 'both' });
    const app = makeApp();
    const gone = await makeUser('forgot-cms', { cmsActive: false });
    const res = await request(app).post('/api/auth/forgot-password').send({ email: gone.email });
    await settle();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(sent).toHaveLength(0);
  });
});

// ───────────────────────────────────────────────────────────────────────────────────────────────

describe('2: reset password', () => {
  async function requestLink(app: ReturnType<typeof makeApp>, user: User): Promise<string> {
    await request(app).post('/api/auth/forgot-password').send({ email: user.email });
    await settle();
    return tokenFrom(lastMail());
  }

  it('a good link sets the password under the policy, clears passwordResetRequired, ends every session and opens a fresh one', async () => {
    const app = makeApp();
    const user = await makeUser('reset-ok', { passwordResetRequired: true });
    // two sessions the person (or a thief) already has
    const oldA = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    const oldB = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(2);
    const token = await requestLink(app, user);

    const check = await request(app).get('/api/auth/reset-password/check').query({ token });
    expect(check.status).toBe(200);
    expect(check.body).toEqual({ status: 'valid' }); // nothing about whose link it is

    // The policy is the shared one; a refused password leaves the link usable.
    const weak = await request(app).post('/api/auth/reset-password').send({ token, password: 'short' });
    expect(weak.status).toBe(400);
    expect(weak.body.error).toBe('invalid_password');
    expect(weak.body.message).toMatch(/at least 12 characters/);
    expect((await request(app).get('/api/auth/reset-password/check').query({ token })).body).toEqual({ status: 'valid' });

    const res = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ id: user.id, email: user.email, role: 'PUBLISHER', passwordResetRequired: false });
    const fresh = cookieOf(res.headers['set-cookie']);
    expect(fresh).toMatch(/^tx_push_session=/);

    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.passwordResetRequired).toBe(false);
    expect(await bcrypt.compare(NEW_PASSWORD, after.passwordHash)).toBe(true);
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(1); // the old two are gone, only the new one
    expect((await request(app).get('/api/auth/me').set('Cookie', cookieOf(oldA.headers['set-cookie']))).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookieOf(oldB.headers['set-cookie']))).status).toBe(401);
    const me = await request(app).get('/api/auth/me').set('Cookie', fresh);
    expect(me.status).toBe(200);
    expect(me.body.passwordResetRequired).toBe(false);
    // the new password works at the normal door, the old one does not
    expect((await request(app).post('/api/auth/login').send({ email: user.email, password: NEW_PASSWORD })).status).toBe(200);
    expect((await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD })).status).toBe(401);

    expect(await auditRows(user.id, 'PASSWORD_RESET_COMPLETED')).toHaveLength(1);
    const logins = await auditRows(user.id, 'LOGIN_SUCCESS');
    expect(logins.some((r) => (r.metadata as { method?: string } | null)?.method === 'reset_link')).toBe(true);
  });

  it('a link works once: reuse is refused with a plain message and the check says used', async () => {
    const app = makeApp();
    const user = await makeUser('reset-once');
    const token = await requestLink(app, user);
    expect((await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD })).status).toBe(200);
    const again = await request(app).post('/api/auth/reset-password').send({ token, password: 'Another-Password-789' });
    expect(again.status).toBe(404);
    expect(again.body).toEqual({ error: 'invalid_token', message: "This link isn't valid any more. Ask for a new one." });
    expect((await request(app).get('/api/auth/reset-password/check').query({ token })).body).toEqual({ status: 'used' });
    const row = await prisma.passwordResetToken.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.usedAt).not.toBeNull();
  });

  it('two requests with the same link at once: exactly one gets in', async () => {
    const app = makeApp();
    const user = await makeUser('reset-race');
    const token = await requestLink(app, user);
    const [a, b] = await Promise.all([
      request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD }),
      request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 404]);
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(1);
  });

  it('an expired link (31 minutes) is refused with its own plain message; an unknown one reveals nothing', async () => {
    let now = new Date('2026-12-10T10:00:00Z');
    const app = makeApp({ now: () => now });
    const user = await makeUser('reset-expired');
    const token = await requestLink(app, user);
    now = new Date(now.getTime() + 31 * 60_000);
    expect((await request(app).get('/api/auth/reset-password/check').query({ token })).body).toEqual({ status: 'expired' });
    const res = await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
    expect(res.status).toBe(410);
    expect(res.body).toEqual({ error: 'expired', message: 'This link has expired. Ask for a new one.' });
    expect(await bcrypt.compare(PASSWORD, (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash)).toBe(true);

    const unknown = await request(app).post('/api/auth/reset-password').send({ token: 'x'.repeat(43), password: NEW_PASSWORD });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toBe('invalid_token');
    expect((await request(app).get('/api/auth/reset-password/check').query({ token: 'x'.repeat(43) })).body).toEqual({ status: 'invalid' });
    expect((await request(app).get('/api/auth/reset-password/check')).body).toEqual({ status: 'invalid' }); // no token at all
  });

  it('a link for a person who has since been deactivated is refused; with SSO on and the CMS saying no, it is a 403 like /login', async () => {
    const app = makeApp();
    const gone = await makeUser('reset-gone');
    const token = await requestLink(app, gone);
    await prisma.user.update({ where: { id: gone.id }, data: { isActive: false } });
    expect((await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD })).status).toBe(404);

    const cms = await makeUser('reset-cms');
    const cmsToken = await requestLink(app, cms);
    Object.assign(env.sso, { mode: 'both', requested: 'both' });
    await prisma.user.update({ where: { id: cms.id }, data: { cmsActive: false } });
    const res = await request(app).post('/api/auth/reset-password').send({ token: cmsToken, password: NEW_PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('cms_deactivated');
  });
});

// ───────────────────────────────────────────────────────────────────────────────────────────────

describe('3: email me a code', () => {
  async function requestCode(app: ReturnType<typeof makeApp>, user: User): Promise<string> {
    const res = await request(app).post('/api/auth/email-code').send({ email: user.email });
    expect(res.status).toBe(200);
    await settle();
    return codeFrom(lastMail());
  }
  const verify = (app: ReturnType<typeof makeApp>, email: string, code: string) =>
    request(app).post('/api/auth/email-code/verify').send({ email, code });

  it('sends a 6-digit code (in the subject too), stores only its hash, and the right code signs in with method=email_code', async () => {
    const app = makeApp();
    const user = await makeUser('code-ok');
    const unknown = await request(app).post('/api/auth/email-code').send({ email: 'nobody-code@example.com' });
    const known = await request(app).post('/api/auth/email-code').send({ email: user.email });
    await settle();
    expect(known.body).toEqual(unknown.body);
    expect(sent).toHaveLength(1);
    const code = codeFrom(sent[0]);
    expect(code).toMatch(/^\d{6}$/);
    expect(sent[0].subject).toBe(`Your Taxscan Reach sign-in code: ${code}`);
    expect(sent[0].text).toContain(code);
    expect(sent[0].html).toContain(code);
    expect(sent[0].html).toContain('10 minutes');
    const rows = await prisma.loginCode.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].codeHash).toBe(hashLoginCode(user.id, code));
    expect(JSON.stringify(rows)).not.toContain(code);
    expect(rows[0].failedAttempts).toBe(0);

    const res = await verify(app, user.email, code);
    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ id: user.id, email: user.email, role: 'PUBLISHER', passwordResetRequired: false });
    const cookie = cookieOf(res.headers['set-cookie']);
    expect(cookie).toMatch(/^tx_push_session=/);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(200);
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(1);
    const logins = await auditRows(user.id, 'LOGIN_SUCCESS');
    expect(logins).toHaveLength(1);
    expect(logins[0].metadata).toEqual({ method: 'email_code' });
    expect((await auditRows(user.id, 'LOGIN_CODE_SENT'))[0].metadata).toEqual({ sent: true });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).lastLoginAt).not.toBeNull();
  });

  it('a spent code is refused with the one generic message; so is a malformed one; a pasted "123 456" works', async () => {
    const app = makeApp();
    const user = await makeUser('code-once');
    const code = await requestCode(app, user);
    expect((await verify(app, user.email, `${code.slice(0, 3)} ${code.slice(3)}`)).status).toBe(200);
    const again = await verify(app, user.email, code);
    expect(again.status).toBe(401);
    expect(again.body).toEqual({ error: 'invalid_code', message: "That code didn't work. Check it or send a new one." });
    expect((await auditRows(user.id, 'LOGIN_CODE_FAILED')).map((r) => r.metadata)).toEqual([{ reason: 'used' }]);
    const junk = await verify(app, user.email, 'abcdef');
    expect(junk.status).toBe(401);
    expect(junk.body).toEqual(again.body);
    const stranger = await verify(app, 'nobody-code@example.com', '123456');
    expect(stranger.status).toBe(401);
    expect(stranger.body).toEqual(again.body);
    expect(normaliseLoginCode('12 34-56')).toBe('123456');
    expect(normaliseLoginCode('12345')).toBeNull();
  });

  it('five wrong tries kill the code: the sixth try with the RIGHT code is refused', async () => {
    const app = makeApp();
    const user = await makeUser('code-wrong');
    const code = await requestCode(app, user);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const res = await verify(app, user.email, wrong);
      expect(res.status).toBe(401);
      expect(res.body.error).toBe('invalid_code');
    }
    const right = await verify(app, user.email, code);
    expect(right.status).toBe(401);
    expect(right.body.error).toBe('invalid_code');
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(0);
    const row = await prisma.loginCode.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.failedAttempts).toBe(5);
    expect(row.usedAt).toBeNull();
    const reasons = (await auditRows(user.id, 'LOGIN_CODE_FAILED')).map((r) => (r.metadata as { reason: string }).reason);
    expect(reasons.filter((r) => r === 'wrong')).toHaveLength(5);
    expect(reasons.filter((r) => r === 'locked').length).toBeGreaterThanOrEqual(2); // the 5th wrong try itself, and the late right one
  });

  it('an expired code (10 minutes) is refused', async () => {
    let now = new Date('2026-12-10T10:00:00Z');
    const app = makeApp({ now: () => now });
    const user = await makeUser('code-expired');
    const code = await requestCode(app, user);
    const row = await prisma.loginCode.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.expiresAt.getTime() - now.getTime()).toBe(10 * 60_000);
    now = new Date(now.getTime() + 10 * 60_000 + 1000);
    expect((await verify(app, user.email, code)).status).toBe(401);
    expect((await auditRows(user.id, 'LOGIN_CODE_FAILED')).map((r) => r.metadata)).toEqual([{ reason: 'expired' }]);
  });

  it('a new code retires the previous one', async () => {
    const app = makeApp();
    const user = await makeUser('code-new');
    let first = await requestCode(app, user);
    let second = await requestCode(app, user);
    while (second === first) second = await requestCode(app, user); // a 1-in-a-million repeat
    first = first === second ? '000000' : first;
    expect(await prisma.loginCode.count({ where: { userId: user.id, usedAt: null } })).toBe(1);
    expect((await verify(app, user.email, first)).status).toBe(401);
    expect((await verify(app, user.email, second)).status).toBe(200);
  });

  it('refuses an inactive user: nothing is sent, and a code issued before the account was closed no longer works', async () => {
    const app = makeApp();
    const closed = await makeUser('code-closed', { isActive: false });
    await request(app).post('/api/auth/email-code').send({ email: closed.email });
    await settle();
    expect(sent).toHaveLength(0);
    expect(await prisma.loginCode.count({ where: { userId: closed.id } })).toBe(0);

    const user = await makeUser('code-closing');
    const code = await requestCode(app, user);
    await prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
    const res = await verify(app, user.email, code);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('invalid_code');
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(0);
  });

  it('honours passwordResetRequired exactly like /login: the answer says so and the server keeps it enforced', async () => {
    const app = makeApp();
    const user = await makeUser('code-reset-required', { passwordResetRequired: true });
    const code = await requestCode(app, user);
    const res = await verify(app, user.email, code);
    expect(res.status).toBe(200);
    expect(res.body.user.passwordResetRequired).toBe(true);
    const cookie = cookieOf(res.headers['set-cookie']);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).body.passwordResetRequired).toBe(true);
    const blocked = await request(app).get('/api/audit').set('Cookie', cookie);
    expect(blocked.status).toBe(403); // the same gate /login's session meets
  });

  it('with SSO on, a person the CMS deactivated gets no code, and a code issued earlier meets 403 cms_deactivated', async () => {
    const app = makeApp();
    const user = await makeUser('code-cms');
    const code = await requestCode(app, user);
    Object.assign(env.sso, { mode: 'both', requested: 'both' });
    await prisma.user.update({ where: { id: user.id }, data: { cmsActive: false } });
    const before = sent.length;
    await request(app).post('/api/auth/email-code').send({ email: user.email });
    await settle();
    expect(sent).toHaveLength(before);
    const res = await verify(app, user.email, code);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('cms_deactivated');
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(0);
  });
});

// ───────────────────────────────────────────────────────────────────────────────────────────────

describe('4: limits', () => {
  it('the 6th send in an hour for one address is a 429 — for a real address and for a stranger alike', async () => {
    const app = makeApp();
    const user = await makeUser('limit-email');
    for (const url of ['/api/auth/forgot-password', '/api/auth/email-code']) {
      const statuses: Record<string, number[]> = { real: [], stranger: [] };
      const bodies: Record<string, unknown> = {};
      for (let i = 0; i < 6; i++) {
        const real = await request(app).post(url).send({ email: user.email });
        const stranger = await request(app).post(url).send({ email: `stranger-${url.length}@example.com` });
        statuses.real.push(real.status);
        statuses.stranger.push(stranger.status);
        bodies.real = real.body;
        bodies.stranger = stranger.body;
      }
      expect(statuses.real).toEqual([200, 200, 200, 200, 200, 429]);
      expect(statuses.stranger).toEqual(statuses.real);
      expect(bodies.real).toEqual(bodies.stranger);
      expect(bodies.real).toEqual({ error: 'rate_limited', message: 'Too many tries. Please wait a while and try again.' });
    }
    await settle();
  });

  it('a client address is limited across addresses (20 an hour by default; 3 here)', async () => {
    const app = makeApp({ sendsPerIpPerHour: 3 });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await request(app).post('/api/auth/forgot-password').send({ email: `ip-limit-${i}@example.com` })).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    // the other door counts its own
    expect((await request(app).post('/api/auth/email-code').send({ email: 'ip-limit-x@example.com' })).status).toBe(200);
  });

  it('code checks and reset-link checks are limited per client address (30 in 10 minutes by default; 3 here)', async () => {
    const app = makeApp({ verifiesPerIp: 3 });
    const user = await makeUser('limit-verify');
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      codes.push((await request(app).post('/api/auth/email-code/verify').send({ email: user.email, code: '123456' })).status);
    }
    expect(codes).toEqual([401, 401, 401, 429, 429]);
    const strangerApp = makeApp({ verifiesPerIp: 3 });
    const strangers: number[] = [];
    for (let i = 0; i < 4; i++) {
      strangers.push((await request(strangerApp).post('/api/auth/email-code/verify').send({ email: 'nobody-limit@example.com', code: '123456' })).status);
    }
    expect(strangers).toEqual([401, 401, 401, 429]); // the same shape whether or not the address exists
    const links: number[] = [];
    for (let i = 0; i < 4; i++) links.push((await request(app).get('/api/auth/reset-password/check').query({ token: 'nope' })).status);
    expect(links).toEqual([200, 200, 200, 429]);
  });

  it('the window slides: hits older than the window stop counting', () => {
    const c = new WindowCounter();
    expect([1, 2, 3].map((t) => c.take('k', 2, 1000, t))).toEqual([true, true, false]);
    expect(c.take('k', 2, 1000, 1100)).toBe(true); // the hit at t=1 has aged out
    expect(c.take('other', 2, 1000, 1100)).toBe(true);
  });
});

// ───────────────────────────────────────────────────────────────────────────────────────────────

describe('5: modes and flags', () => {
  const doors: Array<['get' | 'post', string, object | undefined]> = [
    ['post', '/api/auth/forgot-password', { email: 'someone@example.com' }],
    ['get', '/api/auth/reset-password/check?token=abc', undefined],
    ['post', '/api/auth/reset-password', { token: 'abc', password: NEW_PASSWORD }],
    ['post', '/api/auth/email-code', { email: 'someone@example.com' }],
    ['post', '/api/auth/email-code/verify', { email: 'someone@example.com', code: '123456' }],
  ];
  const call = (app: ReturnType<typeof makeApp>, m: 'get' | 'post', url: string, body?: object) =>
    m === 'get' ? request(app).get(url) : request(app).post(url).send(body);

  it('SSO_MODE=sso_only closes every door with 403 sso_required, exactly as it closes /login', async () => {
    Object.assign(env.sso, { mode: 'sso_only', requested: 'sso_only' });
    const app = makeApp();
    const login = await request(app).post('/api/auth/login').send({ email: 'someone@example.com', password: PASSWORD });
    expect(login.status).toBe(403);
    for (const [m, url, body] of doors) {
      const res = await call(app, m, url, body);
      expect([url, res.status]).toEqual([url, 403]);
      expect(res.body).toEqual(login.body);
    }
    expect(sent).toHaveLength(0);
    const methods = await request(app).get('/api/auth/methods');
    expect(methods.body.forgotPassword).toBe(false);
    expect(methods.body.emailCode).toBe(false);
  });

  it('flags off: every door is a 404 and /methods hides both links; each flag moves its own doors only', async () => {
    Object.assign(env.auth, { forgotPasswordEnabled: false, emailCodeEnabled: false });
    const app = makeApp();
    for (const [m, url, body] of doors) expect([url, (await call(app, m, url, body)).status]).toEqual([url, 404]);
    expect((await request(app).get('/api/auth/methods')).body).toEqual({ sso: 'off', forgotPassword: false, emailCode: false });

    Object.assign(env.auth, { forgotPasswordEnabled: true });
    expect((await request(app).get('/api/auth/methods')).body).toEqual({ sso: 'off', forgotPassword: true, emailCode: false });
    expect((await call(app, 'post', '/api/auth/email-code', { email: 'someone@example.com' })).status).toBe(404);
    expect((await call(app, 'post', '/api/auth/forgot-password', { email: 'someone@example.com' })).status).toBe(200);

    Object.assign(env.auth, { forgotPasswordEnabled: false, emailCodeEnabled: true });
    expect((await request(app).get('/api/auth/methods')).body).toEqual({ sso: 'off', forgotPassword: false, emailCode: true });
    expect((await call(app, 'post', '/api/auth/forgot-password', { email: 'someone@example.com' })).status).toBe(404);
    await settle();
  });

  it('with SSO on (both) /methods still lists the CMS refusal sentences and adds the two switches', async () => {
    Object.assign(env.sso, { mode: 'both', requested: 'both' });
    const body = (await request(makeApp()).get('/api/auth/methods')).body;
    expect(body.sso).toBe('both');
    expect(body.messages).toBeDefined();
    expect(body.forgotPassword).toBe(true);
    expect(body.emailCode).toBe(true);
  });
});

// ───────────────────────────────────────────────────────────────────────────────────────────────

describe('6: nothing secret in a log line or an audit row', () => {
  it('a full run of both doors (incl. a provider failure and wrong tries) leaves no code, token, link or address in any log or audit row', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
    try {
      const app = makeApp();
      const user = await makeUser('secret-scan');
      const other = await makeUser('secret-scan-other');

      // reset: a failing send, then a good one and its use
      senderResult = { ok: false, error: `ElasticEmail responded 400: bad recipient ${user.email}` };
      await request(app).post('/api/auth/forgot-password').send({ email: user.email });
      await settle();
      senderResult = { ok: true };
      await request(app).post('/api/auth/forgot-password').send({ email: user.email });
      await settle();
      const token = tokenFrom(lastMail());
      const link = /(https?:\/\/\S+)/.exec(lastMail().text)![1];
      await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD });
      await request(app).post('/api/auth/reset-password').send({ token, password: NEW_PASSWORD }); // reuse

      // code: wrong tries, a lock, a new code, a good sign-in, a stranger
      await request(app).post('/api/auth/email-code').send({ email: other.email });
      await settle();
      const wrongCode = codeFrom(lastMail()) === '000000' ? '111111' : '000000';
      for (let i = 0; i < 5; i++) await request(app).post('/api/auth/email-code/verify').send({ email: other.email, code: wrongCode });
      await request(app).post('/api/auth/email-code').send({ email: other.email });
      await settle();
      const goodCode = codeFrom(lastMail());
      await request(app).post('/api/auth/email-code/verify').send({ email: other.email, code: goodCode });
      await request(app).post('/api/auth/email-code').send({ email: 'stranger-scan@example.com' });
      await settle();

      const logged = spies.flatMap((s) => s.mock.calls.map((c) => c.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))).join('\n');
      const rows = await prisma.auditLog.findMany({
        where: {
          userId: { in: [user.id, other.id] },
          action: { in: ['PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_COMPLETED', 'LOGIN_CODE_SENT', 'LOGIN_CODE_FAILED'] },
        },
      });
      expect(rows.length).toBeGreaterThanOrEqual(8);
      const auditText = JSON.stringify(rows.map((r) => ({ action: r.action, resourceType: r.resourceType, resourceId: r.resourceId, metadata: r.metadata })));
      const loginRows = await prisma.auditLog.findMany({ where: { userId: other.id, action: 'LOGIN_SUCCESS' } });
      const everything = `${logged}\n${auditText}\n${JSON.stringify(loginRows.map((r) => r.metadata))}`;

      for (const secret of [user.email, other.email, 'stranger-scan@example.com', token, link, goodCode, wrongCode, NEW_PASSWORD]) {
        expect(everything).not.toContain(secret);
      }
      expect(rows.every((r) => r.userId !== null)).toBe(true); // a user id, where one is known
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it('the new routes never log a request body, an error object or a Prisma message (source scan)', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'routes', 'emailAuth.ts'), 'utf8');
    const logCalls = src.split('\n').filter((l) => /console\.(log|info|warn|error|debug)/.test(l));
    for (const l of logCalls) {
      expect(l).toMatch(/\[auth\] \$\{what\} email not sent/);
      expect(l).toContain('redactText');
    }
    expect(src).not.toMatch(/req\.body\b[^;]*console/);
  });
});

// ───────────────────────────────────────────────────────────────────────────────────────────────

describe('storage, sweeper, boot lines, e-mails', () => {
  it('sweepAuthTokens removes rows older than 7 days and keeps newer ones', async () => {
    const user = await makeUser('sweep');
    const day = 24 * 3_600_000;
    const old = new Date(Date.now() - (AUTH_TOKEN_KEEP_DAYS + 1) * day);
    const recent = new Date(Date.now() - 1 * day);
    const mk = (n: string, createdAt: Date) =>
      prisma.passwordResetToken.create({ data: { userId: user.id, tokenHash: `sweep-${n}-${user.id}`, expiresAt: createdAt, createdAt } });
    await mk('old', old);
    await mk('recent', recent);
    await prisma.loginCode.create({ data: { userId: user.id, codeHash: 'x', expiresAt: old, createdAt: old } });
    await prisma.loginCode.create({ data: { userId: user.id, codeHash: 'y', expiresAt: recent, createdAt: recent } });
    const swept = await sweepAuthTokens();
    expect(swept.resetTokens).toBeGreaterThanOrEqual(1);
    expect(swept.loginCodes).toBeGreaterThanOrEqual(1);
    expect((await prisma.passwordResetToken.findMany({ where: { userId: user.id } })).map((r) => r.tokenHash)).toEqual([`sweep-recent-${user.id}`]);
    expect((await prisma.loginCode.findMany({ where: { userId: user.id } })).map((r) => r.codeHash)).toEqual(['y']);
  });

  it('rows go with the user (cascade)', async () => {
    const user = await makeUser('cascade');
    await prisma.loginCode.create({ data: { userId: user.id, codeHash: 'z', expiresAt: new Date() } });
    await prisma.passwordResetToken.create({ data: { userId: user.id, tokenHash: `cascade-${user.id}`, expiresAt: new Date() } });
    await prisma.user.delete({ where: { id: user.id } });
    expect(await prisma.loginCode.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.passwordResetToken.count({ where: { userId: user.id } })).toBe(0);
  });

  it('boot lines: on / off per door, and why an open door cannot send; index.ts prints them', () => {
    const up = { configured: true, linkBaseKnown: true };
    expect(authBootLines({ forgotPasswordEnabled: false, emailCodeEnabled: false }, up)).toEqual(['[auth] forgot password off', '[auth] email code off']);
    expect(authBootLines({ forgotPasswordEnabled: true, emailCodeEnabled: true }, up)).toEqual(['[auth] forgot password on', '[auth] email code on']);
    expect(authBootLines({ forgotPasswordEnabled: true, emailCodeEnabled: true }, { configured: false, linkBaseKnown: true })).toEqual([
      '[auth] forgot password on (email unavailable: no sender configured)',
      '[auth] email code on (email unavailable: no sender configured)',
    ]);
    expect(authBootLines({ forgotPasswordEnabled: true, emailCodeEnabled: false }, { configured: true, linkBaseKnown: false })[0]).toContain('APP_BASE_URL');
    const index = fs.readFileSync(path.resolve(__dirname, '..', 'index.ts'), 'utf8');
    expect(index).toContain('authBootLines(env.auth');
  });

  it('flags default to off', () => {
    expect(originalAuth).toEqual({ forgotPasswordEnabled: false, emailCodeEnabled: false });
  });

  it('the e-mails are plain, short, HTML + text, with the wording the brief asks for', () => {
    const reset = buildPasswordResetEmail({ resetUrl: buildResetUrl('tok_en-1', 'https://reach.example.test/'), minutes: 30 });
    expect(reset.subject).toBe('Reset your Taxscan Reach password');
    expect(reset.text).toContain('https://reach.example.test/admin/reset-password?token=tok_en-1');
    expect(reset.html).toContain('https://reach.example.test/admin/reset-password?token=tok_en-1');
    expect(reset.text).toContain('valid for 30 minutes');
    expect(reset.text).toContain("ignore this email — your password stays the same");
    const code = buildLoginCodeEmail({ code: '042517', minutes: 10 });
    expect(code.subject).toBe('Your Taxscan Reach sign-in code: 042517');
    expect(code.text).toContain('042517');
    expect(code.html).toContain('042517');
    expect(code.text).toContain('valid for 10 minutes');
    expect(code.text).toContain("ignore this email — your password stays the same");
  });

  it('an unrelated session helper still works with the new tables present (smoke)', async () => {
    const user = await makeUser('smoke');
    const { token } = await createSession(user.id);
    expect(token.length).toBeGreaterThan(20);
  });
});
