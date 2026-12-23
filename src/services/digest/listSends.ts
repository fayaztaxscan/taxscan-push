import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type DigestAllowedList, type DigestRun, type DigestSend } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import type { AudienceEnv, DigestEnv } from '../../lib/env';
import { recordAudit } from '../../lib/audit';
import { createContactClient } from '../audience/mcContacts';
import { isWriterRunning } from '../audience/writer';
import { listSendRefusal } from './holds';
import { advanceListSend, listSendGate } from './listSendRunner';
import { isTagging, tagNewsletter, TAG_WRITE_RPS, type TagClient } from './newsletterTag';
import { istDateOf, istInstant, runDateKey } from './retryPolicy';
import { isListSender, redactError, type DigestSender, type ListSender, type ProviderList, type ProviderSegment, type SegmentRule } from './sender';

/**
 * "Send to other lists" (brief 2026-12-23-digest-other-lists): the day's APPROVED Free digest to Mailercloud lists an ADMIN
 * allowed. Flag `DIGEST_LIST_SENDS_ENABLED`.
 *
 *   Check    one Mailercloud segment per set of lists (reused, PUT before every use) with tag rules that leave out paid,
 *            No-marketing, Former, Free and newsletter people; read back and verified; counted.
 *   Confirm  every gate again, the count again, then one ledger row per send and one row per list. The unique
 *            (portal, runDate, list) key is the once-a-day rule. `listSendRunner.ts` does the sending.
 *
 * Exclusion is by tag rules inside the segment only: `exclude_segments` / `exclude_tag_ids` do not exclude (tested
 * 2026-12-23) and are never relied on. Checks live in memory: a restart just means pressing Check again.
 */

export const TAG_BACKGROUND_THRESHOLD = 200;
export const COUNT_TIMEOUT_MS = 10 * 60_000;
export const CHECK_VALID_MS = 30 * 60_000;
const MINUTE = 60_000;
export const EXCLUSION_NOTE = "Paid readers and people who opted out are left out. A sent email can't be recalled.";

export const listSendsOn = (cfg: DigestEnv): boolean => cfg.enabled && cfg.listSends;

export type ListSendsDeps = {
  cfg: DigestEnv;
  audience: AudienceEnv;
  sender: DigestSender | null;
  /** Default: the contact client from the audience env (the sync key). */
  tagClient?: TagClient;
  portal: string;
  quiet: { start: string; end: string };
  clock: () => Date;
  alerts?: false;
  sleep?: (ms: number) => Promise<void>;
};

// Never 502: the screen reads that as "outcome unknown", and Cloudflare replaces its body with its own page.
export type Refused = { ok: false; status: 400 | 403 | 404 | 409; code: string; message: string };
type RefusalDetail = Parameters<typeof listSendRefusal>[1];

function refused(status: Refused['status'], code: string, x: RefusalDetail = {}): Refused {
  return { ok: false, status, code, message: listSendRefusal(code, x) };
}

/* ------------------------------------------------------------------ */
/* Names, settings                                                     */
/* ------------------------------------------------------------------ */

export function setHash(listIds: readonly string[]): string {
  return createHash('sha256').update([...listIds].sort().join(','), 'utf8').digest('hex').slice(0, 10);
}

const portalPart = (portal: string) => (portal === 'taxscan' ? '' : `${portal}-`);

/** One segment per set of lists, never per day (segments cannot be deleted by API). */
export function segmentName(portal: string, listIds: readonly string[]): string {
  return `TS Lists (auto) ${portalPart(portal)}${setHash(listIds)}`;
}

export function listCampaignPrefix(portal: string, runDate: Date): string {
  return `TS-DIGEST-LISTS-${portalPart(portal)}${runDateKey(runDate)}-`;
}

export function listCampaignName(portal: string, runDate: Date, listIds: readonly string[]): string {
  return `${listCampaignPrefix(portal, runDate)}${setHash(listIds)}`;
}

