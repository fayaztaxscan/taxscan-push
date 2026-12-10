import type { ReportEmailRun } from '@prisma/client';
import { env } from '../lib/env';
import { prisma } from '../lib/prisma';
import { safeErrorLog } from '../lib/httpErrors';
import { isQuietHours } from '../lib/quietHours';
import { campaignStats } from './metrics';
import { backupStatus, type BackupStatus } from './backup';
import { lastReportEmailRun } from './reportScheduler';
import { pendingReviewCount } from './reviewQueue';
import { digestStatus, type DigestStatusPayload } from './digest/status';
import { audienceCard } from './audience/adminView';
import { activePages, listPageStatuses, pageLabel, channelName, type PageStatus } from './social/pageStatus';
import type { SocialChannel } from './social/pause';
import { isTestSegmentOnly } from './social/publicCampaign';
import { getQueue, istDay, istDayBounds, istTime, type QueueResult } from './whatsapp/queue';
import { getPremiumList, type PremiumResult } from './whatsapp/premium';

/**
 * The Today screen (brief 2026-12-03-today-screen, design docs/design/2026-12-03-audience-and-today.md §1): "does anything need me
 * right now, and is today going normally?" `GET /api/today` answers it in ONE request:
 *
 *   attention  "Needs you" rows: one sentence and (usually) one button each, ordered red → time-bound red → amber → navy → muted.
 *              red = a person must act; amber = clears by itself; navy = work waiting; muted = a note (a paused page).
 *   today      "So far today": pushes + clicks (campaignStats(), the single rolled + live implementation), the digest, social posts.
 *   checks     every check that ran → 'ok' | 'failed'. A check whose channel is switched off does not run and is not listed.
 *
 * Each check runs on its OWN: one that throws becomes `failed` plus a navy "Couldn't check …" row, never a 500 for the whole call.
 * POSTGRES ONLY: every source below reads the database (the existing status functions, never a second copy of their rules) and
 * nothing on this path calls Mailercloud, LinkedIn, Facebook, Telegram, GA, Search Console or the CMS.
 *
 * Roles (design §1.4): backup, report email and audience rows are ADMIN only; a PUBLISHER's checks don't even run. A paused page shows
 * to everyone as a muted line, with a button only for an ADMIN (only an ADMIN can Resume).
 */

export type TodayRole = 'ADMIN' | 'PUBLISHER';
export type RowTone = 'red' | 'amber' | 'navy' | 'muted';
export type TodayRow = { key: string; tone: RowTone; text: string; action: { label: string; to: string } | null };

export type CheckName = 'digest' | 'review' | 'social' | 'whatsapp' | 'premium' | 'backup' | 'reportEmail' | 'audience' | 'pushes' | 'socialPosts';

export type PushesToday = { count: number; sent: number; clicked: number; latestReach: number | null };
export type SocialPostCount = { channel: SocialChannel; page: string; label: string; posted: number };

export type TodayPayload = {
  checkedAt: string;
  attention: TodayRow[];
  today: {
    /** null = the check failed (its row says so). */
    pushes: (PushesToday & { note: string | null }) | null;
    /** One line, or null when the digest is off or its check failed. */
    digest: string | null;
    /** Absent channels are off. Grouped per channel by the screen. */
    social: SocialPostCount[] | null;
    /** The channel queue's marks today, or null when WhatsApp is off / the check failed. */
    whatsapp: { marked: number; all: number } | null;
  };
  checks: Partial<Record<CheckName, 'ok' | 'failed'>>;
};

type AudienceCardFull = Awaited<ReturnType<typeof audienceCard>>;

/** Where every check reads from. Production uses the real functions; tests inject fixtures (or a throw). */
export type TodaySources = {
  digest: () => Promise<DigestStatusPayload>;
  reviewCount: () => Promise<number>;
  pageStatuses: () => Promise<PageStatus[]>;
  whatsappQueue: () => Promise<QueueResult>;
  premiumList: () => Promise<PremiumResult>;
  backup: () => Promise<BackupStatus>;
  reportEmail: () => Promise<ReportEmailRun | null>;
  audience: () => Promise<AudienceCardFull>;
  pushes: () => Promise<PushesToday>;
  socialPosts: () => Promise<SocialPostCount[]>;
};

export type TodayFlags = {
  whatsapp: boolean;
  premium: boolean;
  backup: boolean;
  reports: boolean;
  audience: boolean;
  freeManual: boolean;
  quiet: { start: string; end: string };
};

