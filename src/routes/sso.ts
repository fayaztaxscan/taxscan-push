/**
 * /api/auth/sso — "Sign in with Taxscan CMS" (brief 2026-12-03-cms-sso §4). Two browser doors:
 *
 *   GET /start?purpose=login|link|invite[&token=…]   → 302 to the CMS `/auth`
 *   GET /callback                                    → 302 back into the admin SPA (`/admin/…`)
 *
 * With SSO_MODE=off every path here is a 404 (today's behaviour exactly). Redirects are relative, so no request header decides where a
 * browser goes; the URLs sent TO the CMS are the configured ones. A refusal travels as a short code (`?sso_error=`) that the SPA turns
 * into the sentence from `GET /api/auth/methods` — never a stack trace, never what the CMS said about the account.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { env } from '../lib/env';
import { makeLoginLimiter } from '../lib/rateLimit';
import { requestClientIp } from '../lib/clientIp';
import { safeErrorLog } from '../lib/httpErrors';
import { SESSION_COOKIE_NAME, setSessionCookie } from '../lib/auth';
import { createSession, findValidSession } from '../lib/sessions';
import { SsoUnavailableError } from '../services/sso/provider';
import {
  attemptCookieOptions,
  ATTEMPT_TTL_MS,
  beginAttempt,
  completeCallback,
  findOpenInvite,
  SSO_ATTEMPT_COOKIE,
  type SsoPurpose,
} from '../services/sso/flow';
import type { SsoReason } from '../services/sso/messages';

/** Where each kind of attempt returns to (admin SPA paths; the SPA is served under /admin). */
const RETURN_PATH: Record<SsoPurpose, string> = {
  login: '/admin/login',
  link: '/admin/account',
  invite: '/admin/login',
};
const SUCCESS_PATH: Record<SsoPurpose, string> = {
  login: '/admin/today',
  link: '/admin/account?sso=linked',
  invite: '/admin/today',
};

function errorRedirect(purpose: SsoPurpose | null, reason: SsoReason): string {
  return `${RETURN_PATH[purpose ?? 'login']}?sso_error=${encodeURIComponent(reason)}`;
}

function signedAttemptCookie(req: Request): string | null {
  const raw = (req.signedCookies as Record<string, unknown> | undefined)?.[SSO_ATTEMPT_COOKIE];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/** The Push user of the current cookie session, or null. (Not `requireUser`: a browser navigation gets a redirect, not JSON.) */
async function currentSessionUserId(req: Request): Promise<string | null> {
  const raw = (req.signedCookies as Record<string, unknown> | undefined)?.[SESSION_COOKIE_NAME];
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const session = await findValidSession(raw);
  return session ? session.userId : null;
}

export function createSsoRouter(opts: { perMin?: number } = {}): Router {
  const router = Router();

  // Off = these routes do not exist.
  router.use((_req: Request, res: Response, next: NextFunction) => {
    if (env.sso.mode === 'off') {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    // A redirect that sets a cookie and carries a one-time `code` is never cached by a browser or by Cloudflare.
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  router.use(makeLoginLimiter(opts.perMin ?? 30));

  router.get('/start', async (req, res, next) => {
    let purpose: SsoPurpose | null = null;
    try {
      const p = req.query.purpose;
      if (p !== 'login' && p !== 'link' && p !== 'invite') return res.redirect(302, errorRedirect(null, 'bad_response'));
      purpose = p;

      let subjectId: string | null = null;
      if (p === 'link') {
        subjectId = await currentSessionUserId(req);
        if (!subjectId) return res.redirect(302, errorRedirect('login', 'link_session'));
      } else if (p === 'invite') {
        const token = typeof req.query.token === 'string' ? req.query.token : '';
        const invite = token.length > 0 && token.length <= 512 ? await findOpenInvite(token) : null;
        if (!invite) return res.redirect(302, errorRedirect('invite', 'invite_invalid'));
        subjectId = invite.id;
      }

      const { browserId, url } = await beginAttempt({ purpose: p, subjectId, previousBrowserId: signedAttemptCookie(req) });
      res.cookie(SSO_ATTEMPT_COOKIE, browserId, { ...attemptCookieOptions(), maxAge: ATTEMPT_TTL_MS });
      return res.redirect(302, url);
    } catch (err) {
      if (err instanceof SsoUnavailableError) {
        // eslint-disable-next-line no-console
        console.warn(`[sso] start: the CMS is unavailable (${err.why})`);
        return res.redirect(302, errorRedirect(purpose, 'unavailable'));
      }
      return next(err);
    }
  });

  router.get('/callback', async (req, res) => {
    // Whatever happens, the attempt cookie is spent.
    res.clearCookie(SSO_ATTEMPT_COOKIE, attemptCookieOptions());
    try {
      const out = await completeCallback({
        browserId: signedAttemptCookie(req),
        query: {
          code: req.query.code,
          state: req.query.state,
          iss: req.query.iss,
          error: req.query.error,
        },
        currentUserId: await currentSessionUserId(req),
        ipAddress: requestClientIp(req),
      });
      if (out.kind === 'refused') return res.redirect(302, errorRedirect(out.purpose, out.reason));
      if (out.kind === 'link') return res.redirect(302, SUCCESS_PATH.link);

      // login / invite: a normal session, same 7-day sliding TTL and cookie helpers as a password one, marked `via: sso`.
      const { token } = await createSession(out.user.id, {
        userAgent: req.header('user-agent') ?? null,
        ipAddress: requestClientIp(req),
        via: 'sso',
      });
      setSessionCookie(res, token);
      return res.redirect(302, SUCCESS_PATH[out.kind]);
    } catch (err) {
      // A bug or a database failure: say "unavailable", log without the error's message (it can quote a row).
      // eslint-disable-next-line no-console
      console.error('[sso] callback failed', safeErrorLog(err, { stack: true }));
      return res.redirect(302, errorRedirect(null, 'unavailable'));
    }
  });

  return router;
}
