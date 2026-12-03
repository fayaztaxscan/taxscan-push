import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { createApp } from '../app';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { campaignStats } from '../services/metrics';
import { takeSnapshot, type SnapshotRow } from '../services/subscriberSnapshot';
import {
  MAX_PERIODS,
  PROMPT_FUNNEL_FROM_DAY,
  __resetAudienceCache,
  aggregateColumn,
  buildAudienceReport,
  buildHeadline,
  buildPromptVersions,
  buildRows,
  comparePair,
  dayRange,
  daysInclusive,
  getAudienceReport,
  monthPeriods,
  overlaySnapshots,
  rangePeriods,
  reconstructDays,
  sourceBucket,
  weekPeriods,
  type AudienceColumn,
  type AudiencePayload,
  type AudienceRow,
  type DayFigures,
} from '../services/audienceReport';

/**
 * Brief 2026-12-03-reports-audience. Pure rules first (no database), then one fixture in a portal of its own.
 *
 * The fixture's calendar ("now" = Thu 2026-12-03 10:30 IST, so data runs through Wed 12-02):
 *   weeks      9 Nov | 16 Nov | 23 Nov | 30 Nov (partial)     (the first subscriber is on 10 Nov, so nothing earlier is shown)
 *   snapshots  exist for 28 Nov … 2 Dec  → everything before 28 Nov is a reconstruction; the 23 Nov week straddles the switch
 *   1 Dec's neighbour 2 Dec is a LATE row: active null
 */
const RUN = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const P = `test-aud-${RUN}`; // the portal under test
const Q = `test-aud-other-${RUN}`; // another portal, which must never leak into P's figures
const NOW = new Date('2026-12-03T05:00:00.000Z'); // 10:30 IST on 3 Dec
const AUTH = `Bearer ${process.env.ADMIN_TOKEN}`;
const ist = (day: string, hhmm = '12:00') => new Date(Date.parse(`${day}T${hhmm}:00.000Z`) - (5 * 60 + 30) * 60_000);

afterAll(() => prisma.$disconnect());

// ---------------------------------------------------------------------------------------------------------------------------
// Pure: dates and columns
// ---------------------------------------------------------------------------------------------------------------------------

describe('weekPeriods / monthPeriods / rangePeriods', () => {
  it('weeks: the last 12 Mon–Sun weeks, ending with the week that holds today (Thu 3 Dec 2026 → week of Mon 30 Nov)', () => {
    const w = weekPeriods('2026-12-03', '2026-06-10');
    expect(w).toHaveLength(12);
    expect(w[0]).toMatchObject({ key: '2026-09-14', label: '14 Sep', start: '2026-09-14', end: '2026-09-20' });
    expect(w[11]).toMatchObject({ key: '2026-11-30', label: '30 Nov', start: '2026-11-30', end: '2026-12-06' });
    for (let i = 1; i < w.length; i++) expect(daysInclusive(w[i - 1].start, w[i].start)).toBe(8); // seven days apart, oldest first
    for (const p of w) expect(daysInclusive(p.start, p.end)).toBe(7);
  });

  it('weeks: Monday and Sunday both belong to the week that starts on that Monday', () => {
    expect(weekPeriods('2026-11-30', null).at(-1)?.start).toBe('2026-11-30'); // a Monday
    expect(weekPeriods('2026-12-06', null).at(-1)?.start).toBe('2026-11-30'); // the Sunday of that week
    expect(weekPeriods('2026-12-07', null).at(-1)?.start).toBe('2026-12-07'); // the next Monday starts a new one
  });

  it('weeks: never before the week of the first subscriber, and never more than MAX_PERIODS', () => {
    expect(weekPeriods('2026-12-03', '2026-11-18').map((p) => p.start)).toEqual(['2026-11-16', '2026-11-23', '2026-11-30']);
    expect(weekPeriods('2026-12-03', null, 99)).toHaveLength(MAX_PERIODS);
    expect(MAX_PERIODS).toBe(18);
  });

  it('weeks: a label carries the year only when it differs from the current year', () => {
    const w = weekPeriods('2027-01-14', null, 4);
    expect(w.map((p) => p.label)).toEqual(['21 Dec 2026', '28 Dec 2026', '4 Jan', '11 Jan']);
  });

  it('months: calendar months, the last 12 at most, none before the first subscriber (Jun–Dec = 7)', () => {
    const m = monthPeriods('2026-12-03', '2026-06-09');
    expect(m.map((p) => p.key)).toEqual(['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    expect(m[0]).toMatchObject({ label: 'Jun 2026', start: '2026-06-01', end: '2026-06-30' });
    expect(m[6]).toMatchObject({ label: 'Dec 2026', start: '2026-12-01', end: '2026-12-31' });
    expect(monthPeriods('2026-12-03', null)).toHaveLength(12);
    expect(monthPeriods('2026-12-03', null)[0].key).toBe('2026-01');
  });

  it('months: February in a leap year ends on the 29th', () => {
    const m = monthPeriods('2028-03-10', null, 3);
    expect(m.map((p) => [p.key, p.end])).toEqual([['2028-01', '2028-01-31'], ['2028-02', '2028-02-29'], ['2028-03', '2028-03-31']]);
  });

  it('range: the chosen span FIRST and the equally long span before it SECOND (the order Surfaces uses)', () => {
    const r = rangePeriods('2026-11-23', '2026-11-29', NOW);
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ key: 'current', start: '2026-11-23', end: '2026-11-29' });
    expect(r[1]).toMatchObject({ key: 'previous', start: '2026-11-16', end: '2026-11-22' });
  });

  it('range: refused like the Surfaces tab — reversed, too long (>400 days), in the future, not a date', () => {
    expect(() => rangePeriods('2026-11-29', '2026-11-23', NOW)).toThrow(/on or before/);
    expect(() => rangePeriods('2025-01-01', '2026-06-01', NOW)).toThrow(/limited to 400 days/);
    expect(() => rangePeriods('2027-01-01', '2027-01-05', NOW)).toThrow(/future/);
    expect(() => rangePeriods('2026-02-31', '2026-03-05', NOW)).toThrow(/does not exist/);
    expect(() => rangePeriods('nope', '2026-03-05', NOW)).toThrow(/YYYY-MM-DD/);
    expect(rangePeriods('2025-10-30', '2026-12-03', NOW)).toHaveLength(2); // 400 days exactly is fine
  });
});

