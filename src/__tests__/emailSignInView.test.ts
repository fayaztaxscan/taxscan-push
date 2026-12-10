/**
 * "Forgot password?", "Email me a code" and the "Show password" eye (brief 2026-12-10-forgot-password-email-code): the screens' pure
 * logic and the places useAuth reads it. No DB, no browser. What the screens LOOK like is checked in a browser, not here.
 *
 * The sentences a refusal shows are the SERVER's (`message` in the body); these tests use stand-in text and prove the SPA shows the
 * server's own words and only falls back to a plain sentence when there are none.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { emailCodeOn, forgotPasswordOn, loadMethods, parseMethods, SSO_OFF } from '../../admin/src/composables/ssoView';
import {
  afterSignInTarget,
  BAD_EMAIL,
  checkResetLink,
  CODE_INCOMPLETE,
  CODE_LENGTH,
  codeDigits,
  codeIsComplete,
  doorCode,
  doorError,
  doorMessage,
  DoorError,
  FORGOT_OFF,
  FORGOT_SENT,
  isDeadLinkStatus,
  LINK_EXPIRED,
  LINK_INVALID,
  linkProblem,
  NETWORK_FAILED,
  parseLinkStatus,
  requestEmailCode,
  requestResetLink,
} from '../../admin/src/composables/emailSignIn';
import { emailSignInSummary } from '../../admin/src/composables/auditSummary';
import { clampCaret, inputTypeFor, readCaret, sameCaret, toggleLabel } from '../../admin/src/composables/passwordToggle';
import { useAuth } from '../../admin/src/composables/useAuth';

const ADMIN_SRC = join(__dirname, '../../admin/src');

// ---- /api/auth/methods ----------------------------------------------------------------------------------------------------------

describe('parseMethods: the two e-mail doors are on only for an exact true', () => {
  it('reads both switches with the CMS off (the usual case)', () => {
    const m = parseMethods({ sso: 'off', forgotPassword: true, emailCode: true });
    expect(m).toEqual({ mode: 'off', messages: {}, forgotPassword: true, emailCode: true });
    expect(forgotPasswordOn(m)).toBe(true);
    expect(emailCodeOn(m)).toBe(true);
  });
  it('reads each switch on its own', () => {
    const a = parseMethods({ sso: 'off', forgotPassword: true, emailCode: false });
    expect([forgotPasswordOn(a), emailCodeOn(a)]).toEqual([true, false]);
    const b = parseMethods({ sso: 'off', forgotPassword: false, emailCode: true });
    expect([forgotPasswordOn(b), emailCodeOn(b)]).toEqual([false, true]);
  });
  it('with the CMS in "both" the switches ride alongside the CMS sentences', () => {
    const m = parseMethods({ sso: 'both', messages: { not_linked: 'Nope.' }, forgotPassword: true, emailCode: true });
    expect(m).toEqual({ mode: 'both', messages: { not_linked: 'Nope.' }, forgotPassword: true, emailCode: true });
  });
  it('an answer from before this feature (no keys) is today: the CMS shape unchanged, both doors off', () => {
    expect(parseMethods({ sso: 'both', messages: { a: 'b' } })).toEqual({ mode: 'both', messages: { a: 'b' } });
    expect(parseMethods({ sso: 'off' })).toEqual(SSO_OFF);
    expect(forgotPasswordOn(parseMethods({ sso: 'off' }))).toBe(false);
    expect(emailCodeOn(parseMethods({ sso: 'off' }))).toBe(false);
  });
  it.each([
    ['the string "true"', 'true'],
    ['the number 1', 1],
    ['"yes"', 'yes'],
    ['an object', {}],
    ['null', null],
    ['an array', [true]],
  ])('%s is not on', (_n, value) => {
    const m = parseMethods({ sso: 'off', forgotPassword: value, emailCode: value });
    expect(forgotPasswordOn(m)).toBe(false);
    expect(emailCodeOn(m)).toBe(false);
  });
  it('sso_only closes both, even if a strange answer says true (the password form is closed too)', () => {
    const m = parseMethods({ sso: 'sso_only', messages: { x: 'y' }, forgotPassword: true, emailCode: true });
    expect(m).toEqual({ mode: 'sso_only', messages: { x: 'y' } });
    expect(forgotPasswordOn(m)).toBe(false);
    expect(emailCodeOn(m)).toBe(false);
  });
  it.each([['null', null], ['an array', ['both']], ['a string', 'off'], ['nothing', undefined]])('%s → off', (_n, raw) => {
    expect(parseMethods(raw)).toEqual(SSO_OFF);
  });
  it('an unknown CMS mode does not hide a door that is on', () => {
    const m = parseMethods({ sso: 'always', forgotPassword: true });
    expect(m.mode).toBe('off');
    expect(forgotPasswordOn(m)).toBe(true);
  });
});

// ---- fetch stubs ----------------------------------------------------------------------------------------------------------------

type Fake = { status?: number; body?: unknown; notJson?: boolean; throws?: Error };
const realFetch = globalThis.fetch;
function fakeFetch(map: Record<string, Fake>, calls: Array<{ url: string; init?: RequestInit }> = []): void {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = map[url];
    if (!r) throw new Error(`no fake reply for ${url}`);
    if (r.throws) throw r.throws;
    const status = r.status ?? 200;
    return {
      ok: status < 400,
      status,
      json: async () => {
        if (r.notJson) throw new SyntaxError('Unexpected token <');
        return r.body ?? {};
      },
    } as unknown as Response;
  }) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('loadMethods carries the two doors', () => {
  it('reads GET /api/auth/methods', async () => {
    fakeFetch({ '/api/auth/methods': { body: { sso: 'off', forgotPassword: true, emailCode: false } } });
    const m = await loadMethods();
    expect([forgotPasswordOn(m), emailCodeOn(m)]).toEqual([true, false]);
  });
  it('any failure is off: no link shows', async () => {
    fakeFetch({ '/api/auth/methods': { status: 500 } });
    const m = await loadMethods();
    expect([forgotPasswordOn(m), emailCodeOn(m)]).toEqual([false, false]);
  });
});

// ---- the code field -------------------------------------------------------------------------------------------------------------

describe('codeDigits: only digits, at most six', () => {
  it.each([
    ['123456', '123456'],
    ['123 456', '123456'],
    ['123-456', '123456'],
    [' 123456 ', '123456'],
    ['Code: 123456.', '123456'],
    ['12a3b45c6', '123456'],
    ['1234567890', '123456'],
    ['12', '12'],
    ['abc', ''],
    ['', ''],
    ['０１２３４５', ''], // full-width digits are not digits the server accepts
    ['١٢٣٤٥٦', ''], // nor Arabic-Indic ones
    ['012345', '012345'], // leading zeros are kept
  ])('%j → %j', (raw, want) => {
    expect(codeDigits(raw)).toBe(want);
  });
  it('anything that is not a string is empty, never a throw', () => {
    for (const x of [undefined, null, 123456, {}, [], true]) expect(codeDigits(x)).toBe('');
  });
  it('a code is complete at exactly six digits', () => {
    expect(CODE_LENGTH).toBe(6);
    expect(codeIsComplete('123456')).toBe(true);
    expect(codeIsComplete('012345')).toBe(true);
    for (const c of ['', '12345', '1234567', '12345a', '123 456', ' 123456']) expect(codeIsComplete(c)).toBe(false);
  });
  it('says what is missing in plain words', () => {
    expect(CODE_INCOMPLETE).toBe('Enter the 6-digit code from the email.');
  });
});

describe('afterSignInTarget: a forced password change first, else ?next=, else Today', () => {
  it('passwordResetRequired goes to /change-password whatever next says', () => {
    expect(afterSignInTarget({ passwordResetRequired: true }, '/queue')).toBe('/change-password');
  });
  it('uses next when there is one (also when vue-router gives an array)', () => {
    expect(afterSignInTarget({ passwordResetRequired: false }, '/queue')).toBe('/queue');
    expect(afterSignInTarget({ passwordResetRequired: false }, ['/review', '/queue'])).toBe('/review');
  });
  it('falls back to Today', () => {
    for (const next of [undefined, null, '', [], 42]) expect(afterSignInTarget({ passwordResetRequired: false }, next)).toBe('/today');
    expect(afterSignInTarget(null, undefined)).toBe('/today');
    expect(afterSignInTarget(undefined, undefined)).toBe('/today');
  });
});

// ---- the error mapping ----------------------------------------------------------------------------------------------------------

describe('doorMessage: the server sentence wins', () => {
  it('shows the server message as it is, for any status', () => {
    for (const status of [400, 401, 403, 404, 410, 429, 503]) {
      expect(doorMessage(status, { error: 'x', message: 'Server words.' }, 'fallback')).toBe('Server words.');
    }
  });
  it('ignores an empty or non-string message', () => {
    expect(doorMessage(500, { message: '' }, 'fallback')).toBe('fallback');
    expect(doorMessage(500, { message: '   ' }, 'fallback')).toBe('fallback');
    expect(doorMessage(500, { message: 7 }, 'fallback')).toBe('fallback');
    expect(doorMessage(500, null, 'fallback')).toBe('fallback');
    expect(doorMessage(500, 'Bad Gateway', 'fallback')).toBe('fallback');
  });
  it('without a message: no answer at all, a limit, or the caller fallback', () => {
    expect(doorMessage(0, null, 'fallback')).toBe(NETWORK_FAILED);
    expect(doorMessage(429, {}, 'fallback')).toMatch(/too many/i);
    expect(doorMessage(502, {}, 'fallback')).toBe('fallback');
  });
  it('doorCode reads the server error code, or null', () => {
    expect(doorCode({ error: 'rate_limited' })).toBe('rate_limited');
    for (const b of [null, {}, { error: 1 }, [], 'x']) expect(doorCode(b)).toBeNull();
  });
  it('doorError carries status, sentence and code', () => {
    const e = doorError({ status: 429, body: { error: 'rate_limited', message: 'Slow down.' } }, 'fb');
    expect(e).toBeInstanceOf(DoorError);
    expect(e).toMatchObject({ status: 429, message: 'Slow down.', code: 'rate_limited' });
  });
});

describe('requestResetLink / requestEmailCode', () => {
  it('POST the address as JSON with cookies, and resolve on the one 200', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    fakeFetch({ '/api/auth/forgot-password': { body: { ok: true } }, '/api/auth/email-code': { body: { ok: true } } }, calls);
    await expect(requestResetLink('a@x.test')).resolves.toBeUndefined();
    await expect(requestEmailCode('a@x.test')).resolves.toBeUndefined();
    expect(calls.map((c) => c.url)).toEqual(['/api/auth/forgot-password', '/api/auth/email-code']);
    for (const c of calls) {
      expect(c.init?.method).toBe('POST');
      expect(c.init?.credentials).toBe('include');
      expect(JSON.parse(String(c.init?.body))).toEqual({ email: 'a@x.test' });
    }
  });
  it('429 and 503 show the server sentence', async () => {
    fakeFetch({ '/api/auth/forgot-password': { status: 429, body: { error: 'rate_limited', message: 'Wait a while.' } } });
    await expect(requestResetLink('a@x.test')).rejects.toMatchObject({ status: 429, message: 'Wait a while.' });
    fakeFetch({ '/api/auth/email-code': { status: 503, body: { error: 'email_unavailable', message: "We can't send email right now." } } });
    await expect(requestEmailCode('a@x.test')).rejects.toMatchObject({ status: 503, message: "We can't send email right now." });
  });
  it('403 sso_required and cms-style refusals show their sentence', async () => {
    fakeFetch({ '/api/auth/email-code': { status: 403, body: { error: 'sso_required', message: 'Use the CMS.' } } });
    await expect(requestEmailCode('a@x.test')).rejects.toMatchObject({ status: 403, message: 'Use the CMS.' });
  });
  it('a 400 (the address is not an address) says so in plain words', async () => {
    fakeFetch({ '/api/auth/forgot-password': { status: 400, body: { error: 'invalid_request', issues: [] } } });
    await expect(requestResetLink('nope')).rejects.toMatchObject({ status: 400, message: BAD_EMAIL });
  });
  it('a dropped connection or a non-JSON answer reads as plain failure, never a throw of something else', async () => {
    fakeFetch({ '/api/auth/forgot-password': { throws: new Error('socket hang up') } });
    await expect(requestResetLink('a@x.test')).rejects.toMatchObject({ status: 0, message: NETWORK_FAILED });
    fakeFetch({ '/api/auth/email-code': { status: 502, notJson: true } });
    await expect(requestEmailCode('a@x.test')).rejects.toMatchObject({ status: 502 });
    expect((await requestEmailCode('a@x.test').catch((e: Error) => e.message)) as string).not.toMatch(/undefined|\[object/);
  });
  it('a 404 (the door is off here) is a refusal with a sentence, not a success', async () => {
    fakeFetch({ '/api/auth/forgot-password': { status: 404, body: { error: 'not_found' } } });
    await expect(requestResetLink('a@x.test')).rejects.toBeInstanceOf(DoorError);
  });
  it('the confirmation never says whether the address exists', () => {
    expect(FORGOT_SENT).toMatch(/^If that address belongs to a Taxscan Reach user/);
    expect(FORGOT_SENT).toMatch(/30 minutes/);
    expect(FORGOT_SENT).toMatch(/spam/i);
    expect(FORGOT_SENT).toMatch(/administrator/);
  });
});

// ---- the reset link -------------------------------------------------------------------------------------------------------------

describe('the reset link: check and the words for each state', () => {
  it('parseLinkStatus: the four known words; anything else is an invalid link', () => {
    for (const s of ['valid', 'expired', 'used'] as const) expect(parseLinkStatus({ status: s })).toBe(s);
    for (const b of [{ status: 'invalid' }, { status: 'VALID' }, { status: 1 }, {}, null, 'valid', [], { status: '' }]) {
      expect(parseLinkStatus(b)).toBe('invalid');
    }
  });
  it('checkResetLink sends the token encoded and returns the status', async () => {
    const calls: Array<{ url: string }> = [];
    fakeFetch({ '/api/auth/reset-password/check?token=a%20b%2Bc%3D': { body: { status: 'expired' } } }, calls);
    await expect(checkResetLink('a b+c=')).resolves.toBe('expired');
  });
  it('a 404 means the door is off here', async () => {
    fakeFetch({ '/api/auth/reset-password/check?token=t': { status: 404, body: { error: 'not_found' } } });
    await expect(checkResetLink('t')).resolves.toBe('unavailable');
  });
  it('a limit or a dropped connection is an error to retry, not a verdict on the link', async () => {
    fakeFetch({ '/api/auth/reset-password/check?token=t': { status: 429, body: { error: 'rate_limited', message: 'Wait a while.' } } });
    await expect(checkResetLink('t')).rejects.toMatchObject({ status: 429, message: 'Wait a while.' });
    fakeFetch({ '/api/auth/reset-password/check?token=t': { throws: new Error('offline') } });
    await expect(checkResetLink('t')).rejects.toMatchObject({ status: 0, message: NETWORK_FAILED });
  });
  it('linkProblem: expired has its own sentence; used / invalid / missing share one; valid has none', () => {
    expect(linkProblem('valid')).toBeNull();
    expect(linkProblem('expired')).toBe('This link has expired. Ask for a new one.');
    for (const s of ['used', 'invalid', 'missing'] as const) expect(linkProblem(s)).toBe("This link isn't valid any more. Ask for a new one.");
    expect(linkProblem('unavailable')).toBe(FORGOT_OFF);
    expect(LINK_EXPIRED).not.toBe(LINK_INVALID);
  });
  it('isDeadLinkStatus: 404 and 410 end the link; a refused password (400) or a limit (429) do not', () => {
    expect(isDeadLinkStatus(404)).toBe(true);
    expect(isDeadLinkStatus(410)).toBe(true);
    for (const s of [0, 200, 400, 401, 403, 429, 500, 503]) expect(isDeadLinkStatus(s)).toBe(false);
  });
});

// ---- useAuth: the two calls that open a session ---------------------------------------------------------------------------------

describe('useAuth.verifyEmailCode and useAuth.resetPassword', () => {
  const ME = { id: 'u1', email: 'a@x.test', role: 'PUBLISHER', passwordResetRequired: false, features: { whatsappQueue: true } };

  it('verify: a right code signs in like /login (user set, /me read once for the switches)', async () => {
    const auth = useAuth();
    auth.user.value = null;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    fakeFetch(
      {
        '/api/auth/email-code/verify': { body: { user: { id: 'u1', email: 'a@x.test', role: 'PUBLISHER', passwordResetRequired: false } } },
        '/api/auth/me': { body: ME },
      },
      calls,
    );
    await auth.verifyEmailCode('a@x.test', '123456');
    expect(auth.user.value).toMatchObject({ id: 'u1', features: { whatsappQueue: true } });
    expect(auth.ready.value).toBe(true);
    expect(calls.map((c) => c.url)).toEqual(['/api/auth/email-code/verify', '/api/auth/me']);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ email: 'a@x.test', code: '123456' });
  });
  it('verify: if /me fails the sign-in still stands', async () => {
    const auth = useAuth();
    auth.user.value = null;
    fakeFetch({
      '/api/auth/email-code/verify': { body: { user: { id: 'u1', email: 'a@x.test', role: 'ADMIN', passwordResetRequired: true } } },
      '/api/auth/me': { status: 500 },
    });
    await auth.verifyEmailCode('a@x.test', '123456');
    expect(auth.user.value).toMatchObject({ id: 'u1', role: 'ADMIN', passwordResetRequired: true });
  });
  it('verify: the same server sentence for a wrong, expired, used or locked code; a limit; a CMS refusal', async () => {
    const auth = useAuth();
    const bad = "That code didn't work. Check it or send a new one.";
    fakeFetch({ '/api/auth/email-code/verify': { status: 401, body: { error: 'invalid_code', message: bad } } });
    await expect(auth.verifyEmailCode('a@x.test', '000000')).rejects.toMatchObject({ status: 401, message: bad });
    fakeFetch({ '/api/auth/email-code/verify': { status: 429, body: { error: 'rate_limited', message: 'Too many tries.' } } });
    await expect(auth.verifyEmailCode('a@x.test', '000000')).rejects.toMatchObject({ status: 429, message: 'Too many tries.' });
    fakeFetch({ '/api/auth/email-code/verify': { status: 403, body: { error: 'cms_deactivated', message: 'Ask an administrator.' } } });
    await expect(auth.verifyEmailCode('a@x.test', '000000')).rejects.toMatchObject({ status: 403, message: 'Ask an administrator.' });
  });
  it('verify: a refusal leaves nobody signed in', async () => {
    const auth = useAuth();
    auth.user.value = null;
    fakeFetch({ '/api/auth/email-code/verify': { status: 401, body: { error: 'invalid_code', message: 'x' } } });
    await expect(auth.verifyEmailCode('a@x.test', '000000')).rejects.toBeDefined();
    expect(auth.user.value).toBeNull();
  });
  it('verify: no answer at all is a plain sentence', async () => {
    const auth = useAuth();
    fakeFetch({ '/api/auth/email-code/verify': { throws: new Error('offline') } });
    await expect(auth.verifyEmailCode('a@x.test', '123456')).rejects.toMatchObject({ status: 0, message: NETWORK_FAILED });
  });

  it('reset: a good password signs in (user set, /me read) and sends token + password as JSON', async () => {
    const auth = useAuth();
    auth.user.value = null;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    fakeFetch(
      {
        '/api/auth/reset-password': { body: { user: { id: 'u1', email: 'a@x.test', role: 'PUBLISHER', passwordResetRequired: false } } },
        '/api/auth/me': { body: ME },
      },
      calls,
    );
    await auth.resetPassword('tok', 'Correct-Horse-1');
    expect(auth.user.value).toMatchObject({ id: 'u1', passwordResetRequired: false });
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ token: 'tok', password: 'Correct-Horse-1' });
    expect(calls[0].init?.credentials).toBe('include');
  });
  it('reset: the password rule (400) keeps the server sentence and its status; 404 / 410 say the link is finished', async () => {
    const auth = useAuth();
    fakeFetch({ '/api/auth/reset-password': { status: 400, body: { error: 'invalid_password', message: 'Use at least 12 characters.' } } });
    await expect(auth.resetPassword('tok', 'short')).rejects.toMatchObject({ status: 400, message: 'Use at least 12 characters.' });
    fakeFetch({ '/api/auth/reset-password': { status: 404, body: { error: 'invalid_token', message: LINK_INVALID } } });
    await expect(auth.resetPassword('tok', 'x')).rejects.toMatchObject({ status: 404, message: LINK_INVALID });
    fakeFetch({ '/api/auth/reset-password': { status: 410, body: { error: 'expired', message: LINK_EXPIRED } } });
    await expect(auth.resetPassword('tok', 'x')).rejects.toMatchObject({ status: 410, message: LINK_EXPIRED });
  });
  it('reset: 403 (CMS-deactivated / sso_only) and 429 show their sentence', async () => {
    const auth = useAuth();
    fakeFetch({ '/api/auth/reset-password': { status: 403, body: { error: 'sso_required', message: 'Use the CMS.' } } });
    await expect(auth.resetPassword('tok', 'x')).rejects.toMatchObject({ status: 403, message: 'Use the CMS.' });
    fakeFetch({ '/api/auth/reset-password': { status: 429, body: { error: 'rate_limited', message: 'Too many tries.' } } });
    await expect(auth.resetPassword('tok', 'x')).rejects.toMatchObject({ status: 429, message: 'Too many tries.' });
  });
});

// ---- Activity -------------------------------------------------------------------------------------------------------------------

describe('Activity: plain sentences for the e-mail sign-in rows', () => {
  it('the four new actions', () => {
    expect(emailSignInSummary('PASSWORD_RESET_REQUESTED', { sent: true })).toBe('Asked for a password reset link');
    expect(emailSignInSummary('PASSWORD_RESET_COMPLETED', null)).toBe('Reset their password from an emailed link');
    expect(emailSignInSummary('LOGIN_CODE_SENT', { sent: true })).toBe('Asked for a sign-in code');
  });
  it('a request whose email was not sent says so (a lapsed email plan is otherwise silent)', () => {
    expect(emailSignInSummary('PASSWORD_RESET_REQUESTED', { sent: false })).toBe('Asked for a password reset link (the email could not be sent)');
    expect(emailSignInSummary('LOGIN_CODE_SENT', { sent: false })).toBe('Asked for a sign-in code (the email could not be sent)');
  });
  it('LOGIN_CODE_FAILED names why: wrong / expired / used / locked', () => {
    expect(emailSignInSummary('LOGIN_CODE_FAILED', { reason: 'wrong' })).toBe('Sign-in code refused: wrong code');
    expect(emailSignInSummary('LOGIN_CODE_FAILED', { reason: 'wrong', tries: 3 })).toBe('Sign-in code refused: wrong code (try 3)');
    expect(emailSignInSummary('LOGIN_CODE_FAILED', { reason: 'expired' })).toBe('Sign-in code refused: the code had expired');
    expect(emailSignInSummary('LOGIN_CODE_FAILED', { reason: 'used' })).toBe('Sign-in code refused: the code had already been used');
    expect(emailSignInSummary('LOGIN_CODE_FAILED', { reason: 'locked' })).toBe('Sign-in code refused: too many wrong tries, so the code is locked');
  });
  it('LOGIN_CODE_FAILED with a missing or strange reason is still a sentence', () => {
    for (const meta of [null, undefined, {}, { reason: 'something-new' }, { reason: 4 }, { reason: 'constructor' }, { reason: '__proto__' }]) {
      expect(emailSignInSummary('LOGIN_CODE_FAILED', meta)).toBe('Sign-in code refused');
    }
  });
  it('LOGIN_SUCCESS: how they got in, when the row says; a plain password sign-in is left to the caller', () => {
    expect(emailSignInSummary('LOGIN_SUCCESS', { method: 'email_code' })).toBe('Signed in with an emailed code');
    expect(emailSignInSummary('LOGIN_SUCCESS', { method: 'reset_link' })).toBe('Signed in after resetting the password');
    for (const meta of [null, undefined, {}, { email: 'a@x.test' }, { method: 'password' }, { method: 'constructor' }, { method: 5 }]) {
      expect(emailSignInSummary('LOGIN_SUCCESS', meta)).toBeNull();
    }
  });
  it('actions that are not these are the caller\'s', () => {
    for (const a of ['LOGIN_FAILED', 'LOGOUT', 'USER_CREATED', 'SSO_LOGIN', '']) expect(emailSignInSummary(a, { reason: 'wrong' })).toBeNull();
  });
  it('no sentence ever reads a blank, undefined or an object, whatever the metadata holds', () => {
    const metas: unknown[] = [null, undefined, {}, [], 'x', 7, { sent: 'no' }, { reason: {} }, { tries: 'many', reason: 'wrong' }, { method: [] }];
    for (const action of ['PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_COMPLETED', 'LOGIN_CODE_SENT', 'LOGIN_CODE_FAILED', 'LOGIN_SUCCESS']) {
      for (const meta of metas) {
        const s = emailSignInSummary(action, meta);
        if (s !== null) {
          expect(s.trim()).not.toBe('');
          expect(s).not.toMatch(/undefined|null|\[object|NaN/);
        }
      }
    }
  });
});

describe('Activity.vue: the filter offers the new actions and wires the summaries', () => {
  const src = readFileSync(join(ADMIN_SRC, 'views/Activity.vue'), 'utf8');
  it('lists the four new actions in the filter', () => {
    const block = src.match(/const ACTIONS = \[([\s\S]*?)\] as const;/);
    expect(block).not.toBeNull();
    for (const a of ['PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_COMPLETED', 'LOGIN_CODE_SENT', 'LOGIN_CODE_FAILED']) {
      expect(block![1]).toContain(`'${a}'`);
    }
  });
  it('asks the e-mail sign-in sentences first, before its own switch', () => {
    expect(src).toMatch(/emailSignInSummary\(item\.action, item\.metadata\)/);
    expect(src.indexOf('emailSignInSummary(item.action')).toBeLessThan(src.indexOf('switch (item.action)'));
  });
});

// ---- the eye toggle -------------------------------------------------------------------------------------------------------------

describe('the Show password toggle: words and caret', () => {
  it('the label is the action; the input only flips its type', () => {
    expect(toggleLabel(false)).toBe('Show password');
    expect(toggleLabel(true)).toBe('Hide password');
    expect(inputTypeFor(false)).toBe('password');
    expect(inputTypeFor(true)).toBe('text');
  });
  it('readCaret reads the selection and its direction; no selection (null) reads as the end of the text', () => {
    expect(readCaret({ value: 'abcdef', selectionStart: 2, selectionEnd: 4, selectionDirection: 'backward' })).toEqual({ start: 2, end: 4, direction: 'backward' });
    expect(readCaret({ value: 'abcdef', selectionStart: 3, selectionEnd: 3, selectionDirection: 'none' })).toEqual({ start: 3, end: 3, direction: 'none' });
    expect(readCaret({ value: 'abcdef', selectionStart: null, selectionEnd: null, selectionDirection: null })).toEqual({ start: 6, end: 6, direction: 'none' });
    expect(readCaret({ value: 'abc', selectionStart: 1, selectionEnd: 2, selectionDirection: 'weird' }).direction).toBe('none');
  });
  it('clampCaret keeps the caret inside the text, in order, on whole numbers', () => {
    expect(clampCaret({ start: 2, end: 4, direction: 'forward' }, 10)).toEqual({ start: 2, end: 4, direction: 'forward' });
    expect(clampCaret({ start: 8, end: 12, direction: 'none' }, 5)).toEqual({ start: 5, end: 5, direction: 'none' });
    expect(clampCaret({ start: -3, end: 2, direction: 'none' }, 5)).toEqual({ start: 0, end: 2, direction: 'none' });
    expect(clampCaret({ start: 4, end: 1, direction: 'backward' }, 6)).toEqual({ start: 1, end: 4, direction: 'backward' });
    expect(clampCaret({ start: 1.9, end: 2.2, direction: 'none' }, 6)).toEqual({ start: 1, end: 2, direction: 'none' });
    expect(clampCaret({ start: Number.NaN, end: 1, direction: 'none' }, 3)).toEqual({ start: 1, end: 3, direction: 'none' });
    expect(clampCaret({ start: 3, end: 3, direction: 'none' }, 0)).toEqual({ start: 0, end: 0, direction: 'none' });
  });
  it('sameCaret: equal ranges are the same; direction only matters when something is selected', () => {
    expect(sameCaret({ start: 2, end: 2, direction: 'none' }, { start: 2, end: 2, direction: 'forward' })).toBe(true);
    expect(sameCaret({ start: 1, end: 3, direction: 'forward' }, { start: 1, end: 3, direction: 'backward' })).toBe(false);
    expect(sameCaret({ start: 1, end: 3, direction: 'forward' }, { start: 1, end: 3, direction: 'forward' })).toBe(true);
    expect(sameCaret({ start: 1, end: 3, direction: 'none' }, { start: 1, end: 4, direction: 'none' })).toBe(false);
  });
});

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(vue|ts)$/.test(name)) out.push(full);
  }
  return out;
}
const rel = (f: string): string => f.slice(ADMIN_SRC.length + 1);

describe('every password field is the one PasswordInput (a future field cannot skip the toggle)', () => {
  const files = sourceFiles(ADMIN_SRC);

  it('no admin file other than PasswordInput.vue renders a raw type="password"', () => {
    const offenders: string[] = [];
    for (const f of files) {
      if (rel(f) === 'components/PasswordInput.vue') continue;
      const text = readFileSync(f, 'utf8');
      // type="password", type='password', :type="… 'password' …", and an object/attr set in script: setAttribute('type', 'password').
      if (/\btype\s*=\s*["']password["']/i.test(text)) offenders.push(rel(f));
      else if (/:type\s*=\s*"[^"]*'password'[^"]*"/.test(text)) offenders.push(rel(f));
      else if (/setAttribute\(\s*['"]type['"]\s*,\s*['"]password['"]/.test(text)) offenders.push(rel(f));
      else if (/\btype\s*:\s*['"]password['"]/.test(text)) offenders.push(rel(f));
    }
    expect(offenders).toEqual([]);
  });

  it('PasswordInput.vue is the only place that makes a password input, and it flips type only', () => {
    const text = readFileSync(join(ADMIN_SRC, 'components/PasswordInput.vue'), 'utf8');
    expect(text).toMatch(/:type="inputTypeFor\(shown\)"/);
    expect(text).toMatch(/type="button"/); // the toggle never submits a form
    expect(text).toMatch(/:aria-pressed="shown"/);
    expect(text).toMatch(/:aria-label="toggleLabel\(shown\)"/);
    expect(text).toMatch(/inheritAttrs:\s*false/);
    expect(text).toMatch(/v-bind="\$attrs"/);
    // the visible/hidden state is never stored
    expect(text).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie/);
    // and it goes back to hidden when the page is left
    expect(text).toMatch(/pagehide/);
    expect(text).toMatch(/removeEventListener\('pagehide'/);
  });

  it.each([
    ['views/Login.vue', 1],
    ['views/ResetPassword.vue', 2],
    ['views/AcceptInvite.vue', 2],
    ['views/ChangePassword.vue', 3],
  ])('%s uses PasswordInput for each of its %i password fields', (file, count) => {
    const text = readFileSync(join(ADMIN_SRC, file), 'utf8');
    expect(text).toMatch(/import PasswordInput from '\.\.\/components\/PasswordInput\.vue'/);
    expect((text.match(/<PasswordInput\b/g) ?? []).length).toBe(count);
  });

  it('autocomplete says what each field is, as passed in (password managers keep working)', () => {
    const cases: Array<[string, string, number]> = [
      ['views/Login.vue', 'current-password', 1],
      ['views/ResetPassword.vue', 'new-password', 2],
      ['views/AcceptInvite.vue', 'new-password', 2],
      ['views/ChangePassword.vue', 'current-password', 1],
      ['views/ChangePassword.vue', 'new-password', 2],
    ];
    for (const [file, value, count] of cases) {
      const text = readFileSync(join(ADMIN_SRC, file), 'utf8');
      expect((text.match(new RegExp(`autocomplete="${value}"`, 'g')) ?? []).length).toBe(count);
    }
  });

  it('a password-style autocomplete never sits on a plain <input>', () => {
    const offenders: string[] = [];
    for (const f of files.filter((x) => x.endsWith('.vue'))) {
      if (rel(f) === 'components/PasswordInput.vue') continue;
      const text = readFileSync(f, 'utf8');
      for (const tag of text.match(/<input\b[^>]*>/g) ?? []) {
        if (/autocomplete="(current|new)-password"/.test(tag)) offenders.push(rel(f));
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('the new pages: public routes, no email in the address bar', () => {
  const router = readFileSync(join(ADMIN_SRC, 'router.ts'), 'utf8');
  it.each(['/forgot-password', '/reset-password', '/email-code'])('%s is a public route', (path) => {
    const line = router.split('\n').find((l) => l.includes(`path: '${path}'`));
    expect(line).toBeDefined();
    expect(line).toMatch(/meta:\s*\{\s*public:\s*true\s*\}/);
  });
  it('EmailCode.vue keeps the address in memory only (no router query / storage for it)', () => {
    const text = readFileSync(join(ADMIN_SRC, 'views/EmailCode.vue'), 'utf8');
    expect(text).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
    expect(text).not.toMatch(/query:\s*\{[^}]*email/);
    expect(text).toMatch(/inputmode="numeric"/);
    expect(text).toMatch(/autocomplete="one-time-code"/);
    expect(text).toMatch(/pattern="\[0-9\]\{6\}"/);
    // pasting "123 456" must not be cut at 6 characters before it is cleaned
    expect(text).not.toMatch(/maxlength/i);
  });
  it('the Login links show only for an open door and never without the password form', () => {
    const text = readFileSync(join(ADMIN_SRC, 'views/Login.vue'), 'utf8');
    expect(text).toMatch(/const showForgot = computed\(\(\) => showForm\.value && forgotPasswordOn\(methods\.value\)\)/);
    expect(text).toMatch(/const showCode = computed\(\(\) => showForm\.value && emailCodeOn\(methods\.value\)\)/);
    expect(text).toMatch(/v-if="showForgot"[^>]*>Forgot password\?/);
    expect(text).toMatch(/v-if="showCode"[^>]*>Email me a code instead/);
  });
});
