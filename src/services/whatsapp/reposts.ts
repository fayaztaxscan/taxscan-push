import { isAllowedPushUrl } from '../../lib/urlAllowlist';
import { prisma } from '../../lib/prisma';
import { articleKey } from '../reports';
import { isPublicArticleCampaign } from '../social/publicCampaign';
import { articleContentOf, cleanHeadline } from './postText';
import { istDay, istDayBounds, istTime } from './queue';
import type { Actor } from './devices';
import { pushKindOf } from './pushText';
import type { ArticleHit, Person, QuickPicks, RepostInput, RepostRequestView, RowStatus } from './deviceTypes';

/**
 * "Ask to post again" (brief 2026-12-10-whatsapp-devices, scope 6). A senior (ADMIN or ticked) picks an article (found by headline among the captured
 * campaigns, or a pasted taxscan.in article link), the devices, an optional note and the time to post from. From that time the article shows at the
 * top of each chosen device's list until that device marks it. Every request is its own record, so the same article can be asked again later.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const REPOST_MAX_DAYS_AHEAD = 14;
export const REPOST_NOTE_MAX = 140;
/** A little slack so "now" picked on a minute-resolution date-time field is not refused as the past. */
const PAST_GRACE_MS = 2 * 60 * 1000;

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function dayLabel(day: string): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}
const at = (day: string, hour: number): Date => new Date(istDayBounds(day).start.getTime() + hour * HOUR_MS);

/** The three quick picks, as instants. "This evening 18:00" is null once it has passed; "Monday morning" is the next Monday after today. */
export function quickPicks(now: Date): QuickPicks {
  const today = istDay(now);
  const evening = at(today, 18);
  const tomorrow = istDay(new Date(now.getTime() + DAY_MS));
  let monday = tomorrow;
  for (let i = 1; i <= 7; i++) {
    const d = istDay(new Date(istDayBounds(today).start.getTime() + i * DAY_MS));
    if (new Date(`${d}T00:00:00.000Z`).getUTCDay() === 1) { monday = d; break; }
  }
  return {
    evening: now < evening ? { at: evening.toISOString(), label: 'This evening 18:00' } : null,
    tomorrowMorning: { at: at(tomorrow, 8).toISOString(), label: `Tomorrow morning 08:00 (${dayLabel(tomorrow)})` },
    mondayMorning: { at: at(monday, 8).toISOString(), label: `Monday morning 08:00 (${dayLabel(monday)})` },
  };
}

/** null when `postFrom` is fine; otherwise the plain-words reason. */
export function postFromProblem(postFrom: Date, now: Date): string | null {
  if (Number.isNaN(postFrom.getTime())) return 'The time is not valid.';
  if (postFrom.getTime() < now.getTime() - PAST_GRACE_MS) return 'The time to post from has already passed.';
  if (postFrom.getTime() > now.getTime() + REPOST_MAX_DAYS_AHEAD * DAY_MS) return `Choose a time within the next ${REPOST_MAX_DAYS_AHEAD} days.`;
  return null;
}

// --- Finding the article -----------------------------------------------------------------------------------------------------------------

const MIN_Q = 3;

/** Taxscan.in articles whose headline contains `q`, newest capture first, one per article. Any age (the list of campaigns keeps every capture). */
export async function searchArticles(portal: string, q: string): Promise<ArticleHit[]> {
  const term = q.trim();
  if (term.length < MIN_Q) return [];
  const rows = await prisma.campaign.findMany({
    where: { portal, title: { contains: term, mode: 'insensitive' }, url: { contains: 'taxscan.in/' }, status: { not: 'CANCELLED' }, notSentReason: null },
    select: { id: true, title: true, url: true, target: true, createdAt: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 200,
  });
  const seen = new Set<string>();
  const out: ArticleHit[] = [];
  for (const c of rows) {
    if (!isPublicArticleCampaign(c)) continue;
    const k = articleKey(c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ articleKey: k, campaignId: c.id, headline: c.title, url: cleanArticleUrl(c.url), capturedAt: c.createdAt.toISOString() });
    if (out.length >= 15) break;
  }
  return out;
}

/** The same article address on any taxscan host (www or not), ignoring query, fragment and a trailing slash. */
function samePath(a: string, b: string): boolean {
  try {
    const pa = new URL(a.trim()).pathname.replace(/\/+$/, '');
    const pb = new URL(b.trim()).pathname.replace(/\/+$/, '');
    return TAXSCAN.test(new URL(a.trim()).hostname) && pa === pb;
  } catch {
    return false;
  }
}
const TAXSCAN = /(^|\.)taxscan\.in$/i;