describe('comparePair — current vs base is never inverted', () => {
  const col = (partial: boolean) => ({ partial });
  it('weeks / months: the last COMPLETE column against the one before it', () => {
    expect(comparePair([col(false), col(false), col(true)], 'weeks')).toEqual({ current: 1, base: 0 });
    expect(comparePair([col(false), col(false), col(false)], 'months')).toEqual({ current: 2, base: 1 });
  });
  it('a single column, even a partial one, has nothing to compare against', () => {
    expect(comparePair([col(true)], 'weeks')).toEqual({ current: 0, base: -1 });
    expect(comparePair([col(false), col(true)], 'weeks')).toEqual({ current: 0, base: -1 });
  });
  it('range: the chosen span is index 0 and the earlier span index 1 (the reverse of weeks / months order)', () => {
    expect(comparePair([col(false), col(false)], 'range')).toEqual({ current: 0, base: 1 });
    expect(comparePair([col(true), col(false)], 'range')).toEqual({ current: 0, base: 1 }); // partial chosen span still counts
  });
  it('no columns, nothing to compare', () => {
    expect(comparePair([], 'weeks')).toEqual({ current: -1, base: -1 });
    expect(comparePair([], 'range')).toEqual({ current: -1, base: -1 });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// Pure: day figures, roll-up, headline, prompt versions
// ---------------------------------------------------------------------------------------------------------------------------

const snap = (day: string, o: Partial<SnapshotRow> = {}): SnapshotRow => ({
  portal: 'x', day, active: 100, gainedRecapture: 0, gainedSoftPrompt: 0, gainedRotation: 0, gainedOther: 0, lost: 0, unsubscribed: 0, takenAt: new Date(), ...o,
});
const fig = (day: string, o: Partial<DayFigures> = {}): DayFigures => ({
  day, estimate: false, active: 50, gainedRecapture: 0, gainedSoftPrompt: 0, gainedRotation: 0, gainedOther: 0, lost: 0, unsubscribed: 0, ...o,
});

describe('source buckets (the snapshot job\'s four buckets)', () => {
  it('maps recapture / soft-prompt / pushsubscriptionchange, everything else and no source = other', () => {
    expect(sourceBucket('recapture')).toBe('recapture');
    expect(sourceBucket('soft-prompt')).toBe('softPrompt');
    expect(sourceBucket('pushsubscriptionchange')).toBe('rotation');
    expect(sourceBucket('import')).toBe('other');
    expect(sourceBucket('something-new')).toBe('other');
    expect(sourceBucket(null)).toBe('other');
    expect(sourceBucket(undefined)).toBe('other');
    expect(sourceBucket('')).toBe('other');
  });
});

describe('reconstructDays and overlaySnapshots', () => {
  it('rebuilds each day from events and rows; active = created so far − expired so far; every day is an estimate', () => {
    const days = dayRange('2026-11-01', '2026-11-04');
    const out = reconstructDays({
      days,
      createdBefore: 10,
      expiredBefore: 2,
      created: [{ day: '2026-11-02', n: 3 }],
      expired: [{ day: '2026-11-03', n: 4 }],
      gains: [
        { day: '2026-11-02', source: 'recapture', n: 2 },
        { day: '2026-11-02', source: null, n: 1 },
        { day: '2026-11-02', source: 'soft-prompt', n: 1 },
      ],
      unsubscribed: [{ day: '2026-11-03', n: 1 }],
    });
    expect(out.map((d) => d.active)).toEqual([8, 11, 7, 7]);
    expect(out.every((d) => d.estimate)).toBe(true);
    expect(out[1]).toMatchObject({ gainedRecapture: 2, gainedOther: 1, gainedSoftPrompt: 1, gainedRotation: 0, lost: 0 });
    expect(out[2]).toMatchObject({ lost: 4, unsubscribed: 1, gainedRecapture: 0 });
  });

  it('a snapshot day uses the STORED values and is exact; a day without a row stays an estimate', () => {
    const est = reconstructDays({ days: dayRange('2026-11-27', '2026-11-29'), createdBefore: 5, expiredBefore: 0, created: [], expired: [], gains: [{ day: '2026-11-28', source: 'recapture', n: 1 }], unsubscribed: [] });
    const out = overlaySnapshots(est, [snap('2026-11-28', { active: 9, gainedRecapture: 7, lost: 2, unsubscribed: 1 })]);
    expect(out[0]).toMatchObject({ day: '2026-11-27', estimate: true, active: 5 });
    expect(out[1]).toMatchObject({ day: '2026-11-28', estimate: false, active: 9, gainedRecapture: 7, lost: 2, unsubscribed: 1 }); // 7, not the event's 1
    expect(out[2]).toMatchObject({ day: '2026-11-29', estimate: true, active: 5 });
  });

  it('a LATE snapshot row (active null) has no active figure: null, not 0 and not the reconstruction\'s guess', () => {
    const est = reconstructDays({ days: ['2026-12-02'], createdBefore: 40, expiredBefore: 0, created: [], expired: [], gains: [], unsubscribed: [] });
    const out = overlaySnapshots(est, [snap('2026-12-02', { active: null, gainedSoftPrompt: 3 })]);
    expect(out[0].active).toBeNull();
    expect(out[0].estimate).toBe(false);
    expect(out[0].gainedSoftPrompt).toBe(3); // the flows of a late row are still exact
  });
});

describe('aggregateColumn and buildRows', () => {
  const none = { pushes: 0, sent: 0, clicked: 0, failed: 0 };
  const days = (figs: DayFigures[]) => new Map(figs.map((d) => [d.day, d]));

  it('sums the covered days, takes the last non-null active (and its day), and counts exact vs estimated days', () => {
    const a = aggregateColumn(
      { start: '2026-11-23', end: '2026-11-29' },
      days([
        fig('2026-11-23', { estimate: true, active: 10, gainedRecapture: 3, lost: 1 }),
        fig('2026-11-24', { estimate: true, active: 11, gainedSoftPrompt: 2, lost: 2, unsubscribed: 1 }),
        fig('2026-11-25', { estimate: false, active: null, gainedRotation: 4 }),
      ]),
      none,
    );
    expect(a).toMatchObject({ days: 3, estimateDays: 2, exactDays: 1, gainedRecapture: 3, gainedSoftPrompt: 2, gainedRotation: 4, lost: 3, unsubscribed: 1, active: 11, activeAsOf: '2026-11-24' });
  });

  it('a period with no covered day is "no data": every cell null, never 0', () => {
    const rows = buildRows([aggregateColumn({ start: '2026-12-07', end: '2026-12-13' }, days([]), none)]);
    for (const r of rows) expect(r.cells).toEqual([null]);
  });

  it('an active figure that is null on every day stays null (no data), not 0', () => {
    const a = aggregateColumn({ start: '2026-12-01', end: '2026-12-02' }, days([fig('2026-12-01', { active: null }), fig('2026-12-02', { active: null })]), none);
    expect(buildRows([a]).find((r) => r.key === 'active')?.cells).toEqual([null]);
  });

  it('losses are tabled as Unsubscribed + Dropped by the browser: lost 5 with 2 unsubscribed = 2 + 3, and the total stays 5', () => {
    const a = aggregateColumn({ start: '2026-11-29', end: '2026-11-29' }, days([fig('2026-11-29', { lost: 5, unsubscribed: 2 })]), none);
    const rows = buildRows([a]);
    const get = (k: string) => rows.find((r) => r.key === k)?.cells[0];
    expect(get('lost')).toBe(5);
    expect(get('lostUnsubscribed')).toBe(2);
    expect(get('lostDropped')).toBe(3);
    expect(rows.find((r) => r.key === 'lostUnsubscribed')?.parent).toBe('lost');
    expect(rows.find((r) => r.key === 'lostDropped')?.parent).toBe('lost');
  });

  it('the split never exceeds lost and never goes negative, even when a day\'s unsubscribe events outnumber its expired rows', () => {
    const a = aggregateColumn({ start: '2026-11-29', end: '2026-11-29' }, days([fig('2026-11-29', { lost: 1, unsubscribed: 4 })]), none);
    const rows = buildRows([a]);
    const get = (k: string) => rows.find((r) => r.key === k)?.cells[0] as number;
    expect(get('lostUnsubscribed') + get('lostDropped')).toBe(get('lost'));
    expect(get('lostDropped')).toBe(0);
  });

  it('gained is the sum of its four sources and net = gained − lost; each source row is its own bucket', () => {
    const a = aggregateColumn({ start: '2026-11-29', end: '2026-11-29' }, days([fig('2026-11-29', { gainedRecapture: 4, gainedSoftPrompt: 2, gainedRotation: 1, gainedOther: 3, lost: 6 })]), none);
    const get = (k: string) => buildRows([a]).find((r) => r.key === k)?.cells[0];
    expect([get('gained'), get('gainedSoftPrompt'), get('gainedRecapture'), get('gainedRotation'), get('gainedOther'), get('lost'), get('net')]).toEqual([10, 2, 4, 1, 3, 6, 4]);
  });

  it('click rate = clicked ÷ sent and delivery = sent ÷ (sent + failed); no sends = no data, not 0%', () => {
    const d = days([fig('2026-11-29')]);
    const withSends = aggregateColumn({ start: '2026-11-29', end: '2026-11-29' }, d, { pushes: 2, sent: 20, clicked: 3, failed: 1 });
    const noSends = aggregateColumn({ start: '2026-11-29', end: '2026-11-29' }, d, none);
    const rows = buildRows([withSends, noSends]);
    expect(rows.find((r) => r.key === 'clickRate')?.cells).toEqual([0.15, null]);
    expect(rows.find((r) => r.key === 'delivery')?.cells).toEqual([20 / 21, null]);
    expect(rows.find((r) => r.key === 'pushes')?.cells).toEqual([2, 0]); // a covered week with no pushes really is 0
  });
});

describe('buildHeadline', () => {
  const column = (start: string, o: Partial<AudienceColumn> = {}): AudienceColumn => ({
    key: start, label: start, start, end: start, days: 7, partial: false, estimate: false, partlyEstimate: false, ...o,
  });
  const activeRow = (cells: (number | null)[], asOf: (string | null)[]): AudienceRow => ({ key: 'active', label: 'Active subscribers', kind: 'count', cells, asOf });
  const flows = (n: number): AudienceRow[] =>
    (['gained', 'lost', 'lostUnsubscribed', 'net'] as const).map((key) => ({ key, label: key, kind: 'count' as const, cells: [n, n, n] }));

  it('weeks: active at the end of the compare.current column, the change against compare.base, and the since-start change', () => {
    const cols = [column('2026-11-09'), column('2026-11-16'), column('2026-11-23', { estimate: true }), column('2026-11-30', { partial: true })];
    const rows = [activeRow([20, 20, 24, 26], ['2026-11-15', '2026-11-22', '2026-11-29', '2026-12-01']), ...flows(5)];
    const h = buildHeadline('weeks', cols, { current: 2, base: 1 }, rows, 18);
    expect(h).toMatchObject({ active: 24, asOf: '2026-11-29', previous: 20, change: 4, gained: 5, lost: 5, unsubscribed: 5, net: 5, estimate: true });
    expect(h?.since).toEqual({ change: 6, from: '2026-11-09' }); // 24 now vs 18 the day before the first column began
  });

  it('range: the chosen span is index 0; the change is chosen − previous (not the reverse); there is no since line', () => {
    const cols = [column('2026-11-23'), column('2026-11-16')];
    const rows = [activeRow([24, 20], ['2026-11-29', '2026-11-22']), ...flows(0).map((r) => ({ ...r, cells: [0, 0] }))];
    const h = buildHeadline('range', cols, { current: 0, base: 1 }, rows, null);
    expect(h).toMatchObject({ active: 24, previous: 20, change: 4 });
    expect(h?.since).toBeNull();
  });

  it('a null active is no data: the headline shows null, never 0, and there is no change to report', () => {
    const cols = [column('2026-12-01'), column('2026-11-30')];
    const rows = [activeRow([null, 26], [null, '2026-11-30']), ...flows(1).map((r) => ({ ...r, cells: [1, 1] }))];
    const h = buildHeadline('range', cols, { current: 0, base: 1 }, rows, null);
    expect(h).toMatchObject({ active: null, asOf: null, previous: 26, change: null });
  });

  it('nothing to compare against: no previous, no change', () => {
    const rows = [activeRow([20], ['2026-11-15']), ...flows(1).map((r) => ({ ...r, cells: [1] }))];
    const h = buildHeadline('months', [column('2026-11-01')], { current: 0, base: -1 }, rows, null);
    expect(h).toMatchObject({ active: 20, previous: null, change: null });
  });

  it('no column to describe: no headline', () => {
    expect(buildHeadline('weeks', [], { current: -1, base: -1 }, [], null)).toBeNull();
  });
});

describe('buildPromptVersions', () => {
  const g = (day: string, grants: number | null) => ({ day, grants });

  it('names v1 from 15 Oct, v2 from 22 Oct, real scroll from 3 Nov (IST days), in that order', () => {
    const v = buildPromptVersions([], null);
    expect(v.map((x) => [x.key, x.fromDay])).toEqual([['v1', '2026-10-15'], ['v2', '2026-10-22'], ['real-scroll', '2026-11-03']]);
    expect(v.every((x) => x.avgPerDay === null && x.days === 0)).toBe(true);
    expect(PROMPT_FUNNEL_FROM_DAY).toBe('2026-10-15');
  });

  it('each day counts to the newest version whose day is on or before it (the switch-on day counts to the new version)', () => {
    const v = buildPromptVersions(
      [g('2026-10-20', 1), g('2026-10-21', 3), g('2026-10-22', 10), g('2026-11-02', 6), g('2026-11-03', 2), g('2026-11-04', 4)],
      null,
    );
    const by = Object.fromEntries(v.map((x) => [x.key, x]));
    expect(by.v1).toMatchObject({ avgPerDay: 2, days: 2 }); // 20 and 21 Oct
    expect(by.v2).toMatchObject({ avgPerDay: 8, days: 2 }); // 22 Oct and 2 Nov
    expect(by['real-scroll']).toMatchObject({ avgPerDay: 3, days: 2 }); // 3 and 4 Nov
  });

  it('days that were not measured (null) are left out of every average', () => {
    const v = buildPromptVersions([g('2026-10-10', null), g('2026-10-16', 4), g('2026-10-17', null)], null);
    expect(v[0]).toMatchObject({ key: 'v1', avgPerDay: 4, days: 1 });
  });

  it('second chance appears only when it has been shown, and takes its days from that IST day on', () => {
    const v = buildPromptVersions([g('2026-12-03', 5), g('2026-12-04', 7), g('2026-12-02', 1)], '2026-12-03T10:00:00.000Z');
    expect(v.map((x) => x.key)).toEqual(['v1', 'v2', 'real-scroll', 'second-chance']);
    expect(v[3]).toMatchObject({ fromDay: '2026-12-03', avgPerDay: 6, days: 2 });
    expect(v[2]).toMatchObject({ avgPerDay: 1, days: 1 }); // the 2 Dec day stays with real scroll
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// Database: one fixture in its own portal
// ---------------------------------------------------------------------------------------------------------------------------

const eventIds: string[] = [];
let seq = 0;
let firstSubscriber = '';

async function subscriber(portal: string, status: 'ACTIVE' | 'EXPIRED', createdAt: Date, updatedAt: Date): Promise<string> {
  seq += 1;
  const s = await prisma.subscriber.create({
    data: { portal, endpoint: `https://push.example/${RUN}/${seq}`, p256dh: 'p', auth: 'a', topics: ['all'], status, createdAt, updatedAt },
  });
  return s.id;
}
async function events(subscriberId: string | null, type: 'SUBSCRIBED' | 'UNSUBSCRIBED', day: string, source: string | null, count: number, at?: string): Promise<void> {
  for (let i = 0; i < count; i++) {
    const e = await prisma.event.create({
      data: { type, subscriberId, createdAt: ist(day, at ?? `12:${String(i).padStart(2, '0')}`), ...(source ? { meta: { source } } : {}) },
    });
    eventIds.push(e.id);
  }
}
async function grants(day: string, count: number, at?: string): Promise<void> {
  for (let i = 0; i < count; i++) {
    const e = await prisma.event.create({ data: { type: 'PROMPT_ACCEPTED', createdAt: ist(day, at ?? `13:${String(i).padStart(2, '0')}`), meta: { variant: 'v2' } } });
    eventIds.push(e.id);
  }
}
async function campaign(portal: string, day: string, counts: { sent?: number; clicked?: number; failed?: number }, rolled?: { sent: number; clicked: number }): Promise<string> {
  const c = await prisma.campaign.create({
    data: {
      portal, title: 't', body: 'b', url: 'https://www.taxscan.in/x', target: { type: 'all' }, status: 'SENT', lastSentAt: ist(day),
      ...(rolled ? { rolledSent: rolled.sent, rolledClicked: rolled.clicked } : {}),
    },
  });
  const rows = (type: 'SENT' | 'CLICKED' | 'FAILED', n = 0) => Array.from({ length: n }, () => ({ type, campaignId: c.id, createdAt: ist(day) }));
  await prisma.event.createMany({ data: [...rows('SENT', counts.sent), ...rows('CLICKED', counts.clicked), ...rows('FAILED', counts.failed)] });
  return c.id;
}
async function snapshotRow(day: string, o: Partial<SnapshotRow>): Promise<void> {
  const v = { active: 0, gainedRecapture: 0, gainedSoftPrompt: 0, gainedRotation: 0, gainedOther: 0, lost: 0, unsubscribed: 0, takenAt: ist(day, '00:00'), ...o };
  await prisma.subscriberDailySnapshot.create({ data: { portal: P, day: new Date(`${day}T00:00:00.000Z`), ...v } });
}

async function seed(): Promise<void> {
  // Base: 20 rows created 10 Nov; 5 of them EXPIRED on 25 Nov (the push service retired them). 6 more created 24 Nov.
  const base: string[] = [];
  for (let i = 0; i < 15; i++) base.push(await subscriber(P, 'ACTIVE', ist('2026-11-10', '10:00'), ist('2026-11-10', '10:00')));
  for (let i = 0; i < 5; i++) await subscriber(P, 'EXPIRED', ist('2026-11-10', '10:00'), ist('2026-11-25', '14:00'));
  for (let i = 0; i < 6; i++) await subscriber(P, 'ACTIVE', ist('2026-11-24', '12:00'), ist('2026-11-24', '12:00'));
  firstSubscriber = base[0];

  // Gains on estimated days (events by meta.source). 12 Nov: soft 4. 17 Nov: recapture 2. 24 Nov: recapture 3, soft 1. 25 Nov: rotation 2, other 1.
  // (Two more sit exactly on a week boundary, below.)
  await events(firstSubscriber, 'SUBSCRIBED', '2026-11-12', 'soft-prompt', 4);
  await events(firstSubscriber, 'SUBSCRIBED', '2026-11-17', 'recapture', 2);
  await events(firstSubscriber, 'SUBSCRIBED', '2026-11-24', 'recapture', 3);
  await events(firstSubscriber, 'SUBSCRIBED', '2026-11-24', 'soft-prompt', 1);
  await events(firstSubscriber, 'SUBSCRIBED', '2026-11-25', 'pushsubscriptionchange', 2);
  await events(firstSubscriber, 'SUBSCRIBED', '2026-11-25', null, 1);
  await events(firstSubscriber, 'UNSUBSCRIBED', '2026-11-25', null, 2);
  // 28 Nov has a snapshot row too, and its event (1 recapture) DISAGREES with the stored row (6): the stored row must win.
  await events(firstSubscriber, 'SUBSCRIBED', '2026-11-28', 'recapture', 1);
  // Column BOUNDARIES, to the minute (IST = UTC+5:30): Monday 00:00 belongs to the week that starts on it, Sunday 23:59 to the week that ends.
  await events(firstSubscriber, 'SUBSCRIBED', '2026-11-23', 'soft-prompt', 1, '00:00'); // first minute of the 23 Nov week
  await events(firstSubscriber, 'SUBSCRIBED', '2026-11-22', 'recapture', 1, '23:59'); // last minute of the 16 Nov week
  // A different portal must never leak in.
  const other = await subscriber(Q, 'EXPIRED', ist('2026-11-10', '10:00'), ist('2026-11-25', '14:00'));
  await events(other, 'SUBSCRIBED', '2026-11-24', 'recapture', 7);

  // Exact days: 28 Nov … 2 Dec. 2 Dec is a LATE row (active null).
  await snapshotRow('2026-11-28', { active: 22, gainedRecapture: 6, gainedSoftPrompt: 1, lost: 1 });
  await snapshotRow('2026-11-29', { active: 24, gainedRecapture: 4, gainedSoftPrompt: 2, gainedRotation: 1, lost: 5, unsubscribed: 2 });
  await snapshotRow('2026-11-30', { active: 25, gainedRecapture: 2, gainedSoftPrompt: 1, gainedOther: 1 });
  await snapshotRow('2026-12-01', { active: 26, gainedRecapture: 1, lost: 2, unsubscribed: 1 });
  await snapshotRow('2026-12-02', { active: null, gainedSoftPrompt: 3 });

  // Prompt grants: 10 Nov ×2, 11 Nov ×1, 29 Nov ×1 (23:59), 30 Nov ×4 (one at 00:00), and 3 on 16 Oct (the funnel's first week).
  await grants('2026-11-10', 2);
  await grants('2026-11-11', 1);
  await grants('2026-11-30', 3);
  await grants('2026-11-30', 1, '00:00'); // the first minute of 30 Nov (IST)
  await grants('2026-11-29', 1, '23:59'); // the last minute of 29 Nov (IST)
  await grants('2026-10-16', 3);

  // Campaigns: two live ones on 24 / 25 Nov, one fully rolled-up on 17 Nov, one for another portal, one today (after the data).
  await campaign(P, '2026-11-24', { sent: 10, clicked: 2, failed: 1 });
  await campaign(P, '2026-11-25', { sent: 10, clicked: 1 });
  await campaign(P, '2026-11-17', {}, { sent: 100, clicked: 7 });
  await campaign(Q, '2026-11-24', { sent: 50, clicked: 25 });
  await campaign(P, '2026-12-03', { sent: 9, clicked: 9 });
}

async function cleanup(): Promise<void> {
  await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
  const campaigns = await prisma.campaign.findMany({ where: { portal: { in: [P, Q] } }, select: { id: true } });
  await prisma.event.deleteMany({ where: { campaignId: { in: campaigns.map((c) => c.id) } } });
  await prisma.campaign.deleteMany({ where: { portal: { in: [P, Q] } } });
  await prisma.subscriberDailySnapshot.deleteMany({ where: { portal: { in: [P, Q] } } });
  await prisma.subscriber.deleteMany({ where: { portal: { in: [P, Q] } } });
}

describe('buildAudienceReport (fixture in its own portal)', () => {
  let weeks: AudiencePayload;
  beforeAll(async () => {
    await cleanup();
    await seed();
    weeks = await buildAudienceReport({ portal: P, mode: 'weeks', now: NOW });
  });
  afterAll(async () => {
    await cleanup();
  });

  const cell = (p: AudiencePayload, key: string, i: number) => p.rows.find((r) => r.key === key)?.cells[i];

  it('acceptance 1: columns are oldest first from the first subscriber\'s week; the current week is partial; dates are through yesterday', () => {
    expect(weeks.mode).toBe('weeks');
    expect(weeks.columns.map((c) => [c.start, c.end, c.partial])).toEqual([
      ['2026-11-09', '2026-11-15', false],
      ['2026-11-16', '2026-11-22', false],
      ['2026-11-23', '2026-11-29', false],
      ['2026-11-30', '2026-12-06', true],
    ]);
    expect(weeks).toMatchObject({ dataFrom: '2026-11-10', dataThrough: '2026-12-02', snapshotFrom: '2026-11-28' });
    expect(weeks.columns.map((c) => c.days)).toEqual([6, 7, 7, 3]); // 10 Nov is the first day; 3 Dec is not data yet
  });

  it('acceptance 1: snapshot days use the stored values, earlier days are estimates, and the straddling week is marked partly estimated', () => {
    expect(weeks.columns.map((c) => [c.estimate, c.partlyEstimate])).toEqual([
      [true, false], // 9–15 Nov: all reconstructed
      [true, false],
      [true, true], // 23–29 Nov: 23–27 reconstructed, 28–29 exact
      [false, false], // 30 Nov – 2 Dec: all exact
    ]);
    // 23 Nov week: recapture = 24 Nov event 3 + stored 28 Nov 6 (NOT the event's 1) + stored 29 Nov 4 = 13
    expect(cell(weeks, 'gainedRecapture', 2)).toBe(13);
    // soft prompt = the 00:00 Monday boundary event 1 + 24 Nov event 1 + stored 28 Nov 1 + stored 29 Nov 2
    expect(cell(weeks, 'gainedSoftPrompt', 2)).toBe(1 + 1 + 1 + 2);
    expect(cell(weeks, 'gainedRotation', 2)).toBe(2 + 0 + 1);
    expect(cell(weeks, 'gainedOther', 2)).toBe(1);
    expect(cell(weeks, 'gained', 2)).toBe(22);
    // earlier weeks come from events alone; the 23:59 Sunday event belongs to the week that ends, not the one that starts
    expect(cell(weeks, 'gainedSoftPrompt', 0)).toBe(4);
    expect(cell(weeks, 'gainedRecapture', 1)).toBe(2 + 1);
  });

  it('acceptance 1: the active line — reconstructed before the snapshot, stored after it, the last non-null figure per week', () => {
    const active = weeks.rows.find((r) => r.key === 'active') as AudienceRow;
    // 20 rows by 15 / 22 Nov; the snapshot says 24 at the end of 29 Nov (the 28th: 22); 1 Dec: 26; 2 Dec is a late row (null) so the week shows 1 Dec
    expect(active.cells).toEqual([20, 20, 24, 26]);
    expect(active.asOf).toEqual(['2026-11-15', '2026-11-22', '2026-11-29', '2026-12-01']);
  });

  it('acceptance 2: losses are Unsubscribed + Dropped by the browser, and the total lost is unchanged', () => {
    // 23 Nov week: 5 rows expired on 25 Nov (estimate) + stored 1 (28 Nov) + stored 5 (29 Nov) = 11; unsubscribed 2 (event) + 0 + 2 = 4
    expect(cell(weeks, 'lost', 2)).toBe(11);
    expect(cell(weeks, 'lostUnsubscribed', 2)).toBe(4);
    expect(cell(weeks, 'lostDropped', 2)).toBe(7);
    expect((cell(weeks, 'lostUnsubscribed', 2) as number) + (cell(weeks, 'lostDropped', 2) as number)).toBe(cell(weeks, 'lost', 2));
    expect(cell(weeks, 'net', 2)).toBe(22 - 11);
  });

  it('acceptance 2: one day with lost 5 and unsubscribed 2 reads Dropped 3, Unsubscribed 2, total 5', async () => {
    const day = await buildAudienceReport({ portal: P, range: { from: '2026-11-29', to: '2026-11-29' }, now: NOW });
    expect([cell(day, 'lost', 0), cell(day, 'lostUnsubscribed', 0), cell(day, 'lostDropped', 0)]).toEqual([5, 2, 3]);
  });

  it('acceptance 3: a null active is no data — the late 2 Dec row gives null, and the headline shows null, not 0', async () => {
    const day = await buildAudienceReport({ portal: P, range: { from: '2026-12-02', to: '2026-12-02' }, now: NOW });
    expect(cell(day, 'active', 0)).toBeNull();
    expect(day.rows.find((r) => r.key === 'active')?.asOf?.[0]).toBeNull();
    expect(day.headline?.active).toBeNull();
    expect(day.headline?.change).toBeNull();
    expect(cell(day, 'gainedSoftPrompt', 0)).toBe(3); // the late row's flows are still exact
    expect(cell(day, 'active', 1)).toBe(26); // the day before: 1 Dec
  });

  it('acceptance 3: the headline uses the compare.current column\'s last non-null active, and its previous / change / since', () => {
    expect(weeks.compare).toEqual({ current: 2, base: 1 });
    expect(weeks.headline).toMatchObject({ active: 24, asOf: '2026-11-29', previous: 20, change: 4, gained: 22, lost: 11, unsubscribed: 4, net: 11, estimate: true });
    // the day before the first column (8 Nov) is before the first subscriber: there is nothing to count since
    expect(weeks.headline?.since).toEqual({ change: null, from: '2026-11-09' });
  });

  it('acceptance 4: compare is right in weeks, months and custom mode (current is never the older period)', async () => {
    const months = await buildAudienceReport({ portal: P, mode: 'months', now: NOW });
    expect(months.columns.map((c) => [c.key, c.partial])).toEqual([['2026-11', false], ['2026-12', true]]);
    expect(months.compare).toEqual({ current: 0, base: -1 }); // November is the last complete month; nothing before it
    expect(months.headline).toMatchObject({ previous: null, change: null });

    const range = await buildAudienceReport({ portal: P, range: { from: '2026-11-23', to: '2026-11-29' }, now: NOW });
    expect(range.mode).toBe('range');
    expect(range.columns.map((c) => [c.key, c.start, c.end])).toEqual([
      ['current', '2026-11-23', '2026-11-29'],
      ['previous', '2026-11-16', '2026-11-22'],
    ]);
    expect(range.compare).toEqual({ current: 0, base: 1 });
    expect(range.headline).toMatchObject({ active: 24, previous: 20, change: 4, since: null }); // +4, never −4
    expect(cell(range, 'gained', 0)).toBe(22);
    expect(cell(range, 'gained', 1)).toBe(3);
    // and the weeks answer for the same week agrees with the range answer
    expect(weeks.headline?.change).toBe(range.headline?.change);
  });

  it('a period that ends exactly on the last day with data is complete; one that runs past it is partial', async () => {
    const endsOnYesterday = await buildAudienceReport({ portal: P, range: { from: '2026-11-26', to: '2026-12-02' }, now: NOW });
    expect(endsOnYesterday.dataThrough).toBe('2026-12-02');
    expect(endsOnYesterday.columns[0]).toMatchObject({ end: '2026-12-02', partial: false, days: 7 });
    const runsToToday = await buildAudienceReport({ portal: P, range: { from: '2026-11-27', to: '2026-12-03' }, now: NOW });
    expect(runsToToday.columns[0]).toMatchObject({ end: '2026-12-03', partial: true, days: 6 }); // 3 Dec is not data yet
  });

  it('on a Monday the week that just ended is the complete one and the new week has no data yet (null, not 0)', async () => {
    const monday = new Date('2026-11-30T05:00:00.000Z'); // Mon 30 Nov, 10:30 IST: data runs through Sun 29 Nov
    const r = await buildAudienceReport({ portal: P, mode: 'weeks', now: monday });
    expect(r.dataThrough).toBe('2026-11-29');
    expect(r.columns.map((c) => [c.start, c.partial, c.days])).toEqual([
      ['2026-11-09', false, 6],
      ['2026-11-16', false, 7],
      ['2026-11-23', false, 7], // ends on the last day with data: complete
      ['2026-11-30', true, 0],
    ]);
    expect(r.compare).toEqual({ current: 2, base: 1 });
    for (const row of r.rows) expect(row.cells[3]).toBeNull();
    expect(r.headline).toMatchObject({ active: 24, asOf: '2026-11-29', change: 4 });
    // the snapshot rows dated after "now" (30 Nov – 2 Dec) must not leak into a report made on the 30th
    expect(cell(r, 'gainedSoftPrompt', 3)).toBeNull();
  });

  it('acceptance 4: weeks put the newest column last, a range puts the chosen span first — and `compare` says which is which', () => {
    expect(weeks.columns[weeks.compare.current].start > weeks.columns[weeks.compare.base].start).toBe(true);
  });

  it('a period with no covered day is "no data" (null), not a zero bar; a covered week with nothing in it is a real 0', async () => {
    const early = await buildAudienceReport({ portal: P, range: { from: '2026-10-10', to: '2026-10-20' }, now: NOW }); // before the first subscriber
    for (const r of early.rows) expect(r.cells).toEqual([null, null]);
    expect(early.headline).toMatchObject({ active: null, change: null });
    expect(early.columns.map((c) => c.days)).toEqual([0, 0]);
    expect(cell(weeks, 'pushes', 3)).toBe(0); // 30 Nov – 2 Dec had no pushes, and the 3 Dec campaign is after the data
    expect(cell(weeks, 'clickRate', 3)).toBeNull();
  });

  it('prompt grants per IST day: 0 on a measured quiet day, null before 15 Oct ("not measured"), versions with their averages', async () => {
    const byDay = new Map(weeks.grantsDaily.map((g) => [g.day, g.grants]));
    expect(weeks.grantsDaily[0].day).toBe('2026-11-09');
    expect(weeks.grantsDaily.at(-1)?.day).toBe('2026-12-02'); // yesterday: today is not a complete day
    // the 23:59 grant is on the 29th, the 00:00 grant on the 30th (IST), not the other way round
    expect([byDay.get('2026-11-09'), byDay.get('2026-11-10'), byDay.get('2026-11-11'), byDay.get('2026-11-29'), byDay.get('2026-11-30')]).toEqual([0, 2, 1, 1, 4]);
    const rs = weeks.promptVersions.find((v) => v.key === 'real-scroll');
    expect(rs).toMatchObject({ days: 24, avgPerDay: 0.33 }); // 8 grants over 9 Nov – 2 Dec
    expect(weeks.promptVersions.find((v) => v.key === 'v2')).toMatchObject({ avgPerDay: null, days: 0 });

    const early = await buildAudienceReport({ portal: P, range: { from: '2026-10-10', to: '2026-10-20' }, now: NOW });
    const g = new Map(early.grantsDaily.map((x) => [x.day, x.grants]));
    expect([g.get('2026-10-10'), g.get('2026-10-14')]).toEqual([null, null]);
    expect([g.get('2026-10-15'), g.get('2026-10-16'), g.get('2026-10-17')]).toEqual([0, 3, 0]);
    expect(early.promptVersions.find((v) => v.key === 'v1')).toMatchObject({ days: 6, avgPerDay: 0.5 });
  });

  it('another portal never leaks into this one\'s figures', () => {
    // Q has 7 recapture gains on 24 Nov, an expired row on 25 Nov and a 50-sent campaign on 24 Nov: none of it is P's
    expect(cell(weeks, 'gainedRecapture', 2)).toBe(13);
    expect(cell(weeks, 'lost', 2)).toBe(11);
    expect(cell(weeks, 'pushes', 2)).toBe(2);
  });

  it('acceptance 6: click rate and delivery equal campaignStats() for the same campaigns (rolled + live)', async () => {
    const live = await prisma.campaign.findMany({ where: { portal: P, lastSentAt: { gte: ist('2026-11-23', '00:00'), lt: ist('2026-11-30', '00:00') } }, select: { id: true } });
    const stats = await campaignStats(live.map((c) => c.id));
    const sent = [...stats.values()].reduce((s, c) => s + c.sent, 0);
    const clicked = [...stats.values()].reduce((s, c) => s + c.clicked, 0);
    const failed = [...stats.values()].reduce((s, c) => s + c.failed, 0);
    expect([sent, clicked, failed]).toEqual([20, 3, 1]);
    expect(cell(weeks, 'pushes', 2)).toBe(2);
    expect(cell(weeks, 'clickRate', 2)).toBe(clicked / sent);
    expect(cell(weeks, 'delivery', 2)).toBe(sent / (sent + failed));
    // the week of 16 Nov holds the campaign whose events were all rolled up: it must still count (rolled 100 sent, 7 clicked)
    expect(cell(weeks, 'pushes', 1)).toBe(1);
    expect(cell(weeks, 'clickRate', 1)).toBeCloseTo(0.07, 10);
    expect(cell(weeks, 'delivery', 1)).toBe(1);
  });

  it('the exact-vs-estimate parity: the reconstruction of a finished day matches the snapshot job\'s own numbers for it', async () => {
    // 25 Nov: reconstructed now, then snapshotted by the real job; the two must agree on every flow.
    const before = await buildAudienceReport({ portal: P, range: { from: '2026-11-25', to: '2026-11-25' }, now: NOW });
    expect(before.columns[0].estimate).toBe(true);
    const row = await takeSnapshot(P, '2026-11-25', NOW);
    const after = await buildAudienceReport({ portal: P, range: { from: '2026-11-25', to: '2026-11-25' }, now: NOW });
    try {
      expect(after.columns[0].estimate).toBe(false); // now exact
      const flows = ['gainedRecapture', 'gainedSoftPrompt', 'gainedRotation', 'gainedOther', 'lost'] as const;
      for (const f of flows) expect(cell(before, f, 0)).toBe(row[f]);
      expect(cell(before, 'lostUnsubscribed', 0)).toBe(row.unsubscribed);
      for (const f of flows) expect(cell(after, f, 0)).toBe(row[f]);
    } finally {
      await prisma.subscriberDailySnapshot.deleteMany({ where: { portal: P, day: new Date('2026-11-25T00:00:00.000Z') } });
    }
  });

  it('reads nothing but counts: a portal with no subscriber is "not ready", with empty lists and no headline', async () => {
    const none = await buildAudienceReport({ portal: `test-aud-none-${RUN}`, mode: 'weeks', now: NOW });
    expect(none).toMatchObject({ columns: [], rows: [], grantsDaily: [], headline: null, dataFrom: null, snapshotFrom: null });
    expect(none.compare).toEqual({ current: -1, base: -1 });
  });
});

describe('second chance marker (data-derived)', () => {
  const ids: string[] = [];
  const flagWas = env.softPrompt.secondChance;
  afterEach(async () => {
    env.softPrompt.secondChance = flagWas;
    await prisma.event.deleteMany({ where: { id: { in: ids } } });
    ids.length = 0;
  });
  async function shown(createdAt: Date, meta: object): Promise<void> {
    const e = await prisma.event.create({ data: { type: 'PROMPT_SHOWN', createdAt, meta } });
    ids.push(e.id);
  }
  const RANGE = { from: '2026-12-02', to: '2026-12-02' };

  beforeAll(async () => {
    await cleanup();
    await seed(); // the portal needs a subscriber for a non-empty report
  });
  afterAll(async () => {
    await cleanup();
  });

  it('flag off: never shown, even when such a card exists', async () => {
    env.softPrompt.secondChance = false;
    await shown(new Date('2026-12-03T01:00:00.000Z'), { chance: 'second', asked: '2', variant: 'v2' });
    const r = await buildAudienceReport({ portal: P, range: RANGE, now: NOW });
    expect(r.promptVersions.map((v) => v.key)).toEqual(['v1', 'v2', 'real-scroll']);
  });

  it('flag on but no second-chance card shown yet: not listed', async () => {
    env.softPrompt.secondChance = true;
    await shown(new Date('2026-12-03T01:00:00.000Z'), { asked: '1', variant: 'v2' }); // a card without chance
    const r = await buildAudienceReport({ portal: P, range: RANGE, now: NOW });
    expect(r.promptVersions.map((v) => v.key)).toEqual(['v1', 'v2', 'real-scroll']);
  });

  it('flag on and a second-chance card shown: it starts at the FIRST such card, as an IST day', async () => {
    env.softPrompt.secondChance = true;
    await shown(new Date('2026-12-03T20:00:00.000Z'), { chance: 'second', asked: '2', variant: 'v2' }); // 01:30 IST on the 4th
    await shown(new Date('2026-12-03T05:00:00.000Z'), { chance: 'second', asked: '2', variant: 'v2' }); // 10:30 IST on the 3rd (the first)
    const r = await buildAudienceReport({ portal: P, range: RANGE, now: NOW });
    const sc = r.promptVersions.find((v) => v.key === 'second-chance');
    expect(sc).toMatchObject({ from: '2026-12-03T05:00:00.000Z', fromDay: '2026-12-03' });
  });
});

describe('getAudienceReport — the 60 s cache (acceptance 5)', () => {
  beforeAll(async () => {
    await cleanup();
    await seed();
  });
  beforeEach(() => __resetAudienceCache());
  afterAll(async () => {
    await cleanup();
  });

  it('returns the SAME body within 60 s even when the data changes, and a fresh one after', async () => {
    const opts = { portal: P, mode: 'weeks' as const };
    const first = await getAudienceReport(opts, { ttlMs: 60_000, now: NOW });
    await prisma.subscriberDailySnapshot.update({ where: { portal_day: { portal: P, day: new Date('2026-12-01T00:00:00.000Z') } }, data: { gainedOther: 99 } });
    try {
      const within = await getAudienceReport(opts, { ttlMs: 60_000, now: new Date(NOW.getTime() + 59_000) });
      expect(within).toEqual(first); // same body, generatedAt included
      expect(within.generatedAt).toBe(first.generatedAt);
      const after = await getAudienceReport(opts, { ttlMs: 60_000, now: new Date(NOW.getTime() + 61_000) });
      expect(after.rows.find((r) => r.key === 'gainedOther')?.cells[3]).toBe(1 + 99);
      expect(after.generatedAt).not.toBe(first.generatedAt);
    } finally {
      await prisma.subscriberDailySnapshot.update({ where: { portal_day: { portal: P, day: new Date('2026-12-01T00:00:00.000Z') } }, data: { gainedOther: 0 } });
    }
  });

  it('keeps one entry per mode and per custom range (they never share a body), and turns off at ttl 0', async () => {
    const w = await getAudienceReport({ portal: P, mode: 'weeks' }, { ttlMs: 60_000, now: NOW });
    const m = await getAudienceReport({ portal: P, mode: 'months' }, { ttlMs: 60_000, now: NOW });
    const r = await getAudienceReport({ portal: P, range: { from: '2026-11-23', to: '2026-11-29' } }, { ttlMs: 60_000, now: NOW });
    expect([w.mode, m.mode, r.mode]).toEqual(['weeks', 'months', 'range']);
    const live1 = await getAudienceReport({ portal: P, mode: 'weeks' }, { ttlMs: 0, now: NOW });
    const live2 = await getAudienceReport({ portal: P, mode: 'weeks' }, { ttlMs: 0, now: new Date(NOW.getTime() + 1000) });
    expect(live2.generatedAt).not.toBe(live1.generatedAt);
  });

  it('rolls over at midnight: yesterday\'s cache entry is not served tomorrow', async () => {
    const a = await getAudienceReport({ portal: P, mode: 'weeks' }, { ttlMs: 24 * 3_600_000, now: NOW });
    const tomorrow = await getAudienceReport({ portal: P, mode: 'weeks' }, { ttlMs: 24 * 3_600_000, now: new Date(NOW.getTime() + 20 * 3_600_000) });
    expect(tomorrow.generatedAt).not.toBe(a.generatedAt);
    expect(tomorrow.dataThrough).toBe('2026-12-03');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// The route
// ---------------------------------------------------------------------------------------------------------------------------

describe('GET /api/reports/audience', () => {
  const app = createApp();
  const realPortal = env.rss.portal;
  beforeAll(async () => {
    await cleanup();
    await seed();
  });
  beforeEach(() => {
    __resetAudienceCache();
    env.rss.portal = P;
  });
  afterEach(() => {
    env.rss.portal = realPortal;
  });
  afterAll(async () => {
    await cleanup();
  });

  it('needs a bearer token or a session', async () => {
    await request(app).get('/api/reports/audience').expect(401);
  });

  it('answers weeks by default, months on request, and a custom range, each with the server\'s own compare', async () => {
    const weeks = await request(app).get('/api/reports/audience').set('Authorization', AUTH).expect(200);
    expect(weeks.body).toMatchObject({ ready: true, mode: 'weeks', compare: { current: expect.any(Number), base: expect.any(Number) } });
    expect(Array.isArray(weeks.body.columns)).toBe(true);
    expect(Array.isArray(weeks.body.rows)).toBe(true);
    expect(typeof weeks.body.generatedAt).toBe('string');
    const months = await request(app).get('/api/reports/audience?mode=months').set('Authorization', AUTH).expect(200);
    expect(months.body.mode).toBe('months');
    const range = await request(app).get('/api/reports/audience?from=2026-11-23&to=2026-11-29').set('Authorization', AUTH).expect(200);
    expect(range.body).toMatchObject({ ready: true, mode: 'range', compare: { current: 0, base: 1 } });
    expect(range.body.columns.map((c: AudienceColumn) => c.key)).toEqual(['current', 'previous']);
  });

  it('acceptance 5: a custom range over 400 days, reversed, malformed or in the future is a 400; so is an unknown mode', async () => {
    const get = (q: string) => request(app).get(`/api/reports/audience?${q}`).set('Authorization', AUTH);
    expect((await get('from=2025-01-01&to=2026-06-01').expect(400)).body.error).toBe('bad_range');
    expect((await get('from=2026-11-29&to=2026-11-23').expect(400)).body.error).toBe('bad_range');
    expect((await get('from=garbage&to=2026-11-23').expect(400)).body.error).toBe('bad_range');
    expect((await get('from=2026-11-23').expect(400)).body.error).toBe('bad_range'); // `to` missing
    expect((await get('to=2026-11-23').expect(400)).body.error).toBe('bad_range');
    expect((await get('from=2099-01-01&to=2099-01-05').expect(400)).body.error).toBe('bad_range');
    expect((await get('mode=years').expect(400)).body.error).toBe('bad_mode');
    expect((await get('mode=range').expect(400)).body.error).toBe('bad_mode'); // a range is only ever asked for with from & to
  });

  it('a portal with no subscribers is "not ready", with the message the screen shows', async () => {
    env.rss.portal = `test-aud-none-${RUN}`;
    const r = await request(app).get('/api/reports/audience').set('Authorization', AUTH).expect(200);
    expect(r.body).toEqual({ ready: false, message: "Audience figures aren't ready yet." });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// Source scan: what the file is allowed to do
// ---------------------------------------------------------------------------------------------------------------------------

describe('audienceReport.ts source (acceptance 6 and the brief\'s "must not")', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'audienceReport.ts'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''); // ignore comments

  it('has no per-campaign Event query: click rate comes from campaignStats(), never from SENT / CLICKED / FAILED events or rolled columns', () => {
    expect(code).toContain('campaignStats(');
    expect(code).not.toMatch(/'SENT'|'CLICKED'|'FAILED'/);
    expect(code).not.toMatch(/rolledSent|rolledClicked|rolledFailed|rolledFirstSentAt/);
    expect(code).not.toMatch(/\bcampaignId\b/);
  });

  it('reads snapshots only through listSnapshots(): no second snapshot reader', () => {
    expect(code).toContain('listSnapshots(');
    expect(code).not.toMatch(/subscriberDailySnapshot/);
  });

  it('writes nothing and calls nothing outside: no create / update / upsert / delete / INSERT / UPDATE / DELETE, no fetch or http', () => {
    expect(code).not.toMatch(/\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/);
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b\s+(INTO|FROM|"?\w)/);
    expect(code).not.toMatch(/\bfetch\(|https?\.request|axios|node:http|from 'http/);
  });

  it('never loops over subscribers: only counts and grouped queries on Subscriber and Event', () => {
    expect(code).not.toMatch(/subscriber\.findMany|subscriber\.findUnique|for\s*\(.*of .*subscribers/);
  });
});