export function defaultFlags(): TodayFlags {
  return {
    whatsapp: env.whatsapp.queueEnabled,
    premium: env.whatsapp.premiumEnabled,
    backup: env.backup.enabled,
    reports: env.reports.enabled,
    audience: env.audience.enabled,
    freeManual: env.digest.freeManual,
    quiet: { start: env.send.quietStart, end: env.send.quietEnd },
  };
}

/** Today's pushes on `portal` (IST day), TEST-segment sends left out; sent/clicked from campaignStats() only. */
export async function pushesToday(portal: string, now: Date): Promise<PushesToday> {
  const { start, end } = istDayBounds(istDay(now));
  const rows = await prisma.campaign.findMany({
    where: { portal, status: 'SENT', lastSentAt: { gte: start, lt: end } },
    select: { id: true, target: true, lastSentAt: true },
    orderBy: [{ lastSentAt: 'asc' }, { id: 'asc' }],
  });
  const real = rows.filter((c) => !isTestSegmentOnly(c.target));
  const stats = await campaignStats(real.map((c) => c.id));
  let sent = 0;
  let clicked = 0;
  for (const c of real) {
    const s = stats.get(c.id);
    sent += s?.sent ?? 0;
    clicked += s?.clicked ?? 0;
  }
  const latest = real.length ? stats.get(real[real.length - 1].id) : undefined;
  return { count: real.length, sent, clicked, latestReach: latest ? latest.sent : null };
}

/** POSTED rows per active social page whose post landed in the IST day of `now`. */
export async function socialPostsToday(now: Date, pages: { channel: SocialChannel; page: string }[] = activePages()): Promise<SocialPostCount[]> {
  const { start, end } = istDayBounds(istDay(now));
  const where = (page: string) => ({ page, status: 'POSTED' as const, postedAt: { gte: start, lt: end } });
  const out: SocialPostCount[] = [];
  for (const p of pages) {
    const posted =
      p.channel === 'linkedin'
        ? await prisma.linkedInPost.count({ where: where(p.page) })
        : p.channel === 'facebook'
          ? await prisma.facebookPost.count({ where: where(p.page) })
          : await prisma.telegramPost.count({ where: where(p.page) });
    out.push({ channel: p.channel, page: p.page, label: pageLabel(p.channel, p.page), posted });
  }
  return out;
}

export function defaultSources(role: TodayRole, now: Date): TodaySources {
  const portal = env.rss.portal;
  return {
    digest: () => digestStatus({ now }),
    reviewCount: () => pendingReviewCount(),
    pageStatuses: () => listPageStatuses(now),
    whatsappQueue: () => getQueue(portal, istDay(now)),
    premiumList: () => getPremiumList(portal, now),
    backup: () => backupStatus(now),
    reportEmail: () => lastReportEmailRun(portal),
    audience: () => audienceCard(portal, role, now),
    pushes: () => pushesToday(portal, now),
    socialPosts: () => socialPostsToday(now),
  };
}

const CHANNEL_ROUTE: Record<SocialChannel, string> = { linkedin: '/linkedin', facebook: '/facebook', telegram: '/telegram' };
const plural = (n: number, one: string, many: string): string => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;
const ensureStop = (s: string): string => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

/** What a failed check's row says, and where its button goes (null = no screen for it). */
const FAILED_ROW: Record<CheckName, { thing: string; screen: { label: string; to: string } | null }> = {
  digest: { thing: 'the digest', screen: { label: 'Digests', to: '/digests' } },
  review: { thing: 'the Review queue', screen: { label: 'Review', to: '/review' } },
  social: { thing: 'the social pages', screen: null },
  whatsapp: { thing: 'the WhatsApp Channel list', screen: { label: 'WhatsApp Channel', to: '/whatsapp' } },
  premium: { thing: 'the WhatsApp Premium Group list', screen: { label: 'WhatsApp Premium Group', to: '/whatsapp-premium' } },
  backup: { thing: 'the off-site backup', screen: null },
  reportEmail: { thing: 'the report email', screen: { label: 'Reports', to: '/reports' } },
  audience: { thing: 'the audience sync', screen: { label: 'Digests', to: '/digests' } },
  pushes: { thing: "today's pushes", screen: { label: 'Campaigns', to: '/campaigns' } },
  socialPosts: { thing: "today's social posts", screen: null },
};

