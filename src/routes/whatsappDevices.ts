import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { requireBearerOrUser } from '../lib/auth';
import { recordAudit } from '../lib/audit';
import { requestClientIp } from '../lib/clientIp';
import { env } from '../lib/env';
import { safeErrorLog } from '../lib/httpErrors';
import {
  PLAN_NOTE_MAX, actorFrom, canOpenDevice, createDevice, devicePortal, getDeviceList, getManage, getPlanOverview, markDeviceRow, markNext, markRepost, MAX_ARTICLES_PER_AD,
  myDevices, planDayProblem, setMembers, setPlan, setSenior, updateDevice, type Actor,
} from '../services/whatsapp/devices';
import { AdReportRangeError, adReportCsv, adReportFileName, getAdReport, listPromos, resolveAdReportRange } from '../services/whatsapp/adReport';
import { againOptions, createPromoAgain } from '../services/whatsapp/promoAgain';
import { cancelRepost, createRepost, listReposts, quickPicks, searchArticles, REPOST_NOTE_MAX } from '../services/whatsapp/reposts';
import { istDay } from '../services/whatsapp/queue';
import { LIST_SLOW_BODY, ListSlowError, runList } from '../services/whatsapp/deadline';

/**
 * WhatsApp Devices (brief 2026-12-10-whatsapp-devices, Stage A). The routes and their response shapes are documented in
 * `services/whatsapp/deviceTypes.ts`. Behind WHATSAPP_DEVICES_ENABLED: off = 404 on every path, before any auth. ADMIN or PUBLISHER (or the
 * bearer, which counts as an administrator) can reach the router; WHO MAY DO WHAT is decided here on the server for every route:
 * ADMIN manages devices, people and the Senior tick; a senior (ADMIN or ticked) runs plan notes, repost requests and the Ad report; a device's manager
 * (assigned) opens and marks only their own devices.
 */
export type WhatsAppDevicesRouterOptions = {
  enabled?: () => boolean;
  clock?: () => Date;
  portal?: () => string;
  /** Tests inject the all-pushes time; default `env.whatsapp.allPushesFrom`. */
  allPushesFrom?: () => Date | null;
  /** Is the WhatsApp Premium Group list on (it is a target of "Schedule again")? Default `env.whatsapp.premiumEnabled`. */
  premiumEnabled?: () => boolean;
  /** The time limit of the lists (default 15 s) and the length that makes a load worth a log line (default 2 s); tests make them small. */
  listDeadlineMs?: () => number;
  slowListMs?: () => number;
};

const STAFF = requireBearerOrUser(['ADMIN', 'PUBLISHER']);
const STATUS = z.enum(['POSTED', 'SKIPPED', 'TODO']);
const ITEM = z.union([z.object({ type: z.literal('article'), key: z.string().min(1).max(500) }).strict(), z.object({ type: z.literal('repost'), targetId: z.string().min(1).max(60) }).strict()]);
const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const CreateSchema = z.object({ name: z.string().min(1).max(60), slug: z.string().min(1).max(60), articlesPerAd: z.number().int().min(1).max(MAX_ARTICLES_PER_AD).optional() }).strict();
const PatchSchema = z.object({ name: z.string().min(1).max(60).optional(), active: z.boolean().optional(), articlesPerAd: z.number().int().min(1).max(MAX_ARTICLES_PER_AD).optional() }).strict();
const MembersSchema = z.object({ userIds: z.array(z.string().min(1)).max(100) }).strict();
const SeniorSchema = z.object({ senior: z.boolean() }).strict();
const PlanSchema = z.object({ day: DAY.optional(), note: z.string().max(PLAN_NOTE_MAX), copyToAll: z.boolean().optional() }).strict();
const MarkSchema = z.object({ key: z.string().min(1).max(500), status: STATUS }).strict();
const RepostMarkSchema = z.object({ targetId: z.string().min(1).max(60), status: STATUS }).strict();
const MarkNextSchema = z.object({ items: z.array(ITEM).min(1).max(2), status: z.enum(['POSTED', 'TODO']) }).strict();
const PromoAgainSchema = z
  .object({
    deviceIds: z.union([z.literal('all'), z.array(z.string().min(1)).max(50)]),
    premium: z.boolean().optional(),
    postFrom: z.string().datetime({ offset: true }),
    note: z.string().max(REPOST_NOTE_MAX).optional(),
  })
  .strict();
