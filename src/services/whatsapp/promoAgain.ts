import { prisma } from '../../lib/prisma';
import type { Actor } from './devices';
import { loadRepostRequests, postFromProblem, repostView, REPOST_NOTE_MAX } from './reposts';
import { isPromoKind } from './pushRows';
import { pushKindOf } from './pushText';
import { PREMIUM_LIST_KEY, isPostablePromo, promoText, type AgainLite, type ListRef } from './promos';
import { istTime } from './queue';
import type { AgainOptions, RepostRequestView, RowStatus } from './deviceTypes';
import type { PromoRowLite } from './promos';

/**
 * "Schedule again" → WhatsApp lists only (brief 2026-12-10-whatsapp-ads-stage-b, Follow-up 5). A senior repeats a Compose PROMO push (course / product / page)
 * on chosen WhatsApp lists without a new push notification and without the social pages: a `WhatsAppRepostRequest` carrying `campaignId`, one
 * `WhatsAppRepostTarget` per chosen device and one `WhatsAppPremiumTarget` for the Premium Group. From `postFrom` it is offered FIRST on each chosen list's
 * ad card ("Again: <title> — asked by <name>"), with the list's tracked /go/ link (the SAME code as the original push: clicks add up per push + list), until that
 * list marks it. The requester sees done / not yet per list in the Repost requests list and may cancel it, exactly as for an article repost.
 */

const kindOfUrl = (url: string): 'course' | 'product' | 'page' | null => {
  const k = pushKindOf(url);
  return k && isPromoKind(k) ? (k as 'course' | 'product' | 'page') : null;
};

/** What the dialog needs: is this push a promo, and the lists it can go to (active devices + the Premium Group when its list is on). */
export async function againOptions(campaignId: string, premiumOn: boolean): Promise<AgainOptions | null> {
  const c = await prisma.campaign.findUnique({ where: { id: campaignId }, select: { id: true, title: true, url: true } });
  if (!c) return null;
  const kind = kindOfUrl(c.url);
  const devices = await prisma.whatsAppDevice.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  return {
    campaignId: c.id,
    title: c.title,
    promo: kind !== null,
    kind,
    lists: [
      ...devices.map((d) => ({ listKey: `device:${d.id}`, name: d.name, kind: 'device' as const, deviceId: d.id })),
      ...(premiumOn ? [{ listKey: PREMIUM_LIST_KEY, name: 'WhatsApp Premium Group', kind: 'premium' as const, deviceId: null }] : []),
    ],
  };
}

export type PromoAgainInput = { deviceIds: 'all' | string[]; premium?: boolean; postFrom: string; note?: string };
export type PromoAgainOutcome = { ok: true; request: RepostRequestView; lists: number } | { ok: false; status: 400 | 404; error: string; message: string };

export async function createPromoAgain(campaignId: string, input: PromoAgainInput, premiumOn: boolean, actor: Actor, now: Date): Promise<PromoAgainOutcome> {
  const c = await prisma.campaign.findUnique({ where: { id: campaignId }, select: { id: true, title: true, url: true } });
  if (!c) return { ok: false, status: 404, error: 'not_found', message: 'That push does not exist.' };
  if (kindOfUrl(c.url) === null) {
    return { ok: false, status: 400, error: 'not_a_promo', message: 'Only a course, a product or a page push can be repeated on the WhatsApp lists. For an article, use Plan → Ask to post again.' };
  }
  const postFrom = new Date(input.postFrom);
  const timeProblem = postFromProblem(postFrom, now);
  if (timeProblem) return { ok: false, status: 400, error: 'invalid_time', message: timeProblem };
  const note = (input.note ?? '').trim();
  if (note.length > REPOST_NOTE_MAX) return { ok: false, status: 400, error: 'note_too_long', message: `The note is limited to ${REPOST_NOTE_MAX} characters.` };
  const active = await prisma.whatsAppDevice.findMany({ where: { active: true }, select: { id: true } });
  const deviceIds = input.deviceIds === 'all' ? active.map((d) => d.id) : [...new Set(input.deviceIds)];
  const activeIds = new Set(active.map((d) => d.id));
  if (deviceIds.some((d) => !activeIds.has(d))) return { ok: false, status: 400, error: 'unknown_device', message: 'One of the chosen devices does not exist or is switched off.' };
  const premium = input.premium === true && premiumOn;
  if (input.premium === true && !premiumOn) return { ok: false, status: 400, error: 'premium_off', message: 'The WhatsApp Premium Group list is not switched on.' };
  if (deviceIds.length === 0 && !premium) return { ok: false, status: 400, error: 'no_lists', message: 'Choose at least one list.' };
  const created = await prisma.whatsAppRepostRequest.create({
    data: {
      articleKey: `promo:${c.id}`, headline: c.title, url: c.url, note: note || null, postFrom, requestedByUserId: actor.id, campaignId: c.id,
      targets: { create: deviceIds.map((deviceId) => ({ deviceId })) },
      ...(premium ? { premiumTarget: { create: {} } } : {}),
    },
    select: { id: true },
  });
  const [full] = await loadRepostRequests({ id: created.id });
  return { ok: true, request: repostView(full), lists: deviceIds.length + (premium ? 1 : 0) };
}

const personName = (u: { email: string } | null | undefined): string | null => (u ? u.email : null);