/** The article's address without query or fragment (the device UTMs are set when a post is built). */
function cleanArticleUrl(raw: string): string {
  const u = new URL(raw.trim());
  return `${u.origin}${u.pathname}`;
}

export type Resolved = { ok: true; articleKey: string; url: string; headline: string } | { ok: false; error: string; message: string };

/** From a search hit (`campaignId`) or a pasted link (`url`, with `headline` typed when we never captured it). */
export async function resolveArticle(portal: string, input: { campaignId?: string; url?: string; headline?: string }): Promise<Resolved> {
  if (input.campaignId) {
    const c = await prisma.campaign.findFirst({ where: { id: input.campaignId, portal }, select: { id: true, title: true, url: true, target: true } });
    if (!c || !isPublicArticleCampaign(c)) return { ok: false, error: 'not_an_article', message: 'That is not a taxscan.in article.' };
    const url = cleanArticleUrl(c.url);
    if (!isAllowedPushUrl(url)) return { ok: false, error: 'not_an_article', message: 'That link is not on an allowed site.' };
    const headline = cleanHeadline(c.title);
    if (!headline) return { ok: false, error: 'headline_required', message: 'Type the headline for this article.' };
    return { ok: true, articleKey: articleKey({ id: c.id, url }), url, headline };
  }
  const raw = (input.url ?? '').trim();
  if (!raw) return { ok: false, error: 'invalid_request', message: 'Choose an article or paste its link.' };
  let url: string;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme');
    url = `https://${u.hostname.toLowerCase()}${u.pathname}`;
  } catch {
    return { ok: false, error: 'not_an_article', message: 'That is not a web address.' };
  }
  const content = articleContentOf({ url });
  if (content === null || !isAllowedPushUrl(url)) return { ok: false, error: 'not_an_article', message: 'Only taxscan.in article links can be posted again (not a section page, academy or shop).' };
  const key = articleKey({ id: 'pasted', url });
  const same = await prisma.campaign.findMany({ where: { portal, url: { contains: content } }, select: { id: true, title: true, url: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 50 });
  const known = same.find((c) => articleKey(c) === key || samePath(c.url, url));
  const headline = cleanHeadline(known?.title ?? input.headline ?? '');
  if (!headline) return { ok: false, error: 'headline_required', message: 'We have not captured this article. Type its headline.' };
  return { ok: true, articleKey: key, url, headline: headline.slice(0, 300) };
}

// --- Requests ----------------------------------------------------------------------------------------------------------------------------

const personOf = (u: { id: string; email: string } | null | undefined): Person | null => (u ? { id: u.id, email: u.email } : null);

type RequestWith = Awaited<ReturnType<typeof loadRequests>>[number];
async function loadRequests(where: object) {
  return prisma.whatsAppRepostRequest.findMany({
    where,
    include: {
      requestedBy: { select: { id: true, email: true } },
      targets: { include: { device: { select: { name: true } }, actedBy: { select: { id: true, email: true } } }, orderBy: { id: 'asc' } },
      premiumTarget: { include: { actedBy: { select: { id: true, email: true } } } },
    },
    orderBy: [{ postFrom: 'desc' }, { id: 'desc' }],
    take: 100,
  });
}

function view(r: RequestWith): RepostRequestView {
  return {
    id: r.id, headline: r.headline, url: r.url, note: r.note, postFrom: r.postFrom.toISOString(), postFromTime: istTime(r.postFrom),
    requestedBy: personOf(r.requestedBy), cancelled: r.cancelledAt !== null, createdAt: r.createdAt.toISOString(),
    promo: r.campaignId ? { campaignId: r.campaignId, kind: ((k) => (k && k !== 'article' ? k : null))(pushKindOf(r.url)) } : null,
    targets: [
      ...r.targets.map((t) => ({ deviceId: t.deviceId as string | null, deviceName: t.device.name, premium: false, status: (t.status ?? 'TODO') as RowStatus, actedBy: personOf(t.actedBy), actedAt: t.actedAt ? t.actedAt.toISOString() : null })),
      ...(r.premiumTarget
        ? [{ deviceId: null, deviceName: 'WhatsApp Premium Group', premium: true, status: (r.premiumTarget.status ?? 'TODO') as RowStatus, actedBy: personOf(r.premiumTarget.actedBy), actedAt: r.premiumTarget.actedAt ? r.premiumTarget.actedAt.toISOString() : null }]
        : []),
    ],
  };
}