function failedRow(name: CheckName): TodayRow {
  const f = FAILED_ROW[name];
  return {
    key: `check:${name}`,
    tone: 'navy',
    text: f.screen ? `Couldn't check ${f.thing}. Open ${f.screen.label}.` : `Couldn't check ${f.thing}. Refresh in a minute.`,
    action: f.screen ? { label: `Open ${f.screen.label}`, to: f.screen.to } : null,
  };
}

/** Digest attention codes that clear by themselves (amber); every other code needs a person (red). */
const DIGEST_AMBER = new Set(['retrying']);
const DIGEST_TIME_BOUND = new Set(['awaiting_approval']);

const AUDIENCE_NAME: Record<string, string> = { PREMIUM: 'Premium', FREE: 'Free' };

/** The digest's "So far today" line from the status payload (no rule of its own: states and counts as the status gives them). */
export function digestLine(d: DigestStatusPayload, freeManual: boolean): string | null {
  if (!d.enabled) return null;
  if (!d.today) return d.config.buildAt ? `Not built yet (builds ${d.config.buildAt} IST)` : 'Not built yet';
  if (d.today.state === 'skipped' && d.today.variants.length === 0) return 'Skipped today';
  if (d.today.state === 'failed' && d.today.variants.length === 0) return 'Build failed';
  if (d.today.variants.length === 0) return 'Building';
  const variants = [...d.today.variants].sort((a, b) => (a.audience === 'PREMIUM' ? -1 : b.audience === 'PREMIUM' ? 1 : 0));
  return variants
    .map((v) => {
      const name = AUDIENCE_NAME[v.audience] ?? v.audience;
      const at = (x: Date | null) => (x ? ` ${istTime(new Date(x))}` : '');
      const count = v.reached ?? v.targeted;
      switch (v.state) {
        case 'SENT':
          return `${name} sent${at(v.sentConfirmedAt ?? v.scheduledAt)}${count !== null ? ` · ${count.toLocaleString('en-IN')}` : ''}`;
        case 'PARTIALLY_SENT':
          return `${name} partly sent${count !== null ? ` · ${count.toLocaleString('en-IN')}` : ''}`;
        case 'SCHEDULED':
          return `${name} scheduled${at(v.scheduledAt ?? v.sendAfter)}`;
        case 'FAILED':
          return `${name} failed`;
        case 'SKIPPED':
          return freeManual && v.audience === 'FREE' ? `${name} not sent` : `${name} skipped`;
        default:
          // PENDING / CREATED: waiting for a press (Free, manual) or an approval, or simply for its send time.
          if (freeManual && v.audience === 'FREE') return `${name} not pressed`;
          if (d.config.sendLive && d.today!.approval === 'PENDING') return `${name} waiting for approval`;
          return `${name} ready, sends ${d.config.sendAt}`;
      }
    })
    .join(' · ');
}

/** The digest's Needs-you row: the status service's own `attention`, or — before the send time — a run still waiting for approval. */
export function digestRow(d: DigestStatusPayload, freeManual: boolean): (TodayRow & { rank: number }) | null {
  if (!d.enabled) return null;
  const a = d.attention;
  const open = { label: 'Open Digests', to: '/digests' };
  if (a) {
    const amber = DIGEST_AMBER.has(a.code);
    return { key: `digest:${a.code}`, tone: amber ? 'amber' : 'red', text: `${ensureStop(a.headline)} ${ensureStop(a.action)}`, action: open, rank: amber ? 2 : DIGEST_TIME_BOUND.has(a.code) ? 1 : 0 };
  }
  // The status raises `awaiting_approval` only once the send time has passed. Before it, the run is still waiting for a person, and
  // the design's first row says so (time-bound: it is skipped if nobody approves by the cut-off).
  const t = d.today;
  const inFlight = t && t.build === 'BUILT' && (t.state === 'created' || t.state === 'building' || t.state === 'scheduled');
  if (t && inFlight && d.config.sendLive && d.config.approvalRequired && t.approval === 'PENDING') {
    const who = freeManual ? 'Premium digest' : 'Today’s digest';
    return {
      key: 'digest:approval_due',
      tone: 'red',
      text: `${who} is waiting for approval. Sends at ${d.config.sendAt} IST once approved; unsent by ${d.config.cutoff} IST it is skipped.`,
      action: open,
      rank: 1,
    };
  }
  return null;
}

