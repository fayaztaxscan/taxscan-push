/**
 * "Sign in with Taxscan CMS" — the attempt and the callback (brief 2026-12-03-cms-sso §4–§6).
 *
 * An attempt is one in-flight sign-in. Push keeps `state`, `nonce` and the PKCE verifier server-side (`SsoLoginAttempt`); the browser
 * holds only a random id in an HttpOnly, SameSite=Lax, signed cookie scoped to /api/auth/sso. The callback is accepted only when that
 * cookie, the `state` and an unexpired row all agree — and the row is deleted the moment it matches (single use), so a replayed
 * callback finds nothing.
 *
 * The callback never signs anyone in by e-mail. A CMS account (`iss`,`sub`) is either already linked to a Push user, or is linked by
 * an explicit act (Account, or an invite). The CMS sends no role; Push decides.
 *
 * Nothing here logs, and nothing audited carries a token, a code, a secret or an address — reason codes and user ids only.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcrypt';
import { Prisma, type User } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { env } from '../../lib/env';
import { recordAudit } from '../../lib/audit';
import { hashInviteToken } from '../../lib/invites';
import { buildAuthorizeUrl, exchangeCode, keyForKid, SsoGrantError, SsoUnavailableError } from './provider';
import { SsoVerifyError, verifyIdToken } from './verify';
import type { SsoReason } from './messages';

export const SSO_ATTEMPT_COOKIE = 'tx_push_sso';
export const SSO_ATTEMPT_COOKIE_PATH = '/api/auth/sso';
export const ATTEMPT_TTL_MS = 10 * 60 * 1000;

export type SsoPurpose = 'login' | 'link' | 'invite';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const token32 = (): string => randomBytes(32).toString('base64url');

/** Cookie attributes for the attempt cookie; shared by set and clear (`clearCookie` only matches the attributes it was written with). */
export function attemptCookieOptions() {
  return {
    httpOnly: true,
    secure: env.nodeEnv === 'production',
    sameSite: 'lax' as const,
    path: SSO_ATTEMPT_COOKIE_PATH,
    signed: true,
  };
}

/** Delete attempts past their expiry (called on each start and by the 10-minute job). */
export async function sweepSsoAttempts(now: Date = new Date()): Promise<number> {
  const r = await prisma.ssoLoginAttempt.deleteMany({ where: { expiresAt: { lt: now } } });
  return r.count;
}

/**
 * Begins an attempt: stores state/nonce/verifier for a NEW browser id (any earlier attempt of the same browser is dropped, so
 * a person who clicks twice has one live attempt) and returns the id for the cookie plus the CMS `/auth` URL.
 */
export async function beginAttempt(a: {
  purpose: SsoPurpose;
  /** link: the signed-in Push user; invite: the invite id. */
  subjectId?: string | null;
  previousBrowserId?: string | null;
  now?: Date;
}): Promise<{ browserId: string; url: string }> {
  const now = a.now ?? new Date();
  const browserId = token32();
  const state = token32();
  const nonce = token32();
  const codeVerifier = token32(); // 43 characters of base64url: inside the 43–128 RFC 7636 range
  const challenge = createHash('sha256').update(codeVerifier).digest('base64url');
  // Ask the provider first: if the CMS is unavailable nothing is stored and no cookie is set.
  const url = await buildAuthorizeUrl({ state, nonce, challenge });
  await sweepSsoAttempts(now);
  if (a.previousBrowserId) await prisma.ssoLoginAttempt.deleteMany({ where: { browserHash: sha256(a.previousBrowserId) } });
  await prisma.ssoLoginAttempt.create({
    data: {
      browserHash: sha256(browserId),
      state,
      nonce,
      codeVerifier,
      purpose: a.purpose,
      subjectId: a.subjectId ?? null,
      expiresAt: new Date(now.getTime() + ATTEMPT_TTL_MS),
    },
  });
  return { browserId, url };
}

export type CallbackQuery = { code?: unknown; state?: unknown; iss?: unknown; error?: unknown };

