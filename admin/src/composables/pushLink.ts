/**
 * Link rules the screens show before the server is asked, and what the campaign details may do with a push
 * (brief 2026-12-23-shopscan-links). Pure. The server (src/lib/urlAllowlist.ts) stays the authority: these are the same two checks
 * and the same sentences, so the sender hears it while the link is still in front of them.
 */
export const DOUBLED_LINK_MESSAGE = "This link has two addresses joined together. Clear the box and paste only the page's own link.";
export const MOVED_SHOP_MESSAGE = 'The shop has moved. Use shopscan.in instead of shop.taxscan.in.';

/** The sentence for a link that will be refused, or null. A link that is still being typed is not judged. */
export function pushLinkProblem(link: string): string | null {
  let u: URL;
  try {
    u = new URL(link);
  } catch {
    return null;
  }
  // A second address inside the PATH. One in the query (?next=https://…) is fine.
  if (/https?(:|%3a)(\/|%2f)/i.test(u.pathname)) return DOUBLED_LINK_MESSAGE;
  if (u.hostname.toLowerCase() === 'shop.taxscan.in') return MOVED_SHOP_MESSAGE;
  return null;
}

/** The link as an href for "Open": http and https only, else null. */
export function openableHref(link: string | undefined): string | null {
  if (!link) return null;
  try {
    const u = new URL(link);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/** Only a push waiting for its time can be cancelled (SCHEDULED with no time is the pacer's own claim). */
export function canCancelPush(c: { status: string; scheduledAt: string | null }): boolean {
  return c.status === 'SCHEDULED' && !!c.scheduledAt;
}
