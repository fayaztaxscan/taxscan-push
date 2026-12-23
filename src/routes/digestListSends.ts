import { Router, type NextFunction, type Request, type Response } from 'express';
import { requireUser } from '../lib/auth';
import { requestClientIp } from '../lib/clientIp';
import {
  addAllowedList,
  allowedListsView,
  confirmListSend,
  listSendOptions,
  listSendsOn,
  pollCheck,
  searchMailercloudLists,
  setAllowedList,
  startCheck,
  type ListSendsDeps,
  type Refused,
} from '../services/digest/listSends';

/**
 * "Send to other lists" routes (brief 2026-12-23-digest-other-lists), mounted under `/api/digest`. Every path answers 404
 * while the flag is off. A person only (session cookie): the ADMIN_TOKEN bearer is refused, as on Send Free.
 *
 *   ADMIN              /allowed-lists          which Mailercloud lists may be used
 *   ADMIN + PUBLISHER  /list-sends             pick lists, Check, confirm
 */
export function createDigestListSendsRouter(deps: () => ListSendsDeps): Router {
  const router = Router();
  const admin = requireUser(['ADMIN']);
  const sender = requireUser(['ADMIN', 'PUBLISHER']);

  router.use(['/allowed-lists', '/list-sends'], (_req, res, next) => {
    if (!listSendsOn(deps().cfg)) return res.status(404).json({ error: 'not_found' });
    res.setHeader('Cache-Control', 'no-store');
    return next();
  });

  const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (err) {
      next(err);
    }
  };
  const who = (req: Request) => ({ userId: req.user!.id, ip: requestClientIp(req) });
  const refuse = (res: Response, r: Refused) => res.status(r.status).json({ error: r.code, message: r.message });
  const answer = <T extends { ok: true }>(res: Response, r: T | Refused, status = 200) => (r.ok ? res.status(status).json(r) : refuse(res, r));

  router.get('/allowed-lists', admin, handle(async (_req, res) => res.json({ lists: await allowedListsView(deps().portal) })));

  router.get('/allowed-lists/search', admin, handle(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
    return answer(res, await searchMailercloudLists(q, deps()));
  }));

  router.post('/allowed-lists', admin, handle(async (req, res) =>
    answer(res, await addAllowedList(req.body?.mcListId, req.body?.consent, who(req), deps()), 201),
  ));

  for (const [path, active] of [['on', true], ['off', false]] as const) {
    router.post(`/allowed-lists/:id/${path}`, admin, handle(async (req, res) =>
      answer(res, await setAllowedList(req.params.id, active, who(req), deps())),
    ));
  }

  router.get('/list-sends/options', sender, handle(async (req, res) => {
    const out = await listSendOptions(String(req.query.runId ?? ''), deps());
    return out ? res.json(out) : res.status(404).json({ error: 'not_found' });
  }));

  router.post('/list-sends/check', sender, handle(async (req, res) =>
    answer(res, await startCheck(String(req.body?.runId ?? ''), req.body?.listIds, deps()), 202),
  ));

  router.get('/list-sends/check/:checkId', sender, handle(async (req, res) => answer(res, await pollCheck(req.params.checkId, deps()))));

  router.post('/list-sends/confirm', sender, handle(async (req, res) => {
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'confirm_required', message: 'The send must be confirmed.' });
    return answer(res, await confirmListSend(req.body?.checkId, who(req), deps()));
  }));

  return router;
}