export type CallbackOutcome =
  | { kind: 'refused'; reason: SsoReason; purpose: SsoPurpose | null }
  | { kind: 'login'; user: User }
  | { kind: 'link'; user: User }
  | { kind: 'invite'; user: User };

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

function equalStrings(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function refuse(
  reason: SsoReason,
  purpose: SsoPurpose | null,
  audit: { code: string; userId?: string | null; ipAddress: string | null },
): Promise<CallbackOutcome> {
  await recordAudit({
    userId: audit.userId ?? null,
    action: 'SSO_LOGIN_REFUSED',
    resourceType: 'sso',
    metadata: { reason: audit.code, purpose },
    ipAddress: audit.ipAddress,
  });
  return { kind: 'refused', reason, purpose };
}

/** A verify failure → the sentence the person reads. The precise code goes to the audit row only. */
function reasonForVerify(code: SsoVerifyError['reason']): SsoReason {
  if (code === 'not_active' || code === 'amr') return 'cms_not_active';
  if (code === 'email_unverified') return 'email_unverified';
  return 'token_rejected';
}

export async function completeCallback(a: {
  /** The (signed-cookie) browser id, or null when the cookie is missing or its signature failed. */
  browserId: string | null;
  query: CallbackQuery;
  /** The Push user of the current session, if any (a `link` must finish in the session that started it). */
  currentUserId: string | null;
  ipAddress: string | null;
  now?: Date;
}): Promise<CallbackOutcome> {
  const now = a.now ?? new Date();
  const ip = a.ipAddress;

  // 1. The attempt: this browser's, unexpired, and matching `state`. Single use — deleted before anything else happens.
  if (!a.browserId) return refuse('expired', null, { code: 'no_attempt_cookie', ipAddress: ip });
  const attempt = await prisma.ssoLoginAttempt.findUnique({ where: { browserHash: sha256(a.browserId) } });
  if (!attempt || attempt.expiresAt <= now) {
    if (attempt) await prisma.ssoLoginAttempt.deleteMany({ where: { id: attempt.id } });
    return refuse('expired', (attempt?.purpose as SsoPurpose | undefined) ?? null, { code: 'attempt_expired', ipAddress: ip });
  }
  const purpose = attempt.purpose as SsoPurpose;
  const gone = await prisma.ssoLoginAttempt.deleteMany({ where: { id: attempt.id } });
  if (gone.count !== 1) return refuse('expired', purpose, { code: 'attempt_reused', ipAddress: ip });
  const state = str(a.query.state, 512);
  if (!state || !equalStrings(state, attempt.state)) return refuse('bad_response', purpose, { code: 'state_mismatch', ipAddress: ip });

  // 2. The CMS said no (the only errors it sends are access_denied, login_required, invalid_request, invalid_scope,
  //    unsupported_response_type, server_error, temporarily_unavailable). An `iss` that is present must still be ours.
  if (a.query.error !== undefined) {
    const err = str(a.query.error, 64) ?? 'unknown';
    if (a.query.iss !== undefined && a.query.iss !== env.sso.issuer) return refuse('bad_response', purpose, { code: 'iss_mismatch', ipAddress: ip });
    if (err === 'access_denied' || err === 'login_required') return refuse('access_denied', purpose, { code: `cms_${err}`, ipAddress: ip });
    if (err === 'server_error' || err === 'temporarily_unavailable') return refuse('unavailable', purpose, { code: `cms_${err}`, ipAddress: ip });
    return refuse('bad_response', purpose, { code: 'cms_error_other', ipAddress: ip });
  }

  // 3. RFC 9207 mix-up defence: the callback's `iss` is the configured issuer, character for character.
  if (a.query.iss !== env.sso.issuer) return refuse('bad_response', purpose, { code: 'iss_mismatch', ipAddress: ip });
  const code = str(a.query.code, 2048);
  if (!code) return refuse('bad_response', purpose, { code: 'no_code', ipAddress: ip });

  // 4. A link must finish in the same signed-in session that started it — checked BEFORE the code is spent.
  if (purpose === 'link' && (!a.currentUserId || a.currentUserId !== attempt.subjectId)) {
    return refuse('link_session', purpose, { code: 'link_session', userId: a.currentUserId, ipAddress: ip });
  }

  // 5. The code exchange, then every ID-token check of the contract.
  let idToken: string;
  try {
    ({ idToken } = await exchangeCode(code, attempt.codeVerifier));
  } catch (err) {
    if (err instanceof SsoGrantError) return refuse('expired', purpose, { code: 'invalid_grant', ipAddress: ip });
    if (err instanceof SsoUnavailableError) return refuse('unavailable', purpose, { code: `unavailable:${err.why}`, ipAddress: ip });
    throw err;
  }
  let claims: { sub: string; email: string | null };
  try {
    claims = await verifyIdToken(idToken, { issuer: env.sso.issuer, clientId: env.sso.clientId, nonce: attempt.nonce, now, keyFor: keyForKid });
  } catch (err) {
    if (err instanceof SsoVerifyError) return refuse(reasonForVerify(err.reason), purpose, { code: `verify:${err.reason}`, ipAddress: ip });
    if (err instanceof SsoUnavailableError) return refuse('unavailable', purpose, { code: `unavailable:${err.why}`, ipAddress: ip });
    throw err;
  }
  const iss = env.sso.issuer;

  // 6. What the token is FOR.
  if (purpose === 'login') return signIn(iss, claims, ip, now);
  if (purpose === 'link') return linkAccount(attempt.subjectId as string, iss, claims, ip, now);
  return acceptInviteViaCms(attempt.subjectId, iss, claims, ip, now);
}

async function signIn(iss: string, claims: { sub: string; email: string | null }, ip: string | null, now: Date): Promise<CallbackOutcome> {
  const user = await prisma.user.findUnique({ where: { cmsIss_cmsSub: { cmsIss: iss, cmsSub: claims.sub } } });
  // Never auto-create, never match on e-mail.
  if (!user) return refuse('not_linked', 'login', { code: 'not_linked', ipAddress: ip });
  if (!user.isActive) return refuse('user_inactive', 'login', { code: 'user_inactive', userId: user.id, ipAddress: ip });
  // A token that says `active` is the CMS's own current answer, so it also clears an earlier "no longer active" from the 10-minute check.
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: now, cmsEmail: claims.email ?? user.cmsEmail, cmsActive: true, cmsCheckedAt: now },
  });
  await recordAudit({ userId: user.id, action: 'SSO_LOGIN', resourceType: 'user', resourceId: user.id, metadata: { purpose: 'login' }, ipAddress: ip });
  return { kind: 'login', user: updated };
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

