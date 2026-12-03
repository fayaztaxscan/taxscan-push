/**
 * Reports → Audience (brief 2026-12-03-reports-audience; design docs/design/2026-12-03-audience-and-today.md §2).
 *
 * Answers "is the push audience growing or shrinking, and why?": the active line, gained vs lost, prompt grants per day and a
 * period-by-period table with a Δ. READ-ONLY: it writes nothing, calls no outside service, and `GET /api/reports/audience` is a thin
 * wrapper around `getAudienceReport` (a 60 s cache, like `/api/reports`).
 *
 * WHERE THE NUMBERS COME FROM (one rule per day)
 *   - A day with a `SubscriberDailySnapshot` row is EXACT: its stored values are used, read only through `listSnapshots()` (the single
 *     snapshot reader). A row whose `active` is null (it was taken late) has NO active figure for that day: null, never 0, and never
 *     back-filled from the reconstruction.
 *   - Every other day (all days before the first snapshot, and any day the job missed) is a RECONSTRUCTION, flagged `estimate`:
 *       gains        SUBSCRIBED events by `meta.source` on that IST day (the same four buckets the snapshot job writes)
 *       lost         `Subscriber` rows EXPIRED whose `updatedAt` falls on that IST day
 *       unsubscribed UNSUBSCRIBED events that day (a SUBSET of lost: /api/unsubscribe also expires the row)
 *       active       rows created by the end of the day minus rows expired by the end of it
 *     Counts and groupBy only, never a loop over subscribers. The reconstruction's rules are the snapshot job's rules, and a test
 *     compares the two on the same finished day.
 *   - Data runs through YESTERDAY (IST): today has no snapshot yet and a half day would read as a fall. So the current period is
 *     always `partial`, and a period with no covered day shows "no data" (null), never 0.
 *
 * COLUMNS AND `compare` — the Surfaces inversion lesson
 *   `weeks` / `months`: oldest first, newest last. `range` (`?from&to`): exactly two columns, the chosen span FIRST and the equally
 *   long span before it SECOND (the order surfacesReport uses). Because the two orders differ, the server states `compare`
 *   ({current, base} = indexes into `columns`) and the client must use it and never infer. Weeks/months compare the last COMPLETE
 *   period against the one before it (comparing into the half-filled period would report a collapse every Monday).
 *
 * CLICK RATE / DELIVERY come from `campaignStats()` (rolled + live, the single implementation) over the campaigns whose
 * `lastSentAt` falls in the period. There is no per-campaign Event query in this file (a source-scan test pins that).
 *
 * Grants per day are PROMPT_ACCEPTED events by IST day. An Event has no portal, so this is the whole site's prompt (taxscan.in is the
 * only place the soft prompt runs). The funnel events exist only from 2026-10-15: earlier days are `grants: null` ("not measured").
 */

import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { istDateKey } from './reports';
import { istDayBounds } from './whatsapp/queue';
import { addDays, listSnapshots, type SnapshotRow } from './subscriberSnapshot';
import { campaignStats } from './metrics';
import { customSurfacesWindow } from './surfacesReport';

/** Periods shown in weeks / months mode (the design says 12), and the most any mode may ever return. */
export const PERIODS = 12;
export const MAX_PERIODS = 18;

/** The funnel events (PROMPT_SHOWN … PROMPT_ACCEPTED with context) exist from this IST day (CLAUDE.md, soft-prompt funnel). */
export const PROMPT_FUNNEL_FROM_DAY = '2026-10-15';
/** Prompt versions, fixed in code (CLAUDE.md: v2 live 2026-10-22 10:43:51 UTC; real scroll ON 2026-11-03T13:24:51Z). */
export const PROMPT_V2_FROM = '2026-10-22T10:43:51.000Z';
export const PROMPT_REAL_SCROLL_FROM = '2026-11-03T13:24:51.000Z';
/** The SDK cannot emit `chance:'second'` before it shipped, so the data-derived lookup never reads further back than this. */
export const SECOND_CHANCE_SDK_SHIPPED_DAY = '2026-12-03';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export type AudienceMode = 'weeks' | 'months' | 'range';