const RepostSchema = z
  .object({
    campaignId: z.string().min(1).max(60).optional(),
    url: z.string().min(1).max(2000).optional(),
    headline: z.string().max(300).optional(),
    deviceIds: z.union([z.literal('all'), z.array(z.string().min(1)).min(1).max(50)]),
    note: z.string().max(REPOST_NOTE_MAX).optional(),
    postFrom: z.string().datetime({ offset: true }),
  })
  .strict();

export function createWhatsAppDevicesRouter(o: WhatsAppDevicesRouterOptions = {}): Router {
  const router = Router();
  const enabled = o.enabled ?? (() => env.whatsapp.devicesEnabled);
  const nowOf = o.clock ?? (() => new Date());
  const portalOf = o.portal ?? devicePortal;
  const rule = () => (o.allPushesFrom ? { allPushesFrom: o.allPushesFrom() } : {});
  const premiumOn = o.premiumEnabled ?? (() => env.whatsapp.premiumEnabled);
  const limits = () => ({ ...(o.listDeadlineMs ? { deadlineMs: o.listDeadlineMs() } : {}), ...(o.slowListMs ? { slowMs: o.slowListMs() } : {}) });

  router.use((_req, res, next) => (enabled() ? next() : void res.status(404).json({ error: 'not_found' })));

  const forbidden = (res: Response, message = 'You do not have access to this.') => res.status(403).json({ error: 'forbidden', message });
  const invalid = (res: Response) => res.status(400).json({ error: 'invalid_request' });
  const fail = (res: Response, what: string, err: unknown) => {
    if (err instanceof ListSlowError) return res.status(503).json(LIST_SLOW_BODY); // a list that ran out of time (logged by `runList`)
    console.error(`[whatsapp] devices ${what} failed`, safeErrorLog(err));
    return res.status(500).json({ error: 'internal_error' });
  };
  const audit = (req: Request, action: Parameters<typeof recordAudit>[0]['action'], resourceId: string | null, metadata: Record<string, unknown>) =>
    recordAudit({ userId: req.user?.id ?? null, action, resourceType: 'WhatsAppDevices', resourceId, metadata, ipAddress: requestClientIp(req) });

  /** Wraps a handler: loads who is asking (once) and applies the role gate. */
  const gate = (need: 'any' | 'admin' | 'senior', fn: (req: Request, res: Response, actor: Actor) => Promise<unknown>, what: string): RequestHandler[] => [
    STAFF,
    async (req, res) => {
      try {
        const actor = await actorFrom(req.user);
        if (need === 'admin' && !actor.admin) return forbidden(res, 'Only an administrator can do this.');
        if (need === 'senior' && !actor.senior) return forbidden(res, 'Only a senior can do this.');
        await fn(req, res, actor);
      } catch (err) {
        fail(res, what, err);
      }
    },
  ];
  /** For the routes of ONE device: the asker must be an ADMIN or assigned to it. */
  const deviceGate = (fn: (req: Request, res: Response, actor: Actor, deviceId: string) => Promise<unknown>, what: string) =>
    gate('any', async (req, res, actor) => {
      const id = String(req.params.id);
      if (!(await canOpenDevice(actor, id))) return forbidden(res, 'This device is not linked to your account.');
      return fn(req, res, actor, id);
    }, what);

  // --- Who am I, and what can I open --------------------------------------------------------------------------------------------------
  router.get('/me', ...gate('any', async (_req, res, actor) => res.json(await runList('me', () => myDevices(actor), { ...limits(), rowsOf: (r) => r.devices.length })), 'me'));
  router.get('/manage', ...gate('admin', async (_req, res) => res.json(await getManage()), 'manage'));

  // --- Devices (literal paths first, then /:id/…) -------------------------------------------------------------------------------------
  router.post('/', ...gate('admin', async (req, res) => {
    const p = CreateSchema.safeParse(req.body);
    if (!p.success) return invalid(res);
    const r = await createDevice(p.data);
    if (!r.ok) return res.status(r.status).json({ error: r.error, message: r.message });
    await audit(req, 'WHATSAPP_DEVICE_CREATED', r.device.id, { name: r.device.name, slug: r.device.slug, articlesPerAd: r.device.articlesPerAd });
    return res.status(201).json({ device: r.device });
  }, 'create'));

  router.put('/seniors/:userId', ...gate('admin', async (req, res) => {
    const p = SeniorSchema.safeParse(req.body);
    if (!p.success) return invalid(res);
    const r = await setSenior(String(req.params.userId), p.data.senior);
    if (!r.ok) return res.status(r.status).json({ error: r.error, message: r.message });
    await audit(req, 'WHATSAPP_SENIOR_SET', String(req.params.userId), { senior: p.data.senior });
    return res.json({ ok: true });
  }, 'senior'));

  router.get('/plan', ...gate('senior', async (req, res) => {
    const now = nowOf();
    const day = typeof req.query.day === 'string' && req.query.day !== '' ? req.query.day : istDay(now);
    if (!DAY.safeParse(day).success || planDayProblem(day, now)) return res.status(400).json({ error: 'invalid_day', message: 'A plan can be read for today or tomorrow.' });
    return res.json(await runList('plan', (deadline) => getPlanOverview(portalOf(), day, now, { ...rule(), deadline }), { ...limits(), rowsOf: (r) => r.devices.length }));
  }, 'plan'));

  // --- Ads = scheduled Compose pushes (Follow-up 4): the picker and the advertiser report (seniors) -----------------------------------------------
  const rangeOf = (req: Request) => ({
    from: typeof req.query.from === 'string' ? req.query.from : req.query.from === undefined ? undefined : '',
    to: typeof req.query.to === 'string' ? req.query.to : req.query.to === undefined ? undefined : '',
  });

  router.get('/promos', ...gate('senior', async (req, res) => {
    try {
      return res.json(await listPromos(portalOf(), resolveAdReportRange(rangeOf(req), nowOf())));
    } catch (e) {
      if (e instanceof AdReportRangeError) return res.status(400).json({ error: 'bad_range', message: e.message });
      throw e;
    }
  }, 'promos'));

  router.get('/promos/:campaignId/report', ...gate('senior', async (req, res) => {
    const now = nowOf();
    try {
      const report = await getAdReport(String(req.params.campaignId), resolveAdReportRange(rangeOf(req), now), now);
      return report ? res.json(report) : res.status(404).json({ error: 'not_found' });
    } catch (e) {
      if (e instanceof AdReportRangeError) return res.status(400).json({ error: 'bad_range', message: e.message });
      throw e;
    }
  }, 'ad report'));

  router.get('/promos/:campaignId/report.csv', ...gate('senior', async (req, res) => {
    const now = nowOf();
    try {
      const report = await getAdReport(String(req.params.campaignId), resolveAdReportRange(rangeOf(req), now), now);
      if (!report) return res.status(404).json({ error: 'not_found' });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${adReportFileName(report.promo.campaignId, report.from, report.to)}"`);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(adReportCsv(report));
    } catch (e) {
      if (e instanceof AdReportRangeError) return res.status(400).json({ error: 'bad_range', message: e.message });
      throw e;
    }
  }, 'ad report csv'));

  // --- "Schedule again" → WhatsApp lists only (seniors; Follow-up 5) ------------------------------------------------------------------------------
  router.get('/promos/:campaignId/again-options', ...gate('senior', async (req, res) => {
    const r = await againOptions(String(req.params.campaignId), premiumOn());
    return r ? res.json(r) : res.status(404).json({ error: 'not_found' });
  }, 'again options'));

  router.post('/promos/:campaignId/again', ...gate('senior', async (req, res, actor) => {
    const p = PromoAgainSchema.safeParse(req.body);
    if (!p.success) return invalid(res);
    const r = await createPromoAgain(String(req.params.campaignId), p.data, premiumOn(), actor, nowOf());
    if (!r.ok) return res.status(r.status).json({ error: r.error, message: r.message });
    await audit(req, 'WHATSAPP_REPOST_REQUESTED', r.request.id, { promo: true, lists: r.lists, premium: r.request.targets.some((t) => t.premium), postFrom: r.request.postFrom });
    return res.status(201).json({ request: r.request });
  }, 'promo again'));

  // --- Repost requests (seniors) ----------------------------------------------------------------------------------------------------------
  router.get('/reposts/quick-picks', ...gate('senior', async (_req, res) => res.json({ picks: quickPicks(nowOf()) }), 'quick picks'));

  router.get('/reposts/search', ...gate('senior', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    return res.json({ results: await searchArticles(portalOf(), q) });
  }, 'repost search'));

  router.get('/reposts', ...gate('senior', async (_req, res, actor) => res.json({ requests: await listReposts(actor, nowOf()) }), 'repost list'));

  router.post('/reposts', ...gate('senior', async (req, res, actor) => {
    const p = RepostSchema.safeParse(req.body);
    if (!p.success) return invalid(res);
    const r = await createRepost(portalOf(), p.data, actor, nowOf());
    if (!r.ok) return res.status(r.status).json({ error: r.error, message: r.message });
    await audit(req, 'WHATSAPP_REPOST_REQUESTED', r.request.id, { deviceCount: r.deviceCount, postFrom: r.request.postFrom });
    return res.status(201).json({ request: r.request });
  }, 'repost create'));

  router.post('/reposts/:id/cancel', ...gate('senior', async (req, res, actor) => {
    const r = await cancelRepost(String(req.params.id), actor, nowOf());
    if (!r.ok) return res.status(r.status).json({ error: r.error, message: r.message });
    await audit(req, 'WHATSAPP_REPOST_CANCELLED', String(req.params.id), { removed: r.removed });
    return res.json({ ok: true, removed: r.removed });
  }, 'repost cancel'));

  // --- One device -------------------------------------------------------------------------------------------------------------------------
  router.patch('/:id', ...gate('any', async (req, res, actor) => {
    const p = PatchSchema.safeParse(req.body);
    if (!p.success || Object.keys(p.data).length === 0) return invalid(res);
    // name / active = ADMIN; articlesPerAd = senior (the two together need both)
    if ((p.data.name !== undefined || p.data.active !== undefined) && !actor.admin) return forbidden(res, 'Only an administrator can rename or switch off a device.');
    if (p.data.articlesPerAd !== undefined && !actor.senior) return forbidden(res, 'Only a senior can change how many articles go between ads.');
    const r = await updateDevice(String(req.params.id), p.data);
    if (!r.ok) return res.status(r.status).json({ error: r.error, message: r.message });
    if (r.changed?.length) await audit(req, 'WHATSAPP_DEVICE_UPDATED', r.device.id, { changed: r.changed, ...(r.changed.includes('active') ? { active: r.device.active } : {}) });
    return res.json({ device: r.device });
  }, 'device update'));

  router.put('/:id/members', ...gate('admin', async (req, res) => {
    const p = MembersSchema.safeParse(req.body);
    if (!p.success) return invalid(res);
    const r = await setMembers(String(req.params.id), p.data.userIds);
    if (!r.ok) return res.status(r.status).json({ error: r.error, message: r.message });
    await audit(req, 'WHATSAPP_DEVICE_MEMBERS_SET', String(req.params.id), { count: r.members.length, added: r.added, removed: r.removed });
    return res.json({ members: r.members });
  }, 'members'));

  router.put('/:id/plan', ...gate('senior', async (req, res, actor) => {
    const p = PlanSchema.safeParse(req.body);
    if (!p.success) return invalid(res);
    const now = nowOf();
    const day = p.data.day ?? istDay(now);
    const problem = planDayProblem(day, now);
    if (problem) return res.status(400).json({ error: 'invalid_day', message: problem });
    const r = await setPlan(String(req.params.id), day, p.data.note, p.data.copyToAll === true, actor.id);
    if (!r.ok) return res.status(404).json({ error: 'not_found' });
    await audit(req, 'WHATSAPP_PLAN_SET', String(req.params.id), { day, devices: r.devices, cleared: p.data.note.trim() === '' });
    return res.json({ ok: true });
  }, 'plan set'));

  router.get('/:id/list', ...deviceGate(async (_req, res, actor, id) => {
    const list = await runList('device', (deadline) => getDeviceList(portalOf(), id, actor, nowOf(), { ...rule(), deadline }), { ...limits(), rowsOf: (r) => (r ? r.rows.length : 0) });
    return list ? res.json(list) : res.status(404).json({ error: 'not_found' });
  }, 'list'));

  router.post('/:id/mark', ...deviceGate(async (req, res, actor, id) => {
    const p = MarkSchema.safeParse(req.body);
    if (!p.success) return invalid(res);
    const r = await markDeviceRow(portalOf(), id, p.data.key, p.data.status, actor, nowOf(), rule());
    return r.ok ? res.json({ ok: true, status: r.status }) : res.status(404).json({ error: 'not_found' });
  }, 'mark'));

  router.post('/:id/repost-mark', ...deviceGate(async (req, res, actor, id) => {
    const p = RepostMarkSchema.safeParse(req.body);
    if (!p.success) return invalid(res);
    const r = await markRepost(id, p.data.targetId, p.data.status, actor, nowOf());
    return r.ok ? res.json({ ok: true, status: r.status }) : res.status(404).json({ error: 'not_found' });
  }, 'repost mark'));

  router.post('/:id/mark-next', ...deviceGate(async (req, res, actor, id) => {
    const p = MarkNextSchema.safeParse(req.body);
    if (!p.success) return invalid(res);
    const r = await markNext(portalOf(), id, p.data.items, p.data.status, actor, nowOf(), rule());
    if (r.ok) return res.json({ ok: true });
    return res.status(r.reason === 'not_found' ? 404 : 409).json({ error: r.reason, message: r.reason === 'bad_items' ? 'The list has changed. Refresh and try again.' : undefined });
  }, 'mark next'));

  return router;
}
