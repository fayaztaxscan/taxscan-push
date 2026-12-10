/**
 * "Forgot password?" and "Email me a code" (brief 2026-12-10-forgot-password-email-code): the screens' pure logic and the calls that need
 * no session. No Vue, no router, so src/__tests__/emailSignInView.test.ts can check it without a browser.
 *
 * Two rules decide the shape of this file:
 *  - The SERVER owns the wording of every refusal (`message` in the body: a limit, "email unavailable", a wrong code, a dead link).
 *    The SPA shows it as it is; the sentences below are only the fallback for an answer with no message (a proxy page, a dropped
 *    connection) and the confirmations the SPA writes itself.
 *  - Nothing here ever says whether an address belongs to a person. The two request doors answer the same 200 for everyone, and the
 *    confirmation sentences are worded "If that address belongs to…".
 */
import { firstQuery } from './ssoView';

// ---- Sentences the SPA writes itself --------------------------------------------------------------------------------------------

export const FORGOT_SENT =
  "If that address belongs to a Taxscan Reach user, we've sent a link to reset the password. It works for 30 minutes. Check your spam folder; if nothing comes, ask an administrator to reset it.";

export const FORGOT_OFF = "Resetting a password by email isn't available here. Ask an administrator to reset it.";
export const CODE_OFF = "Signing in with an emailed code isn't available here. Sign in with your password instead.";

export const LINK_EXPIRED = 'This link has expired. Ask for a new one.';
export const LINK_INVALID = "This link isn't valid any more. Ask for a new one.";

export const CODE_INCOMPLETE = 'Enter the 6-digit code from the email.';
export const CODE_RESENT = 'We sent a new code.';

export const NETWORK_FAILED = 'Could not reach the server. Check your connection and try again.';
const TOO_MANY = 'Too many tries. Please wait a while and try again.';
export const BAD_EMAIL = 'Enter a valid email address.';

// ---- The six-digit code field ---------------------------------------------------------------------------------------------------

export const CODE_LENGTH = 6;

/**
 * Whatever was typed or pasted, as the digits it holds, at most six: "123 456", "123-456", " 12a3456 " and a pasted "Code: 123456." all
 * read as their digits. Anything that is not a digit is dropped; the field never holds a letter or a space.
 */
export function codeDigits(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\D/g, '').slice(0, CODE_LENGTH);
}

export function codeIsComplete(code: string): boolean {
  return /^\d{6}$/.test(code);
}

// ---- Where a finished sign-in goes ----------------------------------------------------------------------------------------------

/** After a code sign-in: the forced password change first (exactly as the password form does), else `?next=`, else Today. */
export function afterSignInTarget(user: { passwordResetRequired?: boolean } | null | undefined, next: unknown): string {
  if (user?.passwordResetRequired) return '/change-password';
  return firstQuery(next) ?? '/today';
}

// ---- Answers --------------------------------------------------------------------------------------------------------------------

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** An answer from one of the doors: the HTTP status (0 = no answer at all) and the JSON body, or null when it was not JSON. */
export type DoorAnswer = { status: number; body: unknown };

/** A refused or failed call, with the sentence to show. `code` is the server's `error` string (e.g. `rate_limited`), when it sent one. */
export class DoorError extends Error {
  status: number;
  code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * The sentence for a failed call. The server's own `message` wins whenever it sent one; otherwise a plain sentence for the status,
 * and `fallback` for anything else.
 */
export function doorMessage(status: number, body: unknown, fallback: string): string {
  if (isRecord(body) && typeof body.message === 'string' && body.message.trim() !== '') return body.message;
  if (status === 0) return NETWORK_FAILED;
  if (status === 429) return TOO_MANY;
  return fallback;
}

/** The server's error code in an answer (`rate_limited`, `invalid_code`, …), or null. */
export function doorCode(body: unknown): string | null {
  return isRecord(body) && typeof body.error === 'string' ? body.error : null;
}

export function doorError(answer: DoorAnswer, fallback: string): DoorError {
  return new DoorError(answer.status, doorMessage(answer.status, answer.body, fallback), doorCode(answer.body));
}

/** POST JSON, never throwing: a dropped connection is status 0, a body that is not JSON is null. */
export async function postJson(path: string, payload: unknown): Promise<DoorAnswer> {
  try {
    const res = await fetch(path, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

// ---- The calls that need no session ---------------------------------------------------------------------------------------------

/** POST /api/auth/forgot-password. Resolves on the one 200 every address gets; throws DoorError (limit, email unavailable, bad shape…). */
export async function requestResetLink(email: string): Promise<void> {
  const a = await postJson('/api/auth/forgot-password', { email });
  if (a.status !== 200) throw doorError(a, a.status === 400 ? BAD_EMAIL : 'Could not send the reset link. Please try again.');
}

/** POST /api/auth/email-code. Same contract as requestResetLink. */
export async function requestEmailCode(email: string): Promise<void> {
  const a = await postJson('/api/auth/email-code', { email });
  if (a.status !== 200) throw doorError(a, a.status === 400 ? BAD_EMAIL : 'Could not send a code. Please try again.');
}

/** What GET /api/auth/reset-password/check says about a link. `unavailable` = the door is off (404) on this server. */
export type LinkStatus = 'valid' | 'expired' | 'used' | 'invalid' | 'unavailable';

/** Anything the server did not name exactly is an invalid link. */
export function parseLinkStatus(body: unknown): LinkStatus {
  const s = isRecord(body) ? body.status : null;
  return s === 'valid' || s === 'expired' || s === 'used' ? s : 'invalid';
}

/** GET /api/auth/reset-password/check?token=. Throws DoorError only for a limit (429) or no answer; a 404 means the door is off. */
export async function checkResetLink(token: string): Promise<LinkStatus> {
  let status: number;
  let body: unknown = null;
  try {
    const res = await fetch(`/api/auth/reset-password/check?token=${encodeURIComponent(token)}`, { credentials: 'include' });
    status = res.status;
    body = await res.json().catch(() => null);
  } catch {
    throw new DoorError(0, NETWORK_FAILED);
  }
  if (status === 200) return parseLinkStatus(body);
  if (status === 404 || status === 403) return 'unavailable';
  throw doorError({ status, body }, 'Could not check this link. Please try again.');
}

/** The sentence a reset page shows for a link that is not usable, or null for a usable (`valid`) one. */
export function linkProblem(status: LinkStatus | 'missing'): string | null {
  switch (status) {
    case 'valid':
      return null;
    case 'expired':
      return LINK_EXPIRED;
    case 'unavailable':
      return FORGOT_OFF;
    default:
      return LINK_INVALID; // used, invalid, missing
  }
}

/**
 * Is this refusal from the reset page the END of the link (404 not valid / 410 expired)? Then the page swaps the form for the "ask
 * for a new one" message. A refused password (400) or a limit (429) leaves the form up, and the link usable.
 */
export function isDeadLinkStatus(status: number): boolean {
  return status === 404 || status === 410;
}