export type AudienceColumn = {
  /** Period start key: `2026-11-30` (week), `2026-11` (month), `current` / `previous` (range). */
  key: string;
  /** Short heading: `30 Nov`, `Nov 2026`, `1 Nov – 30 Nov 2026`, `Previous 30 days`. */
  label: string;
  /** First and last IST day of the period, inclusive (`YYYY-MM-DD`). */
  start: string;
  end: string;
  /** How many of its days have data (days before the first subscriber, and today onwards, have none). */
  days: number;
  /** The period is not over yet, or data stops before its last day. Always true of the current period. */
  partial: boolean;
  /** At least one covered day is a reconstruction (an estimate). */
  estimate: boolean;
  /** …and at least one covered day is exact: the column straddles the snapshot start. */
  partlyEstimate: boolean;
};

export type AudienceRowKey =
  | 'active'
  | 'gained'
  | 'gainedSoftPrompt'
  | 'gainedRecapture'
  | 'gainedRotation'
  | 'gainedOther'
  | 'lost'
  | 'lostUnsubscribed'
  | 'lostDropped'
  | 'net'
  | 'pushes'
  | 'clickRate'
  | 'delivery';

export type AudienceRow = {
  key: AudienceRowKey;
  label: string;
  /** `count` = a whole number; `percent` = a fraction 0..1 (format it). */
  kind: 'count' | 'percent';
  /** The row this one is "of which" (indented under it). */
  parent?: AudienceRowKey;
  /** One value per column, same order. null = no data (never 0). */
  cells: (number | null)[];
  /** `active` only: the IST day each cell's figure is as of (the period's last day with a figure). */
  asOf?: (string | null)[];
};

export type AudienceHeadline = {
  /** Active subscribers at the end of the `compare.current` period (its last day with a figure), and that day. */
  active: number | null;
  asOf: string | null;
  /** The same figure at the end of the `compare.base` period; `change` = active − previous. */
  previous: number | null;
  change: number | null;
  /** Active now minus active the day before the first column began (weeks / months only), and the day it counts from. */
  since: { change: number | null; from: string } | null;
  /** `compare.current` period's flows (null = no data). `lost` is the whole figure; unsubscribed is part of it. */
  gained: number | null;
  lost: number | null;
  unsubscribed: number | null;
  net: number | null;
  estimate: boolean;
};

export type PromptVersion = {
  key: 'v1' | 'v2' | 'real-scroll' | 'second-chance';
  label: string;
  /** The instant it began, and the IST day it counts from (a day belongs to the newest version whose day is on or before it). */
  from: string;
  fromDay: string;
  /** Mean grants per complete measured day inside the displayed span; null when no such day. */
  avgPerDay: number | null;
  days: number;
};

export type AudiencePayload = {
  mode: AudienceMode;
  columns: AudienceColumn[];
  compare: { current: number; base: number };
  headline: AudienceHeadline | null;
  rows: AudienceRow[];
  /** Grants per IST day over the displayed span (the chosen span in range mode), up to yesterday. null = not measured. */
  grantsDaily: { day: string; grants: number | null }[];
  promptVersions: PromptVersion[];
  /** First IST day with a snapshot row (exact from then on); null = the snapshot has not started. */
  snapshotFrom: string | null;
  /** First IST day with any subscriber, and the last day with data (yesterday). Null when there is nothing to report. */
  dataFrom: string | null;
  dataThrough: string | null;
  /** When this body was computed (part of the cached body, so a cache hit returns it unchanged). */
  generatedAt: string;
};

// ---------------------------------------------------------------------------------------------------------------------------
// Dates (IST day keys are plain `YYYY-MM-DD` strings; arithmetic is on the calendar, so no zone can shift a day)
// ---------------------------------------------------------------------------------------------------------------------------

