import path from 'path';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { loadSocialImage, socialImageUrl } from '../services/social/picture';
import { requireBearerOrUser, requireUser } from '../lib/auth';
import { Prisma, type Subscriber } from '@prisma/client';
import {
  dispatchCampaign,
  executeCampaign,
  DEFAULT_NOTIFICATION_BADGE,
  DEFAULT_NOTIFICATION_ICON,
  type Sender,
} from '../services/send';
import { endpointHint, sendToSubscriber } from '../lib/push';
import { getMetrics, listCampaigns } from '../services/metrics';
import { customReportWindow, getReport, reportWindow } from '../services/reports';
import { getReadsReport } from '../services/readsReport';
import { readsEnabled, readsSourceNote } from '../services/reads';
import { customSurfacesWindow, getSurfacesReport } from '../services/surfacesReport';
import { getAudienceReport, rangePeriods } from '../services/audienceReport';
import { getWhatsAppReport, WaRequestError } from '../services/reportsWhatsApp';
import {
  getSurfacesBackfillRun,
  startSurfacesBackfill,
  surfacesBackfillConfigProblem,
  validateSurfacesBackfill,
} from '../services/surfacesBackfill';
import { lastReportEmailRun, sendScheduledReport } from '../services/reportScheduler';
import { backupStatus } from '../services/backup';
import { pendingQueue } from '../services/pacer';
import { isPageGone } from '../services/linkCheck';
import { PENDING_REVIEW_WHERE } from '../services/reviewQueue';
import { isQuietHours, nextAllowedAt } from '../lib/quietHours';
import { DOUBLED_LINK_MESSAGE, MOVED_SHOP_MESSAGE, isAllowedPushUrl, isDoubledUrl, isMovedShopUrl, toNewShopUrl } from '../lib/urlAllowlist';
import { makePublicLimiter } from '../lib/rateLimit';
import { recordAudit } from '../lib/audit';
import { unknownSocialKeysWithWhatsApp } from '../services/social/pages';
import { backfillConfigProblem, getBackfillRun, startBackfill, validateBackfillRange } from '../services/cmsViews/backfill';
import { isViewsSyncRunning } from '../services/cmsViews/sync';
import { requestClientIp } from '../lib/clientIp';
import { refuseWhileShuttingDown } from '../lib/lifecycle';

function base64urlByteLength(s: string): number {
  const padded = s + '='.repeat((4 - (s.length % 4)) % 4);
  const std = padded.replace(/-/g, '+').replace(/_/g, '/');
  try {
    return Buffer.from(std, 'base64').length;
  } catch {
    return -1;
  }
}

const SubscriptionSchema = z.object({
  endpoint: z.string().min(1),
  keys: z.object({
    p256dh: z
      .string()
      .min(1)
      .refine((s) => base64urlByteLength(s) === 65, {
        message: 'p256dh must base64url-decode to 65 bytes',
      }),
    auth: z
      .string()
      .min(1)
      .refine((s) => base64urlByteLength(s) === 16, {
        message: 'auth must base64url-decode to 16 bytes',
      }),
  }),
});

const SubscribeSchema = z.object({
  subscription: SubscriptionSchema,
  portal: z.string().min(1),
  topics: z.array(z.string()).optional(),
  userAgent: z.string().optional(),
  source: z.string().optional(),
});

const UnsubscribeSchema = z.object({
  endpoint: z.string().min(1),
});

const TRACK_TYPES = [
  'PROMPT_SHOWN',
  'PROMPT_ALLOW_CLICKED',
  'PROMPT_DECLINED',
  'PROMPT_BLOCKED',
  'PROMPT_IGNORED',
  'PROMPT_ACCEPTED',
  'CLICKED',
  'DISMISSED',
] as const;
// Soft-prompt context. A closed set of short enums — this is a public,
// unauthenticated endpoint, so nothing free-form reaches the database.
const PromptMetaSchema = z
  .object({
    device: z.enum(['mobile', 'desktop']).optional(),
    landing: z.boolean().optional(),
    variant: z.enum(['v1', 'v2']).optional(),
    // 'button' = the site's own "Get alerts" button, through TaxscanPush.openAlerts() (brief 2026-12-03-prompt-second-chance).
    trigger: z.enum(['second-page', 'dwell', 'scroll', 'manual', 'button']).optional(),
    how: z.enum(['no', 'close', 'escape']).optional(),
    // 'second' = the card shown the 1-day "second chance" after an ignored browser prompt (SOFT_PROMPT_SECOND_CHANCE).
    chance: z.enum(['second']).optional(),
    // How many times this browser has been shown the card, coarse on purpose: 1st, 2nd, 3rd or later. No id, no list of times.
    asked: z.enum(['1', '2', '3+']).optional(),
  })
  .strict();
const TrackSchema = z.object({
  type: z.enum(TRACK_TYPES),
  endpoint: z.string().min(1).optional(),
  campaignId: z.string().min(1).optional(),
  meta: PromptMetaSchema.optional(),
});

const TargetSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('all') }),
  z.object({ type: z.literal('topics'), topics: z.array(z.string().min(1)).min(1) }),
]);

const allowedHostsMessage =
  env.allowedPushHosts.length > 0
    ? `Click URL must link to one of these sites: ${env.allowedPushHosts.join(', ')}. Update ALLOWED_PUSH_HOSTS to add another.`
    : 'Invalid Click URL.';
// The doors for a NEW push (send, test push). One message per problem, the plain ones first.
const pushUrlField = z
  .string()
  .min(1)
  .superRefine((url, ctx) => {
    const message = isDoubledUrl(url) ? DOUBLED_LINK_MESSAGE : isMovedShopUrl(url) ? MOVED_SHOP_MESSAGE : isAllowedPushUrl(url) ? null : allowedHostsMessage;
    if (message) ctx.addIssue({ code: 'custom', message });
  });

