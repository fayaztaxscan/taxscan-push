/**
 * An in-process fake of the CMS OIDC provider (contract CMS OIDC v1) for the "Sign in with Taxscan CMS" tests (brief
 * 2026-12-03-cms-sso). A real HTTP server on 127.0.0.1 that serves discovery, the JWKS (a freshly generated RSA key), `/token` and
 * `/status`, and a stand-in for the person's visit to `/auth` (`authorize()`): it checks what the relying party asked for the way the
 * real provider does (client id, exact redirect URI, S256 PKCE, state + nonce present) and answers with the callback URL.
 *
 * Every value is FAKE. Nothing here talks to a real provider.
 */

import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';

export type SigningKey = { kid: string; privateKey: KeyObject; publicKey: KeyObject; jwk: JsonWebKey & { kid: string } };

export function makeSigningKey(kid: string, bits = 2048): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: bits });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' } as JsonWebKey & { kid: string };
  return { kid, privateKey, publicKey, jwk };
}

const b64u = (v: string | Buffer): string => Buffer.from(v).toString('base64url');

export type MintOptions = {
  /** Merged over the good claims. */
  claims?: Record<string, unknown>;
  /** Claims left out entirely. */
  omit?: string[];
  alg?: string;
  /** `null` = no `kid` in the header. */
  kid?: string | null;
  signWith?: SigningKey;
  header?: Record<string, unknown>;
};

