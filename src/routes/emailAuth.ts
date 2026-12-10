/**
 * Two ways for staff to get in without remembering the password (brief 2026-12-10-forgot-password-email-code), each behind its own flag:
 *
 *   AUTH_FORGOT_PASSWORD_ENABLED  POST /forgot-password, GET /reset-password/check, POST /reset-password   (a reset link by e-mail)
 *   AUTH_EMAIL_CODE_ENABLED       POST /email-code, POST /email-code/verify                                (a 6-digit code by e-mail)
 *
 * Mounted under /api/auth. Off = 404; `SSO_MODE=sso_only` closes both exactly as it closes /login (403 `sso_required`).
 *
 * What these doors never do: say whether an address belongs to a person (the two request doors answer the same 200 with the same shape
 * and about the same delay for every address, and the limits count addresses that do not exist too), put a code, token, link or
 * address in a log line or an audit row (user ids and reason codes only), or keep a secret in the database (hashes only).
 * A session is opened with the same helpers as /login (`createSession`, `setSessionCookie`); the password rule is `passwordIssue`.
 */

import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import bcrypt from 'bcrypt';
import type { User } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { createSession } from '../lib/sessions';
import { setSessionCookie } from '../lib/auth';
import { passwordIssue } from '../lib/passwordPolicy';
import { recordAudit } from '../lib/audit';
import { requestClientIp } from '../lib/clientIp';
import { clientKey } from '../lib/rateLimit';
import { redactText } from '../lib/redact';
import {
  buildLoginCodeEmail,
  buildPasswordResetEmail,
  defaultEmailSender,
  isEmailConfigured,
  type EmailMessage,
  type EmailSender,
} from '../lib/email';
import {
  LOGIN_CODE_MAX_WRONG,
  LOGIN_CODE_TTL_MS,
  RESET_TOKEN_TTL_MS,
  SENDS_PER_EMAIL_PER_HOUR,
  SENDS_PER_IP_PER_HOUR,
  SEND_WINDOW_MS,
  VERIFIES_PER_IP,
  VERIFY_WINDOW_MS,
  WindowCounter,
  buildResetUrl,
  emailBucket,
  hashLoginCode,
  hashResetToken,
  mintResetToken,
  newLoginCode,
  normaliseLoginCode,
  sameDigest,
} from '../lib/emailAuth';
import { SSO_MESSAGES } from '../services/sso/messages';

const BCRYPT_COST = 12; // same cost as accept-invite / change-password

export const MESSAGES = {
  emailUnavailableReset: "We can't send email right now. Ask an administrator to reset your password.",
  emailUnavailableCode: "We can't send email right now. Sign in with your password, or ask an administrator.",
  tooMany: 'Too many tries. Please wait a while and try again.',
  badCode: "That code didn't work. Check it or send a new one.",
  linkInvalid: "This link isn't valid any more. Ask for a new one.",
  linkExpired: 'This link has expired. Ask for a new one.',
} as const;

export type EmailAuthRouterOptions = {
  /** Injectable sender (tests pass a stub; production uses ElasticEmail). An injected sender stands for a configured provider. */
  emailSender?: EmailSender;
  isEmailConfigured?: () => boolean;
  now?: () => Date;
  sendsPerEmailPerHour?: number;
  sendsPerIpPerHour?: number;
  verifiesPerIp?: number;
  /** Every request door takes at least this long, so a known address and an unknown one cost the same (default 300 ms). */
  minResponseMs?: number;
  /** Tests: told about the e-mail send + audit write that finish AFTER the response, so they can wait for them. */
  onBackground?: (work: Promise<unknown>) => void;
};

const RequestSchema = z.object({ email: z.string().email().max(320) });
const VerifySchema = z.object({ email: z.string().email().max(320), code: z.string().min(1).max(64) });
const ResetSchema = z.object({ token: z.string().min(1).max(512), password: z.string().min(1).max(512) });

type PublicUser = { id: string; email: string; role: string; passwordResetRequired: boolean };
const publicUser = (u: Pick<User, 'id' | 'email' | 'role' | 'passwordResetRequired'>): PublicUser => ({
  id: u.id,
  email: u.email,
  role: u.role,
  passwordResetRequired: u.passwordResetRequired,
});