const SendSchema = z.object({
  portal: z.string().min(1),
  title: z.string().min(1),
  body: z.string().min(1),
  url: pushUrlField,
  icon: z.string().optional(),
  target: TargetSchema,
  breaking: z.boolean().optional(),
  // Manual full-reach override: bypasses the daily cap + per-subscriber
  // cooldown so the send reaches every eligible subscriber. See CampaignInput.
  force: z.boolean().optional(),
  scheduledAt: z.string().datetime().optional(),
  // One-time id per composed message (the SPA's Compose screen). A repeat with
  // the same id is refused with 409 — see duplicateSend below.
  clientRequestId: z.string().min(8).max(100).optional(),
  // The Compose picture for LinkedIn + Facebook (brief 2026-11-08-social-picture): a SocialImage id from POST /api/social-picture.
  // Ignored (never stored) while SOCIAL_PICTURE_ENABLED is off.
  socialImageId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  // The social pages the sender UNTICKED on Compose for this one push (brief 2026-11-09-compose-skip-pages): keys from
  // GET /api/social/pages. Each must be an ACTIVE page at send time (400 unknown_social_page otherwise, nothing sent). Missing or empty =
  // today's behaviour (every page). Stored on the Campaign as sent.
  socialSkip: z.array(z.string().min(1).max(80)).max(40).optional(),
});

/** P2002 on Campaign.clientRequestId: a concurrent twin of this send won the create. */
function isDuplicateRequestId(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') return false;
  const target = (err.meta as { target?: unknown } | undefined)?.target;
  return Array.isArray(target) ? target.includes('clientRequestId') : String(target ?? '').includes('clientRequestId');
}

// Moved to lib/push.ts (staff devices use it too); re-exported for existing importers.
export { endpointHint };

// Test-on-this-device: the admin's own browser subscribes (via the SPA) and
// posts its subscription here to receive a one-off preview of the composed
// notification. No DB row, no portal — it reaches ONLY the device that asked.
const TestDeviceSchema = z.object({
  subscription: z.object({
    endpoint: z.string().min(1),
    keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
  }),
  title: z.string().min(1),
  body: z.string().min(1),
  url: pushUrlField,
  icon: z.string().optional(),
});

function badRequest(res: Response, err: z.ZodError) {
  // a link problem also goes in `message`, so the screen shows the sentence on its own
  const link = err.issues.find((i) => i.path[0] === 'url' && i.code === 'custom');
  return res.status(400).json({ error: 'invalid_request', ...(link ? { message: link.message } : {}), issues: err.issues });
}