/** What is missing for the feature (setting NAMES only), or null. Fail closed. */
export function listSendSetupProblem(cfg: DigestEnv, aud: AudienceEnv): string | null {
  const missing = [
    ['AUDIENCE_MC_TAG_PREMIUM', aud.mailercloud.tagPremium],
    ['AUDIENCE_MC_TAG_NO_MARKETING', aud.mailercloud.tagNoMarketing],
    ['AUDIENCE_MC_TAG_NEWSLETTER', aud.mailercloud.tagNewsletter],
    ['DIGEST_NEWSLETTER_LIST_ID', cfg.newsletterListId],
  ]
    .filter(([, v]) => !v)
    .map(([name]) => name);
  return missing.length ? `${missing.join(', ')} not set` : null;
}

/** "Is not tagged" for each audience that must not get a list send (Former / Free only when configured). */
export function segmentRules(aud: AudienceEnv): SegmentRule[] {
  const m = aud.mailercloud;
  return [m.tagPremium, m.tagNoMarketing, m.tagFormer, m.tagFree, m.tagNewsletter]
    .filter(Boolean)
    .map((id) => ({ filter_type: 'tag', operator: 'is_not_tagged', filter_by: 'any_of', value: [id] }));
}

/** Lists the digest already uses, by id → the setting that names them. */
export function reservedListIds(cfg: DigestEnv, aud: AudienceEnv): Map<string, string> {
  const out = new Map<string, string>();
  const add = (setting: string, ids: string[]) => ids.filter(Boolean).forEach((id) => out.set(id, setting));
  add('DIGEST_FREE_LIST_IDS', cfg.audiences.free.listIds);
  add('DIGEST_PREMIUM_LIST_IDS', cfg.audiences.premium.listIds);
  add('AUDIENCE_MC_LIST_ID', [aud.mailercloud.listId]);
  add('DIGEST_FREE_EXCLUDE_LIST_IDS', cfg.audiences.free.excludeListIds);
  add('DIGEST_NEWSLETTER_LIST_ID', [cfg.newsletterListId]);
  return out;
}

/** True only when the segment reads back as exactly what was asked. */
export function segmentMatches(seg: ProviderSegment, names: string[], ruleCount: number): boolean {
  const sorted = (a: string[]) => JSON.stringify([...a].sort());
  return (
    seg.match === 'all' &&
    sorted(seg.lists) === sorted(names) &&
    seg.rules.length === ruleCount &&
    seg.rules.every((r) => r.filterType === 'tag' && r.operator === 'is_not_tagged')
  );
}

function joinNames(names: string[]): string {
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const istTime = (d: Date) => new Date(d.getTime() + (5 * 60 + 30) * MINUTE).toISOString().slice(11, 16);

const providerError = (err: unknown, cfg: DigestEnv) => refused(409, 'mailercloud_error', { detail: redactError(err, [cfg.mailercloud.apiKey]) });

/* ------------------------------------------------------------------ */
/* Allowed lists (ADMIN)                                               */
/* ------------------------------------------------------------------ */

export async function allowedListsView(portal: string) {
  const rows = await prisma.digestAllowedList.findMany({ where: { portal }, orderBy: { name: 'asc' } });
  const ids = rows.map((r) => r.addedByUserId).filter((x): x is string => Boolean(x));
  const users = new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true } })).map((u) => [u.id, u.email]));
  return rows.map((r) => ({
    id: r.id,
    mcListId: r.mcListId,
    name: r.name,
    active: r.active,
    offReason: r.offReason,
    addedAt: r.addedAt,
    addedBy: r.addedByUserId ? (users.get(r.addedByUserId) ?? null) : null,
  }));
}

/** Every Mailercloud list whose name contains `q`, marked when the digest already uses it or it is already added. */
export async function searchMailercloudLists(q: string, deps: ListSendsDeps) {
  if (!isListSender(deps.sender)) return refused(409, 'provider_not_configured');
  let lists: ProviderList[];
  try {
    lists = await deps.sender.searchLists();
  } catch (err) {
    return providerError(err, deps.cfg);
  }
  const reserved = reservedListIds(deps.cfg, deps.audience);
  const rows = new Map((await prisma.digestAllowedList.findMany({ where: { portal: deps.portal } })).map((r) => [r.mcListId, r]));
  const needle = q.trim().toLowerCase();
  return {
    ok: true as const,
    lists: lists
      .filter((l) => !needle || l.name.toLowerCase().includes(needle))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((l) => ({
        mcListId: l.id,
        name: l.name,
        contactCount: l.contactCount,
        reserved: reserved.get(l.id) ?? null,
        added: rows.has(l.id),
        active: rows.get(l.id)?.active ?? null,
      })),
  };
}

