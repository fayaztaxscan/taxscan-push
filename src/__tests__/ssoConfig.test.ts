/**
 * Brief 2026-12-03-cms-sso, acceptance 1 (config half): SSO_MODE off by default; any mode other than off with a missing or malformed value
 * stays OFF and the boot line names the variable, never its value. Pure.
 */
import { parseSsoConfig, ssoBootLine, ssoUrlOk } from '../lib/env';

const FULL = {
  SSO_MODE: 'both',
  SSO_ISSUER: 'https://api.taxscan.in/oidc',
  SSO_CLIENT_ID: 'taxscan-push',
  SSO_CLIENT_SECRET: 'super-secret-value-0123456789',
} as NodeJS.ProcessEnv;

describe('parseSsoConfig', () => {
  it('is off by default and says so with one plain line', () => {
    const c = parseSsoConfig({} as NodeJS.ProcessEnv);
    expect(c.mode).toBe('off');
    expect(ssoBootLine(c)).toBe('[sso] off');
    expect(parseSsoConfig({ SSO_MODE: 'off' } as NodeJS.ProcessEnv).mode).toBe('off');
    expect(parseSsoConfig({ SSO_MODE: ' OFF ' } as NodeJS.ProcessEnv).mode).toBe('off');
  });

  it('both and sso_only with every value set are on; the registered URIs default to Push\'s', () => {
    for (const mode of ['both', 'sso_only'] as const) {
      const c = parseSsoConfig({ ...FULL, SSO_MODE: mode });
      expect(c).toMatchObject({
        mode,
        off: null,
        issuer: 'https://api.taxscan.in/oidc',
        clientId: 'taxscan-push',
        redirectUri: 'https://push.taxscan.in/api/auth/sso/callback',
        postLogoutUri: 'https://push.taxscan.in/admin/login',
      });
      expect(ssoBootLine(c)).toBe(`[sso] ${mode} (issuer https://api.taxscan.in/oidc, client taxscan-push)`);
    }
  });

  it('the registered URIs can be overridden', () => {
    const c = parseSsoConfig({ ...FULL, SSO_REDIRECT_URI: 'https://push.example/cb', SSO_POST_LOGOUT_URI: 'https://push.example/out' });
    expect(c).toMatchObject({ redirectUri: 'https://push.example/cb', postLogoutUri: 'https://push.example/out' });
  });

  it.each(['SSO_ISSUER', 'SSO_CLIENT_ID', 'SSO_CLIENT_SECRET'])('a mode on with %s missing stays off and the line names it', (name) => {
    const src = { ...FULL } as Record<string, string | undefined>;
    delete src[name];
    const c = parseSsoConfig(src as NodeJS.ProcessEnv);
    expect(c.mode).toBe('off');
    expect(c.off).toContain(name);
    const line = ssoBootLine(c);
    expect(line).toContain(name);
    expect(line.startsWith('[sso] off')).toBe(true);
  });

  it('several missing are all named; a blank value counts as missing', () => {
    const c = parseSsoConfig({ SSO_MODE: 'sso_only', SSO_ISSUER: '   ' } as NodeJS.ProcessEnv);
    expect(c.mode).toBe('off');
    expect(c.off).toContain('SSO_ISSUER');
    expect(c.off).toContain('SSO_CLIENT_ID');
    expect(c.off).toContain('SSO_CLIENT_SECRET');
  });

  it('an unknown mode, or a malformed URL, stays off (never half-on)', () => {
    expect(parseSsoConfig({ ...FULL, SSO_MODE: 'yes' }).mode).toBe('off');
    expect(ssoBootLine(parseSsoConfig({ ...FULL, SSO_MODE: 'yes' }))).toContain('SSO_MODE');
    const bad = parseSsoConfig({ ...FULL, SSO_ISSUER: 'not a url' });
    expect(bad.mode).toBe('off');
    expect(bad.off).toContain('SSO_ISSUER');
    const http = parseSsoConfig({ ...FULL, SSO_REDIRECT_URI: 'http://push.example/cb', NODE_ENV: 'production' } as NodeJS.ProcessEnv);
    expect(http.mode).toBe('off');
    expect(http.off).toContain('SSO_REDIRECT_URI');
  });

  it('the boot line never contains the secret or any value of an unset-variable failure', () => {
    for (const src of [FULL, { ...FULL, SSO_ISSUER: '' }, { ...FULL, SSO_MODE: 'nope' }, { ...FULL, SSO_ISSUER: 'x' }] as NodeJS.ProcessEnv[]) {
      expect(ssoBootLine(parseSsoConfig(src))).not.toContain('super-secret-value');
    }
    // an invalid value is named by variable only, never echoed
    expect(ssoBootLine(parseSsoConfig({ ...FULL, SSO_ISSUER: 'javascript:alert(1)' }))).not.toContain('javascript');
  });
});

describe('ssoUrlOk', () => {
  it('https always; http only on loopback and only outside production; no credentials or fragments', () => {
    expect(ssoUrlOk('https://api.taxscan.in/oidc', true)).toBe(true);
    expect(ssoUrlOk('http://127.0.0.1:4000/oidc', false)).toBe(true);
    expect(ssoUrlOk('http://localhost:4000/oidc', false)).toBe(true);
    expect(ssoUrlOk('http://127.0.0.1:4000/oidc', true)).toBe(false);
    expect(ssoUrlOk('http://api.taxscan.in/oidc', false)).toBe(false);
    expect(ssoUrlOk('https://user:pw@api.taxscan.in/oidc', true)).toBe(false);
    expect(ssoUrlOk('https://api.taxscan.in/oidc#frag', true)).toBe(false);
    expect(ssoUrlOk('ftp://api.taxscan.in', false)).toBe(false);
    expect(ssoUrlOk('', false)).toBe(false);
  });
});
