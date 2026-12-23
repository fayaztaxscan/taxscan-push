import { env } from './env';

export const DOUBLED_LINK_MESSAGE = "This link has two addresses joined together. Clear the box and paste only the page's own link.";
export const MOVED_SHOP_MESSAGE = 'The shop has moved. Use shopscan.in instead of shop.taxscan.in.';

/**
 * Is there a second address inside the PATH (`https://www.taxscan.in/https://shopscan.in/…`, pasted after a pre-filled box)? It opens a
 * 404. `http:/` / `https:/`, any case, the colon or slash also percent-encoded. An address in the QUERY (`?next=https://…`) is fine.
 */
export function isDoubledUrl(url: string): boolean {
  try {
    return /https?(:|%3a)(\/|%2f)/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/**
 * The shop's old address (moved to shopscan.in, 2026-12). Refused only for NEW things (a push, a test push, a new or changed ad link);
 * it stays on the allowlist so past pushes, scheduled rows, their social posts and existing ads keep working.
 */
export function isMovedShopUrl(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === 'shop.taxscan.in';
  } catch {
    return false;
  }
}

/** The same old-shop link on the new host, path and query untouched; any other link unchanged. */
export function toNewShopUrl(url: string): string {
  return isMovedShopUrl(url) ? url.trim().replace(/^(https?:\/\/)shop\.taxscan\.in(?::\d+)?(?=[/?#]|$)/i, '$1shopscan.in') : url;
}

/**
 * Returns true when the push payload's click URL points at a host on the
 * configured allowlist. Used to stop a malformed or compromised payload from
 * redirecting subscribers off-site.
 *
 * When `ALLOWED_PUSH_HOSTS` is unset, defaults to taxscan.in + www.taxscan.in.
 * If an operator explicitly sets it to empty string they get permissive mode
 * (audited deliberately).
 */
export function isAllowedPushUrl(url: string): boolean {
  if (isDoubledUrl(url)) return false; // even in permissive mode: it is a 404, whatever the host
  if (env.allowedPushHosts.length === 0) return true; // operator opted out
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return env.allowedPushHosts.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}