/** A compact JWT. `alg: 'none'` leaves the signature empty; `HS256` is signed with a throwaway HMAC key; anything else RS256-signs. */
export function mintJwt(key: SigningKey, payload: Record<string, unknown>, o: MintOptions = {}): string {
  const alg = o.alg ?? 'RS256';
  const header: Record<string, unknown> = { alg, typ: 'JWT', ...(o.kid === null ? {} : { kid: o.kid ?? key.kid }), ...(o.header ?? {}) };
  const body = { ...payload, ...(o.claims ?? {}) };
  for (const k of o.omit ?? []) delete body[k];
  const signingInput = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(body))}`;
  if (alg === 'none') return `${signingInput}.`;
  if (alg === 'HS256') return `${signingInput}.${createHmac('sha256', 'any-secret').update(signingInput).digest('base64url')}`;
  const signer = o.signWith ?? key;
  return `${signingInput}.${cryptoSign('RSA-SHA256', Buffer.from(signingInput), signer.privateKey).toString('base64url')}`;
}

export type AuthorizeOptions = {
  sub?: string;
  email?: string;
  emailVerified?: boolean;
  mint?: MintOptions;
  /** The CMS redirects back with `error=<this>` instead of a code. */
  error?: string;
  /** Replace the `state` on the way back (a forged / wrong one). */
  state?: string | null;
  /** Replace the `iss` on the way back; `null` leaves it out. */
  iss?: string | null;
};

type CodeRecord = { nonce: string; challenge: string; redirectUri: string; sub: string; email: string; emailVerified: boolean; mint?: MintOptions; used: boolean };

export type RecordedCall = { method: string; path: string; basicOk: boolean | null; subs?: string[] };

export class FakeCms {
  readonly clientId = 'taxscan-push';
  readonly clientSecret = 'fake-client-secret-0123456789abcdef';
  readonly redirectUri: string;
  readonly postLogoutUri: string;
  /**
   * Browser mode (the demo server, not the tests): when set, a visit to `/auth` completes at once as this person — like a provider
   * session that is already signed in — and `/session/end` redirects back to the post-logout URI. Null = `/auth` is a 404.
   */
  browserSignIn: AuthorizeOptions | null = null;
  keys: SigningKey[] = [makeSigningKey('key-1')];
  /** What `/status` answers per sub; `statusDefault` for a sub not in the map. */
  statusActive = new Map<string, boolean>();
  statusDefault = true;
  statusMode: 'ok' | '503' | '429' | 'html' | 'garbage' | 'short' | 'hang' | '401' = 'ok';
  tokenMode: 'ok' | '503' | 'html' | '401' = 'ok';
  discoveryMode: 'ok' | '404' | 'html' | 'wrong_issuer' = 'ok';
  calls: RecordedCall[] = [];
  private codes = new Map<string, CodeRecord>();
  private sockets = new Set<Socket>();
  private server: http.Server;
  port = 0;

  private constructor(appOrigin: string) {
    this.redirectUri = `${appOrigin}/api/auth/sso/callback`;
    this.postLogoutUri = `${appOrigin}/admin/login`;
    this.server = http.createServer((req, res) => void this.handle(req, res));
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
  }

  /** `appOrigin` = where the relying party (Push) is reachable by the browser; it fixes the registered redirect / post-logout URIs. */
  static async start(o: { appOrigin?: string } = {}): Promise<FakeCms> {
    const f = new FakeCms(o.appOrigin ?? 'http://127.0.0.1:3999');
    await new Promise<void>((r) => f.server.listen(0, '127.0.0.1', r));
    f.port = (f.server.address() as AddressInfo).port;
    return f;
  }

  get issuer(): string {
    return `http://127.0.0.1:${this.port}/oidc`;
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  callsTo(path: string): RecordedCall[] {
    return this.calls.filter((c) => c.path === path);
  }

  /** The person's visit to `/auth`, completed at the CMS: returns the callback URL the browser is sent to. */
  authorize(authUrl: string, o: AuthorizeOptions = {}): string {
    const u = new URL(authUrl);
    const p = u.searchParams;
    const must = (cond: boolean, what: string) => {
      if (!cond) throw new Error(`fake CMS /auth: ${what}`);
    };
    must(u.origin + u.pathname === `${this.issuer}/auth`, 'wrong authorization endpoint');
    must(p.get('client_id') === this.clientId, 'client_id');
    must(p.get('redirect_uri') === this.redirectUri, 'redirect_uri is not the exact registered one');
    must(p.get('response_type') === 'code', 'response_type');
    must(p.get('scope') === 'openid email', 'scope');
    must(p.get('code_challenge_method') === 'S256', 'code_challenge_method');
    const state = p.get('state');
    const nonce = p.get('nonce');
    const challenge = p.get('code_challenge');
    must(!!state && !!nonce && !!challenge, 'state / nonce / code_challenge missing');
    const back = new URL(this.redirectUri);
    const sentState = o.state === undefined ? (state as string) : o.state;
    if (o.error) {
      back.searchParams.set('error', o.error);
    } else {
      const code = randomBytes(24).toString('base64url');
      this.codes.set(code, {
        nonce: nonce as string,
        challenge: challenge as string,
        redirectUri: this.redirectUri,
        sub: o.sub ?? '4821',
        email: o.email ?? 'person@taxscan.test',
        emailVerified: o.emailVerified ?? true,
        mint: o.mint,
        used: false,
      });
      back.searchParams.set('code', code);
    }
    if (sentState !== null) back.searchParams.set('state', sentState);
    const iss = o.iss === undefined ? this.issuer : o.iss;
    if (iss !== null) back.searchParams.set('iss', iss);
    return back.toString();
  }

  private basicOk(req: http.IncomingMessage): boolean {
    const h = req.headers.authorization ?? '';
    const m = /^Basic (.+)$/.exec(h);
    if (!m) return false;
    const [id, secret] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
    return decodeURIComponent(id) === this.clientId && decodeURIComponent(secret ?? '') === this.clientSecret;
  }

  private json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.issuer);
    const path = url.pathname.replace(/^\/oidc/, '') || '/';
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const rec: RecordedCall = { method: req.method ?? 'GET', path, basicOk: path === '/token' || path === '/status' ? this.basicOk(req) : null };
    this.calls.push(rec);

    if (path === '/.well-known/openid-configuration') {
      if (this.discoveryMode === '404') return this.json(res, 404, { error: 'not_found' });
      if (this.discoveryMode === 'html') {
        res.writeHead(503, { 'content-type': 'text/html' });
        return void res.end('<html>Cloudflare</html>');
      }
      return this.json(res, 200, {
        issuer: this.discoveryMode === 'wrong_issuer' ? 'https://elsewhere.example/oidc' : this.issuer,
        authorization_endpoint: `${this.issuer}/auth`,
        token_endpoint: `${this.issuer}/token`,
        jwks_uri: `${this.issuer}/jwks`,
        userinfo_endpoint: `${this.issuer}/me`,
        end_session_endpoint: `${this.issuer}/session/end`,
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (path === '/jwks') return this.json(res, 200, { keys: this.keys.map((k) => k.jwk) });

    if (path === '/auth' && req.method === 'GET' && this.browserSignIn) {
      let location: string;
      try {
        location = this.authorize(`${this.issuer}/auth${url.search}`, this.browserSignIn);
      } catch {
        return this.json(res, 400, { error: 'invalid_request' });
      }
      res.writeHead(302, { location });
      return void res.end();
    }
    if (path === '/session/end' && req.method === 'GET' && this.browserSignIn) {
      // Contract §8: the no-hint form needs a valid client_id and the EXACT registered post-logout URI.
      if (url.searchParams.get('client_id') !== this.clientId || url.searchParams.get('post_logout_redirect_uri') !== this.postLogoutUri) {
        return this.json(res, 400, { error: 'invalid_request' });
      }
      const back = new URL(this.postLogoutUri);
      const st = url.searchParams.get('state');
      if (st) back.searchParams.set('state', st);
      res.writeHead(302, { location: back.toString() });
      return void res.end();
    }

    if (path === '/token' && req.method === 'POST') {
      if (this.tokenMode === '503') return this.json(res, 503, { error: 'temporarily_unavailable' }, { 'retry-after': '5' });
      if (this.tokenMode === 'html') {
        res.writeHead(502, { 'content-type': 'text/html' });
        return void res.end('<html>Bad gateway</html>');
      }
      if (this.tokenMode === '401' || !rec.basicOk) return this.json(res, 401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic' });
      const f = new URLSearchParams(raw);
      const rc = this.codes.get(f.get('code') ?? '');
      if (f.get('grant_type') !== 'authorization_code') return this.json(res, 400, { error: 'unsupported_grant_type' });
      if (!rc || rc.used) return this.json(res, 400, { error: 'invalid_grant' });
      rc.used = true;
      const challenge = createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url');
      if (f.get('redirect_uri') !== rc.redirectUri || challenge !== rc.challenge) return this.json(res, 400, { error: 'invalid_grant' });
      const now = Math.floor(Date.now() / 1000);
      const payload = {
        iss: this.issuer,
        aud: this.clientId,
        sub: rc.sub,
        exp: now + 300,
        iat: now,
        auth_time: now - 5,
        nonce: rc.nonce,
        amr: ['pwd', 'otp'],
        email: rc.email,
        email_verified: rc.emailVerified,
        active: true,
      };
      return this.json(res, 200, {
        access_token: 'FAKE-access-token',
        token_type: 'Bearer',
        expires_in: 300,
        id_token: mintJwt(this.keys[0], payload, rc.mint),
        scope: 'openid email',
      });
    }

    if (path === '/status' && req.method === 'POST') {
      let subs: string[] = [];
      try {
        subs = (JSON.parse(raw) as { subs: string[] }).subs;
      } catch {
        subs = [];
      }
      rec.subs = subs;
      if (this.statusMode === 'hang') return; // never answers; the caller's timeout decides
      if (this.statusMode === '401' || !rec.basicOk) return this.json(res, 401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic' });
      if (this.statusMode === '503') return this.json(res, 503, { error: 'temporarily_unavailable' }, { 'retry-after': '30' });
      if (this.statusMode === '429') return this.json(res, 429, { error: 'temporarily_unavailable' }, { 'retry-after': '30' });
      if (this.statusMode === 'html') {
        res.writeHead(502, { 'content-type': 'text/html' });
        return void res.end('<html>Bad gateway</html>');
      }
      if (this.statusMode === 'garbage') return this.json(res, 200, { nope: true });
      const answers = subs.map((sub) => ({ sub, active: this.statusActive.get(sub) ?? this.statusDefault }));
      return this.json(res, 200, this.statusMode === 'short' ? answers.slice(0, -1) : answers);
    }

    return this.json(res, 404, { error: 'not_found' });
  }
}

/** A good set of claims for the unit tests of the verifier. */
export function goodClaims(o: { issuer: string; clientId: string; nonce: string; now?: Date }): Record<string, unknown> {
  const now = Math.floor((o.now ?? new Date()).getTime() / 1000);
  return {
    iss: o.issuer,
    aud: o.clientId,
    sub: '4821',
    exp: now + 300,
    iat: now,
    auth_time: now - 5,
    nonce: o.nonce,
    amr: ['pwd', 'otp'],
    email: 'person@taxscan.test',
    email_verified: true,
    active: true,
  };
}
