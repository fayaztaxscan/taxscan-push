import {
  cmsCellState,
  firstQuery,
  loadMethods,
  loginRefusalMessage,
  parseMethods,
  safeRedirectTo,
  showCmsColumn,
  splitAtSign,
  ssoErrorSentence,
  ssoInviteUrl,
  ssoStartUrl,
  unlinkDescription,
  SSO_OFF,
} from '../../admin/src/composables/ssoView';
import { useAuth } from '../../admin/src/composables/useAuth';

/**
 * "Sign in with Taxscan CMS", the screens' pure logic (admin/src/composables/ssoView.ts) and the two places useAuth reads it
 * (login's two 403 sentences, logout's redirectTo). The sentences are the SERVER's: these tests use stand-in text, and the point
 * is that the SPA looks them up by code and never invents one. Whatever the screens show is checked in a browser, not here.
 */

const METHODS_BOTH = {
  sso: 'both',
  messages: { not_linked: 'Not linked sentence.', unavailable: 'Unavailable sentence.', expired: 'Expired sentence.' },
};

describe('parseMethods: anything but both / sso_only is off', () => {
  it('reads both and sso_only with their sentences', () => {
    expect(parseMethods(METHODS_BOTH)).toEqual({ mode: 'both', messages: METHODS_BOTH.messages });
    expect(parseMethods({ sso: 'sso_only', messages: { a: 'b' } })).toEqual({ mode: 'sso_only', messages: { a: 'b' } });
  });
  it.each([
    ['off', { sso: 'off' }],
    ['an unknown mode', { sso: 'always' }],
    ['null', null],
    ['an array', ['both']],
    ['a string', 'both'],
    ['no sso key', {}],
  ])('%s → off, no sentences', (_n, raw) => {
    expect(parseMethods(raw)).toEqual(SSO_OFF);
  });
  it('drops sentences that are not non-empty strings, and tolerates a missing messages object', () => {
    expect(parseMethods({ sso: 'both', messages: { ok: 'Yes.', empty: '', num: 4, nul: null } })).toEqual({ mode: 'both', messages: { ok: 'Yes.' } });
    expect(parseMethods({ sso: 'both' })).toEqual({ mode: 'both', messages: {} });
    expect(parseMethods({ sso: 'both', messages: 'x' })).toEqual({ mode: 'both', messages: {} });
  });
});

describe('ssoErrorSentence: the code is looked up in the server messages', () => {
  const both = parseMethods(METHODS_BOTH);
  it('returns the sentence for a known code (also when vue-router gives an array)', () => {
    expect(ssoErrorSentence(both, 'not_linked')).toBe('Not linked sentence.');
    expect(ssoErrorSentence(both, ['expired', 'not_linked'])).toBe('Expired sentence.');
  });
  it('returns null for an unknown code, a missing one, an inherited property name, or when the feature is off', () => {
    expect(ssoErrorSentence(both, 'made_up')).toBeNull();
    expect(ssoErrorSentence(both, undefined)).toBeNull();
    expect(ssoErrorSentence(both, '')).toBeNull();
    expect(ssoErrorSentence(both, 'constructor')).toBeNull();
    expect(ssoErrorSentence(both, '__proto__')).toBeNull();
    expect(ssoErrorSentence({ mode: 'off', messages: both.messages }, 'not_linked')).toBeNull();
    expect(ssoErrorSentence(SSO_OFF, 'not_linked')).toBeNull();
  });
});

describe('firstQuery', () => {
  it('takes the first non-empty string', () => {
    expect(firstQuery('a')).toBe('a');
    expect(firstQuery(['b', 'c'])).toBe('b');
    expect(firstQuery('')).toBeNull();
    expect(firstQuery(null)).toBeNull();
    expect(firstQuery(undefined)).toBeNull();
    expect(firstQuery(7)).toBeNull();
  });
});

describe('loginRefusalMessage: only the two 403 codes carry the server sentence', () => {
  it('shows the message of sso_required and cms_deactivated', () => {
    expect(loginRefusalMessage(403, { error: 'sso_required', message: 'Use the CMS.' })).toBe('Use the CMS.');
    expect(loginRefusalMessage(403, { error: 'cms_deactivated', message: 'Ask an administrator.' })).toBe('Ask an administrator.');
  });
  it('keeps today\'s wording (null) for any other 403, another status, or a body without a message', () => {
    expect(loginRefusalMessage(403, { error: 'forbidden', message: 'x' })).toBeNull();
    expect(loginRefusalMessage(403, { error: 'sso_required' })).toBeNull();
    expect(loginRefusalMessage(403, { error: 'sso_required', message: '' })).toBeNull();
    expect(loginRefusalMessage(403, null)).toBeNull();
    expect(loginRefusalMessage(401, { error: 'sso_required', message: 'x' })).toBeNull();
  });
});