/** One row per social page that is not ok, in the pages' own words (`pageStatus.ts`). */
export function pageRows(statuses: PageStatus[], role: TodayRole): (TodayRow & { rank: number })[] {
  const out: (TodayRow & { rank: number })[] = [];
  for (const s of statuses) {
    if (s.status === 'ok') continue;
    const label = pageLabel(s.channel, s.page);
    const open = { label: `Open ${channelName(s.channel)}`, to: CHANNEL_ROUTE[s.channel] };
    if (s.status === 'paused') {
      // design §1.4: a PUBLISHER sees one muted line and no button (they cannot Resume).
      out.push(
        role === 'ADMIN'
          ? { key: `page:${s.channel}:${s.page}`, tone: 'muted', text: `${label}: ${ensureStop(s.message ?? 'Paused')} Resume it on its screen.`, action: open, rank: 4 }
          : { key: `page:${s.channel}:${s.page}`, tone: 'muted', text: `${label} is paused by an administrator.`, action: null, rank: 4 },
      );
    } else if (s.status === 'held') {
      out.push({ key: `page:${s.channel}:${s.page}`, tone: 'amber', text: `${label}: ${ensureStop(s.message ?? 'Held')} Clears itself.`, action: open, rank: 2 });
    } else {
      out.push({ key: `page:${s.channel}:${s.page}`, tone: 'red', text: `${label}: ${ensureStop(s.message ?? 'Needs attention')}`, action: open, rank: 0 });
    }
  }
  return out;
}

/** The merged WhatsApp row (design §1.2): channel posts not marked + premium-group stories waiting; null when both are zero / off. */
export function whatsappRow(channelTodo: number | null, premiumTodo: number | null): (TodayRow & { rank: number }) | null {
  const parts: string[] = [];
  if (channelTodo) parts.push(`${plural(channelTodo, 'WhatsApp Channel post', 'WhatsApp Channel posts')} not marked yet`);
  if (premiumTodo) parts.push(`${plural(premiumTodo, 'WhatsApp Premium Group story', 'WhatsApp Premium Group stories')} waiting`);
  if (parts.length === 0) return null;
  const action = channelTodo ? { label: 'Open WhatsApp Channel', to: '/whatsapp' } : { label: 'Open WhatsApp Premium Group', to: '/whatsapp-premium' };
  return { key: 'whatsapp', tone: 'navy', text: `${parts.join(' · ')}.`, action, rank: 3 };
}

const fmtIst = (d: Date, now: Date): string => {
  const day = istDay(d) === istDay(now) ? 'today' : istDay(d);
  return `${istTime(d)} IST ${day}`;
};

export function backupRow(b: BackupStatus, now: Date): (TodayRow & { rank: number }) | null {
  if (!b.enabled) return null;
  const tail = 'Subscribers cannot be recreated if the database is lost; check the backup job in Railway.';
  if (b.lastRun && !b.lastRun.ok) return { key: 'backup', tone: 'red', text: `The last off-site backup failed (${fmtIst(b.lastRun.ranAt, now)}). ${tail}`, action: null, rank: 0 };
  if (b.overdue) {
    const what = b.lastRun ? `No off-site backup since ${fmtIst(b.lastRun.ranAt, now)} (over 50 hours).` : 'No off-site backup has run yet.';
    return { key: 'backup', tone: 'red', text: `${what} ${tail}`, action: null, rank: 0 };
  }
  return null;
}

/** The Reports screen's own rule for its amber banner: the last scheduled run failed for someone, or before sending. */
export function reportEmailRow(r: ReportEmailRun | null): (TodayRow & { rank: number }) | null {
  if (!r || (r.failed === 0 && !r.error)) return null;
  const text =
    r.recipients === 0 && r.sent === 0 && r.failed === 0
      ? `The ${r.period} report email was not sent: it failed before sending.`
      : r.sent === 0
        ? `The ${r.period} report email did not reach anyone.`
        : `The ${r.period} report email reached only ${r.sent} of ${r.recipients}.`;
  return { key: 'reportEmail', tone: 'red', text, action: { label: 'Open Reports', to: '/reports' }, rank: 0 };
}