export function createApiRouter(
  opts: {
    sender?: Sender;
    publicPerMin?: number;
    clock?: () => Date;
    linkCheck?: boolean;
    isUrlDead?: (url: string) => Promise<boolean>;
  } = {},
): Router {
  const router = Router();
  const clock = opts.clock ?? (() => new Date());

  // Push now (Queue + Review) — the two editor doors that send at once.
  // Quiet hours: readers are promised "never at night", so during 23:00–07:00
  // IST only an explicit Breaking send goes through (owner's decision,
  // 2026-10-21); otherwise 409 and NOTHING changes — the item stays queued.
  function quietHoursBlock(req: Request): { resumesAt: Date } | null {
    if (req.body?.breaking === true) return null;
    const now = clock();
    if (!isQuietHours(now, env.send.quietStart, env.send.quietEnd)) return null;
    return { resumesAt: nextAllowedAt(now, env.send.quietStart, env.send.quietEnd) };
  }
  // Link check, as the pacer does: a deleted article is archived (EXPIRED)
  // instead of pushed to everyone. Fail-open — only a 404/410 counts.
  async function archiveIfDead(campaign: { id: string; url: string }): Promise<boolean> {
    if (!(await isPageGone(campaign.url, opts))) return false;
    await prisma.campaign.update({ where: { id: campaign.id }, data: { status: 'EXPIRED' } });
    // eslint-disable-next-line no-console
    console.warn('[push-now] article gone from the site — archived, not sent', campaign);
    return true;
  }

  // Per-IP rate limiter for the four public endpoints (subscribe /
  // unsubscribe / track / config). The login limiter lives on the auth
  // router instead (src/routes/auth.ts).
  const publicLimiter = makePublicLimiter(opts.publicPerMin ?? env.rateLimit.publicPerMin);

  router.post('/subscribe', publicLimiter, async (req, res, next) => {
    try {
      const parsed = SubscribeSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const { subscription, portal, topics, userAgent, source } = parsed.data;

      // Default-topics rule: no subscriber ends up receiving nothing. iZooto
      // migrants and brand-new subscribers landing through any code path get
      // ['all'] if they haven't actively narrowed. Existing subscribers keep
      // their previous choice on a no-topics recapture.
      const existing = await prisma.subscriber.findUnique({
        where: { endpoint: subscription.endpoint },
        select: { topics: true },
      });
      const explicit = topics && topics.length > 0;
      const preserved = !explicit && existing && existing.topics.length > 0;
      const finalTopics = explicit
        ? topics!
        : preserved
          ? existing!.topics
          : ['all'];

      const subscriber = await prisma.subscriber.upsert({
        where: { endpoint: subscription.endpoint },
        create: {
          endpoint: subscription.endpoint,
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth,
          portal,
          topics: finalTopics,
          userAgent: userAgent ?? null,
          status: 'ACTIVE',
        },
        update: {
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth,
          portal,
          topics: finalTopics,
          userAgent: userAgent ?? null,
          status: 'ACTIVE',
        },
      });

      await prisma.event.create({
        data: {
          type: 'SUBSCRIBED',
          subscriberId: subscriber.id,
          meta: source ? { source } : undefined,
        },
      });

      return res.status(201).json({ id: subscriber.id });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/unsubscribe', publicLimiter, async (req, res, next) => {
    try {
      const parsed = UnsubscribeSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);

      const sub = await prisma.subscriber.findUnique({
        where: { endpoint: parsed.data.endpoint },
      });
      if (sub) {
        await prisma.subscriber.update({
          where: { id: sub.id },
          data: { status: 'EXPIRED' },
        });
        await prisma.event.create({
          data: { type: 'UNSUBSCRIBED', subscriberId: sub.id },
        });
      }

      return res.status(200).json({ ok: true });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/track', publicLimiter, async (req, res, next) => {
    try {
      const parsed = TrackSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const { type, endpoint, campaignId, meta } = parsed.data;

      // DISMISSED is accepted (older service workers still post it) but no
      // longer stored. Nothing in the codebase ever read it, and it had grown
      // to 1.17M rows — 18% of the Event table — for no consumer. Recording
      // data with no reader is how the delivery log reached 6.4M rows; see
      // src/sweepers/eventRetention.ts. Still 204: the SW treats this as
      // best-effort and must not retry.
      if (type === 'DISMISSED') return res.status(204).end();

      let subscriberId: string | null = null;
      if (endpoint) {
        const sub = await prisma.subscriber.findUnique({ where: { endpoint } });
        if (sub) subscriberId = sub.id;
      }

      let resolvedCampaignId: string | null = null;
      if (campaignId) {
        const campaign = await prisma.campaign.findUnique({ where: { id: campaignId } });
        if (campaign) resolvedCampaignId = campaign.id;
      }

      await prisma.event.create({
        data: {
          type,
          subscriberId,
          campaignId: resolvedCampaignId,
          ...(meta && Object.keys(meta).length ? { meta } : {}),
        },
      });

      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  router.get('/config', publicLimiter, (_req, res) => {
    return res.json({
      vapidPublicKey: env.vapid.publicKey,
      promptVariant: env.softPrompt.v2 ? 'v2' : 'v1',
      promptRealScroll: env.softPrompt.realScroll,
      promptSecondChance: env.softPrompt.secondChance,
    });
  });

  router.post('/send', requireBearerOrUser(), refuseWhileShuttingDown, async (req, res, next) => {
    try {
      const parsed = SendSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const { scheduledAt, socialImageId: pictureId, socialSkip: skipSent, ...rest } = parsed.data;
      // The unticked social pages: each name once, every one an ACTIVE page right now. Checked FIRST, before anything is read or created,
      // so a refusal leaves no campaign, no send and no rows.
      const socialSkip = [...new Set(skipSent ?? [])];
      if (socialSkip.length) {
        const unknown = await unknownSocialKeysWithWhatsApp(socialSkip);
        if (unknown.length) {
          return res.status(400).json({
            error: 'unknown_social_page',
            keys: unknown,
            message: 'Some of the pages you unticked are not in use any more. Reload Compose and try again; nothing was sent.',
          });
        }
      }
      // The picture is kept only with the setting on, and only when it was really uploaded.
      let socialImageId: string | null = null;
      if (pictureId && env.social.pictureEnabled) {
        if (!(await prisma.socialImage.findUnique({ where: { id: pictureId }, select: { id: true } }))) {
          return res.status(400).json({ error: 'unknown_picture', message: 'The picture for social posts was not found. Upload it again.' });
        }
        socialImageId = pictureId;
      }
      const input = { ...rest, ...(socialImageId ? { socialImageId } : {}), ...(socialSkip.length ? { socialSkip } : {}) };

      // `force` is only honored on immediate dispatch. A future-scheduled send
      // is persisted as a SCHEDULED Campaign and later run by the sweeper, which
      // has no `force` to read (it's not a Campaign column) — so it would
      // silently fall back to the normal cap/cooldown. Reject the combination
      // rather than mislead the sender.
      if (input.force && scheduledAt && new Date(scheduledAt).getTime() > Date.now()) {
        return res.status(400).json({
          error: 'invalid_request',
          message: 'force is only supported for immediate sends, not scheduled ones',
        });
      }
      // Bearer-authenticated requests have no req.user (intentional —
      // RSS poller / cron). Cookie-authenticated requests have it set
      // by requireUser inside requireBearerOrUser. Either way we just
      // forward the optional id; dispatchCampaign writes it onto
      // Campaign.createdByUserId and the audit row.
      const createdByUserId = req.user?.id ?? null;

      // A Compose send that arrives twice with the same one-time id — a retry
      // after the browser gave up waiting, or a double click — must not push the
      // same message to every subscriber again. The first request owns the id;
      // the repeat gets 409 with the original campaign, and nothing is sent.
      // The unique index on clientRequestId backs this check for two requests
      // that arrive at the same instant.
      const duplicateSend = async (): Promise<Response> => {
        const original = await prisma.campaign.findUnique({
          where: { clientRequestId: input.clientRequestId! },
          select: { id: true, status: true },
        });
        return res.status(409).json({
          error: 'duplicate_send',
          campaignId: original?.id ?? null,
          status: original?.status ?? null,
          message:
            'This message was already sent (or is still sending). Nothing was sent again — check Campaigns.',
        });
      };
      if (input.clientRequestId) {
        const seen = await prisma.campaign.findUnique({
          where: { clientRequestId: input.clientRequestId },
          select: { id: true },
        });
        if (seen) return duplicateSend();
      }

      // A page that answers 404 / 410 is not sent (now or later). Refused BEFORE anything is created, so the one-time id is not used
      // up: correct the link and press again.
      if (await isPageGone(input.url, opts)) {
        return res.status(410).json({ error: 'dead_link', message: 'This page was not found, so nothing was sent. Check the link and try again.' });
      }

      const run = async () => {
        if (scheduledAt) {
          const when = new Date(scheduledAt);
          if (when.getTime() > Date.now()) {
            const campaign = await prisma.campaign.create({
              data: {
                portal: input.portal,
                title: input.title,
                body: input.body,
                url: input.url,
                icon: input.icon ?? null,
                target: input.target as object,
                status: 'SCHEDULED',
                scheduledAt: when,
                createdByUserId,
                clientRequestId: input.clientRequestId ?? null,
                socialImageId,
                // a scheduled send keeps its unticked pages until it fires; the workers honour them then
                socialSkip,
              },
            });
            return {
              campaignId: campaign.id,
              status: 'SCHEDULED' as const,
              sent: 0,
              capped: 0,
              cooled: 0,
              expiredPruned: 0,
              failed: 0,
              deferred: { scheduledAt: when.toISOString() },
            };
          }
        }
        return dispatchCampaign({ ...input, createdByUserId }, { sender: opts.sender });
      };

      try {
        return res.status(200).json(await run());
      } catch (err) {
        if (input.clientRequestId && isDuplicateRequestId(err)) return duplicateSend();
        throw err;
      }
    } catch (err) {
      return next(err);
    }
  });

  // Preview the composed notification on the caller's own device only. The SPA
  // subscribes the admin's browser and posts that subscription here; we push a
  // single notification straight to it — no subscriber row, no audience.
  router.post('/send/test-device', requireBearerOrUser(), async (req, res, next) => {
    try {
      const parsed = TestDeviceSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const { subscription, title, body, url, icon } = parsed.data;
      const sender = opts.sender ?? sendToSubscriber;
      const device = {
        id: 'test-device',
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
      } as Subscriber;
      const outcome = await sender(device, {
        title,
        body,
        url,
        icon: icon || DEFAULT_NOTIFICATION_ICON,
        badge: DEFAULT_NOTIFICATION_BADGE,
        tag: 'taxscan-test',
      });
      if (!outcome.ok) {
        return res.status(502).json({
          error: 'push_failed',
          message:
            'statusCode' in outcome
              ? `Push service returned ${outcome.statusCode}. Re-enable test notifications and try again.`
              : 'Could not deliver to this device. Re-enable test notifications and try again.',
        });
      }
      return res.json({ ok: true });
    } catch (err) {
      return next(err);
    }
  });

  // --- Editorial review queue (SEND_PACING_PLAN.md §6 / Stage 3) -------------
  // Unclassified (REVIEW) articles held by the poller surface here for an editor
  // to Approve (→ QUALIFIED, the pacer sends it on the next slot), Reject (drop,
  // never sent) or Push now (immediate full-reach send). A pending item is a
  // DRAFT campaign with sendQueue=REVIEW and reviewedAt=null.

  router.get('/review', requireBearerOrUser(), async (req, res, next) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      const items = await prisma.campaign.findMany({
        where: PENDING_REVIEW_WHERE,
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: { id: true, title: true, body: true, url: true, authority: true, createdAt: true },
      });
      return res.json({ items });
    } catch (err) {
      return next(err);
    }
  });

  // Atomic claim helper: only acts on a still-pending REVIEW item, so two
  // editors (or an editor + a retry) can't double-handle the same row.
  async function claimReviewItem(id: string): Promise<boolean> {
    const claim = await prisma.campaign.updateMany({
      where: { id, status: 'DRAFT', sendQueue: 'REVIEW', reviewedAt: null },
      data: { reviewedAt: new Date() },
    });
    return claim.count > 0;
  }

  router.post('/review/:id/approve', requireBearerOrUser(), async (req, res, next) => {
    try {
      const userId = req.user?.id ?? null;
      const ok = await claimReviewItem(req.params.id);
      if (!ok) return res.status(404).json({ error: 'review_item_not_found' });
      // Promote into the QUALIFIED pool; the pacer ranks it in the regulatory
      // tier (null authority) and sends it on the next available slot.
      await prisma.campaign.update({
        where: { id: req.params.id },
        data: { sendQueue: 'QUALIFIED' },
      });
      await recordAudit({
        userId,
        action: 'REVIEW_APPROVED',
        resourceType: 'campaign',
        resourceId: req.params.id,
      });
      return res.json({ ok: true, id: req.params.id, queue: 'QUALIFIED' });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/review/:id/reject', requireBearerOrUser(), async (req, res, next) => {
    try {
      const userId = req.user?.id ?? null;
      const ok = await claimReviewItem(req.params.id);
      if (!ok) return res.status(404).json({ error: 'review_item_not_found' });
      // reviewedAt is now set, so it leaves the queue; it stays a REVIEW DRAFT
      // which the pacer never selects → effectively dropped, record preserved.
      await recordAudit({
        userId,
        action: 'REVIEW_REJECTED',
        resourceType: 'campaign',
        resourceId: req.params.id,
      });
      return res.json({ ok: true, id: req.params.id });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/review/:id/push', requireBearerOrUser(), refuseWhileShuttingDown, async (req, res, next) => {
    try {
      const userId = req.user?.id ?? null;
      const quiet = quietHoursBlock(req);
      if (quiet) return res.status(409).json({ error: 'quiet_hours', resumesAt: quiet.resumesAt });
      const ok = await claimReviewItem(req.params.id);
      if (!ok) return res.status(404).json({ error: 'review_item_not_found' });
      // Attribute the push to the editor who clicked → shows as Manual, not Automatic.
      if (userId) {
        await prisma.campaign.update({ where: { id: req.params.id }, data: { createdByUserId: userId } });
      }
      const campaign = await prisma.campaign.findUnique({ where: { id: req.params.id } });
      if (!campaign) return res.status(404).json({ error: 'review_item_not_found' });
      if (await archiveIfDead(campaign)) return res.status(410).json({ error: 'dead_link' });
      // Immediate full-reach send (bypasses the per-subscriber cap/cooldown,
      // like force). Its SENT events count toward the pacer's daily ceiling and
      // reset the spacing clock, exactly as a manual force push does.
      const result = await executeCampaign(campaign, {
        sender: opts.sender,
        cap: Infinity,
        minGapMinutes: 0,
      });
      await recordAudit({
        userId,
        action: 'REVIEW_PUSHED',
        resourceType: 'campaign',
        resourceId: campaign.id,
        metadata: {
          sent: result.sent,
          failed: result.failed,
          expiredPruned: result.expiredPruned,
          breaking: req.body?.breaking === true,
        },
      });
      return res.json({ ok: true, id: campaign.id, ...result });
    } catch (err) {
      return next(err);
    }
  });

  // --- Send queue (SEND_PACING_PLAN.md §5) -----------------------------------
  // The QUALIFIED/FALLBACK articles the poller has captured and the pacer will
  // release on its 45-min slots, listed in the exact order they will send. An
  // editor can "Push now" any of them to jump it ahead of its slot (a full-reach
  // force send, like the Review queue's Push-now).

  router.get('/queue', requireBearerOrUser(), async (_req, res, next) => {
    try {
      const items = await pendingQueue(env.rss.portal);
      return res.json({
        items: items.map((c) => ({
          id: c.id,
          title: c.title,
          body: c.body,
          url: c.url,
          authority: c.authority,
          sendQueue: c.sendQueue,
          createdAt: c.createdAt,
        })),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/queue/:id/push', requireBearerOrUser(), refuseWhileShuttingDown, async (req, res, next) => {
    try {
      const userId = req.user?.id ?? null;
      const quiet = quietHoursBlock(req);
      if (quiet) return res.status(409).json({ error: 'quiet_hours', resumesAt: quiet.resumesAt });
      // Atomic claim: flip a still-pending auto-queue DRAFT to SCHEDULED, exactly
      // as the pacer does, so a concurrent pacer tick can't also send it. Attribute
      // it to the editor who clicked (so the Campaigns list shows it as Manual,
      // not Automatic).
      const claim = await prisma.campaign.updateMany({
        where: { id: req.params.id, status: 'DRAFT', sendQueue: { in: ['QUALIFIED', 'FALLBACK'] } },
        data: { status: 'SCHEDULED', createdByUserId: userId, claimedAt: new Date() },
      });
      if (claim.count === 0) return res.status(404).json({ error: 'queue_item_not_found' });
      const campaign = await prisma.campaign.findUnique({ where: { id: req.params.id } });
      if (!campaign) return res.status(404).json({ error: 'queue_item_not_found' });
      if (await archiveIfDead(campaign)) return res.status(410).json({ error: 'dead_link' });
      // Immediate full-reach send (bypasses the per-subscriber cap/cooldown). Its
      // SENT events count toward the pacer's daily ceiling and reset the spacing
      // clock, exactly like a manual force push or a Review "Push now".
      const result = await executeCampaign(campaign, {
        sender: opts.sender,
        cap: Infinity,
        minGapMinutes: 0,
      });
      await recordAudit({
        userId,
        action: 'CAMPAIGN_DISPATCHED',
        resourceType: 'campaign',
        resourceId: campaign.id,
        metadata: {
          sent: result.sent,
          failed: result.failed,
          expiredPruned: result.expiredPruned,
          source: 'queue_push',
          breaking: req.body?.breaking === true,
        },
      });
      return res.json({ ok: true, id: campaign.id, ...result });
    } catch (err) {
      return next(err);
    }
  });

  // Admin user guide. Auth-gated so it is NOT public — the SPA's session cookie
  // satisfies requireBearerOrUser on a same-origin navigation. One copy only: the
  // HTML under <repo>/docs (a PDF is made on the spot from the Guide screen's
  // "Print / Save as PDF"; the stored PDF was removed 29 Oct 2026).
  // HTML version — the SPA's /guide route embeds this in an iframe so the guide
  // reads inline (the authored doc is self-contained with its own styles).
  router.get('/guide.html', requireBearerOrUser(), (_req, res) => {
    const htmlPath = path.resolve(__dirname, '..', '..', 'docs', 'Taxscan-Push-Admin-Guide.html');
    res.sendFile(htmlPath, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'guide_not_found' });
    });
  });

  // The old PDF address (bookmarks, links in sent mail, ?download=1) lands on the Guide screen.
  router.get('/guide', requireBearerOrUser(), (_req, res) => {
    res.redirect(302, '/admin/guide');
  });

  router.get('/campaigns', requireBearerOrUser(), async (req, res, next) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      // ?createdByUserId=<id> backs the Activity / "Show only mine" filter
      // in the SPA (Phase 7). Free-form string; non-matching values just
      // return an empty list rather than 400.
      const createdByUserId =
        typeof req.query.createdByUserId === 'string'
          ? req.query.createdByUserId
          : undefined;
      const campaigns = await listCampaigns(limit, { createdByUserId });
      // READS_SOURCE=cms: say where the Reads columns came from (absent otherwise: the payload is unchanged).
      if (env.cmsViews.source === 'cms') {
        const used = { ga: campaigns.some((c) => c.readsFrom?.includes('ga')), cms: campaigns.some((c) => c.readsFrom?.includes('cms')) };
        return res.json({ campaigns, readsSource: { mode: 'cms', note: readsSourceNote('cms', used) } });
      }
      return res.json({ campaigns });
    } catch (err) {
      return next(err);
    }
  });

  // Cancel a scheduled push (brief 2026-12-23-shopscan-links). One atomic write, so it cannot cross the sweeper's claim: exactly one of
  // the two changes the row. A pacer / Queue claim is also SCHEDULED but has no `scheduledAt`, and is never cancelled here.
  router.post('/campaigns/:id/cancel', requireBearerOrUser(), async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const done = await prisma.campaign.updateMany({ where: { id, status: 'SCHEDULED', scheduledAt: { not: null } }, data: { status: 'CANCELLED' } });
      if (done.count === 0) return res.status(409).json({ error: 'not_cancellable', message: 'This push has already started or was sent.' });
      await recordAudit({
        userId: req.user?.id ?? null,
        action: 'CAMPAIGN_CANCELLED',
        resourceType: 'campaign',
        resourceId: id,
        metadata: { campaignId: id },
        ipAddress: requestClientIp(req),
      });
      return res.json({ ok: true, id });
    } catch (err) {
      return next(err);
    }
  });

  // "Schedule again → Everywhere" (brief 2026-12-10-whatsapp-ads-stage-b, Follow-up 5): what Compose needs to open PRE-FILLED from a push that was made in Compose.
  // Read-only: nothing is created and nothing is sent until the sender presses Schedule on Compose, where every check (allowlist, night rule, duplicate_send) runs
  // as usual. Never carries breaking / force (a repeat is never an urgent send), and the page ticks are limited to the pages that are still in use.
  router.get('/campaigns/:id/compose-copy', requireBearerOrUser(), async (req, res, next) => {
    try {
      const c = await prisma.campaign.findUnique({
        where: { id: String(req.params.id) },
        select: { id: true, title: true, body: true, url: true, icon: true, target: true, socialSkip: true, socialImageId: true, createdByUserId: true },
      });
      // only a push somebody composed (or pushed by hand) can be repeated: the pacer's and the RSS captures' pushes have no sender
      if (!c || !c.createdByUserId) return res.status(404).json({ error: 'not_found', message: 'Only a push made in Compose can be scheduled again.' });
      const t = TargetSchema.safeParse(c.target);
      const bad = new Set(await unknownSocialKeysWithWhatsApp(c.socialSkip));
      // the picture, only while its stored file still exists (it is not in the backup; an old one may be gone)
      const img = c.socialImageId && env.social.pictureEnabled ? await loadSocialImage(c.socialImageId) : null;
      const picture = img ? { id: img.id, url: socialImageUrl(img) } : null;
      return res.json({
        campaignId: c.id,
        title: c.title,
        body: c.body,
        url: toNewShopUrl(c.url),
        icon: c.icon,
        target: t.success ? t.data : { type: 'all' },
        socialSkip: c.socialSkip.filter((k) => !bad.has(k)),
        picture,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/metrics', requireBearerOrUser(), async (_req, res, next) => {
    try {
      const metrics = await getMetrics();
      return res.json(metrics);
    } catch (err) {
      return next(err);
    }
  });

  // Coverage & Quality report (weekly default; ?period=monthly, or
  // ?period=custom&from=YYYY-MM-DD&to=YYYY-MM-DD for an ad-hoc range of up to
  // 30 IST days, both ends inclusive). Counts every captured article in the
  // window — the basis for the in-app view + emails.
  router.get('/reports', requireBearerOrUser(), async (req, res, next) => {
    try {
      if (req.query.period === 'custom') {
        let window: { start: Date; end: Date };
        try {
          window = customReportWindow(String(req.query.from ?? ''), String(req.query.to ?? ''));
        } catch (e) {
          return res.status(400).json({
            error: 'bad_range',
            message: e instanceof Error ? e.message : 'Invalid date range.',
          });
        }
        const report = await getReport({ portal: env.rss.portal, period: 'custom', ...window });
        return res.json(report);
      }
      const period = req.query.period === 'monthly' ? 'monthly' : 'weekly';
      const { start, end } = reportWindow(period, new Date());
      const report = await getReport({ portal: env.rss.portal, period, start, end });
      return res.json(report);
    } catch (err) {
      return next(err);
    }
  });

  // The "Reads" report: bench×window + category×window pageview aggregates
  // over trailing windows, served from the daily-built GaReadsReport cache row.
  // Never calls GA at request time. `ready:false` until the first build lands.
  router.get('/reports/reads', requireBearerOrUser(), async (_req, res, next) => {
    try {
      if (!readsEnabled()) {
        return res.status(404).json({ error: 'disabled', message: 'Reads reporting is not enabled.' });
      }
      const row = await getReadsReport(env.rss.portal);
      if (!row) {
        return res.json({ ready: false, message: 'The first reads report has not been built yet — check back shortly.' });
      }
      // A cached build of the OTHER source (READS_SOURCE was flipped) is never served under the new label.
      if ((row.payload.source?.mode ?? 'ga') !== env.cmsViews.source) {
        return res.json({ ready: false, message: 'The reads report is being rebuilt for the new reads source — check back shortly.' });
      }
      return res.json({ ready: true, generatedAt: row.generatedAt, ...row.payload });
    } catch (err) {
      return next(err);
    }
  });

  // The "Surfaces" report: Google Discover / Search News tab / Google News pickup (CLICKS and
  // IMPRESSIONS — never comparable with the "Reads" pageviews) by category and
  // by bench over the same trailing windows the Reads tab uses. Aggregated from
  // the locally-mirrored ArticleSurfaceStat, so this never calls Google either.
  // `ready:false` while nothing has synced yet — the normal state for the first
  // 2-3 days after enabling the flag, since Search Console back-fills nothing.
  router.get('/reports/surfaces', requireBearerOrUser(), async (req, res, next) => {
    try {
      if (!env.searchConsole.enabled) {
        return res
          .status(404)
          .json({ error: 'disabled', message: 'Google Discover and news reporting is not enabled.' });
      }
      // ?from=&to= switches to the custom range (that span + the equally-long
      // one before it). Validated server-side, like the coverage report's
      // custom window — the SPA's own check is a courtesy, not the control.
      let range: { from: string; to: string } | undefined;
      if (req.query.from !== undefined || req.query.to !== undefined) {
        const from = String(req.query.from ?? '');
        const to = String(req.query.to ?? '');
        try {
          customSurfacesWindow(from, to);
        } catch (e) {
          return res.status(400).json({
            error: 'bad_range',
            message: e instanceof Error ? e.message : 'Invalid date range.',
          });
        }
        range = { from, to };
      }
      const payload = await getSurfacesReport(env.rss.portal, { range });
      if (payload.dataThrough === null) {
        return res.json({
          ready: false,
          message:
            'No Google Discover or news data has synced yet — Search Console reports 2-3 days late, so check back shortly.',
        });
      }
      return res.json({ ready: true, generatedAt: new Date().toISOString(), ...payload });
    } catch (err) {
      return next(err);
    }
  });

  // The "Audience" report: is the push audience growing or shrinking, and why (brief 2026-12-03-reports-audience). Active subscribers,
  // gained vs lost, prompt grants per day and a period-by-period table. `?mode=weeks|months` (default weeks) or `?from&to` (a custom
  // span of up to 400 days, compared with the equally long span before it; validated like the Surfaces tab). Read-only, cached 60 s,
  // never calls an outside service. The client must use the payload's `compare`, never infer it from the column order.
  router.get('/reports/audience', requireBearerOrUser(), async (req, res, next) => {
    try {
      const portal = env.rss.portal;
      let payload;
      if (req.query.from !== undefined || req.query.to !== undefined) {
        const from = String(req.query.from ?? '');
        const to = String(req.query.to ?? '');
        try {
          rangePeriods(from, to);
        } catch (e) {
          return res.status(400).json({
            error: 'bad_range',
            message: e instanceof Error ? e.message : 'Invalid date range.',
          });
        }
        payload = await getAudienceReport({ portal, range: { from, to } });
      } else {
        const mode = req.query.mode;
        if (mode !== undefined && mode !== 'weeks' && mode !== 'months') {
          return res.status(400).json({ error: 'bad_mode', message: 'mode must be weeks or months.' });
        }
        payload = await getAudienceReport({ portal, mode: mode === 'months' ? 'months' : 'weeks' });
      }
      if (payload.dataFrom === null) {
        return res.json({ ready: false, message: "Audience figures aren't ready yet." });
      }
      return res.json({ ready: true, ...payload });
    } catch (err) {
      return next(err);
    }
  });

  // The "WhatsApp" report: views that came in through a WhatsApp link, by the link's utm_campaign (devices, channel, premium, other) per
  // day / week / month, and the top 10 articles per tag (brief 2026-12-10-whatsapp-reads-by-device). `?from&to` (both or neither; up to
  // 400 days, validated like Surfaces / Audience) and `?group=day|week|month`. Reads the CMS views mirror in Postgres only, cached 60 s.
  // `ready:false` (200) while READS_SOURCE is not `cms`, or before the CMS has sent a counted day. Any signed-in user, or the bearer.
  router.get('/reports/whatsapp', requireBearerOrUser(), async (req, res, next) => {
    try {
      const str = (v: unknown): string | undefined => (v === undefined ? undefined : String(v));
      const payload = await getWhatsAppReport({
        portal: env.rss.portal,
        request: { from: str(req.query.from), to: str(req.query.to), group: str(req.query.group) },
      });
      return res.json(payload);
    } catch (err) {
      if (err instanceof WaRequestError) return res.status(400).json({ error: err.code, message: err.message });
      return next(err);
    }
  });

  // Outcome of the last off-platform backup, so the Dashboard can warn when the
  // copy that survives losing Railway has gone stale. `overdue` is computed
  // here rather than in the client: the schedule is server-side knowledge, and
  // "no run at all" must read as a problem once the feature is switched on.
  router.get('/backup-status', requireBearerOrUser(), async (_req, res, next) => {
    try {
      // Daily schedule, so two consecutive misses (50 h) is the signal — short enough
      // to be actionable, long enough not to cry wolf over one blip. One rule, in backupStatus().
      const st = await backupStatus();
      if (!st.enabled) return res.json({ enabled: false, lastRun: null, overdue: false });
      const { overdue, lastRun: run } = st;
      return res.json({
        enabled: true,
        overdue,
        lastRun: run
          ? {
              ranAt: run.ranAt,
              ok: run.ok,
              objectKey: run.objectKey,
              rows: run.rows,
              bytes: run.bytes,
              tables: run.tables,
              error: run.error,
            }
          : null,
      });
    } catch (err) {
      return next(err);
    }
  });

  // Outcome of the last SCHEDULED report email run, so the Reports screen can
  // warn when one failed. Before PR #54 a failed run existed only as a line in
  // the deploy logs: the 2026-08-31 weekly and 2026-09-01 monthly both sent
  // zero of six ("plan expired" at the provider) and went unnoticed for a week.
  // `lastRun: null` until the first scheduled run after deploy — not an error.
  router.get('/reports/email-status', requireBearerOrUser(), async (_req, res, next) => {
    try {
      const run = await lastReportEmailRun(env.rss.portal);
      if (!run) return res.json({ lastRun: null });
      return res.json({
        lastRun: {
          period: run.period,
          ranAt: run.ranAt,
          recipients: run.recipients,
          sent: run.sent,
          failed: run.failed,
          error: run.error,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  // Preview the report email — sends it to the requesting user only, so they can
  // check how it looks before the scheduled run reaches everyone.
  router.post('/reports/test-email', requireUser(), async (req, res, next) => {
    try {
      const period = req.body?.period === 'monthly' ? 'monthly' : 'weekly';
      const u = req.user?.id
        ? await prisma.user.findUnique({ where: { id: req.user.id }, select: { email: true } })
        : null;
      if (!u?.email) return res.status(400).json({ error: 'no_email_for_user' });
      // record:false — a preview to one person must not become the state the
      // Reports banner reports on, in either direction.
      const result = await sendScheduledReport({ period, recipients: [u.email], record: false });
      if (result.failed > 0) {
        return res.status(502).json({ error: 'email_failed', message: 'Email could not be sent — check email config.' });
      }
      return res.json({ ok: true, to: u.email, articles: result.total });
    } catch (err) {
      return next(err);
    }
  });

  // Report-only recipients (internal emails that get the weekly/monthly report
  // but have no login or push). Admin-managed. App users always receive it too.
  const ReportRecipientSchema = z.object({ email: z.string().email() });

  router.get('/report-recipients', requireUser(['ADMIN']), async (_req, res, next) => {
    try {
      const items = await prisma.reportRecipient.findMany({ orderBy: { createdAt: 'desc' } });
      return res.json({ items });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/report-recipients', requireUser(['ADMIN']), async (req, res, next) => {
    try {
      const parsed = ReportRecipientSchema.safeParse(req.body);
      if (!parsed.success) return badRequest(res, parsed.error);
      const email = parsed.data.email.trim().toLowerCase();
      const item = await prisma.reportRecipient.upsert({
        where: { email },
        update: { active: true },
        create: { email },
      });
      return res.status(201).json({ item });
    } catch (err) {
      return next(err);
    }
  });

  router.delete('/report-recipients/:id', requireUser(['ADMIN']), async (req, res, next) => {
    try {
      await prisma.reportRecipient.delete({ where: { id: req.params.id } }).catch(() => undefined);
      return res.status(204).end();
    } catch (err) {
      return next(err);
    }
  });

  // Lists recent subscribers so an operator can find their own device for the
  // test segment. The push endpoint is a delivery credential, so only a short
  // hint (push-service host + last 6 chars) leaves the server — never the URL.
  router.get('/admin/subscribers', requireBearerOrUser(['ADMIN']), async (req, res, next) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);
      const rows = await prisma.subscriber.findMany({
        where: { status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          id: true,
          endpoint: true,
          topics: true,
          userAgent: true,
          createdAt: true,
          portal: true,
        },
      });
      const subscribers = rows.map(({ endpoint, ...rest }) => ({
        ...rest,
        endpointHint: endpointHint(endpoint),
      }));
      return res.json({ subscribers, testSegmentTopic: env.testSegmentTopic });
    } catch (err) {
      return next(err);
    }
  });

  // One-off CMS views history backfill (Feed 2), run inside the app because the CMS fences door V on our
  // static egress IPs and the shell can't reach the service. In-memory run state; see services/cmsViews/backfill.ts.
  router.post('/admin/cms-views/backfill', requireBearerOrUser(['ADMIN']), async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { from?: unknown; to?: unknown; dryRun?: unknown };
      const range = validateBackfillRange(body.from, body.to);
      if ('error' in range) return res.status(400).json({ error: 'invalid_range', message: range.error });
      if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') return res.status(400).json({ error: 'invalid_dry_run' });
      const dryRun = body.dryRun === true;
      const problem = backfillConfigProblem();
      if (problem) return res.status(409).json({ error: problem });
      if (!dryRun && isViewsSyncRunning()) return res.status(409).json({ error: 'sync_running' });
      const started = startBackfill({ ...range, dryRun });
      if (!started) return res.status(409).json({ error: 'sync_running' });
      await recordAudit({
        userId: req.user?.id ?? null,
        action: 'CMS_VIEWS_BACKFILL_STARTED',
        resourceType: 'CmsArticleView',
        resourceId: started.run.id,
        metadata: { from: range.from, to: range.to, dryRun },
        ipAddress: requestClientIp(req),
      });
      return res.status(202).json(started.run);
    } catch (err) {
      next(err);
    }
  });

  router.get('/admin/cms-views/backfill/:id', requireBearerOrUser(['ADMIN']), (req, res) => {
    const run = getBackfillRun(req.params.id);
    // In memory: after an app restart the id is gone — rerun the same range (idempotent).
    if (!run) return res.status(404).json({ error: 'backfill_not_found' });
    return res.json(run);
  });

  // History backfill of ONE Surfaces search type (discover / news / googleNews), run inside the app because the prod
  // database and shell can't be reached from outside. In-memory run state; see services/surfacesBackfill.ts.
  router.post('/admin/surfaces/backfill', requireBearerOrUser(['ADMIN']), async (req, res, next) => {
    try {
      const input = validateSurfacesBackfill((req.body ?? {}) as { surface?: unknown; from?: unknown; to?: unknown });
      if ('error' in input) return res.status(400).json(input);
      const problem = surfacesBackfillConfigProblem();
      if (problem) return res.status(409).json({ error: problem });
      const started = startSurfacesBackfill(input);
      if (!started) return res.status(409).json({ error: 'sync_running' });
      await recordAudit({
        userId: req.user?.id ?? null,
        action: 'SURFACES_BACKFILL_STARTED',
        resourceType: 'ArticleSurfaceStat',
        resourceId: started.run.id,
        metadata: { surface: input.surface.type, from: input.from, to: input.to, chunks: started.run.chunks.length },
        ipAddress: requestClientIp(req),
      });
      return res.status(202).json(started.run);
    } catch (err) {
      next(err);
    }
  });

  router.get('/admin/surfaces/backfill/:id', requireBearerOrUser(['ADMIN']), (req, res) => {
    const run = getSurfacesBackfillRun(req.params.id);
    // In memory: after an app restart the id is gone — rerun the same range (idempotent).
    if (!run) return res.status(404).json({ error: 'backfill_not_found' });
    return res.json(run);
  });

  router.post('/admin/subscribers/:id/test-segment', requireBearerOrUser(['ADMIN']), async (req, res, next) => {
    try {
      const sub = await prisma.subscriber.findUnique({ where: { id: req.params.id } });
      if (!sub) return res.status(404).json({ error: 'subscriber_not_found' });
      const topic = env.testSegmentTopic;
      if (sub.topics.includes(topic)) {
        return res.json({ subscriber: { id: sub.id, topics: sub.topics }, added: false });
      }
      const updated = await prisma.subscriber.update({
        where: { id: sub.id },
        data: { topics: { push: topic } },
        select: { id: true, topics: true },
      });
      return res.json({ subscriber: updated, added: true });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
