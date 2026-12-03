/**
 * "Sign in with Taxscan CMS": the screens' pure logic (brief 2026-12-03-cms-sso §10). No Vue, no router: everything here is
 * driven by plain values so src/__tests__/ssoView.test.ts can check it without a browser.
 *
 * Two rules decide the shape of this file:
 *  - The server owns the wording. A refused CMS sign-in comes back as a short code (`?sso_error=<code>`), and the sentence for it
 *    is looked up in the `messages` of `GET /api/auth/methods`. No sentence is copied into the SPA.
 *  - With the feature off, the SPA shows today's screens exactly. Anything unexpected (a failed request, a strange body, an
 *    unknown mode) reads as "off".
 */

export type SsoMode = 'off' | 'both' | 'sso_only';

export type SsoMethods = { mode: SsoMode; messages: Record<string, string> };

/** The state of "off": no button, no column, no menu item. */
export const SSO_OFF: SsoMethods = { mode: 'off', messages: {} };

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** The shape of `GET /api/auth/methods` → SsoMethods. Anything that is not exactly `both` / `sso_only` is off. */
export function parseMethods(raw: unknown): SsoMethods {
  if (!isRecord(raw)) return SSO_OFF;
  const mode = raw.sso;
  if (mode !== 'both' && mode !== 'sso_only') return SSO_OFF;
  const messages: Record<string, string> = {};
  if (isRecord(raw.messages)) {
    for (const [code, text] of Object.entries(raw.messages)) {
      if (typeof text === 'string' && text.length > 0) messages[code] = text;
    }
  }
  return { mode, messages };
}

/** How long a screen waits for the methods before it falls back to today's screen (milliseconds). */
export const METHODS_TIMEOUT_MS = 5000;

/**
 * Reads which sign-in doors are open. Never throws: a network error, a timeout, a non-200 or a body that is not JSON all mean "off",
 * so a broken endpoint can only ever leave the screen as it is today (the password form), never hide it.
 */
export async function loadMethods(timeoutMs: number = METHODS_TIMEOUT_MS): Promise<SsoMethods> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch('/api/auth/methods', { credentials: 'include', signal: controller?.signal });
    if (!res.ok) return SSO_OFF;
    return parseMethods(await res.json());
  } catch {
    return SSO_OFF;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** vue-router gives a query value as string, string[] (repeated) or null. The first string, or null. */
export function firstQuery(value: unknown): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * The sentence for a `?sso_error=` code, or null when there is nothing to show: the feature is off, the code is missing, or it is
 * not one the server knows (an old bookmark, a hand-typed value). Own keys only, so `?sso_error=constructor` finds nothing.
 */
export function ssoErrorSentence(methods: SsoMethods, code: unknown): string | null {
  const c = firstQuery(code);
  if (!c || methods.mode === 'off') return null;
  return Object.prototype.hasOwnProperty.call(methods.messages, c) ? methods.messages[c] : null;
}

/** `POST /api/auth/login` 403 bodies that carry a sentence to show as they are. Anything else keeps today's wording. */
export function loginRefusalMessage(status: number, body: unknown): string | null {
  if (status !== 403 || !isRecord(body)) return null;
  if (body.error !== 'sso_required' && body.error !== 'cms_deactivated') return null;
  return typeof body.message === 'string' && body.message.length > 0 ? body.message : null;
}

/** Where a CMS-opened session goes after logout: the CMS's own end-of-session address. Only a string starting http:// or https://. */
export function safeRedirectTo(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^https?:\/\/\S+$/i.test(value) ? value : null;
}

/** The browser doors (full-page navigations, never fetch). */
export const SSO_START = '/api/auth/sso/start';
export function ssoStartUrl(purpose: 'login' | 'link'): string {
  return `${SSO_START}?purpose=${purpose}`;
}
export function ssoInviteUrl(token: string): string {
  return `${SSO_START}?purpose=invite&token=${encodeURIComponent(token)}`;
}

/** What `GET /api/users` says about one person's CMS link (never the CMS user id). */
export type CmsLink = {
  linked: boolean;
  email: string | null;
  linkedAt?: string | null;
  /** What the 10-minute check last said: false = "the CMS says no longer active"; null = never checked. */
  active: boolean | null;
  checkedAt?: string | null;
};

/** The three states the Users "CMS" column can show. */
export type CmsCellState = 'linked' | 'not_linked' | 'cms_inactive';

export function cmsCellState(cms: CmsLink | null | undefined): CmsCellState {
  if (!cms || !cms.linked) return 'not_linked';
  return cms.active === false ? 'cms_inactive' : 'linked';
}

/** Does the Users screen show the CMS column at all? Only while the feature is on. */
export function showCmsColumn(ssoMode: unknown): boolean {
  return ssoMode === 'both' || ssoMode === 'sso_only';
}

/**
 * An address as two pieces, `[before the @, "@" and after]`, so a narrow table cell can wrap it at the @ (a <wbr> between the
 * pieces) instead of mid-word. No @ → the whole text as the first piece.
 */
export function splitAtSign(email: string): [string, string] {
  const at = email.indexOf('@');
  return at <= 0 ? [email, ''] : [email.slice(0, at), email.slice(at)];
}

/** The words of the Unlink confirmation. What unlinking does, said plainly, and the extra effect when the CMS said "not active". */
export function unlinkDescription(cms: CmsLink | null | undefined): string {
  const base = 'They will be able to sign in with the Taxscan CMS again only after they link their account again from Account.';
  if (cmsCellState(cms) === 'cms_inactive') {
    return `${base} The CMS said this person is no longer active, so unlinking also gives them back their password sign-in.`;
  }
  return base;
}
