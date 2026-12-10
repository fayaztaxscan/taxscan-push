import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import bcrypt from 'bcrypt';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { createSession, revokeSession } from '../lib/sessions';
import {
  clearSessionCookie,
  requireUser,
  setSessionCookie,
  SESSION_COOKIE_NAME,
} from '../lib/auth';
import { makeLoginLimiter } from '../lib/rateLimit';
import { passwordIssue } from '../lib/passwordPolicy';
import { recordAudit } from '../lib/audit';
import { hashInviteToken } from '../lib/invites';
import { requestClientIp } from '../lib/clientIp';
import { telegramActive } from '../services/telegram/pages';
import { SSO_MESSAGES } from '../services/sso/messages';
import { buildEndSessionUrl } from '../services/sso/provider';

const BCRYPT_COST = 12;

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(512),
  newPassword: z.string().min(1).max(512),
});

const AcceptInviteSchema = z.object({
  token: z.string().min(1).max(512),
  password: z.string().min(1).max(512),
});

const LoginSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(1).max(512),
});

export function createAuthRouter(
  opts: { loginPerMin?: number } = {},
): Router {
  const router = Router();
  const limiter = makeLoginLimiter(opts.loginPerMin ?? env.rateLimit.loginPerMin);

  /**
   * GET /api/auth/methods — which sign-in doors are open, for the login and accept-invite pages (public, no secrets). With SSO off it
   * answers `{sso:'off', forgotPassword, emailCode}` and nothing else, so the SPA shows no CMS button. With it on it also carries the refusal sentences, keyed by
   * the `?sso_error=` code a refused sign-in returns with, so the wording lives in one place (`services/sso/messages.ts`).
   */
  router.get('/methods', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const mode = env.sso.mode;
    // The two e-mail doors (brief 2026-12-10-forgot-password-email-code): the SPA shows a link only for a door that is on AND open
    // (sso_only closes both, exactly as it closes the password form).
    const emailDoors = {
      forgotPassword: env.auth.forgotPasswordEnabled && mode !== 'sso_only',
      emailCode: env.auth.emailCodeEnabled && mode !== 'sso_only',
    };
    return res.json(mode === 'off' ? { sso: 'off', ...emailDoors } : { sso: mode, messages: SSO_MESSAGES, ...emailDoors });
  });

  router.post('/login', limiter, async (req, res, next) => {
    try {
      const parsed = LoginSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: 'invalid_request', issues: parsed.error.issues });
      }
      // sso_only: the password form is closed (the bearer ADMIN_TOKEN is untouched; moving SSO_MODE back to `both` is the break-glass).
      if (env.sso.mode === 'sso_only') {
        return res.status(403).json({ error: 'sso_required', message: SSO_MESSAGES.sso_required });
      }
      const email = parsed.data.email.toLowerCase().trim();
      const password = parsed.data.password;
      const ipAddress = requestClientIp(req);
      const now = new Date();

      // Verify the password FIRST: a correct, active credential always succeeds
      // and is never collaterally blocked by failed attempts against this email.
      // This replaces the former per-email lockout, which let an attacker lock
      // any known admin out of the console (a targeted DoS) — and was itself
      // bypassable via IP rotation. Brute-force is bounded instead by the per-IP
      // login limiter (makeLoginLimiter, above) plus the bcrypt cost. Every
      // failure returns an identical generic 401 so neither account existence
      // nor any throttle state is advertised.
      const user = await prisma.user.findUnique({ where: { email } });
      if (
        !user ||
        !user.isActive ||
        !(await bcrypt.compare(password, user.passwordHash))
      ) {
        await recordAudit({
          userId: user?.id,
          action: 'LOGIN_FAILED',
          metadata: {
            email,
            reason: !user ? 'no_such_user' : !user.isActive ? 'inactive' : 'wrong_password',
          },
          ipAddress,
        });
        return res.status(401).json({ error: 'invalid_credentials' });
      }
      // The CMS said (the 10-minute check) this person is no longer active: the password door is closed for them too, until an
      // administrator unlinks the CMS account or the CMS itself signs them in again. Only while SSO is on (off = today's behaviour).
      if (env.sso.mode !== 'off' && user.cmsActive === false) {
        await recordAudit({
          userId: user.id,
          action: 'SSO_LOGIN_REFUSED',
          resourceType: 'user',
          resourceId: user.id,
          metadata: { reason: 'cms_deactivated', purpose: 'password' },
          ipAddress,
        });
        return res.status(403).json({ error: 'cms_deactivated', message: SSO_MESSAGES.cms_deactivated });
      }

      const { token } = await createSession(user.id, {
        userAgent: req.header('user-agent') ?? null,
        ipAddress,
      });
      setSessionCookie(res, token);

      await prisma.user.update({
        where: { id: user.id },
        data: { lastLoginAt: now },
      });
      await recordAudit({
        userId: user.id,
        action: 'LOGIN_SUCCESS',
        metadata: { email },
        ipAddress,
      });

      return res.json({
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          passwordResetRequired: user.passwordResetRequired,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/logout', requireUser(), async (req, res, next) => {
    try {
      // requireUser already validated the cookie — grab the raw token to
      // revoke its row.
      const raw = (req.signedCookies as Record<string, unknown> | undefined)?.[
        SESSION_COOKIE_NAME
      ];
      const viaSso = req.session?.via === 'sso';
      if (typeof raw === 'string') {
        await revokeSession(raw);
      }
      clearSessionCookie(res);
      await recordAudit({
        userId: req.user!.id,
        action: 'LOGOUT',
        ipAddress: requestClientIp(req),
      });
      // A CMS sign-in also ends Push's session AT the CMS (contract §8, no-hint form): the SPA follows `redirectTo`. The Push session
      // is already gone, so a CMS that cannot be reached only means a plain 204 — logging out never fails because of the CMS.
      if (viaSso && env.sso.mode !== 'off') {
        try {
          const redirectTo = await buildEndSessionUrl(randomBytes(16).toString('base64url'));
          if (redirectTo) return res.status(200).json({ redirectTo });
        } catch {
          // eslint-disable-next-line no-console
          console.warn('[sso] logout: could not build the CMS end-session URL; signed out of Push only');
        }
      }
      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  router.get('/me', requireUser(), (req, res) => {
    const u = req.user!;
    return res.json({
      id: u.id,
      email: u.email,
      role: u.role,
      lastLoginAt: u.lastLoginAt,
      passwordResetRequired: u.passwordResetRequired,
      // "Sign in with Taxscan CMS": the mode and whether THIS user is linked (never a token; the address is what the CMS last reported).
      sso:
        env.sso.mode === 'off'
          ? { mode: 'off', linked: false, email: null }
          : { mode: env.sso.mode, linked: u.cmsSub !== null, email: u.cmsEmail },
      // Switches the SPA needs for its menu (the endpoints themselves answer 404 when off).
      features: {
        whatsappQueue: env.whatsapp.queueEnabled,
        whatsappPremium: env.whatsapp.premiumEnabled,
        whatsappDevices: env.whatsapp.devicesEnabled,
        linkedinPosting: env.linkedin.enabled,
        facebookPosting: env.facebook.enabled,
        telegramPosting: telegramActive(),
        socialPicture: env.social.pictureEnabled,
      },
    });
  });

  /**
   * Change the calling user's password. Any role.
   *
   * Sliding session model: revokes every OTHER session for this user
   * (keeping the calling session live) so a stolen cookie elsewhere is
   * cut off as soon as the legitimate user changes their password. If
   * `passwordResetRequired` was true, this call clears it.
   */
  router.post('/change-password', requireUser(), async (req, res, next) => {
    try {
      const parsed = ChangePasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: 'invalid_request', issues: parsed.error.issues });
      }
      const u = req.user!;
      const sessionId = req.session!.id;

      const currentOk = await bcrypt.compare(parsed.data.currentPassword, u.passwordHash);
      if (!currentOk) {
        return res.status(401).json({ error: 'invalid_current_password' });
      }

      const issue = passwordIssue(parsed.data.newPassword);
      if (issue) {
        return res.status(400).json({ error: 'invalid_password', message: issue });
      }

      const newHash = await bcrypt.hash(parsed.data.newPassword, BCRYPT_COST);
      await prisma.user.update({
        where: { id: u.id },
        data: {
          passwordHash: newHash,
          passwordResetRequired: false,
        },
      });
      // Revoke OTHER sessions; keep the calling one.
      await prisma.userSession.deleteMany({
        where: { userId: u.id, id: { not: sessionId } },
      });
      await recordAudit({
        userId: u.id,
        action: 'PASSWORD_CHANGED',
        ipAddress: requestClientIp(req),
      });

      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  // ---- Invite acceptance (Phase 8) — public, token-gated ----

  /**
   * GET /api/auth/invite?token=… — validate an invite link and return who
   * it's for, so the accept page can render the email + role. Public: the
   * 256-bit token is the credential. Does not leak whether an email exists.
   */
  router.get('/invite', async (req, res, next) => {
    try {
      const token = typeof req.query.token === 'string' ? req.query.token : '';
      if (!token) return res.status(400).json({ error: 'missing_token' });
      const invite = await prisma.userInvite.findUnique({
        where: { tokenHash: hashInviteToken(token) },
      });
      if (!invite || invite.acceptedAt) {
        return res.status(404).json({ error: 'invalid_token' });
      }
      if (invite.expiresAt <= new Date()) {
        return res.status(410).json({ error: 'expired' });
      }
      return res.json({ email: invite.email, role: invite.role, expiresAt: invite.expiresAt });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * POST /api/auth/accept-invite — body { token, password }. Consumes the
   * invite, creates the real User (active, no forced reset — they just chose
   * their own password), and logs them in by setting the session cookie.
   */
  router.post('/accept-invite', async (req, res, next) => {
    try {
      const parsed = AcceptInviteSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: 'invalid_request', issues: parsed.error.issues });
      }
      // sso_only closes the password door for new people too: they accept with Taxscan CMS instead.
      if (env.sso.mode === 'sso_only') {
        return res.status(403).json({ error: 'sso_required', message: SSO_MESSAGES.sso_required });
      }
      const now = new Date();
      const ipAddress = requestClientIp(req);

      const invite = await prisma.userInvite.findUnique({
        where: { tokenHash: hashInviteToken(parsed.data.token) },
      });
      if (!invite || invite.acceptedAt) {
        return res.status(404).json({ error: 'invalid_token' });
      }
      if (invite.expiresAt <= now) {
        return res.status(410).json({ error: 'expired' });
      }

      const issue = passwordIssue(parsed.data.password);
      if (issue) {
        return res.status(400).json({ error: 'invalid_password', message: issue });
      }

      // Guard the race where someone was created with this email between
      // invite and accept (e.g. the admin also used Create user).
      const clash = await prisma.user.findUnique({ where: { email: invite.email } });
      if (clash) {
        return res.status(409).json({ error: 'email_exists' });
      }

      const passwordHash = await bcrypt.hash(parsed.data.password, BCRYPT_COST);
      const user = await prisma.user.create({
        data: {
          email: invite.email,
          passwordHash,
          role: invite.role,
          isActive: true,
          passwordResetRequired: false,
          lastLoginAt: now,
        },
      });

      await prisma.userInvite.update({
        where: { id: invite.id },
        data: { acceptedAt: now, acceptedUserId: user.id },
      });

      const { token } = await createSession(user.id, {
        userAgent: req.header('user-agent') ?? null,
        ipAddress,
      });
      setSessionCookie(res, token);

      await recordAudit({
        userId: user.id,
        action: 'USER_INVITE_ACCEPTED',
        resourceType: 'user_invite',
        resourceId: invite.id,
        metadata: { email: user.email, role: user.role, invitedByUserId: invite.invitedByUserId },
        ipAddress,
      });
      await recordAudit({
        userId: user.id,
        action: 'LOGIN_SUCCESS',
        metadata: { email: user.email, via: 'invite' },
        ipAddress,
      });

      return res.status(201).json({
        user: { id: user.id, email: user.email, role: user.role },
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
