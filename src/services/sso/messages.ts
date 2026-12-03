/**
 * Every way "Sign in with Taxscan CMS" can refuse, in one table (brief 2026-12-03-cms-sso §4, contract CMS OIDC v1 §9).
 *
 * The CODE is what travels: it is the audit reason, it is the `?sso_error=` the browser is sent back with, and it is the key the
 * admin screens look up in `/api/auth/methods` (so the sentences exist in ONE place). The SENTENCE is plain words for the person —
 * never a stack trace, never a token, never what the CMS said about the account (the CMS tells Desk and Push only `access_denied`,
 * so Push cannot say whether an address is a reader, a deactivated colleague or a stranger, and must not guess).
 */

export const SSO_MESSAGES = {
  /** The CMS could not be reached or answered something that is not one of its own answers (§9: Cloudflare page, 5xx, timeout, 404). */
  unavailable: 'Sign in with Taxscan CMS is not available right now. Please try again in a few minutes.',
  /** The CMS signed the person in, but no Push user is linked to that CMS account. Exact words from the brief. */
  not_linked:
    "This CMS account isn't linked to a Push user. Sign in with your password and link it from Account, or ask an administrator for an invite.",
  /** A Push user is linked but switched off in Push. */
  user_inactive: 'This Push account is switched off. Ask an administrator.',
  /** `error=access_denied` (or any CMS refusal) on the callback. The CMS page already told the person why. */
  access_denied:
    'The Taxscan CMS did not sign you in. Its page says why (for example, two-step sign-in is not set up yet). Fix that there and try again.',
  /** No attempt for this browser, an expired or already-used attempt, or a code the CMS no longer accepts. */
  expired: 'That sign-in took too long or was already used. Please start again.',
  /** `state` / `iss` / `code` missing or wrong. */
  bad_response: 'That sign-in could not be checked, so you were not signed in. Please start again.',
  /** Any ID-token check failed (signature, issuer, audience, time, nonce, algorithm, key). */
  token_rejected:
    'The answer from the Taxscan CMS could not be trusted, so you were not signed in. Please try again, and tell an administrator if it keeps happening.',
  /** The token says `active` is false, or two-step was not used. */
  cms_not_active: 'The Taxscan CMS says this account is not active for sign-in (it needs two-step sign-in set up).',
  /** `email_verified` is not true. */
  email_unverified: 'The Taxscan CMS has not verified your e-mail address yet. Verify it there, then try again.',
  /** Linking: that CMS account is already linked to another Push user. */
  link_taken: 'That CMS account is already linked to another Push user.',
  /** Linking: this Push user already has a (different) CMS account linked. */
  already_linked: 'Your Push account is already linked to a CMS account. An administrator can unlink it first.',
  /** Linking needs a signed-in Push user. */
  link_session: 'Sign in to Push first, then link your CMS account from Account.',
  /** The invite link is not valid any more (used, expired, withdrawn, or the address is already a user). */
  invite_invalid: 'This invite link is no longer valid. Ask an administrator for a new one.',
  /** The CMS e-mail is not the address the invite was sent to. */
  invite_email:
    "The e-mail address on your CMS account isn't the one this invite was sent to, so it can't be used here. Ask an administrator.",
  /** `sso_only`: the password form is closed. */
  sso_required: 'Use Sign in with Taxscan CMS.',
  /** The CMS said the person is no longer active (the background check); password sign-in is closed until an administrator unlinks. */
  cms_deactivated: 'The Taxscan CMS says this person is no longer active. Ask an administrator.',
} as const;

export type SsoReason = keyof typeof SSO_MESSAGES;

export function isSsoReason(x: unknown): x is SsoReason {
  return typeof x === 'string' && Object.prototype.hasOwnProperty.call(SSO_MESSAGES, x);
}