export async function addAllowedList(
  mcListId: unknown,
  consent: unknown,
  who: { userId: string; ip: string | null },
  deps: ListSendsDeps,
): Promise<Refused | { ok: true; list: DigestAllowedList }> {
  if (typeof mcListId !== 'string' || !mcListId.trim()) return { ok: false, status: 400, code: 'bad_list', message: 'Choose a list.' };
  if (consent !== true) {
    return { ok: false, status: 400, code: 'consent_required', message: 'Tick that the people on this list signed up with us or bought from us.' };
  }
  const reserved = reservedListIds(deps.cfg, deps.audience).get(mcListId);
  if (reserved) return refused(409, 'list_reserved', { detail: reserved });
  if (!isListSender(deps.sender)) return refused(409, 'provider_not_configured');
  let found: ProviderList | undefined;
  try {
    found = (await deps.sender.searchLists()).find((l) => l.id === mcListId);
  } catch (err) {
    return providerError(err, deps.cfg);
  }
  if (!found) return { ok: false, status: 404, code: 'list_missing', message: 'That list does not exist in Mailercloud.' };
  try {
    const list = await prisma.digestAllowedList.create({ data: { portal: deps.portal, mcListId, name: found.name, addedByUserId: who.userId } });
    await auditList('DIGEST_LIST_ALLOWED', list, who);
    return { ok: true, list };
  } catch (err) {
    if ((err as { code?: string }).code !== 'P2002') throw err;
    return { ok: false, status: 409, code: 'already_listed', message: 'That list is already in Other lists. Switch it on there.' };
  }
}

export async function setAllowedList(
  id: string,
  active: boolean,
  who: { userId: string; ip: string | null },
  deps: ListSendsDeps,
): Promise<Refused | { ok: true; list: DigestAllowedList }> {
  const r = await prisma.digestAllowedList.updateMany({
    where: { id, portal: deps.portal, active: !active },
    data: { active, offReason: active ? null : 'switched off by an admin' },
  });
  const list = await prisma.digestAllowedList.findFirst({ where: { id, portal: deps.portal } });
  if (!list) return { ok: false, status: 404, code: 'not_found', message: 'That list is not in Other lists.' };
  if (r.count === 1) await auditList(active ? 'DIGEST_LIST_ON' : 'DIGEST_LIST_OFF', list, who);
  return { ok: true, list };
}

async function auditList(action: 'DIGEST_LIST_ALLOWED' | 'DIGEST_LIST_ON' | 'DIGEST_LIST_OFF', list: DigestAllowedList, who: { userId: string; ip: string | null }) {
  await recordAudit({
    userId: who.userId,
    action,
    resourceType: 'DigestAllowedList',
    resourceId: list.id,
    metadata: { mcListId: list.mcListId, name: list.name },
    ipAddress: who.ip,
  });
}

/* ------------------------------------------------------------------ */
/* What the run screen shows                                           */
/* ------------------------------------------------------------------ */

type RunWithSends = DigestRun & { sends: DigestSend[] };

const loadRun = (runId: string, portal: string): Promise<RunWithSends | null> =>
  prisma.digestRun.findFirst({ where: { id: runId, portal }, include: { sends: true } });

const gateFor = (run: RunWithSends, deps: ListSendsDeps) => {
  const f = run.sends.find((s) => s.audience === 'FREE');
  return listSendGate({ cfg: deps.cfg, now: deps.clock(), quiet: deps.quiet, run, free: f ? { ...f, hasHtml: f.html !== null } : null });
};

