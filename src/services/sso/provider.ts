/**
 * The CMS as a provider, seen from Push's server (brief 2026-12-03-cms-sso §3; contract CMS OIDC v1 §3, §4, §9). Everything here is
 * server-to-server: discovery, the keys, the code exchange and the background `/status` check. The browser only ever sees `/auth`
 * and `/session/end` redirects that this file builds.
 *
 *   - Discovery and the JWKS are cached for at most an hour. An unknown `kid` re-fetches the keys ONCE (at most once a minute, the
 *     contract's rule: a rotation publishes the new key 24 h before it signs with it, so a legitimate token never needs more).
 *   - "The CMS is unavailable" is anything that is not a CMS answer (a Cloudflare page, an HTML 5xx, a timeout, a connection error, a 404
 *     on discovery): `SsoUnavailableError`. Callers show one plain sentence, keep the password door, and never retry in a loop.
 *   - Redirects are never followed, bodies are size-capped, and nothing here logs a token, a code or the client secret.
 *   - The client secret goes only in the Basic header (client_secret_basic), never in a body or a URL.
 */

import type { KeyObject } from 'node:crypto';
import { env, ssoUrlOk } from '../../lib/env';
import { rsaKeyFromJwk } from './verify';

/** Tunables the tests turn (a fake provider answers in milliseconds). Production keeps the defaults. */
export const ssoTuning = {
  /** Discovery and JWKS are re-read after this long. */
  cacheTtlMs: 60 * 60 * 1000,
  /** An unknown `kid` re-fetches the JWKS at most this often (contract §3: once a minute). */
  jwksRefetchMinMs: 60 * 1000,
  /** Every provider call. */
  timeoutMs: 8_000,
};

const MAX_BODY_BYTES = 1_000_000;

/** Anything that is not a CMS answer (§9). */
export class SsoUnavailableError extends Error {
  constructor(public readonly why: string) {
    super(`cms unavailable: ${why}`);
    this.name = 'SsoUnavailableError';
  }
}

/** The CMS answered the code exchange with `invalid_grant` (expired, already used, wrong verifier, account no longer active). */
export class SsoGrantError extends Error {
  constructor() {
    super('code refused: invalid_grant');
    this.name = 'SsoGrantError';
  }
}

type Answer = { status: number; json: unknown; retryAfterSeconds: number | null };

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('body too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One provider call. Throws `SsoUnavailableError` for a transport failure; otherwise returns what the CMS answered. */
async function call(url: string, init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string }): Promise<Answer> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method,
      headers: { accept: 'application/json', ...(init.headers ?? {}) },
      body: init.body,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(ssoTuning.timeoutMs),
    });
  } catch {
    throw new SsoUnavailableError('network');
  }
  let text: string;
  try {
    text = await readCapped(res);
  } catch {
    throw new SsoUnavailableError('body');
  }
  let json: unknown = null;
  if (/json/i.test(res.headers.get('content-type') ?? '')) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  const ra = Number(res.headers.get('retry-after'));
  return { status: res.status, json, retryAfterSeconds: Number.isFinite(ra) && ra > 0 ? ra : null };
}

function issuerBase(): string {
  return env.sso.issuer.replace(/\/+$/, '');
}