/** ADMIN: the audience sync breaker (red) and readers Mailercloud refused in the last 24 hours (navy), from the Audience card. */
export function audienceRows(card: AudienceCardFull): (TodayRow & { rank: number })[] {
  if (!card.enabled || !('breaker' in card)) return [];
  const open = { label: 'Open Digests', to: '/digests' };
  const out: (TodayRow & { rank: number })[] = [];
  if (card.breaker.open) out.push({ key: 'audience:breaker', tone: 'red', text: `Audience sync is paused for review. ${ensureStop(card.breaker.plain ?? '')}`.trim(), action: open, rank: 0 });
  const refused = card.errors24h.writerFatal;
  if (refused > 0) out.push({ key: 'audience:refused', tone: 'navy', text: `Mailercloud refused ${plural(refused, 'reader', 'readers')} in the last 24 hours (see the Audience card).`, action: open, rank: 3 });
  return out;
}

/** Builds the Today payload. `sources` / `flags` are injectable for tests; production passes nothing. */
export async function buildToday(opts: { role: TodayRole; now?: Date; sources?: Partial<TodaySources>; flags?: Partial<TodayFlags> }): Promise<TodayPayload> {
  const now = opts.now ?? new Date();
  const role = opts.role;
  const src: TodaySources = { ...defaultSources(role, now), ...opts.sources };
  const flags: TodayFlags = { ...defaultFlags(), ...opts.flags };
  const checks: TodayPayload['checks'] = {};
  const rows: (TodayRow & { rank: number })[] = [];

  async function run<T>(name: CheckName, f: () => Promise<T>): Promise<T | undefined> {
    try {
      const v = await f();
      checks[name] = 'ok';
      return v;
    } catch (err) {
      checks[name] = 'failed';
      console.error(`[today] check ${name} failed`, safeErrorLog(err));
      rows.push({ ...failedRow(name), rank: 3 });
      return undefined;
    }
  }

  // The checks are independent reads; run them together so a phone waits for the slowest, not the sum.
  const [digest, review, pages, queue, premium, backup, reportEmail, audience, pushes, social] = await Promise.all([
    run('digest', src.digest),
    run('review', src.reviewCount),
    run('social', src.pageStatuses),
    flags.whatsapp ? run('whatsapp', src.whatsappQueue) : Promise.resolve(undefined),
    flags.premium ? run('premium', src.premiumList) : Promise.resolve(undefined),
    role === 'ADMIN' && flags.backup ? run('backup', src.backup) : Promise.resolve(undefined),
    role === 'ADMIN' && flags.reports ? run('reportEmail', src.reportEmail) : Promise.resolve(undefined),
    role === 'ADMIN' && flags.audience ? run('audience', src.audience) : Promise.resolve(undefined),
    run('pushes', src.pushes),
    run('socialPosts', src.socialPosts),
  ]);

  if (digest) {
    const r = digestRow(digest, flags.freeManual);
    if (r) rows.push(r);
  }
  if (review !== undefined && review > 0) {
    rows.push({ key: 'review', tone: 'navy', text: `${plural(review, 'article', 'articles')} in the Review queue.`, action: { label: 'Open Review', to: '/review' }, rank: 3 });
  }
  if (pages) rows.push(...pageRows(pages, role));
  const wa = whatsappRow(queue ? queue.counts.todo : null, premium ? premium.counts.todo : null);
  if (wa) rows.push(wa);
  if (backup) {
    const r = backupRow(backup, now);
    if (r) rows.push(r);
  }
  if (reportEmail !== undefined) {
    const r = reportEmailRow(reportEmail);
    if (r) rows.push(r);
  }
  if (audience) rows.push(...audienceRows(audience));

  // Stable: red, time-bound red, amber, navy, muted; inside a rank, the order the checks were listed.
  const attention = rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.rank - b.r.rank || a.i - b.i)
    .map(({ r }) => ({ key: r.key, tone: r.tone, text: r.text, action: r.action }));

  const quietNote = pushes && pushes.count === 0
    ? isQuietHours(now, flags.quiet.start, flags.quiet.end)
      ? `No pushes yet today (quiet hours until ${flags.quiet.end})`
      : 'No pushes yet today'
    : null;

  return {
    checkedAt: now.toISOString(),
    attention,
    today: {
      pushes: pushes ? { ...pushes, note: quietNote } : null,
      digest: digest ? digestLine(digest, flags.freeManual) : null,
      social: social ?? null,
      whatsapp: queue ? { marked: queue.counts.posted + queue.counts.skipped, all: queue.counts.all } : null,
    },
    checks,
  };
}
