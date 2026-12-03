import { Router } from 'express';
import { requireBearerOrUser } from '../lib/auth';
import { buildToday, type TodayFlags, type TodaySources } from '../services/today';

/**
 * The Today screen's one request (brief 2026-12-03-today-screen). ADMIN or PUBLISHER by cookie session, or the ADMIN_TOKEN bearer
 * (answered as ADMIN, like the other admin reads). Postgres only; each check fails on its own (see services/today.ts), so this
 * answers 200 even when a check could not be read.
 *
 *   GET /api/today   { checkedAt, attention: Row[], today: {...}, checks: {<name>: 'ok' | 'failed'} }
 */
export type TodayRouterOptions = { clock?: () => Date; sources?: Partial<TodaySources>; flags?: Partial<TodayFlags> };

export function createTodayRouter(o: TodayRouterOptions = {}): Router {
  const router = Router();
  router.get('/', requireBearerOrUser(['ADMIN', 'PUBLISHER']), async (req, res, next) => {
    try {
      const role = req.user && req.user.role !== 'ADMIN' ? 'PUBLISHER' : 'ADMIN';
      const payload = await buildToday({ role, now: o.clock ? o.clock() : new Date(), sources: o.sources, flags: o.flags });
      res.setHeader('Cache-Control', 'no-store');
      return res.json(payload);
    } catch (err) {
      return next(err);
    }
  });
  return router;
}
