import cron from 'node-cron';
import type { Campaign } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { isQuietHours, startOfTodayIST, isBeforeIST } from '../lib/quietHours';
import { executeCampaign, type Sender } from './send';
import { authorityTier } from './classify';
import { safeErrorLog } from '../lib/httpErrors';
import { isShuttingDown, scheduleCron } from '../lib/lifecycle';

/**
 * The editorial pacer (SEND_PACING_PLAN.md §4–§5). Replaces "send each article
 * immediately, drop cooled subscribers" with the iZooto-style cadence the team
 * ran by hand: ONE push per global ~45-min slot, each to its full targeted
 * audience, best-article-first, deferring (never dropping) the rest.
 *
 * Each tick releases at most one slot, and only when ALL hold:
 *   - outside quiet hours,
 *   - ≥ SEND_SPACING_MINUTES since the last push of ANY kind (auto OR manual —
 *     so a manual force send resets the clock; decision D1/§7),
 *   - today's channel-level push count < DAILY_SEND_CEILING (hard-stops the
 *     automated pacer; manual force via /api/send is NOT gated here and may
 *     exceed it — decision D1),
 *   - a pending article exists.
 *
 * Selection (decision D2/D3, §5): top QUALIFIED (today-before-older, then
 * authority tier, then oldest-published-first); if none pending, top FALLBACK (most-recent
 * ITAT/CESTAT/NCLAT/NCLT) so the channel never sits idle. REVIEW items are NOT
 * auto-sent — an editor approves them into QUALIFIED first (Stage 3).
 *
 * All queries are scoped to one portal (Phase 1 = "taxscan"); the per-subscriber
 * cap/cooldown are bypassed here (cap=Infinity, minGap=0) because the channel
 * spacing + daily ceiling ARE the volume control now.
 */

export type PacerDeps = {
  sender?: Sender;
  now?: Date;
  spacingMinutes?: number;
  dailyCeiling?: number;
  quietStart?: string;
  quietEnd?: string;
  portal?: string;
  backfillEnabled?: boolean;
  morningUntil?: string;
  /** Override env.linkCheck.enabled. Defaults to the env value. */
  linkCheck?: boolean;
  /** Injectable for tests — defaults to a real HEAD request. */
  isUrlDead?: (url: string) => Promise<boolean>;
};

export type PacerReason =
  | 'sent'
  | 'quiet_hours'
  | 'spacing'
  | 'ceiling'
  | 'empty'
  | 'dead_link'
  | 'shutting_down'
  | 'error';

/**
 * Has the CMS already removed this article? Used to stop a post that was
 * deleted between capture and its send slot from going out as a dead link.
 *
 * FAIL-OPEN: only an explicit 404/410 counts as dead. A timeout, a network
 * error or a 5xx returns false and the article sends as normal — a flaky
 * check must never silently hold the channel. taxscan resolves articles by
 * the trailing id and 301s any slug, so a renamed headline is NOT dead.
 */
export async function isUrlDeadDefault(url: string, timeoutMs: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: controller.signal,
    });
    return res.status === 404 || res.status === 410;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export type PacerResult = {
  released: 'QUALIFIED' | 'FALLBACK' | null;
  campaignId: string | null;
  reason: PacerReason;
  /** Channel-level pushes already sent today (IST), before this tick. */
  sentToday: number;
  /** True when this slot was filled by the morning backfill (§5a). */
  backfill: boolean;
};

/** IST-calendar-day key for a timestamp (newer day = larger number). */
function dayKey(d: Date): number {
  return startOfTodayIST(d).getTime();
}

/**
 * Rank two pending QUALIFIED articles for slot selection (lower sorts first):
 *   1. Newer IST calendar day first — today's news before older backlog (D3).
 *   2. Authority tier — Supreme Court → High Court → regulatory/approved (§5).
 *   3. Publish time — OLDEST first, so a cluster of same-day, same-tier articles
 *      goes out in the order it was published (decision D3, revised 2026-06-18:
 *      was newest-first; the first-published ruling should not send last).
 */