async function linkAccount(userId: string, iss: string, claims: { sub: string; email: string | null }, ip: string | null, now: Date): Promise<CallbackOutcome> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || !user.isActive) return refuse('link_session', 'link', { code: 'link_user_gone', userId, ipAddress: ip });
  const other = await prisma.user.findUnique({ where: { cmsIss_cmsSub: { cmsIss: iss, cmsSub: claims.sub } }, select: { id: true } });
  if (other && other.id !== user.id) return refuse('link_taken', 'link', { code: 'link_taken', userId: user.id, ipAddress: ip });
  if (user.cmsSub && (user.cmsIss !== iss || user.cmsSub !== claims.sub)) {
    return refuse('already_linked', 'link', { code: 'already_linked', userId: user.id, ipAddress: ip });
  }
  let updated: User;
  try {
    updated = await prisma.user.update({
      where: { id: user.id },
      data: {
        cmsIss: iss,
        cmsSub: claims.sub,
        cmsEmail: claims.email,
        cmsLinkedAt: user.cmsLinkedAt ?? now,
        cmsActive: true,
        cmsCheckedAt: now,
      },
    });
  } catch (err) {
    if (isUniqueViolation(err)) return refuse('link_taken', 'link', { code: 'link_taken_race', userId: user.id, ipAddress: ip });
    throw err;
  }
  if (!user.cmsSub) {
    await recordAudit({ userId: user.id, action: 'SSO_LINKED', resourceType: 'user', resourceId: user.id, metadata: { via: 'account' }, ipAddress: ip });
  }
  return { kind: 'link', user: updated };
}

