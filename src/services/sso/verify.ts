/**
 * Verifying a CMS ID token with node:crypto only — no new dependency (brief 2026-12-03-cms-sso §3, as the GA service-account JWT
 * already does). Every check of contract CMS OIDC v1 §5, every time:
 *
 *   header   `alg` is exactly RS256 (none, HS256 and everything else refused BEFORE any key is looked up), a `kid` is present and known,
 *            no `crit`
 *   signature  RSASSA-PKCS1-v1_5 / SHA-256 over `header.payload`, against the key for that `kid`
 *   payload  `iss` exact; `aud` is the client id and NO other audience; `exp` in the future and `iat` not in the future (both with
 *            at most 60 s of clock skew; `auth_time` too when present); `nonce` equals the one stored for this attempt; `sub` is a
 *            decimal string; `active === true`; `amr` includes `otp` (two-step); `email_verified === true`
 *
 * Throws `SsoVerifyError` with a short reason code (the audit reason and the log line; never the token, never a claim value).
 */

import { createPublicKey, timingSafeEqual, verify as cryptoVerify, type KeyObject } from 'node:crypto';

export type VerifyFailure =
  | 'malformed'
  | 'alg'
  | 'kid_unknown'
  | 'signature'
  | 'iss'
  | 'aud'
  | 'exp'
  | 'iat'
  | 'auth_time'
  | 'nonce'
  | 'sub'
  | 'not_active'
  | 'amr'
  | 'email_unverified';

export class SsoVerifyError extends Error {
  constructor(public readonly reason: VerifyFailure) {
    super(`id token refused: ${reason}`);
    this.name = 'SsoVerifyError';
  }
}

export const CLOCK_SKEW_SECONDS = 60;

export type IdClaims = {
  /** The CMS user id, as a string. THE key (with `iss`). */
  sub: string;
  /** Lower-cased and trimmed, or null when the CMS did not send one. Never a key, never logged. */
  email: string | null;
};

const B64URL = /^[A-Za-z0-9_-]+$/;

function decodePart(part: string): Buffer {
  if (!B64URL.test(part)) throw new SsoVerifyError('malformed');
  return Buffer.from(part, 'base64url');
}

function parseJsonObject(buf: Buffer): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new SsoVerifyError('malformed');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new SsoVerifyError('malformed');
  return v as Record<string, unknown>;
}

/** An RSA public key from one JWKS entry, or null when the entry is not a usable RS256 signing key (≥ 2048 bits). */
export function rsaKeyFromJwk(jwk: unknown): KeyObject | null {
  if (!jwk || typeof jwk !== 'object') return null;
  const j = jwk as Record<string, unknown>;
  if (j.kty !== 'RSA' || typeof j.n !== 'string' || typeof j.e !== 'string') return null;
  if (j.use !== undefined && j.use !== 'sig') return null;
  if (j.alg !== undefined && j.alg !== 'RS256') return null;
  try {
    const key = createPublicKey({ key: j as unknown as import('node:crypto').JsonWebKey, format: 'jwk' });
    if (key.asymmetricKeyType !== 'rsa') return null;
    if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) return null;
    return key;
  } catch {
    return null;
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function verifyIdToken(
  idToken: string,
  o: {
    issuer: string;
    clientId: string;
    /** The nonce stored for THIS attempt. */
    nonce: string;
    now: Date;
    /** The key for a `kid` (the provider cache re-fetches the JWKS once on an unknown one), or null. */
    keyFor: (kid: string) => Promise<KeyObject | null>;
  },
): Promise<IdClaims> {
  if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > 16_384) throw new SsoVerifyError('malformed');
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new SsoVerifyError('malformed');
  const [h, p, s] = parts;

  const header = parseJsonObject(decodePart(h));
  // The algorithm is decided by US, never by the token: anything but RS256 is refused before a key is even looked up.
  if (header.alg !== 'RS256') throw new SsoVerifyError('alg');
  if (header.crit !== undefined) throw new SsoVerifyError('alg');
  if (typeof header.kid !== 'string' || header.kid.length === 0 || header.kid.length > 256) throw new SsoVerifyError('kid_unknown');
  const key = await o.keyFor(header.kid);
  if (!key) throw new SsoVerifyError('kid_unknown');

  const signature = decodePart(s);
  let good = false;
  try {
    good = cryptoVerify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, signature);
  } catch {
    good = false;
  }
  if (!good) throw new SsoVerifyError('signature');

  const c = parseJsonObject(decodePart(p));
  const nowSec = Math.floor(o.now.getTime() / 1000);

  if (typeof c.iss !== 'string' || c.iss !== o.issuer) throw new SsoVerifyError('iss');
  // `aud` is the client id and nothing else: a token minted for another client (or for several) is refused.
  const aud = c.aud;
  if (typeof aud === 'string') {
    if (aud !== o.clientId) throw new SsoVerifyError('aud');
  } else if (Array.isArray(aud)) {
    if (aud.length !== 1 || aud[0] !== o.clientId) throw new SsoVerifyError('aud');
  } else {
    throw new SsoVerifyError('aud');
  }
  if (typeof c.exp !== 'number' || !Number.isFinite(c.exp) || c.exp + CLOCK_SKEW_SECONDS <= nowSec) throw new SsoVerifyError('exp');
  if (typeof c.iat !== 'number' || !Number.isFinite(c.iat) || c.iat - CLOCK_SKEW_SECONDS > nowSec) throw new SsoVerifyError('iat');
  if (c.auth_time !== undefined && (typeof c.auth_time !== 'number' || !Number.isFinite(c.auth_time) || c.auth_time - CLOCK_SKEW_SECONDS > nowSec)) {
    throw new SsoVerifyError('auth_time');
  }
  if (typeof c.nonce !== 'string' || !safeEqual(c.nonce, o.nonce)) throw new SsoVerifyError('nonce');
  // The CMS user id is a decimal string (staff-sync `cmsUserId`); anything else is not an id we may bind a session to.
  if (typeof c.sub !== 'string' || !/^[0-9]{1,18}$/.test(c.sub)) throw new SsoVerifyError('sub');
  if (c.active !== true) throw new SsoVerifyError('not_active');
  if (!Array.isArray(c.amr) || !c.amr.includes('otp')) throw new SsoVerifyError('amr');
  if (c.email_verified !== true) throw new SsoVerifyError('email_unverified');

  const email = typeof c.email === 'string' && c.email.trim() !== '' ? c.email.trim().toLowerCase() : null;
  return { sub: c.sub, email };
}