/** The send history of some runs, newest first. Counts and names only. */
export async function listSendViews(runIds: string[]) {
  const rows = await prisma.digestListSend.findMany({
    where: { runId: { in: runIds } },
    orderBy: { pressedAt: 'desc' },
    include: { lists: { select: { id: true } } },
  });
  const ids = rows.map((r) => r.pressedByUserId).filter((x): x is string => Boolean(x));
  const users = new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true } })).map((u) => [u.id, u.email]));
  return rows.map((r) => ({
    id: r.id,
    runId: r.runId,
    state: r.state,
    lists: r.listNames,
    subject: r.subject,
    pressedAt: r.pressedAt,
    pressedBy: r.pressedByUserId ? (users.get(r.pressedByUserId) ?? null) : null,
    counted: r.counted,
    sent: r.reached,
    unsubscribes: r.unsubscribes,
    bounces: r.bounces,
    complaints: r.complaints,
    error: r.lastError,
    /** FAILED with its lists free again (it provably never left). */
    released: r.state === 'FAILED' && r.lists.length === 0,
    /** The complaint brake switched its lists off. */
    complaintBrake: r.complaintBrakeAt !== null,
  }));
}

async function sentToday(portal: string, runDate: Date): Promise<{ mcListId: string; name: string; at: Date }[]> {
  const rows = await prisma.digestListSendList.findMany({
    where: { portal, runDate },
    select: { mcListId: true, name: true, send: { select: { pressedAt: true } } },
  });
  return rows.map((r) => ({ mcListId: r.mcListId, name: r.name, at: r.send.pressedAt }));
}

export type ListSendButton = { show: boolean; enabled: boolean; reason: string | null };

async function buttonFor(run: RunWithSends, deps: ListSendsDeps): Promise<ListSendButton> {
  const isToday = run.runDate.getTime() === istDateOf(deps.clock()).getTime();
  if (!isToday || run.build !== 'BUILT') return { show: false, enabled: false, reason: null };
  const off = (code: string, x: RefusalDetail = {}) => ({ show: true, enabled: false, reason: listSendRefusal(code, x) });
  if (!isListSender(deps.sender)) return off('provider_not_configured');
  const gate = gateFor(run, deps);
  if (gate) return off(gate, { quiet: deps.quiet, cutoff: deps.cfg.cutoff });
  const problem = listSendSetupProblem(deps.cfg, deps.audience);
  if (problem) return off('config_invalid', { detail: problem });
  if ((await prisma.digestAllowedList.count({ where: { portal: deps.portal, active: true } })) === 0) return off('no_allowed_lists');
  return { show: true, enabled: true, reason: null };
}

/** The run screen's part (Postgres only; safe to poll). Null when the run does not exist. */
export async function listSendPanel(runId: string, deps: ListSendsDeps) {
  const run = await loadRun(runId, deps.portal);
  if (!run) return null;
  return { button: await buttonFor(run, deps), sends: await listSendViews([runId]), sentToday: await sentToday(deps.portal, run.runDate) };
}

/** The picker: the allowed, active lists with their sizes (read from Mailercloud when it answers) and today's use. */
export async function listSendOptions(runId: string, deps: ListSendsDeps) {
  const run = await loadRun(runId, deps.portal);
  if (!run) return null;
  const allowed = await prisma.digestAllowedList.findMany({ where: { portal: deps.portal, active: true }, orderBy: { name: 'asc' } });
  let live = new Map<string, ProviderList>();
  if (isListSender(deps.sender)) {
    try {
      live = new Map((await deps.sender.searchLists()).map((l) => [l.id, l]));
    } catch {
      live = new Map(); // sizes unknown; Check reads them again and refuses properly
    }
  }
  const used = new Map((await sentToday(deps.portal, run.runDate)).map((u) => [u.mcListId, u.at]));
  return {
    button: await buttonFor(run, deps),
    lists: allowed.map((l) => ({
      mcListId: l.mcListId,
      name: live.get(l.mcListId)?.name ?? l.name,
      contactCount: live.get(l.mcListId)?.contactCount ?? null,
      sentTodayAt: used.get(l.mcListId) ?? null,
    })),
  };
}

/* ------------------------------------------------------------------ */
/* Check                                                               */
/* ------------------------------------------------------------------ */

export type CheckStatus = 'preparing' | 'tagging' | 'counting' | 'ready' | 'timed_out' | 'refused';
const IN_FLIGHT: CheckStatus[] = ['preparing', 'tagging', 'counting'];

type CheckJob = {
  id: string;
  key: string;
  portal: string;
  runId: string;
  listIds: string[];
  names: string[];
  status: CheckStatus;
  code: string | null;
  message: string | null;
  toTag: number | null;
  segmentId: string | null;
  countingSince: Date | null;
  count: number | null;
  startedAt: Date;
  readyAt: Date | null;
  done: Promise<void>;
};

