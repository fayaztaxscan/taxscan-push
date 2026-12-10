/**
 * WhatsApp Devices (brief 2026-12-10-whatsapp-devices): the screen's pure logic, kept out of the .vue files so it can be unit-tested
 * (src/__tests__/whatsappDevicesView.test.ts) and so every screen says the same thing the same way.
 *
 * Everything on this screen is IST. The server speaks UTC instants; people read and type Indian time, so every conversion in either
 * direction lives here. The client never builds a post, a link or an ad choice: those come from the server verbatim.
 */
import type { DeviceRepostRow, PromoCard, RepostRequestView, RowStatus } from '../../../src/services/whatsapp/deviceTypes';
import { listSlowMessage } from './listSlow';

export type {
  AdReport,
  AgainOptions,
  ArticleHit,
  BundleItemRef,
  DeviceList,
  DeviceRepostRow,
  DeviceRow,
  DeviceSummary,
  ManageResult,
  MeResult,
  NextArticles,
  Person,
  PlanOverview,
  PromoCard,
  PromoPicker,
  QuickPicks,
  RepostInput,
  RepostRequestView,
  RowStatus,
} from '../../../src/services/whatsapp/deviceTypes';

// ---- IST --------------------------------------------------------------------------------------------------------------

const IST_MS = 5.5 * 3600 * 1000;
const DAY_MS = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The IST wall clock as a Date whose getUTC* methods read it. */
const istOf = (ms: number): Date => new Date(ms + IST_MS);

/** "YYYY-MM-DD" of the IST day containing `ms`. */
export function istDayKey(ms: number): string {
  return istOf(ms).toISOString().slice(0, 10);
}
/** "HH:MM" IST. */
export function istHM(ms: number): string {
  return istOf(ms).toISOString().slice(11, 16);
}
/** The IST day `n` days from today, "YYYY-MM-DD" (the Plan tab's Today / Tomorrow). */
export function istDayOffset(nowMs: number, n: number): string {
  return istDayKey(nowMs + n * DAY_MS);
}

/** null = today; else "Yesterday", "Tomorrow" or "2 Dec" (IST). */
export function dayLabel(iso: string, nowMs: number = Date.now()): string | null {
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return null;
  const key = istDayKey(ms);
  if (key === istDayKey(nowMs)) return null;
  if (key === istDayKey(nowMs - DAY_MS)) return 'Yesterday';
  if (key === istDayKey(nowMs + DAY_MS)) return 'Tomorrow';
  const d = istOf(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}
/** "Today 16:42", "Yesterday 17:00", "2 Dec 17:00" (IST). "—" for anything that is not a date. */
export function stamp(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return '—';
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return '—';
  return `${dayLabel(iso, nowMs) ?? 'Today'} ${istHM(ms)}`;
}
/** "Fri 11 Dec, 18:00" (IST): a repost's "post from" and an ad's start/end, where the weekday helps ("Monday morning"). */
export function longStamp(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso) return '—';
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return '—';
  const d = istOf(ms);
  const year = d.getUTCFullYear() !== istOf(nowMs).getUTCFullYear() ? ` ${d.getUTCFullYear()}` : '';
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year}, ${istHM(ms)}`;
}

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/**
 * What an `<input type="datetime-local">` holds ("2026-12-11T18:00", read as IST) → the ISO string the server wants
 * ("2026-12-11T18:00:00+05:30"). null for anything that is not a real date and time.
 */
export function istLocalToIso(local: string): string | null {
  const m = LOCAL_RE.exec(local.trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi));
  // Date.UTC rolls 31 Feb into March: a value that does not round-trip was not a real date.
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d || h > 23 || mi > 59) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+05:30`;
}
/** An instant → the value to put in an IST `datetime-local` field ("2026-12-11T18:00"). */
export function isoToIstLocal(iso: string): string {
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? '' : istOf(ms).toISOString().slice(0, 16);
}
/** The IST "now" as a datetime-local value, rounded UP to the next `stepMin` minutes (a sensible default start). */
export function istLocalNowRounded(nowMs: number, stepMin = 15): string {
  const step = stepMin * 60_000;
  return isoToIstLocal(new Date(Math.ceil(nowMs / step) * step).toISOString());
}

/** The longest lead a repost request may have (the server refuses more). */
export const REPOST_MAX_DAYS = 14;

