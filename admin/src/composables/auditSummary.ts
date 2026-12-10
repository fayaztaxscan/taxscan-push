/**
 * Activity screen: the plain sentences for the e-mail sign-in actions (brief 2026-12-10-forgot-password-email-code). Pure, so
 * src/__tests__/emailSignInView.test.ts can check them without a browser.
 *
 * These rows carry NO e-mail address in their metadata (a user id and a short reason code only; the server never writes a code, token,
 * link or address to the audit log). The person is named by the row's own user (the Who column), so no sentence here reads
 * `metadata.email`: nothing can render blank or "undefined" where an old row's address used to be.
 */

type Meta = Record<string, unknown>;
const asMeta = (m: unknown): Meta => (typeof m === 'object' && m !== null && !Array.isArray(m) ? (m as Meta) : {});

/** Why a sign-in code was refused (`LOGIN_CODE_FAILED` metadata.reason). */
const CODE_REFUSALS: Record<string, string> = {
  wrong: 'wrong code',
  expired: 'the code had expired',
  used: 'the code had already been used',
  locked: 'too many wrong tries, so the code is locked',
};

/** How a `LOGIN_SUCCESS` row got in, when it was not the password form (metadata.method). */
const SIGN_IN_METHODS: Record<string, string> = {
  email_code: 'Signed in with an emailed code',
  reset_link: 'Signed in after resetting the password',
};

function methodSentence(metadata: unknown): string | null {
  const method = asMeta(metadata).method;
  return typeof method === 'string' && Object.prototype.hasOwnProperty.call(SIGN_IN_METHODS, method) ? SIGN_IN_METHODS[method] : null;
}

/** ` (the email could not be sent)` when the server recorded `sent: false` (a plan that lapsed, a refused send); nothing otherwise. */
function notSent(m: Meta): string {
  return m.sent === false ? ' (the email could not be sent)' : '';
}

/**
 * The sentence for one of the e-mail sign-in rows, or null when the action is not one of them (the caller's own wording applies).
 * A plain password sign-in (`LOGIN_SUCCESS` with no method) is the caller's, so its wording stays exactly as it was.
 */
export function emailSignInSummary(action: string, metadata: unknown): string | null {
  const m = asMeta(metadata);
  switch (action) {
    case 'PASSWORD_RESET_REQUESTED':
      return `Asked for a password reset link${notSent(m)}`;
    case 'PASSWORD_RESET_COMPLETED':
      return 'Reset their password from an emailed link';
    case 'LOGIN_CODE_SENT':
      return `Asked for a sign-in code${notSent(m)}`;
    case 'LOGIN_CODE_FAILED': {
      const why = typeof m.reason === 'string' && Object.prototype.hasOwnProperty.call(CODE_REFUSALS, m.reason) ? CODE_REFUSALS[m.reason] : null;
      // metadata.tries (a wrong code only): which try of the code this was.
      const tries = m.reason === 'wrong' && typeof m.tries === 'number' ? ` (try ${m.tries})` : '';
      return why ? `Sign-in code refused: ${why}${tries}` : 'Sign-in code refused';
    }
    case 'LOGIN_SUCCESS':
      return methodSentence(metadata);
    default:
      return null;
  }
}