/** `Authorization: Basic …` — RFC 6749 §2.3.1 form-encodes both parts first (identical for the usual URL-safe secret). */
function basicAuthorization(): string {
  const id = encodeURIComponent(env.sso.clientId);
  const secret = encodeURIComponent(env.sso.clientSecret);
  return `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
}

const production = () => env.nodeEnv === 'production';

// ─── Discovery ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export type Discovery = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  endSessionEndpoint: string | null;
};

let discoveryCache: { issuer: string; at: number; value: Discovery } | null = null;
let discoveryInflight: Promise<Discovery> | null = null;

async function fetchDiscovery(): Promise<Discovery> {
  const issuer = env.sso.issuer;
  const a = await call(`${issuerBase()}/.well-known/openid-configuration`, { method: 'GET' });
  const doc = a.json as Record<string, unknown> | null;
  if (a.status !== 200 || !doc || typeof doc !== 'object' || Array.isArray(doc)) throw new SsoUnavailableError('discovery');
  // The document must say it is THIS issuer, exactly (a different issuer on the same address is the mix-up this prevents).
  if (doc.issuer !== issuer) throw new SsoUnavailableError('discovery_issuer');
  const url = (k: string, required: boolean): string | null => {
    const v = doc[k];
    if (typeof v === 'string' && ssoUrlOk(v, production())) return v;
    if (required || v !== undefined) throw new SsoUnavailableError('discovery_endpoint');
    return null;
  };
  return {
    authorizationEndpoint: url('authorization_endpoint', true) as string,
    tokenEndpoint: url('token_endpoint', true) as string,
    jwksUri: url('jwks_uri', true) as string,
    endSessionEndpoint: url('end_session_endpoint', false),
  };
}

export async function getDiscovery(): Promise<Discovery> {
  const c = discoveryCache;
  if (c && c.issuer === env.sso.issuer && Date.now() - c.at < ssoTuning.cacheTtlMs) return c.value;
  if (discoveryInflight) return discoveryInflight;
  discoveryInflight = (async () => {
    try {
      const value = await fetchDiscovery();
      discoveryCache = { issuer: env.sso.issuer, at: Date.now(), value };
      return value;
    } finally {
      discoveryInflight = null;
    }
  })();
  return discoveryInflight;
}

// ─── Keys ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

let jwksCache: { issuer: string; at: number; keys: Map<string, KeyObject> } | null = null;
let jwksInflight: Promise<void> | null = null;

async function loadJwks(): Promise<void> {
  if (jwksInflight) return jwksInflight;
  jwksInflight = (async () => {
    try {
      const d = await getDiscovery();
      const a = await call(d.jwksUri, { method: 'GET' });
      const body = a.json as { keys?: unknown } | null;
      if (a.status !== 200 || !body || !Array.isArray(body.keys)) throw new SsoUnavailableError('jwks');
      const keys = new Map<string, KeyObject>();
      for (const jwk of body.keys) {
        const kid = (jwk as { kid?: unknown } | null)?.kid;
        if (typeof kid !== 'string' || kid.length === 0) continue;
        const key = rsaKeyFromJwk(jwk);
        if (key) keys.set(kid, key);
      }
      jwksCache = { issuer: env.sso.issuer, at: Date.now(), keys };
    } finally {
      jwksInflight = null;
    }
  })();
  return jwksInflight;
}

/** The key for a `kid`; an unknown one re-reads the JWKS once (not more than once a minute), then answers null. */
export async function keyForKid(kid: string): Promise<KeyObject | null> {
  const fresh = () => jwksCache !== null && jwksCache.issuer === env.sso.issuer && Date.now() - jwksCache.at < ssoTuning.cacheTtlMs;
  if (!fresh()) await loadJwks();
  const hit = jwksCache?.keys.get(kid);
  if (hit) return hit;
  if (jwksCache && Date.now() - jwksCache.at >= ssoTuning.jwksRefetchMinMs) {
    await loadJwks();
    return jwksCache?.keys.get(kid) ?? null;
  }
  return null;
}

// ─── The browser redirects ────────────────────────────────────────────────────────────────────────────────────────────────

/** The `/auth` redirect. `redirect_uri` is the CONFIGURED value (never built from the request's Host / X-Forwarded-*). */
export async function buildAuthorizeUrl(a: { state: string; nonce: string; challenge: string }): Promise<string> {
  const d = await getDiscovery();
  const u = new URL(d.authorizationEndpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', env.sso.clientId);
  u.searchParams.set('redirect_uri', env.sso.redirectUri);
  u.searchParams.set('scope', 'openid email');
  u.searchParams.set('state', a.state);
  u.searchParams.set('nonce', a.nonce);
  u.searchParams.set('code_challenge', a.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

/** RP-initiated logout in the no-hint form (contract §8): `client_id` + the exact registered post-logout URI + an opaque `state`. */
export async function buildEndSessionUrl(state: string): Promise<string | null> {
  const d = await getDiscovery();
  if (!d.endSessionEndpoint) return null;
  const u = new URL(d.endSessionEndpoint);
  u.searchParams.set('client_id', env.sso.clientId);
  u.searchParams.set('post_logout_redirect_uri', env.sso.postLogoutUri);
  u.searchParams.set('state', state);
  return u.toString();
}

// ─── The code exchange ────────────────────────────────────────────────────────────────────────────────────────────────────

/** `POST /token` (client_secret_basic). Returns the ID token only: the access token opens nothing we use and is dropped. */
export async function exchangeCode(code: string, codeVerifier: string): Promise<{ idToken: string }> {
  const d = await getDiscovery();
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: env.sso.redirectUri,
    code_verifier: codeVerifier,
  }).toString();
  const a = await call(d.tokenEndpoint, {
    method: 'POST',
    headers: { authorization: basicAuthorization(), 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const j = a.json as { error?: unknown; id_token?: unknown } | null;
  if (a.status === 200 && j && typeof j.id_token === 'string' && j.id_token.length > 0) return { idToken: j.id_token };
  if (a.status === 400 && j && j.error === 'invalid_grant') throw new SsoGrantError();
  // 401 invalid_client = OUR credentials are wrong (a setup fault, not the person's); 429, 5xx, HTML, anything else: not a usable answer.
  throw new SsoUnavailableError(a.status === 401 ? 'client_refused' : `token_${a.status}`);
}

// ─── The background check ─────────────────────────────────────────────────────────────────────────────────────────────────

export type StatusOutcome = { ok: true; active: Map<string, boolean> } | { ok: false; why: string };

/**
 * `POST {issuer}/status` for 1–100 distinct decimal-string subs (contract §4). All or nothing: anything but a 200 with one entry per
 * requested sub, in the order asked, is UNKNOWN (`ok:false`) and the caller changes nothing. Never throws.
 */
export async function fetchStatus(subs: string[]): Promise<StatusOutcome> {
  const unique = [...new Set(subs)];
  if (unique.length === 0 || unique.length > 100) return { ok: false, why: 'batch_size' };
  let a: Answer;
  try {
    a = await call(`${issuerBase()}/status`, {
      method: 'POST',
      headers: { authorization: basicAuthorization(), 'content-type': 'application/json' },
      body: JSON.stringify({ subs: unique }),
    });
  } catch (err) {
    return { ok: false, why: err instanceof SsoUnavailableError ? err.why : 'network' };
  }
  if (a.status !== 200) return { ok: false, why: `http_${a.status}` };
  const arr = a.json;
  if (!Array.isArray(arr) || arr.length !== unique.length) return { ok: false, why: 'bad_body' };
  const active = new Map<string, boolean>();
  for (let i = 0; i < arr.length; i++) {
    const e = arr[i] as { sub?: unknown; active?: unknown } | null;
    if (!e || e.sub !== unique[i] || typeof e.active !== 'boolean') return { ok: false, why: 'bad_body' };
    active.set(e.sub, e.active);
  }
  return { ok: true, active };
}

/** Forget everything cached (tests; also what a changed issuer does implicitly). */
export function resetSsoProviderCache(): void {
  discoveryCache = null;
  discoveryInflight = null;
  jwksCache = null;
  jwksInflight = null;
}