const checks = new Map<string, CheckJob>();

export function resetListChecksForTests(): void {
  checks.clear();
}

/** Resolves when the background part (tagging, segment) of every check has finished. */
export async function awaitListChecks(): Promise<void> {
  await Promise.all([...checks.values()].map((c) => c.done));
}

function fail(job: CheckJob, code: string, x: RefusalDetail = {}): void {
  job.status = 'refused';
  job.code = code;
  job.message = listSendRefusal(code, x);
}

function parseListIds(raw: unknown): string[] {
  return Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === 'string' && x !== ''))].sort() : [];
}

/** Today's gates, the settings and the ticked lists, asked at Check and again at confirm. */
async function refusalFor(run: RunWithSends | null, listIds: string[], deps: ListSendsDeps): Promise<Refused | null> {
  if (!run) return { ok: false, status: 404, code: 'not_found', message: 'That digest run does not exist.' };
  if (!isListSender(deps.sender)) return refused(409, 'provider_not_configured');
  const gate = gateFor(run, deps);
  if (gate) return refused(409, gate, { quiet: deps.quiet, cutoff: deps.cfg.cutoff });
  const problem = listSendSetupProblem(deps.cfg, deps.audience);
  if (problem) return refused(409, 'config_invalid', { detail: problem });
  if (listIds.length === 0) return refused(409, 'no_lists');
  const reserved = reservedListIds(deps.cfg, deps.audience);
  const allowed = await prisma.digestAllowedList.count({ where: { portal: deps.portal, active: true, mcListId: { in: listIds } } });
  if (allowed !== listIds.length || listIds.some((id) => reserved.has(id))) return refused(409, 'list_not_allowed');
  const used = (await sentToday(deps.portal, run.runDate)).filter((u) => listIds.includes(u.mcListId));
  if (used.length) return refused(409, 'list_sent_today', { detail: used.map((u) => `${u.name} at ${istTime(u.at)}`).join(', ') });
  return null;
}

/**
 * Starts (or returns the running) check of a set of lists. The lists are re-read from Mailercloud by id (a rename is taken
 * over, a missing one refuses); tagging and the segment go on in the background and the screen polls `pollCheck`.
 */
export async function startCheck(runId: string, rawIds: unknown, deps: ListSendsDeps): Promise<Refused | { ok: true; check: CheckView }> {
  const listIds = parseListIds(rawIds);
  const run = await loadRun(runId, deps.portal);
  const no = await refusalFor(run, listIds, deps);
  if (no) return no;
  const sender = deps.sender as ListSender;
  let all: ProviderList[];
  try {
    all = await sender.searchLists();
  } catch (err) {
    return providerError(err, deps.cfg);
  }
  const byId = new Map(all.map((l) => [l.id, l]));
  const rows = await prisma.digestAllowedList.findMany({ where: { portal: deps.portal, mcListId: { in: listIds } } });
  const gone = rows.filter((r) => !byId.has(r.mcListId));
  if (gone.length) return refused(409, 'list_missing', { detail: gone.map((r) => r.name).join(', ') });
  for (const r of rows) {
    const name = byId.get(r.mcListId)!.name;
    if (name !== r.name) await prisma.digestAllowedList.update({ where: { id: r.id }, data: { name } });
  }

  const key = `${deps.portal}:${run!.id}:${setHash(listIds)}`;
  const now = deps.clock();
  for (const [id, c] of checks) if (now.getTime() - c.startedAt.getTime() > 2 * CHECK_VALID_MS) checks.delete(id);
  const running = [...checks.values()].find((c) => c.key === key && IN_FLIGHT.includes(c.status));
  if (running) return { ok: true, check: await pollJob(running, deps) };

  const job: CheckJob = {
    id: randomUUID(),
    key,
    portal: deps.portal,
    runId: run!.id,
    listIds,
    names: listIds.map((id) => byId.get(id)!.name),
    status: 'preparing',
    code: null,
    message: 'Checking newsletter subscribers.',
    toTag: null,
    segmentId: null,
    countingSince: null,
    count: null,
    startedAt: now,
    readyAt: null,
    done: Promise.resolve(),
  };
  checks.set(job.id, job);
  job.done = prepare(job, byId.get(deps.cfg.newsletterListId)?.contactCount ?? null, deps).catch((err) => {
    fail(job, 'mailercloud_error', { detail: redactError(err, [deps.cfg.mailercloud.apiKey]) });
  });
  return { ok: true, check: await view(job, run!) };
}

