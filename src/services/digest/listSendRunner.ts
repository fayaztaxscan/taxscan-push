import type { DigestApproval, DigestBuild, DigestListSend, DigestSendState, Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { env, type DigestEnv } from '../../lib/env';
import { isQuietHours } from '../../lib/quietHours';
import { recordAudit } from '../../lib/audit';
import { awaitingOwnApproval } from './holds';
import { isPastCutoff, istDateOf, istInstant, nextAttemptAt, runDateKey } from './retryPolicy';
import { nextVerifyAt } from './runner';
import { SenderError, errorKind, redactError, type CampaignStatus, type ListSender } from './sender';
import { recordRunAlert } from './runAlerts';
import { sendDigestAlerts } from './alerts';

/**
 * The steps of one "Send to other lists" ledger row (`DigestListSend`, brief 2026-12-23-digest-other-lists): create the draft
 * on the set's segment → schedule → verify → read the results once a day for 3 days.
 *
 * Same discipline as runner.ts: the name is looked up before every create, the id saved at once, the write-ahead marker set
 * before `schedule`, and after an unclear answer `status()` is asked, so `schedule` is never called twice unless the provider
 * says the campaign is still a DRAFT. A send that provably never left (FATAL, or missed the cut-off before scheduling) drops
 * its list rows so they can be sent again today; an unclear one keeps them.
 *
 * Content is the run's frozen Free html; nothing is rendered here.
 */

const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;
export const RESULT_DAYS = 3;
const CLAIM_STALE_MIN = 10;

export type ListSendDeps = {
  sender: ListSender;
  cfg?: DigestEnv;
  now?: Date;
  /** Read again right before schedule() (default: the wall clock, or `now` when pinned). */
  clock?: () => Date;
  quiet?: { start: string; end: string };
  /** Sends the run's alert emails after the complaint brake (default `sendDigestAlerts`; false = none). */
  alerts?: ((runId: string) => Promise<unknown>) | false;
  claimStaleMinutes?: number;
  log?: (line: string) => void;
};

type Ctx = Required<Pick<ListSendDeps, 'sender' | 'cfg' | 'now' | 'clock' | 'quiet'>> & { deps: ListSendDeps; claimAt: Date };

export type GateInput = {
  cfg: DigestEnv;
  now: Date;
  quiet: { start: string; end: string };
  run: { runDate: Date; build: DigestBuild; approval: DigestApproval; candidateCount: number; complaintCheck?: unknown };
  free: { hasHtml: boolean; contentPendingAt: Date | null; ownApprovalRequired: boolean; approvedAt: Date | null; adoptedDraftAt: Date | null } | null;
};

/** Every gate of a list send, asked at Check, at confirm and again before schedule: the refusal code, or null. */
export function listSendGate({ cfg, now, quiet, run, free }: GateInput): string | null {
  if (!cfg.sendLive) return 'preview_only';
  if (run.runDate.getTime() !== istDateOf(now).getTime()) return isPastCutoff(now, run.runDate, cfg.cutoff) ? 'past_cutoff' : 'not_today';
  if (run.build !== 'BUILT') return 'not_built';
  if (isPastCutoff(now, run.runDate, cfg.cutoff)) return 'past_cutoff';
  if (run.approval === 'HELD') return 'held_by_editor';
  if (run.approval !== 'APPROVED') return 'not_approved';
  if (!free || free.contentPendingAt !== null || !free.hasHtml) return 'content_pending';
  // A Free version rendered after the approval has not been seen by the approver (not for a manual-only Free).
  if (awaitingOwnApproval(cfg, run, { ...free, audience: 'FREE' })) return 'not_approved';
  if (isQuietHours(now, quiet.start, quiet.end)) return 'quiet_hours';
  return null;
}

type Row = Prisma.DigestListSendGetPayload<{ include: { run: { include: { sends: true } } } }>;

/** Moves one list send forward as far as its gates allow. Safe to call from two places at once. Never throws past a bug. */
export async function advanceListSend(sendId: string, deps: ListSendDeps): Promise<void> {
  const now = deps.now ?? new Date();
  const claimAt = (deps.clock ?? (() => now))();
  const stale = new Date(claimAt.getTime() - (deps.claimStaleMinutes ?? CLAIM_STALE_MIN) * MINUTE);
  const won = await prisma.digestListSend.updateMany({
    where: { id: sendId, state: { not: 'FAILED' }, OR: [{ stepClaimedAt: null }, { stepClaimedAt: { lt: stale } }] },
    data: { stepClaimedAt: claimAt },
  });
  if (won.count !== 1) return;
  const ctx: Ctx = {
    sender: deps.sender,
    cfg: deps.cfg ?? env.digest,
    now,
    clock: deps.clock ?? (deps.now ? () => now : () => new Date()),
    quiet: deps.quiet ?? { start: env.send.quietStart, end: env.send.quietEnd },
    deps,
    claimAt,
  };
  try {
    let row = await load(sendId);
    if (row.state === 'PENDING') row = (await createStep(ctx, row)) ?? row;
    if (row.state === 'CREATED') row = (await scheduleStep(ctx, row)) ?? row;
    else if (row.state === 'SCHEDULED') await verifyStep(ctx, row);
    else if ((row.state === 'SENT' || row.state === 'PARTIALLY_SENT') && due(ctx, row)) await resultsStep(ctx, row);
  } finally {
    await prisma.digestListSend.updateMany({ where: { id: sendId, stepClaimedAt: claimAt }, data: { stepClaimedAt: null } });
  }
}

/** The digest tick's part: every unfinished send, and every finished one whose results are due. */
export async function tickListSends(portal: string, deps: ListSendDeps): Promise<void> {
  const now = deps.now ?? new Date();
  const open = await prisma.digestListSend.findMany({
    where: {
      portal,
      OR: [{ state: { in: ['PENDING', 'CREATED', 'SCHEDULED'] } }, { state: { in: ['SENT', 'PARTIALLY_SENT'] }, nextAttemptAt: { lte: now } }],
    },
    select: { id: true },
    orderBy: { pressedAt: 'asc' },
  });
  for (const s of open) await advanceListSend(s.id, deps);
}

function load(id: string): Promise<Row> {
  return prisma.digestListSend.findUniqueOrThrow({ where: { id }, include: { run: { include: { sends: true } } } });
}

/** Writes only while our claim stands. */
async function write(ctx: Ctx, row: Row, data: Prisma.DigestListSendUpdateManyMutationInput): Promise<Row> {
  await prisma.digestListSend.updateMany({ where: { id: row.id, stepClaimedAt: ctx.claimAt }, data });
  return load(row.id);
}

function say(ctx: Ctx, row: Pick<DigestListSend, 'id'>, what: string): void {
  // Ids and states only.
  // eslint-disable-next-line no-console
  (ctx.deps.log ?? ((l: string) => console.log(l)))(`[digest] list-send=${row.id} ${what}`);
}

const due = (ctx: Ctx, row: Row) => row.nextAttemptAt !== null && row.nextAttemptAt.getTime() <= ctx.now.getTime();
const waiting = (ctx: Ctx, row: Row) => row.nextAttemptAt !== null && row.nextAttemptAt.getTime() > ctx.now.getTime();
const pastCutoff = (ctx: Ctx, row: Row, at: Date = ctx.now) => isPastCutoff(at, row.runDate, ctx.cfg.cutoff);

function gateOf(ctx: Ctx, row: Row, at: Date = ctx.now): string | null {
  const f = row.run.sends.find((s) => s.audience === 'FREE');
  return listSendGate({
    cfg: ctx.cfg,
    now: at,
    quiet: ctx.quiet,
    run: row.run,
    free: f ? { ...f, hasHtml: f.html !== null } : null,
  });
}

/** Provably never left: FAILED, and its lists are free to be sent again today. */
async function release(ctx: Ctx, row: Row, why: string): Promise<Row> {
  await prisma.$transaction(async (tx) => {
    const r = await tx.digestListSend.updateMany({
      where: { id: row.id, stepClaimedAt: ctx.claimAt },
      data: { state: 'FAILED', lastError: why, nextAttemptAt: null },
    });
    if (r.count === 1) await tx.digestListSendList.deleteMany({ where: { sendId: row.id } });
  });
  say(ctx, row, 'failed:released');
  return load(row.id);
}

/** The retry policy (+1, +5, +15, then hourly); past the last slot it waits for the cut-off, which resolves it. */
function retry(ctx: Ctx, row: Row, err: unknown, extra: Prisma.DigestListSendUpdateManyMutationInput = {}): Promise<Row> {
  const attempts = row.stepAttempts + 1;
  const first = row.stepFirstFailureAt ?? ctx.now;
  const cutoffAt = istInstant(row.runDate, ctx.cfg.cutoff);
  say(ctx, row, `retry:${errorKind(err).toLowerCase()}`);
  return write(ctx, row, {
    ...extra,
    attempts: row.attempts + 1,
    stepAttempts: attempts,
    stepFirstFailureAt: first,
    nextAttemptAt: nextAttemptAt(first, attempts, cutoffAt) ?? cutoffAt,
    lastError: redactError(err, [ctx.cfg.mailercloud.apiKey]),
    lastErrorKind: errorKind(err),
  });
}

const STEP_DONE = { nextAttemptAt: null, lastError: null, lastErrorKind: null, stepAttempts: 0, stepFirstFailureAt: null } as const;

/** Step 1: find the campaign by its name, else create the draft. Cannot send by itself. */
async function createStep(ctx: Ctx, row: Row): Promise<Row | null> {
  if (pastCutoff(ctx, row)) return release(ctx, row, 'Not sent: the cut-off passed before it could be handed to Mailercloud.');
  if (waiting(ctx, row) || gateOf(ctx, row)) return null;

  let found: { campaignId: string } | null;
  try {
    found = await ctx.sender.findCampaignByName(row.mcCampaignName);
  } catch (err) {
    return retry(ctx, row, err);
  }
  if (found) return adopt(ctx, row, found.campaignId);

  const free = row.run.sends.find((s) => s.audience === 'FREE')!;
  row = await write(ctx, row, { createAttemptedAt: ctx.now, createSentAt: ctx.now });
  let campaignId: string;
  try {
    ({ campaignId } = await ctx.sender.createDraft({
      name: row.mcCampaignName,
      audience: 'FREE',
      subject: row.subject,
      preheader: free.preheader,
      html: free.html as string, // the FROZEN copy, never re-rendered
      text: free.text,
      target: { listIds: [], segmentIds: [row.segmentId], tagIds: [], excludeListIds: [], excludeTagIds: [] },
    }));
  } catch (err) {
    if (errorKind(err) === 'FATAL') return release(ctx, row, redactError(err, [ctx.cfg.mailercloud.apiKey]));
    // Only when the provider provably did not act may a later-found draft not be ours.
    const notApplied = err instanceof SenderError && err.kind === 'RETRYABLE' && (err.notSent || err.http === 429);
    return retry(ctx, row, err, notApplied ? { createSentAt: null } : {});
  }
  say(ctx, row, 'create:ok');
  return write(ctx, row, { ...STEP_DONE, mcCampaignId: campaignId, state: 'CREATED' });
}

/** A campaign with our name exists: ours from a lost reply, or already sent. Never re-sent. */
async function adopt(ctx: Ctx, row: Row, campaignId: string): Promise<Row> {
  let st: CampaignStatus;
  try {
    st = await ctx.sender.status(campaignId);
  } catch (err) {
    return retry(ctx, row, err);
  }
  if (st.state !== 'DRAFT') {
    say(ctx, row, `create:adopted:${st.state.toLowerCase()}`);
    return write(ctx, row, {
      ...STEP_DONE,
      mcCampaignId: campaignId,
      state: 'SCHEDULED',
      scheduleAttemptedAt: ctx.now,
      scheduledAt: ctx.now,
      nextAttemptAt: ctx.now,
    });
  }
  if (row.createSentAt === null) {
    return release(
      ctx,
      row,
      `Mailercloud already has a draft named "${row.mcCampaignName}" that this system did not make, or made with an earlier subject. Delete it there, then send again.`,
    );
  }
  say(ctx, row, 'create:adopted_own_draft');
  return write(ctx, row, { ...STEP_DONE, mcCampaignId: campaignId, state: 'CREATED' });
}

/** Step 2: send the saved draft. The only place `schedule` is called for a list send. */
async function scheduleStep(ctx: Ctx, row: Row): Promise<Row | null> {
  const id = row.mcCampaignId as string;
  const missed = 'Not sent: the cut-off passed before it could be sent.';
  if (row.scheduleAttemptedAt !== null) {
    if (waiting(ctx, row) && !pastCutoff(ctx, row)) return null;
    let st: CampaignStatus;
    try {
      st = await ctx.sender.status(id);
    } catch (err) {
      // Unknown at the cut-off: keep the lists claimed, it may have gone out.
      if (pastCutoff(ctx, row)) return write(ctx, row, { state: 'FAILED', nextAttemptAt: null, lastError: 'Not confirmed: check this campaign in Mailercloud.' });
      return retry(ctx, row, err);
    }
    if (st.state === 'FAILED') return providerFailed(ctx, row, st);
    if (st.state !== 'DRAFT') return markScheduled(ctx, row, 'schedule:already_accepted');
  }
  // From here the provider has not been given it (never called, or it says DRAFT).
  if (pastCutoff(ctx, row)) return release(ctx, row, missed);
  if ((row.scheduleAttemptedAt === null && waiting(ctx, row)) || gateOf(ctx, row)) return null;

  const previous = row.scheduleAttemptedAt;
  row = await write(ctx, row, { scheduleAttemptedAt: ctx.now });
  // A last look at a fresh clock: a slow create may have run into quiet hours or the cut-off.
  if (gateOf(ctx, row, ctx.clock())) return write(ctx, row, { scheduleAttemptedAt: previous });
  try {
    await ctx.sender.schedule(id, 'now');
  } catch (err) {
    if (errorKind(err) === 'FATAL') return release(ctx, row, redactError(err, [ctx.cfg.mailercloud.apiKey]));
    return retry(ctx, row, err);
  }
  return markScheduled(ctx, row, 'schedule:ok');
}

function markScheduled(ctx: Ctx, row: Row, what: string): Promise<Row> {
  say(ctx, row, what);
  return write(ctx, row, { ...STEP_DONE, state: 'SCHEDULED', scheduledAt: ctx.now, nextAttemptAt: nextVerifyAt(ctx.now, ctx.now) });
}

async function providerFailed(ctx: Ctx, row: Row, st: CampaignStatus): Promise<Row> {
  const reached = st.reached !== null && st.reached > 0;
  say(ctx, row, 'provider_failed');
  return write(ctx, row, {
    state: reached ? 'PARTIALLY_SENT' : 'FAILED',
    targeted: st.targeted,
    reached: st.reached,
    sentConfirmedAt: reached ? ctx.now : null,
    nextAttemptAt: reached ? new Date(ctx.now.getTime() + DAY_MS) : null,
    lastError: 'Mailercloud reported this campaign as failed.',
  });
}

/** Step 3: confirm with status(), and read the results at every poll. */
async function verifyStep(ctx: Ctx, row: Row): Promise<void> {
  if (waiting(ctx, row)) return;
  const giveUp = ctx.now.getTime() >= istInstant(row.runDate, '00:00').getTime() + (RESULT_DAYS + 1) * DAY_MS;
  let st: CampaignStatus | null = null;
  try {
    st = await ctx.sender.status(row.mcCampaignId as string);
  } catch {
    st = null;
  }
  if (st?.state === 'FAILED') {
    await providerFailed(ctx, row, st);
    return;
  }
  let state: DigestSendState = 'SCHEDULED';
  if (st && (st.state === 'SENT' || st.state === 'PARTIALLY_SENT')) {
    const short = st.targeted !== null && st.reached !== null && st.reached < st.targeted;
    state = st.state === 'SENT' && !short ? 'SENT' : 'PARTIALLY_SENT';
  }
  const done = state !== 'SCHEDULED';
  if (!done && giveUp) {
    await write(ctx, row, { state: 'FAILED', nextAttemptAt: null, lastError: 'Not confirmed: check this campaign in Mailercloud.' });
    return;
  }
  row = await write(ctx, row, {
    state,
    ...(st ? { targeted: st.targeted, reached: st.reached } : {}),
    ...(done ? { sentConfirmedAt: ctx.now } : {}),
    nextAttemptAt: done ? new Date(ctx.now.getTime() + DAY_MS) : nextVerifyAt(row.scheduledAt ?? ctx.now, ctx.now),
  });
  if (done) say(ctx, row, `verify:${state.toLowerCase()}`);
  await readResults(ctx, row);
}

/** The once-a-day read after it was sent, for 3 days. */
async function resultsStep(ctx: Ctx, row: Row): Promise<void> {
  await readResults(ctx, row);
  // Counted from when it was confirmed sent, so a late tick does not push the last read out of the window.
  const from = (row.sentConfirmedAt ?? ctx.now).getTime();
  const day = Math.floor((ctx.now.getTime() - from) / DAY_MS) + 1;
  await write(ctx, row, { nextAttemptAt: day <= RESULT_DAYS ? new Date(from + day * DAY_MS) : null });
}

/** Stores what the report says (an unknown number keeps what we had), then applies the complaint brake. */
async function readResults(ctx: Ctx, row: Row): Promise<void> {
  let r;
  try {
    r = await ctx.sender.listReport(row.mcCampaignId as string);
  } catch {
    return;
  }
  row = await write(ctx, row, {
    ...(r.sent !== null ? { reached: r.sent } : {}),
    ...(r.unsubscribes !== null ? { unsubscribes: r.unsubscribes } : {}),
    ...(r.bounces !== null ? { bounces: r.bounces } : {}),
    ...(r.complaints !== null ? { complaints: r.complaints } : {}),
  });
  await complaintBrake(ctx, row);
}

/** Complaints / delivered above the limit: every list in the send is switched off and the admins get one email. */
async function complaintBrake(ctx: Ctx, row: Row): Promise<void> {
  if (row.complaintBrakeAt || row.complaints === null || !row.reached) return; // unknown is not 0: no brake, no mail
  const pct = (row.complaints / row.reached) * 100;
  if (pct <= ctx.cfg.complaintHoldPct) return;
  const won = await prisma.digestListSend.updateMany({ where: { id: row.id, complaintBrakeAt: null }, data: { complaintBrakeAt: ctx.now } });
  if (won.count !== 1) return;
  const ratePct = Math.round(pct * 100) / 100;
  const lists = await prisma.digestListSendList.findMany({ where: { sendId: row.id }, select: { mcListId: true } });
  const off = await prisma.digestAllowedList.updateManyAndReturn({
    where: { portal: row.portal, mcListId: { in: lists.map((l) => l.mcListId) }, active: true },
    data: { active: false, offReason: `spam complaints ${ratePct}% on ${runDateKey(row.runDate)} (limit ${ctx.cfg.complaintHoldPct}%)` },
  });
  for (const l of off) {
    await recordAudit({
      action: 'DIGEST_LIST_OFF',
      resourceType: 'DigestAllowedList',
      resourceId: l.id,
      metadata: { mcListId: l.mcListId, name: l.name, reason: 'complaint_rate', sendId: row.id },
    });
  }
  say(ctx, row, `complaint_brake:lists_off=${off.length}`);
  await recordRunAlert(row.runId, `list_complaint_${row.id}`, ctx.now, {
    lists: row.listNames,
    ratePct,
    complaints: row.complaints,
    delivered: row.reached,
    thresholdPct: ctx.cfg.complaintHoldPct,
  });
  if (ctx.deps.alerts === false) return;
  try {
    if (ctx.deps.alerts) await ctx.deps.alerts(row.runId);
    else await sendDigestAlerts(row.runId, { cfg: ctx.cfg, now: ctx.now });
  } catch {
    // sendDigestAlerts never throws; an injected hook's failure is not the send's.
  }
}
