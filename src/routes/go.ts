import { Router, type Response } from 'express';
import { env } from '../lib/env';
import { safeErrorLog } from '../lib/httpErrors';
import { makePublicLimiter } from '../lib/rateLimit';
import { GO_CODE_RE, isCrawlerAgent, recordClick, resolveGoCode } from '../services/whatsapp/adLinks';
import { listRefOfKey, promoDestination } from '../services/whatsapp/promos';

/**
 * `GET /go/:code` — the tracked ad link (brief 2026-12-10-whatsapp-ads-stage-b; parent brief R4). THE ONE PUBLIC, UNAUTHENTICATED DOOR of WhatsApp Devices.
 * Mounted at the app root (not under /api). Behind WHATSAPP_DEVICES_ENABLED: off = 404.
 *
 * What it does, in this order: flag → rate limit (per real client address, `requestClientIp`, 120 a minute) → the code's SHAPE (`[A-Za-z0-9]{8,16}`, anything else
 * is a 404 with no database read) → the code's row (unknown code → 404) → +1 on today's (IST) counter for that PUSH on that LIST (a device, or the Premium
 * Group; Follow-up 4: an ad is a scheduled Compose promo push), unless the request is a link-preview fetch / crawler / HEAD → 302 to the push's SAVED url with
 * that list's UTMs set (`promoDestination`: `taxscan-whatsapp / whatsapp / whatsapp-<slug> | whatsapp-premium`).
 *
 * Never redirects anywhere but the stored URL: the request's query string, path and headers play no part in the target (no open redirect).
 * Stores nothing about the reader (the counter row is push, list, day, clicks) and logs nothing about the request.
 */
export type GoRouterOptions = {
  enabled?: () => boolean;
  clock?: () => Date;
  /** Requests a minute per client address (default 120). */
  perMin?: number;
};

export const GO_RATE_LIMIT_PER_MIN = 120;

export function createGoRouter(o: GoRouterOptions = {}): Router {
  const router = Router();
  const enabled = o.enabled ?? (() => env.whatsapp.devicesEnabled);
  const nowOf = o.clock ?? (() => new Date());
  const limiter = makePublicLimiter(o.perMin ?? GO_RATE_LIMIT_PER_MIN);
  const notFound = (res: Response) => res.status(404).json({ error: 'not_found' });

  // Every answer from this router (redirect, 404, 429): never cached (Cloudflare fronts push.taxscan.in), no Referer sent on, not indexed.
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex');
    next();
  });

  router.get(
    '/:code',
    (_req, res, next) => (enabled() ? next() : void notFound(res)),
    limiter,
    async (req, res) => {
      const code = req.params.code;
      if (!GO_CODE_RE.test(code)) return notFound(res); // no database read for a malformed code
      try {
        const hit = await resolveGoCode(code);
        if (!hit) return notFound(res);
        const ref = await listRefOfKey(hit.listKey);
        const target = ref ? promoDestination(hit.url, ref) : null;
        if (!target) return notFound(res);
        if (req.method !== 'HEAD' && !isCrawlerAgent(req.get('user-agent'))) {
          try {
            await recordClick(hit.campaignId, hit.listKey, nowOf());
          } catch (err) {
            // A failed count must not strand the reader: still redirect. Logs the error class only (safeErrorLog), never the request.
            console.error('[go] a click was not counted', safeErrorLog(err)); // eslint-disable-line no-console
          }
        }
        return res.redirect(302, target);
      } catch (err) {
        console.error('[go] lookup failed', safeErrorLog(err)); // eslint-disable-line no-console
        return res.status(500).json({ error: 'internal_error' });
      }
    },
  );

  return router;
}