describe('safeRedirectTo: only http:// or https:// strings', () => {
  it('accepts a CMS end-of-session address', () => {
    expect(safeRedirectTo('https://api.taxscan.in/oidc/session/end?client_id=a&state=b')).toBe('https://api.taxscan.in/oidc/session/end?client_id=a&state=b');
    expect(safeRedirectTo('http://127.0.0.1:4000/session/end')).toBe('http://127.0.0.1:4000/session/end');
  });
  it.each([
    ['javascript:', 'javascript:alert(1)'],
    ['a relative path', '/admin/login'],
    ['a protocol-relative address', '//evil.test/x'],
    ['data:', 'data:text/html,<b>x</b>'],
    ['empty', ''],
    ['with a space', 'https://a.test/x y'],
    ['not a string', { redirectTo: 'https://a.test' }],
    ['null', null],
  ])('refuses %s', (_n, v) => {
    expect(safeRedirectTo(v)).toBeNull();
  });
});

describe('the Users CMS cell', () => {
  const base = { linkedAt: null, checkedAt: null };
  it('three states: linked, not linked, "CMS says not active"', () => {
    expect(cmsCellState({ ...base, linked: true, email: 'a@x.test', active: true })).toBe('linked');
    expect(cmsCellState({ ...base, linked: true, email: 'a@x.test', active: null })).toBe('linked'); // never checked is not "not active"
    expect(cmsCellState({ ...base, linked: true, email: 'a@x.test', active: false })).toBe('cms_inactive');
    expect(cmsCellState({ ...base, linked: false, email: null, active: null })).toBe('not_linked');
  });
  it('an unlinked row is "not linked" whatever `active` says, and a missing cms is not linked', () => {
    expect(cmsCellState({ ...base, linked: false, email: null, active: false })).toBe('not_linked');
    expect(cmsCellState(undefined)).toBe('not_linked');
    expect(cmsCellState(null)).toBe('not_linked');
  });
  it('the column shows only while the feature is on', () => {
    expect(showCmsColumn('both')).toBe(true);
    expect(showCmsColumn('sso_only')).toBe(true);
    expect(showCmsColumn('off')).toBe(false);
    expect(showCmsColumn(undefined)).toBe(false);
  });
  it('the Unlink confirmation says what it does; with "not active" it also gives back the password', () => {
    const plain = unlinkDescription({ ...base, linked: true, email: 'a@x.test', active: true });
    const inactive = unlinkDescription({ ...base, linked: true, email: 'a@x.test', active: false });
    expect(plain).toMatch(/link their account again/);
    expect(plain).not.toMatch(/password/);
    expect(inactive.startsWith(plain)).toBe(true);
    expect(inactive).toMatch(/password sign-in/);
  });
});

describe('splitAtSign: where a narrow cell may wrap an address', () => {
  it('splits before the @ and keeps every character', () => {
    expect(splitAtSign('inactive.person@taxscan.test')).toEqual(['inactive.person', '@taxscan.test']);
    expect(splitAtSign('a@b@c.test')).toEqual(['a', '@b@c.test']);
    expect(splitAtSign('x'.repeat(5))).toEqual(['xxxxx', '']);
    expect(splitAtSign('@weird')).toEqual(['@weird', '']);
    expect(splitAtSign('')).toEqual(['', '']);
    const e = 'long.name@sub.domain.test';
    expect(splitAtSign(e).join('')).toBe(e);
  });
});

describe('the browser doors', () => {
  it('login and link are fixed addresses; the invite token is encoded', () => {
    expect(ssoStartUrl('login')).toBe('/api/auth/sso/start?purpose=login');
    expect(ssoStartUrl('link')).toBe('/api/auth/sso/start?purpose=link');
    expect(ssoInviteUrl('a b&c=d/e')).toBe('/api/auth/sso/start?purpose=invite&token=a%20b%26c%3Dd%2Fe');
  });
});