export function createEmailAuthRouter(opts: EmailAuthRouterOptions = {}): Router {
  const router = Router();
  const sender = opts.emailSender ?? defaultEmailSender;
  const mailConfigured = opts.isEmailConfigured ?? (opts.emailSender ? () => true : isEmailConfigured);
  const clock = opts.now ?? (() => new Date());
  const sendsPerEmail = opts.sendsPerEmailPerHour ?? SENDS_PER_EMAIL_PER_HOUR;
  const sendsPerIp = opts.sendsPerIpPerHour ?? SENDS_PER_IP_PER_HOUR;
  const verifiesPerIp = opts.verifiesPerIp ?? VERIFIES_PER_IP;
  const minResponseMs = opts.minResponseMs ?? 300;
  const counters = new WindowCounter();

  const background = (work: Promise<unknown>): void => {
    opts.onBackground?.(work);
  };

  /** 404 while the door's flag is off; 403 `sso_required` under sso_only (exactly /login's answer). True = answered. */
  function closed(res: Response, flagOn: boolean): boolean {
    if (!flagOn) {
      res.status(404).json({ error: 'not_found' });
      return true;
    }
    if (env.sso.mode === 'sso_only') {
      res.status(403).json({ error: 'sso_required', message: SSO_MESSAGES.sso_required });
      return true;
    }
    return false;
  }

  /** The base of the link in the reset e-mail. Never the request's own Host header in production (a forged Host would aim the link anywhere). */
  function linkBase(req: Request): string {
    if (env.appBaseUrl) return env.appBaseUrl;
    if (env.nodeEnv === 'production') return '';
    return `${req.protocol}://${req.get('host') ?? ''}`;
  }

  /** At least `minResponseMs` after `startedAt`: a request for a real address (more database work, a token to mint) is not slower than one for a stranger. */
  async function atLeast(startedAt: number): Promise<void> {
    const wait = startedAt + minResponseMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }

  /** Sends without ever throwing; a failure is logged redacted (never the address, token or code). Returns whether it was sent. */
  async function deliver(msg: EmailMessage, what: string): Promise<boolean> {
    try {
      const result = await sender(msg);
      if (result.ok) return true;
      // eslint-disable-next-line no-console
      console.warn(`[auth] ${what} email not sent: ${redactText(result.error, [env.email.apiKey]).slice(0, 200)}`);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[auth] ${what} email not sent: ${redactText(err instanceof Error ? err.message : String(err), [env.email.apiKey]).slice(0, 200)}`);
    }
    return false;
  }

  /** True when a request door may go on; otherwise it has answered 429 (the counts include addresses that do not exist). */
  function withinSendLimits(req: Request, res: Response, door: string, email: string): boolean {
    const now = Date.now();
    const ipOk = counters.take(`${door}:ip:${clientKey(req)}`, sendsPerIp, SEND_WINDOW_MS, now);
    const emailOk = counters.take(emailBucket(door, email), sendsPerEmail, SEND_WINDOW_MS, now);
    if (ipOk && emailOk) return true;
    res.status(429).json({ error: 'rate_limited', message: MESSAGES.tooMany });
    return false;
  }

  function withinVerifyLimit(req: Request, res: Response, door: string): boolean {
    if (counters.take(`${door}:verify:${clientKey(req)}`, verifiesPerIp, VERIFY_WINDOW_MS, Date.now())) return true;
    res.status(429).json({ error: 'rate_limited', message: MESSAGES.tooMany });
    return false;
  }

  /** Whether this person may be sent a link or code at all: active, and (with SSO on) not deactivated by the CMS. */
  const mayReceive = (u: User | null): u is User => !!u && u.isActive && !(env.sso.mode !== 'off' && u.cmsActive === false);

  /** Opens the session exactly as /login does and answers with its body. */
  async function signIn(req: Request, res: Response, user: User, method: string, now: Date): Promise<Response> {
    const ipAddress = requestClientIp(req);
    const { token } = await createSession(user.id, { userAgent: req.header('user-agent') ?? null, ipAddress });
    setSessionCookie(res, token);
    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: now } });
    await recordAudit({ userId: user.id, action: 'LOGIN_SUCCESS', metadata: { method }, ipAddress });
    return res.json({ user: publicUser(user) });
  }

  async function refuseCmsDeactivated(req: Request, res: Response, user: User, purpose: string): Promise<Response> {
    await recordAudit({
      userId: user.id,
      action: 'SSO_LOGIN_REFUSED',
      resourceType: 'user',
      resourceId: user.id,
      metadata: { reason: 'cms_deactivated', purpose },
      ipAddress: requestClientIp(req),
    });
    return res.status(403).json({ error: 'cms_deactivated', message: SSO_MESSAGES.cms_deactivated });
  }

  // ---- Forgot password ----

  router.post('/forgot-password', async (req, res, next) => {
    try {
      const startedAt = Date.now();
      if (closed(res, env.auth.forgotPasswordEnabled)) return;
      const parsed = RequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'invalid_request', issues: parsed.error.issues });
      const base = linkBase(req);
      if (!mailConfigured() || !base) {
        return res.status(503).json({ error: 'email_unavailable', message: MESSAGES.emailUnavailableReset });
      }
      const email = parsed.data.email.toLowerCase().trim();
      if (!withinSendLimits(req, res, 'forgot', email)) return;

      const now = clock();
      const user = await prisma.user.findUnique({ where: { email } });
      let work: Promise<unknown> | null = null;
      if (mayReceive(user)) {
        const { token, tokenHash, expiresAt } = mintResetToken(now);
        // One live token per person: a new request retires the older ones (their links stop working).
        await prisma.$transaction([
          prisma.passwordResetToken.deleteMany({ where: { userId: user.id, usedAt: null } }),
          prisma.passwordResetToken.create({ data: { userId: user.id, tokenHash, expiresAt } }),
        ]);
        const mail = buildPasswordResetEmail({ resetUrl: buildResetUrl(token, base), minutes: RESET_TOKEN_TTL_MS / 60_000 });
        const ipAddress = requestClientIp(req);
        // Started now, finished after the answer: the provider's own latency must not tell a real address from a stranger.
        work = deliver({ to: user.email, ...mail }, 'reset').then((sent) =>
          recordAudit({ userId: user.id, action: 'PASSWORD_RESET_REQUESTED', metadata: { sent }, ipAddress }),
        );
      } else {
        hashResetToken(randomBytes(32).toString('base64url')); // the same hashing work, for a stranger or a closed account
      }
      await atLeast(startedAt);
      res.json({ ok: true });
      if (work) background(work);
      return;
    } catch (err) {
      return next(err);
    }
  });

  type TokenState = { status: 'valid' | 'expired' | 'used' | 'invalid'; row?: { id: string; user: User } };

  async function tokenState(raw: unknown, now: Date): Promise<TokenState> {
    if (typeof raw !== 'string' || raw === '' || raw.length > 512) return { status: 'invalid' };
    const row = await prisma.passwordResetToken.findUnique({ where: { tokenHash: hashResetToken(raw) }, include: { user: true } });
    if (!row || !row.user.isActive) return { status: 'invalid' };
    if (row.usedAt) return { status: 'used' };
    if (row.expiresAt <= now) return { status: 'expired' };
    return { status: 'valid', row: { id: row.id, user: row.user } };
  }

  /** GET /reset-password/check?token= — is the link still good? Says nothing about the person it belongs to. */
  router.get('/reset-password/check', async (req, res, next) => {
    try {
      if (closed(res, env.auth.forgotPasswordEnabled)) return;
      if (!withinVerifyLimit(req, res, 'reset')) return;
      res.setHeader('Cache-Control', 'no-store');
      const { status } = await tokenState(req.query.token, clock());
      return res.json({ status });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/reset-password', async (req, res, next) => {
    try {
      if (closed(res, env.auth.forgotPasswordEnabled)) return;
      const parsed = ResetSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'invalid_request', issues: parsed.error.issues });
      if (!withinVerifyLimit(req, res, 'reset')) return;
      const now = clock();
      const state = await tokenState(parsed.data.token, now);
      if (state.status === 'expired') return res.status(410).json({ error: 'expired', message: MESSAGES.linkExpired });
      if (state.status !== 'valid' || !state.row) return res.status(404).json({ error: 'invalid_token', message: MESSAGES.linkInvalid });
      const { row } = state;
      if (env.sso.mode !== 'off' && row.user.cmsActive === false) return refuseCmsDeactivated(req, res, row.user, 'password_reset');

      // The same rule as change-password and accept-invite; a refused password leaves the link usable for another try.
      const issue = passwordIssue(parsed.data.password);
      if (issue) return res.status(400).json({ error: 'invalid_password', message: issue });

      const passwordHash = await bcrypt.hash(parsed.data.password, BCRYPT_COST);
      // Consume the token, set the password and end every session in one step; a second use of the same link finds it spent.
      const done = await prisma.$transaction(async (tx) => {
        const spent = await tx.passwordResetToken.updateMany({
          where: { id: row.id, usedAt: null, expiresAt: { gt: now } },
          data: { usedAt: now },
        });
        if (spent.count !== 1) return false;
        await tx.user.update({ where: { id: row.user.id }, data: { passwordHash, passwordResetRequired: false } });
        await tx.userSession.deleteMany({ where: { userId: row.user.id } });
        return true;
      });
      if (!done) return res.status(404).json({ error: 'invalid_token', message: MESSAGES.linkInvalid });

      await recordAudit({ userId: row.user.id, action: 'PASSWORD_RESET_COMPLETED', ipAddress: requestClientIp(req) });
      return await signIn(req, res, { ...row.user, passwordResetRequired: false }, 'reset_link', now);
    } catch (err) {
      return next(err);
    }
  });

  // ---- Email me a code ----

  router.post('/email-code', async (req, res, next) => {
    try {
      const startedAt = Date.now();
      if (closed(res, env.auth.emailCodeEnabled)) return;
      const parsed = RequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'invalid_request', issues: parsed.error.issues });
      if (!mailConfigured()) return res.status(503).json({ error: 'email_unavailable', message: MESSAGES.emailUnavailableCode });
      const email = parsed.data.email.toLowerCase().trim();
      if (!withinSendLimits(req, res, 'code', email)) return;

      const now = clock();
      const user = await prisma.user.findUnique({ where: { email } });
      let work: Promise<unknown> | null = null;
      if (mayReceive(user)) {
        const code = newLoginCode();
        // One live code per person: a new one kills the previous (spent rows stay for the audit trail until swept).
        await prisma.$transaction([
          prisma.loginCode.deleteMany({ where: { userId: user.id, usedAt: null } }),
          prisma.loginCode.create({
            data: { userId: user.id, codeHash: hashLoginCode(user.id, code), expiresAt: new Date(now.getTime() + LOGIN_CODE_TTL_MS) },
          }),
        ]);
        const mail = buildLoginCodeEmail({ code, minutes: LOGIN_CODE_TTL_MS / 60_000 });
        const ipAddress = requestClientIp(req);
        work = deliver({ to: user.email, ...mail }, 'code').then((sent) =>
          recordAudit({ userId: user.id, action: 'LOGIN_CODE_SENT', metadata: { sent }, ipAddress }),
        );
      } else {
        hashLoginCode('none', newLoginCode()); // the same hashing work, for a stranger or a closed account
      }
      await atLeast(startedAt);
      res.json({ ok: true });
      if (work) background(work);
      return;
    } catch (err) {
      return next(err);
    }
  });

  router.post('/email-code/verify', async (req, res, next) => {
    try {
      if (closed(res, env.auth.emailCodeEnabled)) return;
      const parsed = VerifySchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'invalid_request', issues: parsed.error.issues });
      if (!withinVerifyLimit(req, res, 'code')) return;
      const now = clock();
      const ipAddress = requestClientIp(req);
      const email = parsed.data.email.toLowerCase().trim();
      const code = normaliseLoginCode(parsed.data.code);
      const refuse = () => res.status(401).json({ error: 'invalid_code', message: MESSAGES.badCode });

      const user = await prisma.user.findUnique({ where: { email } });
      // The newest code of this person, whatever its state: the reason it fails (used / expired / locked) is only for the audit row.
      const row = user && user.isActive ? await prisma.loginCode.findFirst({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } }) : null;
      if (!user || !user.isActive || !row) {
        hashLoginCode(user?.id ?? 'none', code ?? '000000'); // the same hashing work, for a stranger or someone with no code
        return refuse();
      }
      const fail = async (reason: 'wrong' | 'expired' | 'used' | 'locked') => {
        await recordAudit({ userId: user.id, action: 'LOGIN_CODE_FAILED', metadata: { reason }, ipAddress });
        return refuse();
      };
      if (row.usedAt) return await fail('used');
      if (row.expiresAt <= now) return await fail('expired');
      if (row.failedAttempts >= LOGIN_CODE_MAX_WRONG) return await fail('locked');

      const matches = code !== null && sameDigest(hashLoginCode(user.id, code), row.codeHash);
      if (!matches) {
        // Counted atomically: concurrent guesses cannot buy extra tries. The fifth wrong one kills the code.
        const counted = await prisma.loginCode.updateMany({
          where: { id: row.id, usedAt: null, failedAttempts: { lt: LOGIN_CODE_MAX_WRONG } },
          data: { failedAttempts: { increment: 1 } },
        });
        if (counted.count !== 1) return await fail('locked');
        await recordAudit({ userId: user.id, action: 'LOGIN_CODE_FAILED', metadata: { reason: 'wrong', tries: row.failedAttempts + 1 }, ipAddress });
        if (row.failedAttempts + 1 >= LOGIN_CODE_MAX_WRONG) {
          await recordAudit({ userId: user.id, action: 'LOGIN_CODE_FAILED', metadata: { reason: 'locked' }, ipAddress });
        }
        return refuse();
      }

      // Right code: spend it (single use, atomically — two requests with the same code cannot both get in).
      const spent = await prisma.loginCode.updateMany({
        where: { id: row.id, usedAt: null, failedAttempts: { lt: LOGIN_CODE_MAX_WRONG }, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (spent.count !== 1) return await fail('used');
      if (env.sso.mode !== 'off' && user.cmsActive === false) return await refuseCmsDeactivated(req, res, user, 'email_code');
      return await signIn(req, res, user, 'email_code', now);
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
