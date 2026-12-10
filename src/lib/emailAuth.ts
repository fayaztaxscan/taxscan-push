/**
 * Helpers for the two e-mail sign-in doors (brief 2026-12-10-forgot-password-email-code): "Forgot password?" (a reset link) and
 * "Email me a code" (a 6-digit sign-in code). Pure pieces only — the routes are in `routes/emailAuth.ts`.
 *
 * Storage rule, same as sessions and invites: what the person receives (the link's token, the code) is never stored, only a hash of it —
 * the token's SHA-256, the code's HMAC (session secret + user id, so a database read alone cannot try the 1,000,000 codes offline).
 */

import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { env } from './env';
import { prisma } from './prisma';

/** A reset link is valid 30 minutes and works once. */
export const RESET_TOKEN_TTL_MS = 30 * 60_000;
/** A sign-in code is valid 10 minutes, works once and dies after 5 wrong tries. */
export const LOGIN_CODE_TTL_MS = 10 * 60_000;
export const LOGIN_CODE_MAX_WRONG = 5;
/** Sends per e-mail address / per client address, per hour (each door counts its own). */
export const SENDS_PER_EMAIL_PER_HOUR = 5;
export const SENDS_PER_IP_PER_HOUR = 20;
/** Code checks / reset-link checks per client address per 10 minutes. */
export const VERIFIES_PER_IP = 30;
export const VERIFY_WINDOW_MS = 10 * 60_000;
export const SEND_WINDOW_MS = 3_600_000;
/** Spent and expired rows are kept this long (a little history for the audit), then swept. */
export const AUTH_TOKEN_KEEP_DAYS = 7;

export function hashResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** A fresh reset token: the raw value goes in the e-mail link only; `tokenHash` is what is stored. */
export function mintResetToken(now: Date): { token: string; tokenHash: string; expiresAt: Date } {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashResetToken(token), expiresAt: new Date(now.getTime() + RESET_TOKEN_TTL_MS) };
}

/** `<base>/admin/reset-password?token=…` — the SPA is served under /admin (same shape as the invite link). */
export function buildResetUrl(token: string, base: string): string {
  return `${base.replace(/\/+$/, '')}/admin/reset-password?token=${encodeURIComponent(token)}`;
}

/** Six digits from the system CSPRNG, leading zeros kept. */
export function newLoginCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** What the person typed, tidied: spaces and dashes dropped ("123 456" from a paste). Anything that is not six digits is not a code. */
export function normaliseLoginCode(raw: string): string | null {
  const tidy = raw.replace(/[\s-]/g, '');
  return /^\d{6}$/.test(tidy) ? tidy : null;
}

export function hashLoginCode(userId: string, code: string): string {
  return createHmac('sha256', env.sessionCookieSecret).update(`login-code:${userId}:${code}`).digest('hex');
}

/** Constant-time comparison of two hex digests. */
export function sameDigest(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * A small in-memory sliding-window counter: `take(key, limit, windowMs)` records one hit and says whether it was within the limit.
 * Keys are hashes or client buckets, never an address. A restart forgets the counts (one process, short windows — the same trade
 * express-rate-limit's default store makes). Bounded: when it grows large it drops expired keys first, then the oldest.
 */
export class WindowCounter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly maxKeys = 20_000) {}

  take(key: string, limit: number, windowMs: number, now: number): boolean {
    const fresh = (this.hits.get(key) ?? []).filter((t) => t > now - windowMs);
    if (fresh.length >= limit) {
      this.hits.set(key, fresh);
      return false;
    }
    fresh.push(now);
    this.hits.set(key, fresh);
    if (this.hits.size > this.maxKeys) this.prune(now, windowMs);
    return true;
  }

  private prune(now: number, windowMs: number): void {
    for (const [k, v] of this.hits) {
      if (!v.some((t) => t > now - windowMs)) this.hits.delete(k);
    }
    // Still over (a flood of live keys): drop the oldest-inserted until it fits.
    for (const k of this.hits.keys()) {
      if (this.hits.size <= this.maxKeys) break;
      this.hits.delete(k);
    }
  }
}

/** The key one e-mail address counts under: a digest, so the counter never holds the address itself. */
export function emailBucket(door: string, email: string): string {
  return `${door}:${createHash('sha256').update(email).digest('hex')}`;
}

/** `[auth] forgot password on|off` and `[auth] email code on|off` for the boot log, plus why a door that is on cannot send. */
export function authBootLines(
  auth: { forgotPasswordEnabled: boolean; emailCodeEnabled: boolean },
  mail: { configured: boolean; linkBaseKnown: boolean },
): string[] {
  const forgot = auth.forgotPasswordEnabled
    ? `[auth] forgot password on${!mail.configured ? ' (email unavailable: no sender configured)' : !mail.linkBaseKnown ? ' (email unavailable: APP_BASE_URL not set)' : ''}`
    : '[auth] forgot password off';
  const code = auth.emailCodeEnabled
    ? `[auth] email code on${!mail.configured ? ' (email unavailable: no sender configured)' : ''}`
    : '[auth] email code off';
  return [forgot, code];
}

/** Deletes spent and expired reset tokens and sign-in codes older than the keep window. Returns the counts. */
export async function sweepAuthTokens(now: Date = new Date()): Promise<{ resetTokens: number; loginCodes: number }> {
  const cutoff = new Date(now.getTime() - AUTH_TOKEN_KEEP_DAYS * 24 * 3_600_000);
  const [tokens, codes] = await Promise.all([
    prisma.passwordResetToken.deleteMany({ where: { createdAt: { lt: cutoff } } }),
    prisma.loginCode.deleteMany({ where: { createdAt: { lt: cutoff } } }),
  ]);
  return { resetTokens: tokens.count, loginCodes: codes.count };
}