/** The `min` and `max` for the custom "post from" field, in IST. */
export function postFromBounds(nowMs: number): { min: string; max: string } {
  return { min: isoToIstLocal(new Date(nowMs).toISOString()), max: isoToIstLocal(new Date(nowMs + REPOST_MAX_DAYS * DAY_MS).toISOString()) };
}

/** Why a custom "post from" cannot be sent, in words; null = fine. The server checks again. */
export function validatePostFrom(local: string, nowMs: number): string | null {
  if (!local.trim()) return 'Choose a date and time.';
  const iso = istLocalToIso(local);
  if (!iso) return 'That is not a valid date and time.';
  const ms = new Date(iso).getTime();
  if (ms <= nowMs) return 'That time has already passed. Choose a later time (IST).';
  if (ms > nowMs + REPOST_MAX_DAYS * DAY_MS) return `Choose a time within the next ${REPOST_MAX_DAYS} days.`;
  return null;
}

// ---- Device code (slug) -----------------------------------------------------------------------------------------------

export const SLUG_MAX = 30;
export const SLUG_RE = /^[a-z0-9-]{1,30}$/;
/** A starting suggestion from a device name: "Blue Phone 2" → "blue-phone-2". */
export function slugFromName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
}
export function slugProblem(slug: string): string | null {
  if (!slug) return 'Enter a code.';
  if (!SLUG_RE.test(slug)) return 'Use only lowercase letters a–z, digits 0–9 and “-”, up to 30 characters.';
  return null;
}

// ---- Words ------------------------------------------------------------------------------------------------------------

export function statusWord(s: RowStatus): string {
  return s === 'TODO' ? 'To do' : s === 'POSTED' ? 'Posted' : 'Skipped';
}
/** "Course", "Shop", "Page"; null for an ordinary article (no label needed). */
export function kindLabel(kind: 'article' | 'course' | 'product' | 'page' | undefined): string | null {
  return kind === 'course' ? 'Course' : kind === 'product' ? 'Shop' : kind === 'page' ? 'Page' : null;
}
export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** "Post again — asked by a@x.in · note" (the note is optional, the person may be unknown). */
export function repostLine(r: Pick<DeviceRepostRow, 'askedBy' | 'note'>): string {
  const by = r.askedBy?.email ? ` — asked by ${r.askedBy.email}` : '';
  return `Post again${by}${r.note ? ` · ${r.note}` : ''}`;
}
/** A repost request's per-device outcome, in the words the requester reads. */
export function targetWord(s: RowStatus): string {
  return s === 'POSTED' ? 'posted' : s === 'SKIPPED' ? 'skipped' : 'not yet';
}
/** The requester (or any ADMIN) may cancel a request that still has an open device; the server enforces it. */
export function canCancelRequest(req: Pick<RepostRequestView, 'cancelled' | 'requestedBy' | 'targets'>, meId: string | undefined, isAdmin: boolean): boolean {
  if (req.cancelled || !req.targets.some((t) => t.status === 'TODO')) return false;
  return isAdmin || (!!meId && req.requestedBy?.id === meId);
}

// ---- The ad card and the "Ad" rows ------------------------------------------------------------------------------------
//
// An ad is a course, product or page push scheduled in Compose. The server picks which one is next on a list and builds its text and
// tracked link (`PromoCard`); this file only words what the card says and works out which call a mark makes.

export type PromoKind = 'course' | 'product' | 'page';
/** "Course", "Product", "Page": the chip on the ad card. */
export function promoKindLabel(kind: PromoKind | null | undefined): string {
  return kind === 'course' ? 'Course' : kind === 'product' ? 'Product' : kind === 'page' ? 'Page' : '';
}

/** The status line of the ad card: "Ad due now", or how many more articles the list still posts first. Empty when there is no ad waiting. */
export function adStatusLine(card: Pick<PromoCard, 'promo' | 'due' | 'afterMore'>): string {
  if (!card.promo) return '';
  if (card.due) return 'Ad due now';
  return `Ad after ${plural(card.afterMore, 'more article', 'more articles')}`;
}