type Fake = { status?: number; json?: () => Promise<unknown>; throws?: Error };
const realFetch = globalThis.fetch;
function fakeFetch(map: Record<string, Fake>, calls: Array<{ url: string; init?: RequestInit }>): void {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = map[url];
    if (!r) throw new Error(`no fake reply for ${url}`);
    if (r.throws) throw r.throws;
    const status = r.status ?? 200;
    return { ok: status < 400, status, json: r.json ?? (async () => ({})) } as unknown as Response;
  }) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('loadMethods: any failure is "off"', () => {
  it('reads GET /api/auth/methods', async () => {
    const calls: Array<{ url: string }> = [];
    fakeFetch({ '/api/auth/methods': { json: async () => METHODS_BOTH } }, calls);
    await expect(loadMethods()).resolves.toEqual({ mode: 'both', messages: METHODS_BOTH.messages });
    expect(calls.map((c) => c.url)).toEqual(['/api/auth/methods']);
  });
  it.each([
    ['a 500', { status: 500 }],
    ['a network error', { throws: new Error('socket hang up') }],
    ['a body that is not JSON', { json: async () => { throw new SyntaxError('Unexpected token <'); } }],
    ['the off answer', { json: async () => ({ sso: 'off' }) }],
  ] as [string, Fake][])('%s → off', async (_n, reply) => {
    fakeFetch({ '/api/auth/methods': reply }, []);
    await expect(loadMethods()).resolves.toEqual(SSO_OFF);
  });
  it('a request that never answers is abandoned after the timeout and reads as off', async () => {
    globalThis.fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as typeof fetch;
    await expect(loadMethods(20)).resolves.toEqual(SSO_OFF);
  });
});

describe('useAuth: the two login 403s and the logout redirect', () => {
  it('login: sso_required and cms_deactivated show the server sentence as a 403 AuthError', async () => {
    const auth = useAuth();
    fakeFetch({ '/api/auth/login': { status: 403, json: async () => ({ error: 'sso_required', message: 'Use the CMS.' }) } }, []);
    await expect(auth.login('a@x.test', 'pw')).rejects.toMatchObject({ status: 403, message: 'Use the CMS.' });
    fakeFetch({ '/api/auth/login': { status: 403, json: async () => ({ error: 'cms_deactivated', message: 'Ask an administrator.' }) } }, []);
    await expect(auth.login('a@x.test', 'pw')).rejects.toMatchObject({ status: 403, message: 'Ask an administrator.' });
  });
  it('login: any other 403 keeps today\'s wording; 401 is unchanged', async () => {
    const auth = useAuth();
    fakeFetch({ '/api/auth/login': { status: 403, json: async () => ({ error: 'forbidden' }) } }, []);
    await expect(auth.login('a@x.test', 'pw')).rejects.toMatchObject({ status: 403, message: 'Login failed. Please try again.' });
    fakeFetch({ '/api/auth/login': { status: 403, json: async () => { throw new SyntaxError('x'); } } }, []);
    await expect(auth.login('a@x.test', 'pw')).rejects.toMatchObject({ status: 403, message: 'Login failed. Please try again.' });
    fakeFetch({ '/api/auth/login': { status: 401 } }, []);
    await expect(auth.login('a@x.test', 'pw')).rejects.toMatchObject({ status: 401, message: 'Incorrect email or password' });
  });

  const SIGNED_IN = { id: 'u1', email: 'a@x.test', role: 'PUBLISHER', lastLoginAt: null, passwordResetRequired: false };
  async function signedIn(auth: ReturnType<typeof useAuth>): Promise<void> {
    fakeFetch({ '/api/auth/me': { json: async () => SIGNED_IN } }, []);
    await auth.checkSession();
    expect(auth.isAuthed.value).toBe(true);
  }
  it('logout: a 200 {redirectTo} gives the address back (and the user is cleared); a 204 gives null', async () => {
    const auth = useAuth();
    await signedIn(auth);
    fakeFetch({ '/api/auth/logout': { status: 200, json: async () => ({ redirectTo: 'https://cms.test/session/end?state=s' }) } }, []);
    await expect(auth.logout()).resolves.toBe('https://cms.test/session/end?state=s');
    expect(auth.user.value).toBeNull();

    await signedIn(auth);
    fakeFetch({ '/api/auth/logout': { status: 204 } }, []);
    await expect(auth.logout()).resolves.toBeNull();
    expect(auth.user.value).toBeNull();
  });
  it('logout: an unsafe redirectTo, a body that is not JSON, or a network error → null; the user is cleared every time', async () => {
    const auth = useAuth();
    const cases: Fake[] = [
      { status: 200, json: async () => ({ redirectTo: 'javascript:alert(1)' }) },
      { status: 200, json: async () => ({ redirectTo: '/admin/login' }) },
      { status: 200, json: async () => ({}) },
      { status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } },
      { throws: new Error('socket hang up') },
    ];
    for (const reply of cases) {
      await signedIn(auth);
      fakeFetch({ '/api/auth/logout': reply }, []);
      await expect(auth.logout()).resolves.toBeNull();
      expect(auth.user.value).toBeNull();
    }
  });
  it('logout posts to /api/auth/logout with the cookie', async () => {
    const auth = useAuth();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    fakeFetch({ '/api/auth/logout': { status: 204 } }, calls);
    await auth.logout();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/auth/logout');
    expect(calls[0].init).toMatchObject({ method: 'POST', credentials: 'include' });
  });
});