/** Tag the newsletter people on these lists, then create or PUT the set's segment and read it back. */
async function prepare(job: CheckJob, newsletterCount: number | null, deps: ListSendsDeps): Promise<void> {
  const tags = await tagNewsletter({
    client: deps.tagClient ?? createContactClient(deps.audience),
    newsletterListId: deps.cfg.newsletterListId,
    tagId: deps.audience.mailercloud.tagNewsletter,
    expectedCount: newsletterCount,
    listIds: job.listIds,
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    onPlan: (toTag) => {
      job.toTag = toTag;
      if (toTag <= TAG_BACKGROUND_THRESHOLD) return;
      job.status = 'tagging';
      const mins = Math.ceil(toTag / TAG_WRITE_RPS / 60);
      job.message = `Getting newsletter subscribers ready, about ${mins} minute${mins === 1 ? '' : 's'}.`;
    },
  });
  if (!tags.ok) {
    const onLists = Object.entries(tags.refusedByList).map(([id, n]) => `${n} on ${job.names[job.listIds.indexOf(id)]}`);
    fail(job, tags.code, { detail: onLists.length ? onLists.join(', ') : tags.detail });
    return;
  }

  const sender = deps.sender as ListSender;
  const input = { name: segmentName(job.portal, job.listIds), lists: job.names, rules: segmentRules(deps.audience) };
  const existing = await sender.findSegmentByName(input.name);
  const segmentId = existing ? existing.segmentId : (await sender.createSegment(input)).segmentId;
  if (existing) await sender.updateSegment(segmentId, input); // fresh rules, forces a recount
  if (!segmentMatches(await sender.getSegment(segmentId), job.names, input.rules.length)) {
    fail(job, 'segment_mismatch');
    return;
  }
  job.segmentId = segmentId;
  job.countingSince = deps.clock();
  job.status = 'counting';
  job.message = 'Mailercloud is counting the readers.';
}

/** While counting, one read of the segment per poll. Ready = `count_status` ready AND above 0. */
async function pollJob(job: CheckJob, deps: ListSendsDeps): Promise<CheckView> {
  const run = (await loadRun(job.runId, job.portal))!;
  if (job.status === 'counting') {
    let seg: ProviderSegment | null = null;
    try {
      seg = await (deps.sender as ListSender).getSegment(job.segmentId!);
    } catch {
      seg = null; // asked again at the next poll
    }
    if (seg && !segmentMatches(seg, job.names, segmentRules(deps.audience).length)) fail(job, 'segment_mismatch');
    else if (seg && seg.countStatus === 'ready' && (seg.activeCount ?? 0) > 0) {
      job.status = 'ready';
      job.count = seg.activeCount;
      job.message = null;
      job.readyAt = deps.clock();
    } else if (deps.clock().getTime() - job.countingSince!.getTime() >= COUNT_TIMEOUT_MS) {
      job.status = 'timed_out';
      job.code = 'still_counting';
      job.message = listSendRefusal('still_counting');
    }
  }
  return view(job, run);
}

export type CheckView = {
  checkId: string;
  runId: string;
  status: CheckStatus;
  code: string | null;
  message: string | null;
  lists: { mcListId: string; name: string }[];
  toTag: number | null;
  count: number | null;
  /** The confirm dialog, set only when `status` is ready. */
  question: string | null;
  subject: string | null;
  note: string | null;
  warning: string | null;
};

async function view(job: CheckJob, run: RunWithSends): Promise<CheckView> {
  const ready = job.status === 'ready';
  const earlier = (await sentToday(job.portal, run.runDate)).map((u) => u.at).sort((a, b) => b.getTime() - a.getTime())[0];
  return {
    checkId: job.id,
    runId: job.runId,
    status: job.status,
    code: job.code,
    message: job.message,
    lists: job.listIds.map((id, i) => ({ mcListId: id, name: job.names[i] })),
    toTag: job.toTag,
    count: job.count,
    question: ready ? `Send today's Free digest to ${job.count!.toLocaleString('en-IN')} people on ${joinNames(job.names)}?` : null,
    subject: ready ? (run.sends.find((s) => s.audience === 'FREE')?.subject ?? null) : null,
    note: ready ? EXCLUSION_NOTE : null,
    warning:
      ready && earlier
        ? `Another list send went out at ${istTime(earlier)}. Anyone on both gets the digest twice. Tick all lists together next time.`
        : null,
  };
}

