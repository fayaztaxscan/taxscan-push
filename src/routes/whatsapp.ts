import { Router } from 'express';
import { z } from 'zod';
import { requireBearerOrUser } from '../lib/auth';
import { env } from '../lib/env';
import { safeErrorLog } from '../lib/httpErrors';
import { dayProblem, getQueue, istDay, markArticle } from '../services/whatsapp/queue';
import { getPremiumList, markPremium } from '../services/whatsapp/premium';
import { markPremiumAgain } from '../services/whatsapp/promoAgain';
import { LIST_SLOW_BODY, ListSlowError, runList } from '../services/whatsapp/deadline';

/**
 * WhatsApp channel queue (brief 2026-11-02-whatsapp-channel-queue). Nothing posts to WhatsApp by itself: this lists the
 * pushed articles with a ready post, and the team marks each Posted or Skipped. ADMIN or PUBLISHER (or the bearer).
 * Behind WHATSAPP_QUEUE_ENABLED: off = 404 on both endpoints, before any auth.
 *
 *   GET  /api/whatsapp/queue?date=YYYY-MM-DD   IST day, default today, up to 14 days back
 *   POST /api/whatsapp/queue/:campaignId       {status: 'POSTED' | 'SKIPPED' | 'TODO', articleKey?: 'push:<id>:<ms>'}
 *
 * WhatsApp "Premium group" list (brief 2026-12-03-whatsapp-premium-group): every taxscan.in article captured in the last 48 hours, with a
 * ready post and team-shared Posted / Skipped marks. Same STAFF gate, but its OWN flag, WHATSAPP_PREMIUM_ENABLED (off = 404 on both):
 *
 *   GET  /api/whatsapp/premium                 {rows, next2, counts, adCard}  (rows also carry the pushed promos, `ad: true`; next2 = articles only)
 *   POST /api/whatsapp/premium/:articleKey     {status: 'POSTED' | 'SKIPPED' | 'TODO'}; the key is URL-encoded (a current article's key is its URL)
 *   POST /api/whatsapp/premium/reposts/:targetId  {status}  the Premium Group's part of a senior's "Schedule again" of a promo (brief 2026-12-10-whatsapp-ads-stage-b, Follow-up 5)
 *
 * `articleKey` is the row the editor saw, sent for a row of the all-pushes rule (WHATSAPP_ALL_PUSHES_FROM): the mark is stored for that
 * push alone. Without it a campaign at or after the time is marked under its own push key, and anything older as before.
 */
export type WhatsAppRouterOptions = {
  enabled?: () => boolean;
  /** The Premium group list's own switch; default `env.whatsapp.premiumEnabled`. */
  premiumEnabled?: () => boolean;
  clock?: () => Date;
  portal?: () => string;
  /** Tests inject the all-pushes time; default `env.whatsapp.allPushesFrom`. */
  allPushesFrom?: () => Date | null;
  /** The time limit of the two lists (default 15 s) and the length that makes a load worth a log line (default 2 s); tests make them small. */
  listDeadlineMs?: () => number;
  slowListMs?: () => number;
};

const STAFF = requireBearerOrUser(['ADMIN', 'PUBLISHER']);
const MarkSchema = z.object({ status: z.enum(['POSTED', 'SKIPPED', 'TODO']), articleKey: z.string().regex(/^push:[^:\s]+:\d+$/).optional() }).strict();
const PremiumMarkSchema = z.object({ status: z.enum(['POSTED', 'SKIPPED', 'TODO']) }).strict();