/**
 * This list's open "again" request, oldest ask first: not cancelled, its time has come, this list has not marked it. The post = the push's title + this list's
 * tracked link (made if needed). null = none (or the push is no longer postable).
 */
export async function openAgainOf(ref: ListRef, now: Date, check?: () => void): Promise<AgainLite | null> {
  const base = { postFrom: { lte: now }, cancelledAt: null, campaignId: { not: null } } as const;
  if (ref.kind === 'device') {
    const targets = await prisma.whatsAppRepostTarget.findMany({
      where: { deviceId: ref.id, status: null, request: base },
      include: { request: { include: { requestedBy: { select: { email: true } } } } },
      orderBy: [{ request: { postFrom: 'asc' } }, { id: 'asc' }],
    });
    return firstAgain(targets, ref, check);
  }
  const targets = await prisma.whatsAppPremiumTarget.findMany({
    where: { status: null, request: base },
    include: { request: { include: { requestedBy: { select: { email: true } } } } },
    orderBy: [{ request: { postFrom: 'asc' } }, { id: 'asc' }],
  });
  return firstAgain(targets, ref, check);
}

type AgainRequest = { campaignId: string | null; headline: string; url: string; note: string | null; postFrom: Date; requestedBy: { email: string } | null };

/**
 * The first target (oldest ask first) whose push can be posted on this list, built into the card's request. Which one it is needs no database round, so ONE link
 * lookup is made, for that one pair (a request further down the line gets its link when it becomes the first).
 */
async function firstAgain(targets: Array<{ id: string; request: AgainRequest }>, ref: ListRef, check?: () => void): Promise<AgainLite | null> {
  const t = targets.find((x) => x.request.campaignId && kindOfUrl(x.request.url) && isPostablePromo({ id: x.request.campaignId, title: x.request.headline, url: x.request.url }, ref));
  return t ? asAgain(t.id, t.request, ref, check) : null;
}

async function asAgain(targetId: string, r: AgainRequest, ref: ListRef, check?: () => void): Promise<AgainLite | null> {
  const kind = kindOfUrl(r.url);
  if (!r.campaignId || !kind) return null;
  const text = await promoText({ id: r.campaignId, title: r.headline, url: r.url }, ref, check);
  if (!text) return null;
  return { targetId, campaignId: r.campaignId, headline: r.headline, kind, askedBy: personName(r.requestedBy), note: r.note, postFrom: r.postFrom.toISOString(), postFromTime: istTime(r.postFrom), text };
}

/** The repeat this list marked posted MOST RECENTLY in the last 48 hours (for "Copy the last ad again"), as a promo row; null = none. */
export async function lastAgainPostedOf(ref: ListRef, now: Date, check?: () => void): Promise<PromoRowLite | null> {
  const since = new Date(now.getTime() - 48 * 3_600_000);
  const base = { campaignId: { not: null }, cancelledAt: null } as const;
  const t =
    ref.kind === 'device'
      ? await prisma.whatsAppRepostTarget.findFirst({
          where: { deviceId: ref.id, status: 'POSTED', actedAt: { gte: since }, request: base },
          include: { request: true },
          orderBy: { actedAt: 'desc' },
        })
      : await prisma.whatsAppPremiumTarget.findFirst({ where: { status: 'POSTED', actedAt: { gte: since }, request: base }, include: { request: true }, orderBy: { actedAt: 'desc' } });
  if (!t || !t.actedAt || !t.request.campaignId) return null;
  const kind = kindOfUrl(t.request.url);
  if (!kind) return null;
  const text = await promoText({ id: t.request.campaignId, title: t.request.headline, url: t.request.url }, ref, check);
  if (!text) return null;
  return {
    key: `again:${t.id}`, campaignId: t.request.campaignId, headline: t.request.headline, kind, pushedAt: t.request.postFrom.toISOString(), pushedTime: istTime(t.request.postFrom),
    status: 'POSTED', text, actedAt: t.actedAt.toISOString(),
  };
}

/** Open "again" requests per device (for the seniors' plan strip: "ads waiting"). */
export async function openAgainCounts(deviceIds: string[], now: Date): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (deviceIds.length === 0) return out;
  const rows = await prisma.whatsAppRepostTarget.groupBy({
    by: ['deviceId'],
    where: { deviceId: { in: deviceIds }, status: null, request: { postFrom: { lte: now }, cancelledAt: null, campaignId: { not: null } } },
    _count: { _all: true },
  });
  for (const r of rows) out.set(r.deviceId, r._count._all);
  return out;
}

export type PremiumAgainMark = { ok: true; status: RowStatus } | { ok: false; reason: 'not_found' };

/** The Premium Group marks its part of a promo "again" request (Posted / Skipped / undo). Any staff member, like the Premium list's own marks. */
export async function markPremiumAgain(targetId: string, status: RowStatus, userId: string | null, now: Date): Promise<PremiumAgainMark> {
  const t = await prisma.whatsAppPremiumTarget.findFirst({ where: { id: targetId, request: { postFrom: { lte: now }, cancelledAt: null } }, select: { id: true } });
  if (!t) return { ok: false, reason: 'not_found' };
  await prisma.whatsAppPremiumTarget.update({
    where: { id: targetId },
    data: status === 'TODO' ? { status: null, actedByUserId: null, actedAt: null } : { status, actedByUserId: userId, actedAt: now },
  });
  return { ok: true, status };
}
