import { computed, ref } from 'vue';
import { loginRefusalMessage, safeRedirectTo } from './ssoView';
import { doorError, postJson } from './emailSignIn';

export type UserSummary = {
  id: string;
  email: string;
  role: 'ADMIN' | 'PUBLISHER';
  passwordResetRequired: boolean;
  lastLoginAt: string | null;
  /** "Sign in with Taxscan CMS": the switch, and whether THIS user is linked (email = what the CMS last reported). Absent on older servers = off. */
  sso?: { mode: 'off' | 'both' | 'sso_only'; linked: boolean; email: string | null };
  /** Server switches the menu needs (the endpoints answer 404 when off). */
  features?: { whatsappQueue?: boolean; whatsappPremium?: boolean; whatsappDevices?: boolean; linkedinPosting?: boolean; facebookPosting?: boolean; telegramPosting?: boolean; socialPicture?: boolean };
};

export class AuthError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Module-scope refs — every component that calls useAuth() shares the
// same reactive user state, no provide/inject plumbing needed.
const user = ref<UserSummary | null>(null);
// `ready` flips to true once the first GET /api/auth/me round trip has
// finished. The router guard awaits this on the initial navigation so it
// doesn't redirect to /login on a hard refresh while the cookie is still
// being validated.
const ready = ref(false);
let inFlightCheck: Promise<void> | null = null;

/**
 * GET /api/auth/me → the full user (with the feature switches the menu and route guards need), or null on ANY failure.
 * Never throws and never touches `user`: callers decide what a failure means (page load: signed out; right after a login:
 * keep the user the login gave us).
 */
async function readMe(): Promise<UserSummary | null> {
  try {
    const res = await fetch('/api/auth/me', { credentials: 'include' });
    return res.ok ? ((await res.json()) as UserSummary) : null;
  } catch {
    return null;
  }
}