async function acceptInviteViaCms(inviteId: string | null, iss: string, claims: { sub: string; email: string | null }, ip: string | null, now: Date): Promise<CallbackOutcome> {
  const invite = inviteId ? await prisma.userInvite.findUnique({ where: { id: inviteId } }) : null;
  if (!invite || invite.acceptedAt || invite.expiresAt <= now) return refuse('invite_invalid', 'invite', { code: 'invite_invalid', ipAddress: ip });
  // The CMS address (lower-case, already verified: `email_verified === true` was checked with the token) must be the invited one.
  if (!claims.email || claims.email !== invite.email.trim().toLowerCase()) {
    return refuse('invite_email', 'invite', { code: 'invite_email_mismatch', ipAddress: ip });
  }
  const clash = await prisma.user.findFirst({
    where: { OR: [{ email: invite.email }, { cmsIss: iss, cmsSub: claims.sub }] },
    select: { email: true, cmsSub: true },
  });
  if (clash) {
    return refuse(clash.cmsSub === claims.sub ? 'link_taken' : 'invite_invalid', 'invite', {
      code: clash.cmsSub === claims.sub ? 'link_taken' : 'invite_user_exists',
      ipAddress: ip,
    });
  }
  // `User.passwordHash` is required: an invited CMS user gets a random one nobody knows, so there is no password door until an
  // administrator resets it.
  const passwordHash = await bcrypt.hash(randomBytes(32).toString('hex'), 10);
  let user: User;
  try {
    user = await prisma.$transaction(async (tx) => {
      const claimed = await tx.userInvite.updateMany({ where: { id: invite.id, acceptedAt: null }, data: { acceptedAt: now } });
      if (claimed.count !== 1) throw new SsoVerifyError('malformed'); // lost a race for the same invite: nothing is created
      const created = await tx.user.create({
        data: {
          email: invite.email,
          passwordHash,
          role: invite.role,
          isActive: true,
          passwordResetRequired: false,
          lastLoginAt: now,
          cmsIss: iss,
          cmsSub: claims.sub,
          cmsEmail: claims.email,
          cmsLinkedAt: now,
          cmsActive: true,
          cmsCheckedAt: now,
        },
      });
      await tx.userInvite.update({ where: { id: invite.id }, data: { acceptedUserId: created.id } });
      return created;
    });
  } catch (err) {
    if (err instanceof SsoVerifyError || isUniqueViolation(err)) return refuse('invite_invalid', 'invite', { code: 'invite_race', ipAddress: ip });
    throw err;
  }
  await recordAudit({
    userId: user.id,
    action: 'USER_INVITE_ACCEPTED',
    resourceType: 'user_invite',
    resourceId: invite.id,
    metadata: { role: user.role, invitedByUserId: invite.invitedByUserId, via: 'cms' },
    ipAddress: ip,
  });
  await recordAudit({ userId: user.id, action: 'SSO_LINKED', resourceType: 'user', resourceId: user.id, metadata: { via: 'invite' }, ipAddress: ip });
  await recordAudit({ userId: user.id, action: 'SSO_LOGIN', resourceType: 'user', resourceId: user.id, metadata: { purpose: 'invite' }, ipAddress: ip });
  return { kind: 'invite', user };
}

/** The invite behind an accept link, if it can still be accepted (used by `/start?purpose=invite`). */
export async function findOpenInvite(rawToken: string, now: Date = new Date()) {
  const invite = await prisma.userInvite.findUnique({ where: { tokenHash: hashInviteToken(rawToken) } });
  if (!invite || invite.acceptedAt || invite.expiresAt <= now) return null;
  return invite;
}