export function createWhatsAppRouter(o: WhatsAppRouterOptions = {}): Router {
  const router = Router();
  const enabled = o.enabled ?? (() => env.whatsapp.queueEnabled);
  const premiumEnabled = o.premiumEnabled ?? (() => env.whatsapp.premiumEnabled);
  const nowOf = o.clock ?? (() => new Date());
  const portalOf = o.portal ?? (() => env.rss.portal);
  // `undefined` = read env at call time (as today's flags are); a test's injected function wins.
  const rule = () => (o.allPushesFrom ? { allPushesFrom: o.allPushesFrom() } : {});
  const limits = () => ({ ...(o.listDeadlineMs ? { deadlineMs: o.listDeadlineMs() } : {}), ...(o.slowListMs ? { slowMs: o.slowListMs() } : {}) });

  // Each list answers 404 BEFORE any auth when its own flag is off; everything else under /api/whatsapp follows the queue's flag, as before.
  router.use((req, res, next) => {
    const premium = req.path === '/premium' || req.path.startsWith('/premium/');
    return (premium ? premiumEnabled() : enabled()) ? next() : void res.status(404).json({ error: 'not_found' });
  });

  router.get('/queue', STAFF, async (req, res) => {
    try {
      const now = nowOf();
      const raw = typeof req.query.date === 'string' && req.query.date !== '' ? req.query.date : istDay(now);
      const problem = dayProblem(raw, now);
      if (problem) return res.status(400).json({ error: 'invalid_date', message: problem });
      return res.json(await runList('channel', (deadline) => getQueue(portalOf(), raw, { ...rule(), deadline }), { ...limits(), rowsOf: (r) => r.rows.length }));
    } catch (err) {
      if (err instanceof ListSlowError) return res.status(503).json(LIST_SLOW_BODY);
      console.error('[whatsapp] queue failed', safeErrorLog(err));
      return res.status(500).json({ error: 'internal_error' });
    }
  });

  router.post('/queue/:campaignId', STAFF, async (req, res) => {
    const parsed = MarkSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_request' });
    try {
      const r = await markArticle(portalOf(), String(req.params.campaignId), parsed.data.status, req.user?.id ?? null, nowOf(), {
        ...rule(),
        ...(parsed.data.articleKey ? { key: parsed.data.articleKey } : {}),
      });
      // 409: the sender unticked WhatsApp on Compose for this push (brief 2026-11-09-compose-skip-pages); nothing was changed.
      if (!r.ok) return r.reason === 'compose_skip' ? res.status(409).json({ error: 'compose_skip' }) : res.status(404).json({ error: 'not_found' });
      return res.json({ ok: true, status: r.status });
    } catch (err) {
      console.error('[whatsapp] mark failed', safeErrorLog(err));
      return res.status(500).json({ error: 'internal_error' });
    }
  });

  router.get('/premium', STAFF, async (_req, res) => {
    try {
      return res.json(await runList('premium', (deadline) => getPremiumList(portalOf(), nowOf(), { ...rule(), deadline }), { ...limits(), rowsOf: (r) => r.rows.length }));
    } catch (err) {
      if (err instanceof ListSlowError) return res.status(503).json(LIST_SLOW_BODY);
      console.error('[whatsapp] premium list failed', safeErrorLog(err));
      return res.status(500).json({ error: 'internal_error' });
    }
  });

  router.post('/premium/reposts/:targetId', STAFF, async (req, res) => {
    const parsed = PremiumMarkSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_request' });
    try {
      const r = await markPremiumAgain(String(req.params.targetId), parsed.data.status, req.user?.id ?? null, nowOf());
      if (!r.ok) return res.status(404).json({ error: 'not_found' });
      return res.json({ ok: true, status: r.status });
    } catch (err) {
      console.error('[whatsapp] premium again mark failed', safeErrorLog(err));
      return res.status(500).json({ error: 'internal_error' });
    }
  });

  router.post('/premium/:articleKey', STAFF, async (req, res) => {
    const parsed = PremiumMarkSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_request' });
    try {
      const r = await markPremium(portalOf(), String(req.params.articleKey), parsed.data.status, req.user?.id ?? null, nowOf(), rule());
      if (!r.ok) return res.status(404).json({ error: 'not_found' });
      return res.json({ ok: true, status: r.status });
    } catch (err) {
      console.error('[whatsapp] premium mark failed', safeErrorLog(err));
      return res.status(500).json({ error: 'internal_error' });
    }
  });

  return router;
}