/** The heading of the ad card in one line: "Next ad: <title>", or "Again: <title> — asked by <name>" for a senior's Schedule again (+ " · note"). */
export function adHeadline(promo: NonNullable<PromoCard['promo']>): string {
  if (!promo.again) return `Next ad: ${promo.title}`;
  const by = promo.again.askedBy ? ` — asked by ${promo.again.askedBy}` : '';
  return `Again: ${promo.title}${by}${promo.again.note ? ` · ${promo.again.note}` : ''}`;
}

/** Where a mark of the ad goes: a device's list, or the WhatsApp Premium Group's. */
export type AdListRef = { kind: 'device'; deviceId: string } | { kind: 'premium' };
export type MarkRequest = { path: string; body: { key: string; status: RowStatus } | { targetId: string; status: RowStatus } | { status: RowStatus } };

/**
 * The call "Mark ad posted" (status POSTED) and its undo (TODO) make. An ordinary promo is an ordinary row mark (a device: `/mark {key}`; Premium:
 * `/premium/<key>`); a senior's "Schedule again" has its own target (a device: `/repost-mark {targetId}`; Premium: `/premium/reposts/<targetId>`).
 */
export function adMarkRequest(list: AdListRef, promo: { key: string; again: { targetId: string } | null }, status: RowStatus): MarkRequest {
  if (list.kind === 'device') {
    const base = `/api/whatsapp-devices/${encodeURIComponent(list.deviceId)}`;
    return promo.again
      ? { path: `${base}/repost-mark`, body: { targetId: promo.again.targetId, status } }
      : { path: `${base}/mark`, body: { key: promo.key, status } };
  }
  return promo.again
    ? { path: `/api/whatsapp/premium/reposts/${encodeURIComponent(promo.again.targetId)}`, body: { status } }
    : { path: `/api/whatsapp/premium/${encodeURIComponent(promo.key)}`, body: { status } };
}

export type RowChip = { text: string; ad: boolean };
/**
 * The small labels under a row's headline, in order: "Ad" (a course / product / page push: posted on its own, never in Copy next 2, with its own
 * Posted / Skip), its kind ("Course", "Shop", "Page"), then the category. An article carries only its category.
 */
export function rowChips(r: { ad?: boolean; kind?: 'article' | 'course' | 'product' | 'page'; category?: string | null }): RowChip[] {
  const out: RowChip[] = [];
  if (r.ad === true) out.push({ text: 'Ad', ad: true });
  const kind = kindLabel(r.kind);
  if (kind) out.push({ text: kind, ad: false });
  if (r.category) out.push({ text: r.category, ad: false });
  return out;
}

// ---- Errors -----------------------------------------------------------------------------------------------------------

type ErrLike = { status?: number; body?: unknown; message?: string; outcomeUnknown?: boolean };
/** The server's `error` code of a failed request, or null. */
export function errorCode(e: unknown): string | null {
  const body = (e as ErrLike | undefined)?.body as { error?: unknown } | undefined;
  return typeof body?.error === 'string' ? body.error : null;
}
const CODE_WORDS: Record<string, string> = {
  slug_taken: 'Another device already uses that code. Choose a different one.',
  name_taken: 'Another device already has that name.',
  forbidden: 'You do not have permission to do that.',
  not_found: 'That is no longer there. The screen has been refreshed.',
  headline_required: 'We do not have this article yet. Type its headline below.',
  invalid_request: 'Something in the form is not valid. Check it and try again.',
};
/**
 * A failed request in plain words. A lost reply says the write may have gone through (never "try again"); otherwise the server's own
 * sentence wins over our fallback for its code, and over the status line.
 */
export function deviceErrorMessage(e: unknown, fallback = 'That did not work. Please try again.'): string {
  const err = e as ErrLike | undefined;
  if (err?.outcomeUnknown) return err.message ?? 'No reply from the server in time.';
  const slow = listSlowMessage(e); // a list the server gave up on: always the one sentence that points at Refresh
  if (slow) return slow;
  const code = errorCode(e);
  const body = err?.body as { message?: unknown } | undefined;
  if (typeof body?.message === 'string' && body.message.trim()) return body.message.trim();
  if (code && CODE_WORDS[code]) return CODE_WORDS[code];
  if (err?.status === 403) return CODE_WORDS.forbidden;
  if (err?.status === 404) return CODE_WORDS.not_found;
  if (err?.status === 401 && err.message) return err.message;
  if (err?.status === 0 && err.message) return err.message; // the network / timeout sentences from useApi already read as plain words
  return fallback;
}
