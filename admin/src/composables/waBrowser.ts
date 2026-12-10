/**
 * Browser-only helpers for the WhatsApp Devices screens (kept apart from deviceView.ts so that file stays testable without a DOM):
 * Copy and Share for the post texts, and what the screen remembers on this device. The text is the server's, copied or shared verbatim: nothing here edits a link.
 * Same two-step copy as WhatsApp.vue / WhatsAppPremium.vue (the async clipboard, then a hidden-textarea fallback for plain-http or
 * older browsers).
 */

export async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea route
  }
  const prev = document.activeElement as HTMLElement | null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.opacity = '0';
  ta.style.fontSize = '16px'; // no iOS zoom
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  prev?.focus?.(); // the pressed button keeps focus
  return ok;
}

/** Web Share is offered on touch devices only (a desktop's share sheet is no use to this team). */
export function canTouchShare(): boolean {
  try {
    return window.matchMedia('(pointer: coarse)').matches && typeof navigator.share === 'function';
  } catch {
    return false;
  }
}

/** The stored picture's same-origin path, so it loads from any admin host (as Compose does). null when the URL is not usable. */
export function sameOriginPath(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url, window.location.origin).pathname;
  } catch {
    return null;
  }
}

/**
 * Fetch an ad picture ahead of time as a File. Safari only opens the share sheet while the tap that asked for it is still fresh, so the
 * picture is loaded when the bundle appears, never at the tap. null = not available (the share then carries the text only).
 */
export async function loadPictureFile(url: string | null | undefined): Promise<File | null> {
  const path = sameOriginPath(url);
  if (!path) return null;
  try {
    const res = await fetch(path, { credentials: 'include' });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.type.startsWith('image/')) return null;
    const ext = blob.type === 'image/png' ? 'png' : 'jpg';
    return new File([blob], `ad.${ext}`, { type: blob.type });
  } catch {
    return null;
  }
}

export type ShareResult = 'shared' | 'closed' | 'failed';
/**
 * Open the phone's share sheet with the text, and the picture too when there is one and the phone can share files with text.
 * Closing the sheet is not a failure.
 */
export async function shareText(text: string, picture: File | null = null): Promise<ShareResult> {
  try {
    if (picture && typeof navigator.canShare === 'function' && navigator.canShare({ files: [picture] })) {
      await navigator.share({ files: [picture], text });
    } else {
      await navigator.share({ text });
    }
    return 'shared';
  } catch (e) {
    return (e as Error)?.name === 'AbortError' ? 'closed' : 'failed';
  }
}

// ---- What this screen remembers (a blocked storage just means nothing is remembered) ---------------------------------------

export const PREF_PREFIX = 'tsp.wad.';
export function readPref(name: string): string | null {
  try {
    return window.localStorage.getItem(PREF_PREFIX + name);
  } catch {
    return null;
  }
}
export function writePref(name: string, value: string): void {
  try {
    window.localStorage.setItem(PREF_PREFIX + name, value);
  } catch {
    // not remembered
  }
}
