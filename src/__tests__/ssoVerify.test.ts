/**
 * Brief 2026-12-03-cms-sso, acceptance 3 (the token half): every ID-token check of contract §5 rejects, one at a time, and a good token
 * passes. Pure: a generated RSA key, no network, no database.
 */
import { goodClaims, makeSigningKey, mintJwt, type MintOptions } from './ssoFakeCms';
import { rsaKeyFromJwk, verifyIdToken, SsoVerifyError, type VerifyFailure } from '../services/sso/verify';

const ISSUER = 'https://api.example-cms.test/oidc';
const CLIENT = 'taxscan-push';
const NONCE = 'nonce-123';
const NOW = new Date('2026-12-04T08:00:00Z');
const key = makeSigningKey('key-1');
const other = makeSigningKey('key-2');
const lookups: string[] = [];
const keyFor = async (kid: string) => {
  lookups.push(kid);
  return kid === key.kid ? rsaKeyFromJwk(key.jwk) : null;
};

const good = () => goodClaims({ issuer: ISSUER, clientId: CLIENT, nonce: NONCE, now: NOW });
const run = (o: MintOptions = {}, nonce = NONCE) =>
  verifyIdToken(mintJwt(key, good(), o), { issuer: ISSUER, clientId: CLIENT, nonce, now: NOW, keyFor });
async function reason(p: Promise<unknown>): Promise<VerifyFailure | 'passed'> {
  try {
    await p;
    return 'passed';
  } catch (e) {
    if (e instanceof SsoVerifyError) return e.reason;
    throw e;
  }
}
const sec = (d: number) => Math.floor(NOW.getTime() / 1000) + d;

beforeEach(() => {
  lookups.length = 0;
});

describe('verifyIdToken — the good token', () => {
  it('passes and returns the sub and the lower-cased e-mail', async () => {
    await expect(run({ claims: { email: '  Person@Taxscan.Test ' } })).resolves.toEqual({ sub: '4821', email: 'person@taxscan.test' });
  });
  it('an array audience of exactly the client id passes; a missing e-mail gives null', async () => {
    await expect(run({ claims: { aud: [CLIENT] }, omit: ['email'] })).resolves.toEqual({ sub: '4821', email: null });
  });
  it('up to 60 s of clock skew is allowed on exp, iat and auth_time', async () => {
    await expect(run({ claims: { exp: sec(-30), iat: sec(30), auth_time: sec(45) } })).resolves.toMatchObject({ sub: '4821' });
  });
  it('unknown claims are ignored', async () => {
    await expect(run({ claims: { sid: 'x', something_new: { a: 1 } } })).resolves.toMatchObject({ sub: '4821' });
  });
});

describe('verifyIdToken — every check rejects', () => {
  const cases: [string, MintOptions, VerifyFailure, string?][] = [
    ['wrong issuer', { claims: { iss: 'https://evil.example/oidc' } }, 'iss'],
    ['issuer with a trailing slash is not the exact string', { claims: { iss: `${ISSUER}/` } }, 'iss'],
    ['missing issuer', { omit: ['iss'] }, 'iss'],
    ['wrong audience', { claims: { aud: 'taxscan-desk' } }, 'aud'],
    ['an extra audience beside ours', { claims: { aud: [CLIENT, 'taxscan-desk'] } }, 'aud'],
    ['audience list without ours', { claims: { aud: ['taxscan-desk'] } }, 'aud'],
    ['missing audience', { omit: ['aud'] }, 'aud'],
    ['expired beyond the skew', { claims: { exp: sec(-61) } }, 'exp'],
    ['missing exp', { omit: ['exp'] }, 'exp'],
    ['iat in the future beyond the skew', { claims: { iat: sec(61) } }, 'iat'],
    ['missing iat', { omit: ['iat'] }, 'iat'],
    ['auth_time in the future beyond the skew', { claims: { auth_time: sec(120) } }, 'auth_time'],
    ['wrong nonce', { claims: { nonce: 'someone-elses' } }, 'nonce'],
    ['missing nonce', { omit: ['nonce'] }, 'nonce'],
    ['alg none', { alg: 'none' }, 'alg'],
    ['alg HS256', { alg: 'HS256' }, 'alg'],
    ['alg RS512 (only RS256 is accepted)', { alg: 'RS512' }, 'alg'],
    ['a crit header', { header: { crit: ['exp'] } }, 'alg'],
    ['no kid', { kid: null }, 'kid_unknown'],
    ['an unknown kid', { kid: 'key-404' }, 'kid_unknown'],
    ['a signature by another key under a known kid', { signWith: other }, 'signature'],
    ['active false', { claims: { active: false } }, 'not_active'],
    ['active missing', { omit: ['active'] }, 'not_active'],
    ['active as the string "true"', { claims: { active: 'true' } }, 'not_active'],
    ['amr without otp', { claims: { amr: ['pwd'] } }, 'amr'],
    ['amr missing', { omit: ['amr'] }, 'amr'],
    ['email_verified false', { claims: { email_verified: false } }, 'email_unverified'],
    ['email_verified missing', { omit: ['email_verified'] }, 'email_unverified'],
    ['a sub that is not a decimal string', { claims: { sub: 'abc' } }, 'sub'],
    ['a numeric sub', { claims: { sub: 4821 } }, 'sub'],
    ['a missing sub', { omit: ['sub'] }, 'sub'],
  ];
  it.each(cases)('%s → %s', async (_name, opts, expected) => {
    expect(await reason(run(opts))).toBe(expected);
  });

  it('an algorithm other than RS256 is refused BEFORE any key is looked up', async () => {
    await run({ alg: 'none' }).catch(() => undefined);
    await run({ alg: 'HS256' }).catch(() => undefined);
    expect(lookups).toEqual([]);
  });

  it.each([
    ['not three parts', 'a.b'],
    ['empty', ''],
    ['characters outside base64url', 'a$.b.c'],
    ['a header that is not JSON', `${Buffer.from('nope').toString('base64url')}.${Buffer.from('{}').toString('base64url')}.sig`],
    ['a payload that is an array', `${Buffer.from('{"alg":"RS256","kid":"key-1"}').toString('base64url')}.${Buffer.from('[]').toString('base64url')}.AAAA`],
  ])('malformed: %s', async (_n, token) => {
    const r = await reason(verifyIdToken(token, { issuer: ISSUER, clientId: CLIENT, nonce: NONCE, now: NOW, keyFor }));
    expect(['malformed', 'signature']).toContain(r);
  });

  it('a key under 2048 bits is not accepted as a signing key', () => {
    expect(rsaKeyFromJwk(makeSigningKey('small', 1024).jwk)).toBeNull();
    expect(rsaKeyFromJwk({ kty: 'EC', crv: 'P-256', x: 'a', y: 'b' })).toBeNull();
    expect(rsaKeyFromJwk({ ...key.jwk, use: 'enc' })).toBeNull();
    expect(rsaKeyFromJwk(key.jwk)).not.toBeNull();
  });
});