export async function pollCheck(checkId: string, deps: ListSendsDeps): Promise<Refused | { ok: true; check: CheckView }> {
  const job = checks.get(checkId);
  if (!job || job.portal !== deps.portal) return refused(404, 'check_expired');
  return { ok: true, check: await pollJob(job, deps) };
}

/* ------------------------------------------------------------------ */
/* Confirm                                                             */
/* ------------------------------------------------------------------ */

export type ConfirmResult = Refused | { ok: true; send: Awaited<ReturnType<typeof listSendViews>>[number]; message: string };

/** Every gate and the count again, then the ledger claim and the first send steps. */
export async function confirmListSend(checkId: unknown, who: { userId: string; ip: string | null }, deps: ListSendsDeps): Promise<ConfirmResult> {
  const job = typeof checkId === 'string' ? checks.get(checkId) : undefined;
  if (!job || job.portal !== deps.portal) return refused(409, 'check_expired');
  const run = await loadRun(job.runId, job.portal);
  const no = await refusalFor(run, job.listIds, deps);
  if (no) return no;
  if (job.status === 'counting') await pollJob(job, deps);
  if (job.status === 'refused' || job.status === 'timed_out') return { ok: false, status: 409, code: job.code!, message: job.message! };
  if (job.status !== 'ready') return refused(409, 'check_not_ready');
  if (deps.clock().getTime() - job.readyAt!.getTime() > CHECK_VALID_MS) return refused(409, 'check_expired');

  let seg: ProviderSegment;
  try {
    seg = await (deps.sender as ListSender).getSegment(job.segmentId!);
  } catch (err) {
    return providerError(err, deps.cfg);
  }
  if (!segmentMatches(seg, job.names, segmentRules(deps.audience).length)) return refused(409, 'segment_mismatch');
  if (seg.countStatus !== 'ready' || !seg.activeCount) {
    job.status = 'counting';
    job.countingSince = deps.clock();
    return refused(409, 'check_not_ready');
  }

  const sendId = await claimLists(job, run!, seg.activeCount, who.userId, deps);
  if (!sendId) return refused(409, 'list_sent_today');
  await recordAudit({
    userId: who.userId,
    action: 'DIGEST_LIST_SEND_PRESSED',
    resourceType: 'DigestRun',
    resourceId: job.runId,
    metadata: { sendId, mcListIds: job.listIds, lists: job.names, listCount: job.listIds.length, counted: seg.activeCount },
    ipAddress: who.ip,
  });
  await advanceListSend(sendId, {
    sender: deps.sender as ListSender,
    cfg: deps.cfg,
    now: deps.clock(),
    clock: deps.clock,
    quiet: deps.quiet,
    ...(deps.alerts === false ? { alerts: false as const } : {}),
  });
  const send = (await listSendViews([job.runId])).find((s) => s.id === sendId)!;
  if (send.released) {
    return { ok: false, status: 409, code: 'send_failed', message: `Not sent: ${send.error ?? 'Mailercloud refused it'}` };
  }
  return {
    ok: true,
    send,
    message:
      send.state === 'PENDING' || send.state === 'CREATED'
        ? 'Pressed. It is being handed to Mailercloud and is retried by itself until the cut-off.'
        : 'Handed to Mailercloud. It is on its way.',
  };
}

/**
 * The once-a-day claim: the send row and one row per list in one transaction, so of two presses on overlapping sets exactly
 * one wins (unique portal + runDate + list; rows are inserted in id order). A same-set row that was released is reused (its
 * campaign name is unique), keeping `createSentAt` so its own draft is still recognised (unless the subject changed).
 * Null = a list was taken.
 */