/** Days from `from` to `to`, both inclusive. */
export function daysInclusive(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/** Every day key from `from` to `to` inclusive (empty when `to < from`). */
export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

function mondayOf(day: string): string {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay(); // Sunday = 0
  return addDays(day, -((dow + 6) % 7));
}

function monthStartOf(day: string): string {
  return `${day.slice(0, 7)}-01`;
}

function monthEndOf(monthStart: string): string {
  const [y, m] = monthStart.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function addMonths(monthStart: string, n: number): string {
  const [y, m] = monthStart.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 10);
}

function shortDay(day: string, withYear: boolean): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]}${withYear ? ` ${y}` : ''}`;
}

type PeriodSpec = { key: string; label: string; start: string; end: string };

/**
 * The Monday–Sunday weeks to show: the last `PERIODS` (never more than MAX_PERIODS), ending with the week that contains `today`,
 * and never before the week of the first subscriber (`dataFrom`).
 */
export function weekPeriods(today: string, dataFrom: string | null, count: number = PERIODS): PeriodSpec[] {
  const n = Math.min(Math.max(count, 1), MAX_PERIODS);
  const last = mondayOf(today);
  const floor = dataFrom ? mondayOf(dataFrom) : null;
  const starts: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const s = addDays(last, -7 * i);
    if (floor && s < floor) continue;
    starts.push(s);
  }
  const year = today.slice(0, 4);
  return starts.map((start) => ({ key: start, label: shortDay(start, start.slice(0, 4) !== year), start, end: addDays(start, 6) }));
}

/** The calendar months to show: the last `PERIODS`, ending with the month of `today`, never before the first subscriber's month. */
export function monthPeriods(today: string, dataFrom: string | null, count: number = PERIODS): PeriodSpec[] {
  const n = Math.min(Math.max(count, 1), MAX_PERIODS);
  const last = monthStartOf(today);
  const floor = dataFrom ? monthStartOf(dataFrom) : null;
  const out: PeriodSpec[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const start = addMonths(last, -i);
    if (floor && start < floor) continue;
    const [y, m] = start.split('-').map(Number);
    out.push({ key: start.slice(0, 7), label: `${MONTHS[m - 1]} ${y}`, start, end: monthEndOf(start) });
  }
  return out;
}

/**
 * The comparison pair as indexes into `columns`. Weeks / months: the last COMPLETE column against the one before it. Range: the chosen
 * span (index 0) against the span before it (index 1). `-1` = nothing to compare.
 */
export function comparePair(
  columns: Pick<AudienceColumn, 'partial'>[],
  mode: AudienceMode,
): { current: number; base: number } {
  if (columns.length === 0) return { current: -1, base: -1 };
  if (mode === 'range') return { current: 0, base: columns.length > 1 ? 1 : -1 };
  const last = columns.length - 1;
  const current = columns[last].partial && last > 0 ? last - 1 : last;
  return { current, base: current - 1 };
}

/**
 * Validates a custom range exactly like the Surfaces tab (same messages, same 400-day cap, no start in the future) and returns the
 * two periods: the chosen span first, the equally long span before it second. Throws with a human-readable message.
 */
export function rangePeriods(from: string, to: string, now: Date = new Date()): PeriodSpec[] {
  return customSurfacesWindow(from, to, now).map((c) => ({ key: c.key, label: c.label, start: c.from, end: c.to }));
}

// ---------------------------------------------------------------------------------------------------------------------------
// One day's figures (exact or estimated) and how they roll up into columns — pure, unit-tested
// ---------------------------------------------------------------------------------------------------------------------------

export type DayFigures = {
  day: string;
  /** true = reconstructed (no snapshot row for this day). */
  estimate: boolean;
  /** null = no figure (a late snapshot row). */
  active: number | null;
  gainedRecapture: number;
  gainedSoftPrompt: number;
  gainedRotation: number;
  gainedOther: number;
  lost: number;
  unsubscribed: number;
};

/** The snapshot job's source buckets (src/services/subscriberSnapshot.ts takeSnapshot): kept identical, and a test compares them. */
export function sourceBucket(source: string | null | undefined): 'recapture' | 'softPrompt' | 'rotation' | 'other' {
  if (source === 'recapture') return 'recapture';
  if (source === 'soft-prompt') return 'softPrompt';
  if (source === 'pushsubscriptionchange') return 'rotation';
  return 'other';
}

export type ReconstructionInput = {
  /** IST days to produce, oldest first. */
  days: string[];
  /** SUBSCRIBED events, per day and source (`null` = no source). */
  gains: { day: string; source: string | null; n: number }[];
  unsubscribed: { day: string; n: number }[];
  /** Rows turned EXPIRED, by the IST day of their `updatedAt`. */
  expired: { day: string; n: number }[];
  /** Rows created, by IST day (all statuses). */
  created: { day: string; n: number }[];
  /** Rows created / expired strictly BEFORE the first day above (the running totals the per-day counts continue from). */
  createdBefore: number;
  expiredBefore: number;
};

/** Reconstructs each day from events and rows. Every figure is an estimate (`estimate: true`). Pure. */
export function reconstructDays(input: ReconstructionInput): DayFigures[] {
  const bucket = (rows: { day: string; n: number }[]) => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(r.day, (m.get(r.day) ?? 0) + r.n);
    return m;
  };
  const gains = new Map<string, { recapture: number; softPrompt: number; rotation: number; other: number }>();
  for (const g of input.gains) {
    const cur = gains.get(g.day) ?? { recapture: 0, softPrompt: 0, rotation: 0, other: 0 };
    cur[sourceBucket(g.source)] += g.n;
    gains.set(g.day, cur);
  }
  const unsub = bucket(input.unsubscribed);
  const expired = bucket(input.expired);
  const created = bucket(input.created);

  let createdSoFar = input.createdBefore;
  let expiredSoFar = input.expiredBefore;
  return input.days.map((day) => {
    createdSoFar += created.get(day) ?? 0;
    expiredSoFar += expired.get(day) ?? 0;
    const g = gains.get(day);
    return {
      day,
      estimate: true,
      active: createdSoFar - expiredSoFar,
      gainedRecapture: g?.recapture ?? 0,
      gainedSoftPrompt: g?.softPrompt ?? 0,
      gainedRotation: g?.rotation ?? 0,
      gainedOther: g?.other ?? 0,
      lost: expired.get(day) ?? 0,
      unsubscribed: unsub.get(day) ?? 0,
    };
  });
}

/** A day with a snapshot row uses the stored values (exact); any other day keeps its reconstruction (estimate). Pure. */
export function overlaySnapshots(estimated: DayFigures[], snapshots: SnapshotRow[]): DayFigures[] {
  const byDay = new Map(snapshots.map((s) => [s.day, s]));
  return estimated.map((d) => {
    const s = byDay.get(d.day);
    if (!s) return d;
    return {
      day: d.day,
      estimate: false,
      // A late row has no active figure for the day: null, not the reconstruction's guess and never 0.
      active: s.active,
      gainedRecapture: s.gainedRecapture,
      gainedSoftPrompt: s.gainedSoftPrompt,
      gainedRotation: s.gainedRotation,
      gainedOther: s.gainedOther,
      lost: s.lost,
      unsubscribed: s.unsubscribed,
    };
  });
}

type CampaignTotals = { pushes: number; sent: number; clicked: number; failed: number };

type ColumnAgg = {
  days: number;
  exactDays: number;
  estimateDays: number;
  gainedRecapture: number;
  gainedSoftPrompt: number;
  gainedRotation: number;
  gainedOther: number;
  lost: number;
  unsubscribed: number;
  active: number | null;
  activeAsOf: string | null;
  campaigns: CampaignTotals;
};

/** Rolls the covered days of one period up. A period with no covered day has `days: 0` and every figure reads as "no data". */
export function aggregateColumn(period: { start: string; end: string }, days: Map<string, DayFigures>, campaigns: CampaignTotals): ColumnAgg {
  const agg: ColumnAgg = {
    days: 0,
    exactDays: 0,
    estimateDays: 0,
    gainedRecapture: 0,
    gainedSoftPrompt: 0,
    gainedRotation: 0,
    gainedOther: 0,
    lost: 0,
    unsubscribed: 0,
    active: null,
    activeAsOf: null,
    campaigns,
  };
  for (const day of dayRange(period.start, period.end)) {
    const d = days.get(day);
    if (!d) continue;
    agg.days += 1;
    if (d.estimate) agg.estimateDays += 1;
    else agg.exactDays += 1;
    agg.gainedRecapture += d.gainedRecapture;
    agg.gainedSoftPrompt += d.gainedSoftPrompt;
    agg.gainedRotation += d.gainedRotation;
    agg.gainedOther += d.gainedOther;
    agg.lost += d.lost;
    agg.unsubscribed += d.unsubscribed;
    // dayRange runs oldest to newest, so the last non-null figure wins: "the period's last day with a figure".
    if (d.active !== null) {
      agg.active = d.active;
      agg.activeAsOf = d.day;
    }
  }
  return agg;
}

const gainedOf = (a: ColumnAgg) => a.gainedRecapture + a.gainedSoftPrompt + a.gainedRotation + a.gainedOther;

/** The table, one row per measure. `null` = no data; never 0 for a period that has no covered day. */
export function buildRows(aggs: ColumnAgg[]): AudienceRow[] {
  const col = (f: (a: ColumnAgg) => number | null): (number | null)[] => aggs.map((a) => (a.days === 0 ? null : f(a)));
  const campaignRatio = (num: (c: CampaignTotals) => number, den: (c: CampaignTotals) => number) =>
    aggs.map((a) => (a.days === 0 || den(a.campaigns) <= 0 ? null : num(a.campaigns) / den(a.campaigns)));
  return [
    { key: 'active', label: 'Active subscribers', kind: 'count', cells: aggs.map((a) => a.active), asOf: aggs.map((a) => a.activeAsOf) },
    { key: 'gained', label: 'Gained', kind: 'count', cells: col(gainedOf) },
    { key: 'gainedSoftPrompt', label: 'New people (prompt)', kind: 'count', parent: 'gained', cells: col((a) => a.gainedSoftPrompt) },
    { key: 'gainedRecapture', label: 'Returning browsers', kind: 'count', parent: 'gained', cells: col((a) => a.gainedRecapture) },
    { key: 'gainedRotation', label: 'Address renewed', kind: 'count', parent: 'gained', cells: col((a) => a.gainedRotation) },
    { key: 'gainedOther', label: 'Other', kind: 'count', parent: 'gained', cells: col((a) => a.gainedOther) },
    { key: 'lost', label: 'Lost', kind: 'count', cells: col((a) => a.lost) },
    // Unsubscribed is a SUBSET of lost (/api/unsubscribe also expires the row), so losses are tabled as unsubscribed + dropped.
    { key: 'lostUnsubscribed', label: 'Unsubscribed', kind: 'count', parent: 'lost', cells: col((a) => Math.min(a.unsubscribed, a.lost)) },
    { key: 'lostDropped', label: 'Dropped by the browser', kind: 'count', parent: 'lost', cells: col((a) => Math.max(0, a.lost - a.unsubscribed)) },
    { key: 'net', label: 'Net change', kind: 'count', cells: col((a) => gainedOf(a) - a.lost) },
    { key: 'pushes', label: 'Notifications sent', kind: 'count', cells: col((a) => a.campaigns.pushes) },
    { key: 'clickRate', label: 'Click rate', kind: 'percent', cells: campaignRatio((c) => c.clicked, (c) => c.sent) },
    { key: 'delivery', label: 'Delivery', kind: 'percent', cells: campaignRatio((c) => c.sent, (c) => c.sent + c.failed) },
  ];
}

const rowOf = (rows: AudienceRow[], key: AudienceRowKey): AudienceRow => rows.find((r) => r.key === key) as AudienceRow;

/**
 * The headline: active at the end of the `compare.current` period, the change against `compare.base`, and the period's gained / lost.
 * `activeBefore` is the figure the day before the first column began (null when there is none), for the "since" line.
 */
export function buildHeadline(
  mode: AudienceMode,
  columns: AudienceColumn[],
  compare: { current: number; base: number },
  rows: AudienceRow[],
  activeBefore: number | null,
): AudienceHeadline | null {
  if (compare.current < 0) return null;
  const i = compare.current;
  const active = rowOf(rows, 'active');
  const cur = active.cells[i];
  const prev = compare.base >= 0 ? active.cells[compare.base] : null;
  const at = (key: AudienceRowKey) => rowOf(rows, key).cells[i];
  return {
    active: cur,
    asOf: active.asOf?.[i] ?? null,
    previous: prev,
    change: cur !== null && prev !== null ? cur - prev : null,
    since:
      mode === 'range' || columns.length === 0
        ? null
        : { change: cur !== null && activeBefore !== null ? cur - activeBefore : null, from: columns[0].start },
    gained: at('gained'),
    lost: at('lost'),
    unsubscribed: at('lostUnsubscribed'),
    net: at('net'),
    estimate: columns[i].estimate,
  };
}

/**
 * Prompt versions with their mean grants per complete measured day. A day belongs to the newest version whose `fromDay` is on or before
 * it, so the day a version switched on counts to it. `secondChanceFromDay` is null unless that card has actually been shown.
 */
export function buildPromptVersions(
  grants: { day: string; grants: number | null }[],
  secondChanceFrom: string | null,
): PromptVersion[] {
  const istDay = (iso: string) => istDateKey(new Date(iso));
  const defs: { key: PromptVersion['key']; label: string; from: string }[] = [
    { key: 'v1', label: 'v1', from: istDayBounds(PROMPT_FUNNEL_FROM_DAY).start.toISOString() },
    { key: 'v2', label: 'v2', from: PROMPT_V2_FROM },
    { key: 'real-scroll', label: 'Real scroll', from: PROMPT_REAL_SCROLL_FROM },
  ];
  if (secondChanceFrom) defs.push({ key: 'second-chance', label: 'Second chance', from: secondChanceFrom });
  const withDay = defs.map((d) => ({ ...d, fromDay: istDay(d.from) }));
  return withDay.map((v, i) => {
    const next = withDay[i + 1]?.fromDay ?? null;
    const mine = grants.filter((g) => g.grants !== null && g.day >= v.fromDay && (next === null || g.day < next));
    const total = mine.reduce((s, g) => s + (g.grants ?? 0), 0);
    return {
      key: v.key,
      label: v.label,
      from: v.from,
      fromDay: v.fromDay,
      avgPerDay: mine.length > 0 ? Math.round((total / mine.length) * 100) / 100 : null,
      days: mine.length,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------------
// Database reads: counts and groupBy only
// ---------------------------------------------------------------------------------------------------------------------------

/** `2026-11-30` → the UTC instant of 00:00 IST that day, as an ISO string for `::timestamp` (Event/Subscriber times are UTC, no zone). */
const istStartIso = (day: string) => istDayBounds(day).start.toISOString();

async function readReconstructionInputs(portal: string, firstDay: string, lastDay: string): Promise<Omit<ReconstructionInput, 'days'>> {
  const fromIso = istStartIso(firstDay);
  const toIso = istStartIso(addDays(lastDay, 1));
  const dayOf = (col: string) => Prisma.raw(`to_char(${col} + interval '5 hours 30 minutes', 'YYYY-MM-DD')`);
  const [gains, unsubscribed, expired, created, createdBefore, expiredBefore] = await Promise.all([
    prisma.$queryRaw<{ day: string; source: string | null; n: number }[]>`
      SELECT ${dayOf('e."createdAt"')} AS day, e.meta->>'source' AS source, COUNT(*)::int AS n
      FROM "Event" e JOIN "Subscriber" s ON s.id = e."subscriberId"
      WHERE e.type = 'SUBSCRIBED' AND s.portal = ${portal}
        AND e."createdAt" >= ${fromIso}::timestamp AND e."createdAt" < ${toIso}::timestamp
      GROUP BY 1, 2`,
    prisma.$queryRaw<{ day: string; n: number }[]>`
      SELECT ${dayOf('e."createdAt"')} AS day, COUNT(*)::int AS n
      FROM "Event" e JOIN "Subscriber" s ON s.id = e."subscriberId"
      WHERE e.type = 'UNSUBSCRIBED' AND s.portal = ${portal}
        AND e."createdAt" >= ${fromIso}::timestamp AND e."createdAt" < ${toIso}::timestamp
      GROUP BY 1`,
    prisma.$queryRaw<{ day: string; n: number }[]>`
      SELECT ${dayOf('"updatedAt"')} AS day, COUNT(*)::int AS n
      FROM "Subscriber"
      WHERE portal = ${portal} AND status = 'EXPIRED'
        AND "updatedAt" >= ${fromIso}::timestamp AND "updatedAt" < ${toIso}::timestamp
      GROUP BY 1`,
    prisma.$queryRaw<{ day: string; n: number }[]>`
      SELECT ${dayOf('"createdAt"')} AS day, COUNT(*)::int AS n
      FROM "Subscriber"
      WHERE portal = ${portal}
        AND "createdAt" >= ${fromIso}::timestamp AND "createdAt" < ${toIso}::timestamp
      GROUP BY 1`,
    prisma.subscriber.count({ where: { portal, createdAt: { lt: istDayBounds(firstDay).start } } }),
    prisma.subscriber.count({ where: { portal, status: 'EXPIRED', updatedAt: { lt: istDayBounds(firstDay).start } } }),
  ]);
  return { gains, unsubscribed, expired, created, createdBefore, expiredBefore };
}

async function readGrants(firstDay: string, lastDay: string): Promise<{ day: string; n: number }[]> {
  const fromIso = istStartIso(firstDay);
  const toIso = istStartIso(addDays(lastDay, 1));
  return prisma.$queryRaw<{ day: string; n: number }[]>`
    SELECT to_char("createdAt" + interval '5 hours 30 minutes', 'YYYY-MM-DD') AS day, COUNT(*)::int AS n
    FROM "Event"
    WHERE type = 'PROMPT_ACCEPTED'
      AND "createdAt" >= ${fromIso}::timestamp AND "createdAt" < ${toIso}::timestamp
    GROUP BY 1`;
}

/**
 * When the second-chance card was first actually SHOWN (only asked when `env.softPrompt.secondChance` is on). No switch-on time is stored
 * anywhere, and a flag without a reader who has seen the card changes nothing yet, so the first `chance:'second'` card is the marker.
 * Bounded to events since the SDK shipped. Null when the flag is off or no such card has been shown.
 */
async function readSecondChanceFrom(): Promise<string | null> {
  if (!env.softPrompt.secondChance) return null;
  const since = istStartIso(SECOND_CHANCE_SDK_SHIPPED_DAY);
  const rows = await prisma.$queryRaw<{ first: Date | null }[]>`
    SELECT MIN("createdAt") AS first
    FROM "Event"
    WHERE type = 'PROMPT_SHOWN' AND "createdAt" >= ${since}::timestamp AND meta->>'chance' = 'second'`;
  const first = rows[0]?.first;
  // The column is UTC without a zone; Prisma hands it back as a UTC instant.
  return first ? new Date(first).toISOString() : null;
}

/** Campaigns pushed in [firstDay, lastDay] with their rolled + live counts, bucketed to the column that holds their IST day. */
async function readCampaignTotals(portal: string, periods: PeriodSpec[], lastDay: string): Promise<CampaignTotals[]> {
  const totals: CampaignTotals[] = periods.map(() => ({ pushes: 0, sent: 0, clicked: 0, failed: 0 }));
  const firstDay = periods.reduce((m, p) => (p.start < m ? p.start : m), periods[0]?.start ?? lastDay);
  if (periods.length === 0 || lastDay < firstDay) return totals;
  const rows = await prisma.campaign.findMany({
    where: { portal, lastSentAt: { gte: istDayBounds(firstDay).start, lt: istDayBounds(addDays(lastDay, 1)).start } },
    select: { id: true, lastSentAt: true },
  });
  if (rows.length === 0) return totals;
  const stats = await campaignStats(rows.map((r) => r.id));
  for (const r of rows) {
    const day = istDateKey(r.lastSentAt as Date);
    const i = periods.findIndex((p) => day >= p.start && day <= p.end);
    if (i < 0) continue;
    const s = stats.get(r.id) ?? { sent: 0, clicked: 0, failed: 0 };
    totals[i].pushes += 1;
    totals[i].sent += s.sent;
    totals[i].clicked += s.clicked;
    totals[i].failed += s.failed;
  }
  return totals;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------------------------------------

/** Nothing to report yet (no subscriber at all, or no period to show): every list empty, no headline. */
function emptyPayload(mode: AudienceMode, now: Date, extra: Partial<AudiencePayload> = {}): AudiencePayload {
  return {
    mode,
    columns: [],
    compare: { current: -1, base: -1 },
    headline: null,
    rows: [],
    grantsDaily: [],
    promptVersions: [],
    snapshotFrom: null,
    dataFrom: null,
    dataThrough: null,
    generatedAt: now.toISOString(),
    ...extra,
  };
}

export type AudienceRequest = { mode: 'weeks' | 'months' } | { range: { from: string; to: string } };

/** Builds the payload from Postgres. `dataFrom === null` means there is no subscriber at all (the route answers "not ready"). */
export async function buildAudienceReport(opts: { portal: string; now?: Date } & AudienceRequest): Promise<AudiencePayload> {
  const { portal } = opts;
  const now = opts.now ?? new Date();
  const today = istDateKey(now);
  const dataThrough = addDays(today, -1);
  const range = 'range' in opts ? opts.range : null;
  const mode: AudienceMode = range ? 'range' : (opts as { mode: 'weeks' | 'months' }).mode;

  const first = await prisma.subscriber.findFirst({ where: { portal }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } });
  if (!first) return emptyPayload(mode, now);
  const dataFrom = istDateKey(first.createdAt);

  const periods =
    range ? rangePeriods(range.from, range.to, now) : mode === 'months' ? monthPeriods(today, dataFrom) : weekPeriods(today, dataFrom);
  if (periods.length === 0) return emptyPayload(mode, now, { dataFrom, dataThrough });

  // Days we can describe: from the first subscriber to yesterday, plus the day before the earliest period for the "since" figure.
  const spanFrom = periods.reduce((m, p) => (p.start < m ? p.start : m), periods[0].start);
  const spanTo = periods.reduce((m, p) => (p.end > m ? p.end : m), periods[0].end);
  const firstDay = (() => {
    const wanted = addDays(spanFrom, -1);
    return wanted < dataFrom ? dataFrom : wanted;
  })();
  const lastDay = spanTo < dataThrough ? spanTo : dataThrough;
  const days = firstDay <= lastDay ? dayRange(firstDay, lastDay) : [];

  // The chosen span's grants (range mode charts the chosen span only, not the span before it).
  const grantsFrom = range ? periods[0].start : spanFrom;
  const grantsTo = range ? (periods[0].end < dataThrough ? periods[0].end : dataThrough) : lastDay;

  const [inputs, snapshots, grantRows, campaignTotals, secondChanceFrom] = await Promise.all([
    days.length > 0 ? readReconstructionInputs(portal, firstDay, lastDay) : Promise.resolve(null),
    // ALL snapshot rows from the first subscriber on: the earliest one is `snapshotFrom`, and listSnapshots is the only reader.
    listSnapshots(portal, dataFrom, dataThrough),
    // Nothing is measured before the funnel existed, so those days are not even read.
    (grantsFrom > PROMPT_FUNNEL_FROM_DAY ? grantsFrom : PROMPT_FUNNEL_FROM_DAY) <= grantsTo
      ? readGrants(grantsFrom > PROMPT_FUNNEL_FROM_DAY ? grantsFrom : PROMPT_FUNNEL_FROM_DAY, grantsTo)
      : Promise.resolve([] as { day: string; n: number }[]),
    readCampaignTotals(portal, periods, dataThrough),
    readSecondChanceFrom(),
  ]);

  const figures = inputs ? overlaySnapshots(reconstructDays({ days, ...inputs }), snapshots) : [];
  const byDay = new Map(figures.map((d) => [d.day, d]));

  const aggs = periods.map((p, i) => aggregateColumn(p, byDay, campaignTotals[i]));
  const columns: AudienceColumn[] = periods.map((p, i) => ({
    key: p.key,
    label: p.label,
    start: p.start,
    end: p.end,
    days: aggs[i].days,
    partial: p.end > dataThrough,
    estimate: aggs[i].estimateDays > 0,
    partlyEstimate: aggs[i].estimateDays > 0 && aggs[i].exactDays > 0,
  }));

  const rows = buildRows(aggs);
  const compare = comparePair(columns, mode);
  const openingDay = addDays(spanFrom, -1);
  const activeBefore = mode === 'range' ? null : (byDay.get(openingDay)?.active ?? null);
  const headline = buildHeadline(mode, columns, compare, rows, activeBefore);

  const measured = new Map(grantRows.map((g) => [g.day, g.n]));
  const grantsDaily =
    grantsFrom <= grantsTo
      ? dayRange(grantsFrom, grantsTo).map((day) => ({ day, grants: day < PROMPT_FUNNEL_FROM_DAY ? null : (measured.get(day) ?? 0) }))
      : [];

  return {
    mode,
    columns,
    compare,
    headline,
    rows,
    grantsDaily,
    promptVersions: buildPromptVersions(grantsDaily, secondChanceFrom),
    snapshotFrom: snapshots[0]?.day ?? null,
    dataFrom,
    dataThrough,
    generatedAt: now.toISOString(),
  };
}

// The Reports screen re-fetches on open and on every "Refresh" click, and one build runs several grouped queries, so this is cached
// like the coverage and Surfaces reports (60 s; REPORTS_CACHE_TTL_MS overrides, 0 disables, and it is 0 under NODE_ENV=test so suites
// always see fresh data). A local twin of theirs rather than a widening of either: their caches are typed to their own payloads.
let audienceCache: Record<string, { at: number; data: AudiencePayload }> = {};

function defaultAudienceTtlMs(): number {
  const raw = process.env.REPORTS_CACHE_TTL_MS;
  if (raw !== undefined && raw !== '') return Number(raw);
  return process.env.NODE_ENV === 'test' ? 0 : 60_000;
}

/** Test hook — clears the in-process audience cache. */
export function __resetAudienceCache(): void {
  audienceCache = {};
}

/** Cached wrapper. Keyed by portal + mode/range + the IST day, so an entry rolls over at midnight instead of serving yesterday's edge. */
export async function getAudienceReport(
  opts: { portal: string } & AudienceRequest,
  cfg: { ttlMs?: number; now?: Date } = {},
): Promise<AudiencePayload> {
  const now = cfg.now ?? new Date();
  const ttlMs = cfg.ttlMs ?? defaultAudienceTtlMs();
  if (ttlMs <= 0) return buildAudienceReport({ ...opts, now });

  const t = now.getTime();
  const what = 'range' in opts ? `${opts.range.from}..${opts.range.to}` : opts.mode;
  const key = `${opts.portal}:${istDateKey(now)}:${what}`;
  const hit = audienceCache[key];
  if (hit && t - hit.at < ttlMs) return hit.data;

  const data = await buildAudienceReport({ ...opts, now });
  // Custom ranges mint a new key per distinct window — drop dead entries so the cache can't grow without bound.
  for (const k of Object.keys(audienceCache)) {
    if (t - audienceCache[k].at >= ttlMs) delete audienceCache[k];
  }
  audienceCache[key] = { at: t, data };
  return data;
}