export function useAuth() {
  const isAuthed = computed(() => !!user.value);

  async function checkSession(): Promise<void> {
    if (inFlightCheck) return inFlightCheck;
    inFlightCheck = (async () => {
      try {
        user.value = await readMe();
      } finally {
        ready.value = true;
        inFlightCheck = null;
      }
    })();
    return inFlightCheck;
  }

  async function login(email: string, password: string): Promise<void> {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (res.status === 401) {
      throw new AuthError(401, 'Incorrect email or password');
    }
    if (res.status === 423) {
      throw new AuthError(423, 'Too many attempts. Try again in 15 minutes.');
    }
    if (res.status === 429) {
      throw new AuthError(429, 'Too many login attempts from this device. Try again shortly.');
    }
    if (res.status === 403) {
      // sso_required (password sign-in is turned off) and cms_deactivated (the CMS says the person is no longer active) carry a
      // sentence written by the server: show it as it is. Any other 403 keeps today's wording.
      const body = await res.json().catch(() => null);
      throw new AuthError(403, loginRefusalMessage(403, body) ?? 'Login failed. Please try again.');
    }
    if (!res.ok) {
      throw new AuthError(res.status, 'Login failed. Please try again.');
    }
    await finishSignIn(((await res.json()) as { user: UserSummary }).user);
  }

  /**
   * The end of every sign-in that sets the session cookie (password, emailed code, reset link): remember the user, then read /me once.
   * POST /api/auth/login answers { id, email, role } only: no feature switches. Reading /me lets the menu (SOCIAL) and the
   * /whatsapp + /linkedin route guards see them without a reload. If /me fails, keep the answer's user: the menu just lacks SOCIAL
   * (as before), and nothing is shown to the user.
   */
  async function finishSignIn(signedIn: UserSummary): Promise<void> {
    user.value = signedIn;
    ready.value = true;
    const me = await readMe();
    if (me) user.value = me;
  }

  /**
   * "Email me a code": the second step. 200 opens a session exactly like /login (same body, same cookie). A refusal throws AuthError
   * carrying the server's own sentence (the same one for a wrong, expired, used or locked code; a limit; a CMS-deactivated account).
   */
  async function verifyEmailCode(email: string, code: string): Promise<void> {
    const a = await postJson('/api/auth/email-code/verify', { email, code });
    if (a.status !== 200) {
      const e = doorError(a, "That code didn't work. Check it or send a new one.");
      throw new AuthError(e.status, e.message);
    }
    await finishSignIn((a.body as { user: UserSummary }).user);
  }

  /**
   * "Forgot password?": set the new password from the emailed link. 200 = the password is set, every older session is gone, and a fresh
   * session cookie is on this response, so this is a sign-in. A refusal throws AuthError with the server's sentence and its status
   * (400 password rule: the link stays usable; 404 / 410: the link is finished).
   */
  async function resetPassword(token: string, password: string): Promise<void> {
    const a = await postJson('/api/auth/reset-password', { token, password });
    if (a.status !== 200) {
      const e = doorError(a, 'Could not set the new password. Please try again.');
      throw new AuthError(e.status, e.message);
    }
    await finishSignIn((a.body as { user: UserSummary }).user);
  }

  /**
   * Ends the Push session. Resolves to the address the browser must go to next, or null (the usual case: stay in the SPA and show
   * the login screen). A session the CMS opened is answered 200 `{redirectTo}`, the CMS's end-of-session address, so the CMS ends
   * its side of it too; only a string starting http:// or https:// is accepted. The caller navigates (full page, not the router).
   */
  async function logout(): Promise<string | null> {
    let redirectTo: string | null = null;
    try {
      const res = await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'include',
      });
      if (res.status === 200) {
        const body = await res.json().catch(() => null);
        redirectTo = safeRedirectTo((body as { redirectTo?: unknown } | null)?.redirectTo);
      }
    } catch {
      // best-effort; clearing local state below is what matters
    }
    user.value = null;
    return redirectTo;
  }

  async function changePassword(
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const res = await fetch('/api/auth/change-password', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    if (res.status === 401) {
      throw new AuthError(401, 'Current password is incorrect');
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const message =
        (body && typeof body === 'object' && 'message' in body && typeof body.message === 'string')
          ? body.message
          : 'Password change failed';
      throw new AuthError(res.status, message);
    }
    if (user.value) {
      user.value.passwordResetRequired = false;
    }
  }

  // ---- Invite acceptance (Phase 8) ----

  /** Validates an invite token; returns who it's for, or throws AuthError. */
  async function fetchInvite(
    token: string,
  ): Promise<{ email: string; role: 'ADMIN' | 'PUBLISHER'; expiresAt: string }> {
    const res = await fetch(`/api/auth/invite?token=${encodeURIComponent(token)}`, {
      credentials: 'include',
    });
    if (res.status === 410) {
      throw new AuthError(410, 'This invitation has expired. Ask an admin to send a new one.');
    }
    if (res.status === 404) {
      throw new AuthError(404, 'This invitation link is invalid or has already been used.');
    }
    if (!res.ok) {
      throw new AuthError(res.status, 'Could not load this invitation. Please try again.');
    }
    return (await res.json()) as { email: string; role: 'ADMIN' | 'PUBLISHER'; expiresAt: string };
  }

  /** Accepts an invite: sets the user's chosen password and logs them in. */
  async function acceptInvite(token: string, password: string): Promise<void> {
    const res = await fetch('/api/auth/accept-invite', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, password }),
    });
    if (res.status === 410) {
      throw new AuthError(410, 'This invitation has expired. Ask an admin to send a new one.');
    }
    if (res.status === 404) {
      throw new AuthError(404, 'This invitation link is invalid or has already been used.');
    }
    if (res.status === 409) {
      throw new AuthError(409, 'An account with this email already exists. Try signing in.');
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const message =
        body && typeof body === 'object' && 'message' in body && typeof body.message === 'string'
          ? body.message
          : 'Could not accept the invitation. Please try again.';
      throw new AuthError(res.status, message);
    }
    // The cookie is set; hydrate the full user object from /me so the shape
    // matches UserSummary exactly (the accept payload is minimal).
    ready.value = false;
    inFlightCheck = null;
    await checkSession();
  }

  return {
    user,
    isAuthed,
    ready,
    checkSession,
    login,
    verifyEmailCode,
    resetPassword,
    logout,
    changePassword,
    fetchInvite,
    acceptInvite,
  };
}