async function claimLists(job: CheckJob, run: RunWithSends, counted: number, userId: string, deps: ListSendsDeps): Promise<string | null> {
  const name = listCampaignName(job.portal, run.runDate, job.listIds);
  const data = {
    segmentId: job.segmentId!,
    subject: run.sends.find((s) => s.audience === 'FREE')!.subject,
    listNames: job.names,
    counted,
    pressedByUserId: userId,
    pressedAt: deps.clock(),
  };
  try {
    return await prisma.$transaction(async (tx) => {
      const old = await tx.digestListSend.findUnique({ where: { mcCampaignName: name }, select: { id: true, subject: true } });
      let id = old?.id;
      if (id) {
        const reset = await tx.digestListSend.updateMany({
          where: { id, state: 'FAILED', lists: { none: {} } },
          data: {
            ...data,
            // A draft left from the earlier press carries the earlier subject. If the subject has changed since, it must not be
            // adopted as ours: without this marker the runner refuses it and asks for it to be deleted.
            ...(old!.subject === data.subject ? {} : { createSentAt: null }),
            state: 'PENDING',
            mcCampaignId: null,
            scheduleAttemptedAt: null,
            stepClaimedAt: null,
            nextAttemptAt: null,
            attempts: 0,
            stepAttempts: 0,
            stepFirstFailureAt: null,
            lastError: null,
            lastErrorKind: null,
          },
        });
        if (reset.count !== 1) return null;
      } else {
        id = (await tx.digestListSend.create({ data: { ...data, portal: job.portal, runId: run.id, runDate: run.runDate, mcCampaignName: name } })).id;
      }
      await tx.digestListSendList.createMany({
        data: job.listIds.map((mcListId, i) => ({ sendId: id!, portal: job.portal, runDate: run.runDate, mcListId, name: job.names[i] })),
      });
      return id;
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && (err.code === 'P2002' || err.code === 'P2034')) return null;
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* The daily newsletter pass                                           */
/* ------------------------------------------------------------------ */

/** No tagging pass in this window: the digest's build, send and reminder. */
export const PASS_QUIET_FROM = '07:10';
export const PASS_QUIET_TO = '09:30';
const PASS_RETRY_MS = 60 * MINUTE;

let passDay = '';
let passRetryAt = 0;
let passRunning: Promise<void> = Promise.resolve();

export function resetNewsletterPassForTests(): void {
  passDay = '';
  passRetryAt = 0;
  passRunning = Promise.resolve();
}

export function awaitNewsletterPass(): Promise<void> {
  return passRunning;
}

/**
 * Once an IST day (the digest tick asks every minute): tag newsletter subscribers who are on any allowed, active list.
 * Runs in the background so it never holds up the tick. A pass that did not finish is tried again an hour later.
 */
export async function maybeNewsletterPass(deps: Omit<ListSendsDeps, 'quiet' | 'clock'> & { now: Date }): Promise<boolean> {
  const { cfg, audience, now, portal } = deps;
  const today = istDateOf(now);
  const key = `${portal}:${runDateKey(today)}`;
  if (passDay === key || now.getTime() < passRetryAt) return false;
  if (now >= istInstant(today, PASS_QUIET_FROM) && now < istInstant(today, PASS_QUIET_TO)) return false;
  if (!isListSender(deps.sender) || listSendSetupProblem(cfg, audience) || isWriterRunning() || isTagging()) return false;
  const allowed = await prisma.digestAllowedList.findMany({ where: { portal, active: true }, select: { mcListId: true } });
  if (allowed.length === 0) return false;
  passDay = key;
  const sender = deps.sender;
  passRunning = (async () => {
    const count = (await sender.searchLists()).find((l) => l.id === cfg.newsletterListId)?.contactCount ?? null;
    const r = await tagNewsletter({
      client: deps.tagClient ?? createContactClient(audience),
      newsletterListId: cfg.newsletterListId,
      tagId: audience.mailercloud.tagNewsletter,
      expectedCount: count,
      listIds: allowed.map((a) => a.mcListId),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    });
    // eslint-disable-next-line no-console
    console.log(r.ok ? `[digest] newsletter tag pass: tagged=${r.tagged}` : `[digest] newsletter tag pass failed: ${r.code}`);
    if (!r.ok) throw new Error(r.code);
  })().catch(() => {
    passDay = '';
    passRetryAt = now.getTime() + PASS_RETRY_MS;
  });
  return true;
}