export { loadRequests as loadRepostRequests, view as repostView };

export type CreateOutcome = { ok: true; request: RepostRequestView; deviceCount: number } | { ok: false; status: 400; error: string; message: string };

export async function createRepost(portal: string, input: RepostInput, actor: Actor, now: Date): Promise<CreateOutcome> {
  const postFrom = new Date(input.postFrom);
  const timeProblem = postFromProblem(postFrom, now);
  if (timeProblem) return { ok: false, status: 400, error: 'invalid_time', message: timeProblem };
  const note = (input.note ?? '').trim();
  if (note.length > REPOST_NOTE_MAX) return { ok: false, status: 400, error: 'note_too_long', message: `The note is limited to ${REPOST_NOTE_MAX} characters.` };
  const active = await prisma.whatsAppDevice.findMany({ where: { active: true }, select: { id: true } });
  const deviceIds = input.deviceIds === 'all' ? active.map((d) => d.id) : [...new Set(input.deviceIds)];
  if (deviceIds.length === 0) return { ok: false, status: 400, error: 'no_devices', message: 'Choose at least one device.' };
  const activeIds = new Set(active.map((d) => d.id));
  if (deviceIds.some((d) => !activeIds.has(d))) return { ok: false, status: 400, error: 'unknown_device', message: 'One of the chosen devices does not exist or is switched off.' };
  const art = await resolveArticle(portal, input);
  if (!art.ok) return { ok: false, status: 400, error: art.error, message: art.message };
  const created = await prisma.whatsAppRepostRequest.create({
    data: {
      articleKey: art.articleKey, headline: art.headline, url: art.url, note: note || null, postFrom, requestedByUserId: actor.id,
      targets: { create: deviceIds.map((deviceId) => ({ deviceId })) },
    },
    select: { id: true },
  });
  const [full] = await loadRequests({ id: created.id });
  return { ok: true, request: view(full), deviceCount: deviceIds.length };
}

/** The requests a senior sees: their own (ADMIN: everyone's), the last 14 days plus anything still open. */
export async function listReposts(actor: Actor, now: Date): Promise<RepostRequestView[]> {
  const since = new Date(now.getTime() - 14 * DAY_MS);
  const rows = await loadRequests({
    ...(actor.admin ? {} : { requestedByUserId: actor.id ?? '__none__' }),
    OR: [{ postFrom: { gte: since } }, { cancelledAt: null, OR: [{ targets: { some: { status: null } } }, { premiumTarget: { status: null } }] }],
  });
  return rows.map(view);
}

export type CancelOutcome = { ok: true; removed: number } | { ok: false; status: 403 | 404 | 409; error: string; message: string };

/** Removes the targets nobody has done yet (done ones stay as history) and marks the request cancelled. The requester or an ADMIN. */
export async function cancelRepost(id: string, actor: Actor, now: Date): Promise<CancelOutcome> {
  const r = await prisma.whatsAppRepostRequest.findUnique({ where: { id }, select: { id: true, requestedByUserId: true } });
  if (!r) return { ok: false, status: 404, error: 'not_found', message: 'That request does not exist.' };
  if (!actor.admin && r.requestedByUserId !== actor.id) return { ok: false, status: 403, error: 'forbidden', message: 'Only the person who asked, or an administrator, can cancel this.' };
  const [open, openPremium] = await Promise.all([
    prisma.whatsAppRepostTarget.count({ where: { requestId: id, status: null } }),
    prisma.whatsAppPremiumTarget.count({ where: { requestId: id, status: null } }),
  ]);
  if (open + openPremium === 0) return { ok: false, status: 409, error: 'nothing_open', message: 'Every list has already finished this one.' };
  const [del, delPremium] = await prisma.$transaction([
    prisma.whatsAppRepostTarget.deleteMany({ where: { requestId: id, status: null } }),
    prisma.whatsAppPremiumTarget.deleteMany({ where: { requestId: id, status: null } }),
    prisma.whatsAppRepostRequest.update({ where: { id }, data: { cancelledAt: now } }),
  ]);
  return { ok: true, removed: del.count + delPremium.count };
}