export function rankQualified(a: Campaign, b: Campaign): number {
  const dk = dayKey(b.createdAt) - dayKey(a.createdAt); // newer IST day first
  if (dk !== 0) return dk;
  const ta = authorityTier(a.authority);
  const tb = authorityTier(b.authority);
  if (ta !== tb) return ta - tb; // lower tier = higher priority
  return a.createdAt.getTime() - b.createdAt.getTime(); // oldest published first
}

/**
 * The full pending auto-queue, in the exact order the pacer will release it:
 * all QUALIFIED (ranked by `rankQualified`) ahead of all FALLBACK (most-recent
 * first — filler that only sends once nothing qualified is left, decision D2).
 * Backs the admin Queue screen and its "Push now" action.
 */
export async function pendingQueue(portal: string): Promise<Campaign[]> {
  const qualified = await prisma.campaign.findMany({
    where: { portal, status: 'DRAFT', sendQueue: 'QUALIFIED' },
  });
  qualified.sort(rankQualified);
  const fallback = await prisma.campaign.findMany({
    where: { portal, status: 'DRAFT', sendQueue: 'FALLBACK' },
    orderBy: { createdAt: 'desc' },
  });
  return [...qualified, ...fallback];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** CLICKED-event counts for the given campaign ids. */
async function clicksByCampaign(ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.event.groupBy({
    by: ['campaignId'],
    where: { campaignId: { in: ids }, type: 'CLICKED' },
    _count: { _all: true },
  });
  const m = new Map<string, number>();
  for (const r of rows) if (r.campaignId) m.set(r.campaignId, r._count._all);
  return m;
}

/**
 * Clone an already-sent campaign into a fresh DRAFT for re-sending, so the
 * original's stats stay intact. The clone keeps the original's createdAt (so it
 * is NOT mistaken for today's fresh content) but gets its own SENT events today.
 */
export async function cloneForResend(c: Campaign): Promise<Campaign> {
  return prisma.campaign.create({
    data: {
      portal: c.portal,
      title: c.title,
      body: c.body,
      url: c.url,
      icon: c.icon ?? null,
      target: c.target as object,
      status: 'DRAFT',
      sendQueue: c.sendQueue,
      authority: c.authority,
      createdAt: c.createdAt,
      // The clone posts on social as its own push: it keeps the original's Compose picture (brief 2026-11-08-social-picture).
      socialImageId: c.socialImageId ?? null,
    },
  });
}

/**
 * Morning backfill (SEND_PACING_PLAN.md §5a). Fill an otherwise-empty morning
 * slot from YESTERDAY's articles, in priority order:
 *   1) court rulings — SC → Bombay HC → other HC (re-send allowed);
 *   2) else UNSENT other-category items (regulatory/approved before tribunal);
 *   3) else other-category items by most clicks (re-send the best performers).
 * Each yesterday URL is used at most once per day (deduped against today's sends,
 * so the pacer rotates down the list). Returns a ready-to-send DRAFT — a fresh
 * clone when re-sending an already-sent item — or null when nothing is left.
 */
async function backfillSelect(portal: string, now: Date): Promise<Campaign | null> {
  const todayStart = startOfTodayIST(now);
  const yStart = new Date(todayStart.getTime() - DAY_MS);

  // Rotation: never re-send a URL that already went out today — or whose send
  // STARTED today (claimedAt): a clone that crashed mid-send may have reached
  // subscribers without its delivery events landing.
  const sentTodayRows = await prisma.campaign.findMany({
    where: {
      portal,
      OR: [
        { events: { some: { type: 'SENT', createdAt: { gte: todayStart } } } },
        { claimedAt: { gte: todayStart } },
      ],
    },
    select: { url: true },
  });
  const sentUrlsToday = new Set(sentTodayRows.map((c) => c.url));

  const yesterday = await prisma.campaign.findMany({
    where: {
      portal,
      sendQueue: { in: ['QUALIFIED', 'FALLBACK'] },
      status: { not: 'CANCELLED' },
      createdAt: { gte: yStart, lt: todayStart },
    },
  });
  const fresh = yesterday.filter((c) => !sentUrlsToday.has(c.url));
  if (fresh.length === 0) return null;

  const clicks = await clicksByCampaign(fresh.map((c) => c.id));
  const clk = (c: Campaign): number => clicks.get(c.id) ?? 0;
  const isCourt = (c: Campaign): boolean =>
    c.sendQueue === 'QUALIFIED' && authorityTier(c.authority) <= 3;

  // Tier 1 — court rulings: SC → Bombay HC → other HC, then most clicks, then recency.
  const court = fresh
    .filter(isCourt)
    .sort(
      (a, b) =>
        authorityTier(a.authority) - authorityTier(b.authority) ||
        clk(b) - clk(a) ||
        b.createdAt.getTime() - a.createdAt.getTime(),
    );
  // Tier 2 — unsent other-category (regulatory/approved ahead of tribunal filler).
  const otherUnsent = fresh
    .filter((c) => !isCourt(c) && c.status === 'DRAFT')
    .sort(
      (a, b) =>
        (a.sendQueue === 'QUALIFIED' ? 0 : 1) - (b.sendQueue === 'QUALIFIED' ? 0 : 1) ||
        b.createdAt.getTime() - a.createdAt.getTime(),
    );
  // Tier 3 — already-sent other-category by most clicks.
  const otherByClicks = fresh
    .filter((c) => !isCourt(c) && c.status !== 'DRAFT')
    .sort((a, b) => clk(b) - clk(a) || b.createdAt.getTime() - a.createdAt.getTime());

  const pick = court[0] ?? otherUnsent[0] ?? otherByClicks[0] ?? null;
  if (!pick) return null;
  // A never-sent pick can be dispatched directly; an already-sent one is cloned.
  return pick.status === 'DRAFT' ? pick : cloneForResend(pick);
}

/**
 * Pick the single best pending article for a slot. Today's fresh QUALIFIED wins;
 * else (when enabled, in the morning window, and today has produced no qualified
 * article yet) the morning backfill from yesterday; else the normal carryover —
 * any pending QUALIFIED (`rankQualified`) then most-recent FALLBACK filler.
 */
async function selectNext(
  portal: string,
  now: Date,
  backfill: { enabled: boolean; until: string },
): Promise<{ campaign: Campaign | null; viaBackfill: boolean }> {
  const todayStart = startOfTodayIST(now);

  // Today's fresh qualified always wins.
  const todayQ = await prisma.campaign.findMany({
    where: { portal, status: 'DRAFT', sendQueue: 'QUALIFIED', createdAt: { gte: todayStart } },
  });
  if (todayQ.length > 0) {
    todayQ.sort(rankQualified);
    return { campaign: todayQ[0], viaBackfill: false };
  }

  // Morning backfill — only while today has produced NO qualified article yet
  // (sent or pending) and we're inside the morning window. Clones keep their
  // original (yesterday) createdAt, so they don't count as "today's qualified".
  if (backfill.enabled && isBeforeIST(now, backfill.until)) {
    const todayQualified = await prisma.campaign.count({
      where: { portal, sendQueue: 'QUALIFIED', createdAt: { gte: todayStart } },
    });
    if (todayQualified === 0) {
      const pick = await backfillSelect(portal, now);
      if (pick) return { campaign: pick, viaBackfill: true };
    }
  }

  // Normal carryover: any pending qualified (older days first-drained), else filler.
  const qualified = await prisma.campaign.findMany({
    where: { portal, status: 'DRAFT', sendQueue: 'QUALIFIED' },
  });
  if (qualified.length > 0) {
    qualified.sort(rankQualified);
    return { campaign: qualified[0], viaBackfill: false };
  }
  const fb = await prisma.campaign.findFirst({
    where: { portal, status: 'DRAFT', sendQueue: 'FALLBACK' },
    orderBy: { createdAt: 'desc' },
  });
  return { campaign: fb, viaBackfill: false };
}

export async function runPacerTick(deps: PacerDeps = {}): Promise<PacerResult> {
  const now = deps.now ?? new Date();
  const spacingMs = (deps.spacingMinutes ?? env.pacer.spacingMinutes) * 60_000;
  const ceiling = deps.dailyCeiling ?? env.pacer.dailyCeiling;
  const quietStart = deps.quietStart ?? env.send.quietStart;
  const quietEnd = deps.quietEnd ?? env.send.quietEnd;
  const portal = deps.portal ?? env.rss.portal;
  const backfillEnabled = deps.backfillEnabled ?? env.backfill.enabled;
  const morningUntil = deps.morningUntil ?? env.backfill.until;
  const todayStart = startOfTodayIST(now);

  // Channel-level count of pushes sent today: distinct campaigns with a SENT
  // event since IST midnight, this portal. Manual force sends are included, so
  // they bring the automated pacer to its ceiling sooner.
  const sentTodayRows = await prisma.event.findMany({
    where: { type: 'SENT', createdAt: { gte: todayStart }, campaign: { portal } },
    select: { campaignId: true },
    distinct: ['campaignId'],
  });
  const sentToday = sentTodayRows.filter((r) => r.campaignId).length;

  if (isQuietHours(now, quietStart, quietEnd)) {
    return { released: null, campaignId: null, reason: 'quiet_hours', sentToday, backfill: false };
  }
  if (sentToday >= ceiling) {
    return { released: null, campaignId: null, reason: 'ceiling', sentToday, backfill: false };
  }

  // Spacing: time since the last push of any kind (most recent SENT event).
  const lastSent = await prisma.event.findFirst({
    where: { type: 'SENT', campaign: { portal } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (lastSent && now.getTime() - lastSent.createdAt.getTime() < spacingMs) {
    return { released: null, campaignId: null, reason: 'spacing', sentToday, backfill: false };
  }

  // Graceful shutdown (brief 2026-12-10-graceful-shutdown): after the signal this process starts nothing new. Checked before selecting
  // (the morning backfill makes a clone row) and again right before the claim; a campaign already claimed is finished.
  if (isShuttingDown()) {
    return { released: null, campaignId: null, reason: 'shutting_down', sentToday, backfill: false };
  }

  const { campaign, viaBackfill } = await selectNext(portal, now, {
    enabled: backfillEnabled,
    until: morningUntil,
  });
  if (!campaign) {
    return { released: null, campaignId: null, reason: 'empty', sentToday, backfill: false };
  }

  // Atomic claim: only proceed while still DRAFT, guarding against a concurrent
  // tick (or a manual send) racing on the same row.
  if (isShuttingDown()) {
    return { released: null, campaignId: null, reason: 'shutting_down', sentToday, backfill: viaBackfill };
  }
  const claim = await prisma.campaign.updateMany({
    where: { id: campaign.id, status: 'DRAFT' },
    data: { status: 'SCHEDULED', claimedAt: now },
  });
  if (claim.count === 0) {
    return { released: null, campaignId: null, reason: 'empty', sentToday, backfill: false };
  }

  // Link check — after the claim (so no other tick can grab the row while we
  // wait on the network) and before dispatch. A deleted article is archived
  // rather than returned to DRAFT, otherwise every later tick would re-pick it
  // and the queue would wedge on the dead row. The slot is not consumed: the
  // next tick (one minute later) simply selects the next article, since spacing
  // keys off the last SENT event and nothing was sent here.
  const linkCheckEnabled = deps.linkCheck ?? env.linkCheck.enabled;
  if (linkCheckEnabled) {
    const isDead = deps.isUrlDead ?? ((u: string) => isUrlDeadDefault(u, env.linkCheck.timeoutMs));
    // Fail open, like isUrlDeadDefault: a check that THROWS must not leave the
    // claimed row stranded as SCHEDULED — only a confirmed 404/410 stops a send.
    const dead = await isDead(campaign.url).catch((err: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('[pacer] link check threw — sending anyway', { campaignId: campaign.id, err: safeErrorLog(err, { stack: true }) });
      return false;
    });
    if (dead) {
      await prisma.campaign.update({
        where: { id: campaign.id },
        data: { status: 'EXPIRED' },
      });
      // eslint-disable-next-line no-console
      console.warn('[pacer] article gone from the site — archived, not sent', {
        campaignId: campaign.id,
        url: campaign.url,
      });
      return {
        released: null,
        campaignId: campaign.id,
        reason: 'dead_link',
        sentToday,
        backfill: viaBackfill,
      };
    }
  }

  try {
    // Full reach — the channel spacing + ceiling are the volume control, so the
    // per-subscriber cap/cooldown are bypassed here.
    await executeCampaign(campaign, { sender: deps.sender, now, cap: Infinity, minGapMinutes: 0 });
    return {
      released: campaign.sendQueue as 'QUALIFIED' | 'FALLBACK',
      campaignId: campaign.id,
      reason: 'sent',
      sentToday,
      backfill: viaBackfill,
    };
  } catch (err) {
    // executeCampaign already flips the campaign to FAILED on throw.
    // eslint-disable-next-line no-console
    console.error('[pacer] executeCampaign threw', { campaignId: campaign.id, err: safeErrorLog(err, { stack: true }) });
    return { released: null, campaignId: campaign.id, reason: 'error', sentToday, backfill: viaBackfill };
  }
}

/**
 * Close out campaigns stranded mid-send. The pacer and Queue "Push now" claim a
 * row DRAFT → SCHEDULED (scheduledAt = null, claimedAt = now) and executeCampaign
 * flips it to SENT/FAILED when done. If the process dies in between, nothing
 * else ever touches the row: the sweeper only picks scheduledAt <= now, and
 * retention only expires DRAFTs.
 *
 * A stranded row may already have reached part of the audience, so it is NEVER
 * re-sent: with any delivery recorded it becomes SENT (lastSentAt = the last
 * delivery), otherwise FAILED. `staleMinutes` must comfortably exceed the
 * longest send — during a deploy the old container can still be sending.
 */
export async function recoverStrandedClaims(
  deps: { now?: Date; staleMinutes?: number; portal?: string } = {},
): Promise<{ sent: number; failed: number }> {
  const now = deps.now ?? new Date();
  const cutoff = new Date(now.getTime() - (deps.staleMinutes ?? 30) * 60_000);
  const stranded = await prisma.campaign.findMany({
    where: {
      status: 'SCHEDULED',
      scheduledAt: null,
      claimedAt: { lte: cutoff },
      ...(deps.portal ? { portal: deps.portal } : {}),
    },
    select: { id: true, rolledSent: true },
  });

  let sent = 0;
  let failed = 0;
  for (const c of stranded) {
    const last = await prisma.event.findFirst({
      where: { campaignId: c.id, type: 'SENT' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    const delivered = last !== null || c.rolledSent > 0;
    // Guarded on the stranded shape, so a row something else just finished is left alone.
    const r = await prisma.campaign.updateMany({
      where: { id: c.id, status: 'SCHEDULED', scheduledAt: null },
      data: delivered
        ? { status: 'SENT', ...(last ? { lastSentAt: last.createdAt } : {}) }
        : { status: 'FAILED' },
    });
    if (r.count === 0) continue;
    if (delivered) sent += 1;
    else failed += 1;
    // eslint-disable-next-line no-console
    console.warn('[pacer] closed out a campaign stranded mid-send — not re-sent', {
      campaignId: c.id,
      status: delivered ? 'SENT' : 'FAILED',
    });
  }
  return { sent, failed };
}

let isPacing = false;

export function startPacer(): void {
  if (!env.pacer.enabled) {
    // eslint-disable-next-line no-console
    console.log('[pacer] disabled (set PACER_ENABLED=true to start)');
    return;
  }
  if (!cron.validate(env.pacer.cron)) {
    throw new Error(`Invalid PACER_CRON: ${env.pacer.cron}`);
  }
  scheduleCron(
    env.pacer.cron,
    async () => {
      if (isPacing) {
        // eslint-disable-next-line no-console
        console.log('[pacer] previous tick still running, skipping');
        return;
      }
      isPacing = true;
      try {
        await recoverStrandedClaims().catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.error('[pacer] stranded-claim recovery failed', safeErrorLog(err, { stack: true }));
        });
        const r = await runPacerTick();
        if (r.reason === 'sent') {
          // eslint-disable-next-line no-console
          console.log(
            `[pacer] released ${r.released}${r.backfill ? ' (morning backfill)' : ''} campaign=${r.campaignId} (sentToday now ${r.sentToday + 1}/${env.pacer.dailyCeiling})`,
          );
        }
      } finally {
        isPacing = false;
      }
    },
    { timezone: env.rss.tz },
  );
  // eslint-disable-next-line no-console
  console.log(
    `[pacer] scheduled cron="${env.pacer.cron}" spacing=${env.pacer.spacingMinutes}m ceiling=${env.pacer.dailyCeiling}/day tz=${env.rss.tz}`,
  );
}
