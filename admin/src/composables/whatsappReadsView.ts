/**
 * Pure logic behind Reports → WhatsApp (brief 2026-12-10-whatsapp-reads-by-device). No Vue, no DOM: everything here is unit-tested
 * (src/__tests__/reportsWhatsAppView.test.ts), because this screen's one job is to be honest about what was and was not counted.
 *
 * The contract is `src/services/reportsWhatsAppTypes.ts` (types only, imported with `import type`).
 *
 * THE RULES THAT MATTER
 *  - NULL IS NOT ZERO. A bucket with no counted day has `null` cells: it is drawn as a hatched "not counted" gap and printed "—", never a
 *    zero bar and never a 0.
 *  - The span compared against is the server's `compare`, never inferred. If it was only partly counted the change is shown, but quietly
 *    (grey, with a sentence), because "up" would not be a like-for-like claim.
 *  - Colour follows the KEY, never its rank: a device keeps its colour whatever else is in the range (see `assignStyles`). A device named
 *    after a colour ("Blue", "White") is drawn in that colour, always; White gets a slate outline so it shows on a white page.
 */

import type { WaBucket, WaGroup, WaKeyKind, WaKeyRow, WaReport } from '../../../src/services/reportsWhatsAppTypes';
import { addDaysKey, daysInclusive, dirOf, fmtCount, fmtDay, fmtSigned, niceStep, type CardModel, type Dir } from './audienceView';

export type { WaReport, WaNotReady, WaGroup, WaKeyRow, WaBucket } from '../../../src/services/reportsWhatsAppTypes';

const DASH = '—';
const MINUS = '−';

// ---------------------------------------------------------------------------------------------------------------------------
// Dates and the range controls (editors work in IST; the server re-validates and is the authority on every refusal)
// ---------------------------------------------------------------------------------------------------------------------------

/** Today's IST day key, whatever zone the browser is in (a browser ahead of IST must not ask for a day that is still "tomorrow" there). */
export function istToday(now: number = Date.now()): string {
  return new Date(now + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

export type RangePreset = 7 | 30 | 90 | 'custom';

/** The last `days` IST days, today included. */
export function presetRange(days: number, now: number = Date.now()): { from: string; to: string } {
  const to = istToday(now);
  return { from: addDaysKey(to, -(days - 1)), to };
}

/**
 * The query string for `GET /api/reports/whatsapp`. "Last 30 days" sends no dates at all: that is the server's own default, so the
 * most-used view is exactly what the API calls its default.
 */
export function reportQuery(o: { preset: RangePreset; group: WaGroup; from: string; to: string; now?: number }): string {
  const q = new URLSearchParams();
  if (o.preset === 'custom') {
    q.set('from', o.from);
    q.set('to', o.to);
  } else if (o.preset !== 30) {
    const r = presetRange(o.preset, o.now);
    q.set('from', r.from);
    q.set('to', r.to);
  }
  q.set('group', o.group);
  return q.toString();
}

/** What is wrong with a custom range before it is sent, or null. (Too long / in the future is the server's call, and its message is shown.) */
export function customRangeProblem(from: string, to: string): string | null {
  if (!from || !to) return 'Pick both dates.';
  if (from > to) return '“From” must be on or before “To”.';
  return null;
}

/** "10 Nov – 9 Dec 2026" (the year is repeated on both ends only when the range crosses a year). */
export function rangeLabel(from: string, to: string): string {
  if (from === to) return fmtDay(to, { year: true });
  const crosses = from.slice(0, 4) !== to.slice(0, 4);
  return `${fmtDay(from, { year: crosses })} – ${fmtDay(to, { year: true })}`;
}

export const daysWord = (n: number): string => `${n} day${n === 1 ? '' : 's'}`;

const GROUP_NOUN: Record<WaGroup, string> = { day: 'day', week: 'week', month: 'month' };
export const groupNoun = (g: WaGroup): string => GROUP_NOUN[g];

// ---------------------------------------------------------------------------------------------------------------------------
// Number formatting
// ---------------------------------------------------------------------------------------------------------------------------

/** "98.6%", "<0.1%", "—" for no figure. A share of nothing is "—", not 0%. */
export function fmtShare(frac: number | null | undefined): string {
  if (frac === null || frac === undefined || !Number.isFinite(frac)) return DASH;
  const pct = frac * 100;
  if (pct === 0) return '0%';
  if (pct < 0.1) return '<0.1%';
  if (pct >= 99.95) return '100%';
  return `${pct.toFixed(1)}%`;
}

/** "+25%", "−3.4%", "0%". A change figure only; an empty string when there is no percentage. */
export function fmtChangePct(frac: number | null | undefined): string {
  if (frac === null || frac === undefined || !Number.isFinite(frac)) return '';
  const pct = frac * 100;
  const abs = Math.abs(pct);
  const body = abs >= 10 ? String(Math.round(abs)) : abs.toFixed(1);
  if (Number(body) === 0) return '0%';
  return `${pct > 0 ? '+' : MINUS}${body}%`;
}

/** An axis label: full under 10,000, "10K" above it when it divides evenly. */
export function fmtAxis(v: number): string {
  return v >= 10_000 && v % 1000 === 0 ? `${v / 1000}K` : fmtCount(v);
}

export type ChangeView = { text: string; dir: Dir };

/**
 * "+120 (+25%)". `dir` is flat (grey) when the previous span was only partly counted: a rise against a span with fewer counted days
 * proves nothing, so it must not wear the green of a real gain. Null change = null (nothing to say).
 */
export function changeView(change: number | null, pct: number | null, partialBase: boolean): ChangeView | null {
  if (change === null) return null;
  const text = change === 0 ? 'no change' : `${fmtSigned(change)}${pct !== null && pct !== undefined ? ` (${fmtChangePct(pct)})` : ''}`;
  return { text, dir: partialBase ? 'flat' : dirOf(change) };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Colours: one fixed colour per KEY (never by rank)
//   premium = house navy · channel = WhatsApp green-teal (lime/cyan/fuchsia if a Teal or Green device would be mistaken for it) · other = grey · a device named after a colour = that colour ·
//   any other device = the first free colour its name hashes to.
// ---------------------------------------------------------------------------------------------------------------------------

export const PREMIUM_COLOR = '#0b2545'; // the house navy: the biggest, quietest base
export const CHANNEL_COLOR = '#25a18e'; // WhatsApp green-teal (it was sky blue, which read as the device "Blue")
export const OTHER_COLOR = '#94a3b8';
/**
 * The Channel keeps CHANNEL_COLOR unless a device named after a colour is too close to it (a device called Teal is 4 away, Green 9.5: two bars of
 * one green-teal in one stack). Then it takes the first of these that is at least CLASH_DISTANCE from every colour-word device present: lime,
 * cyan, fuchsia (each 14+ from all thirteen words). A report with no such device always draws the Channel in CHANNEL_COLOR.
 */
export const CHANNEL_FALLBACKS = ['#84cc16', '#22d3ee', '#c026d3'] as const;
/** Devices and any other `whatsapp-<x>` tag. Fixed order = fixed adjacency in the stack. */
export const DEVICE_COLORS = ['#d6558f', '#f2a600', '#0f9d8a', '#c2410c'] as const;

/** White has no edge of its own on a white page, so a white key is always drawn with this 1 px outline (bars, legend, table, tooltip). */
export const OUTLINE_COLOR = '#64748b';
export const WHITE = '#ffffff';

/** A device whose NAME is one of these words (any case, spaces around ignored) is drawn in this colour, whatever else is in the report. */
export const WORD_COLORS: Readonly<Record<string, string>> = {
  blue: '#2563eb',
  white: WHITE,
  black: '#111827',
  red: '#dc2626',
  green: '#16a34a',
  yellow: '#eab308',
  orange: '#ea580c',
  purple: '#7c3aed',
  pink: '#db2777',
  grey: '#6b7280',
  gray: '#6b7280',
  brown: '#92400e',
  teal: '#0d9488',
  navy: '#1e3a8a',
};
/** The words in stack order (gray is grey). */
const WORD_ORDER = ['blue', 'white', 'black', 'red', 'green', 'yellow', 'orange', 'purple', 'pink', 'grey', 'brown', 'teal', 'navy'] as const;

/** The colour word a device name is, or null: "  Blue " → "blue", "Gray" → "grey". Only the whole name counts ("Blue 2" is not a colour word). */
export function colourWord(name: string | null | undefined): string | null {
  const w = (name ?? '').trim().toLowerCase();
  if (!(w in WORD_COLORS)) return null;
  return w === 'gray' ? 'grey' : w;
}

export type KeyStyle = {
  color: string;
  /** The stacked series this key is drawn in. Keys past the last free device colour share the grey "other" series. */
  seriesId: string;
  folded: boolean;
  /** White: drawn with the OUTLINE_COLOR edge wherever it is a fill. */
  outline: boolean;
};

function hashKey(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h;
}

// OKLab distance (x100) between two #rrggbb colours: the same measure the chart palette was validated with.
const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
function oklab(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((i) => toLinear(parseInt(hex.slice(i, i + 2), 16) / 255));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
export function colourDistance(a: string, b: string): number {
  const x = oklab(a);
  const y = oklab(b);
  return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}
/** A hashed device colour closer than this to a colour already in the report is taken off the table for that report (they would read as one). */
export const CLASH_DISTANCE = 12;

/**
 * Colour for every key of the report.
 *  1. premium / channel / other have their own.
 *  2. A device named after a colour gets that colour (the first of two with the same word; a second one is an ordinary device).
 *  3. Every other device or tag starts at the colour its name hashes to and moves on to the next free one only when two present keys
 *     collide, so a device keeps its colour from one range to the next (almost always). A colour is NOT free when it is too close to one
 *     already in this report (a colour-named device, or the Channel): it would be mistaken for it. More tags than free colours: the
 *     rest fold into the grey series (they still have their own table rows).
 */
export function assignStyles(keys: readonly { key: string; kind: WaKeyKind; label?: string }[]): Map<string, KeyStyle> {
  const out = new Map<string, KeyStyle>();
  const taken: string[] = []; // colours present in this report that a hashed colour must not resemble
  const rest: string[] = [];
  const wordUsed = new Set<string>();
  const byKey = [...keys].sort((a, b) => a.key.localeCompare(b.key)); // a fixed order, so "the first Blue" is always the same device
  const wordColours: string[] = [];
  for (const k of byKey) {
    if (k.kind !== 'device') continue;
    const word = colourWord(k.label);
    if (word && !wordUsed.has(word)) {
      wordUsed.add(word);
      const color = WORD_COLORS[word];
      out.set(k.key, { color, seriesId: `word-${word}`, folded: false, outline: color === WHITE });
      wordColours.push(color);
      taken.push(color);
    }
  }
  // The Channel after the colour-word devices, so it can step aside for a Teal or a Green.
  const channelColor = [CHANNEL_COLOR, ...CHANNEL_FALLBACKS].find((c) => wordColours.every((w) => colourDistance(c, w) >= CLASH_DISTANCE)) ?? CHANNEL_COLOR;
  for (const k of keys) {
    if (k.kind === 'premium') out.set(k.key, { color: PREMIUM_COLOR, seriesId: 'premium', folded: false, outline: false });
    else if (k.kind === 'channel') {
      out.set(k.key, { color: channelColor, seriesId: 'channel', folded: false, outline: false });
      taken.push(channelColor);
    } else if (k.kind === 'other') out.set(k.key, { color: OTHER_COLOR, seriesId: 'other', folded: false, outline: false });
  }
  for (const k of keys) if (!out.has(k.key)) rest.push(k.key);

  const free = DEVICE_COLORS.map((_, i) => i).filter((i) => taken.every((c) => colourDistance(c, DEVICE_COLORS[i]) >= CLASH_DISTANCE));
  for (const key of rest.sort()) {
    if (free.length === 0) {
      out.set(key, { color: OTHER_COLOR, seriesId: 'other', folded: true, outline: false });
      continue;
    }
    let slot = hashKey(key) % DEVICE_COLORS.length;
    while (!free.includes(slot)) slot = (slot + 1) % DEVICE_COLORS.length;
    free.splice(free.indexOf(slot), 1);
    out.set(key, { color: DEVICE_COLORS[slot], seriesId: `device-${slot}`, folded: false, outline: false });
  }
  return out;
}

/** Stack order, bottom first. Fixed, so the same two colours always touch. */
const SERIES_ORDER = ['premium', 'channel', ...WORD_ORDER.map((w) => `word-${w}`), ...DEVICE_COLORS.map((_, i) => `device-${i}`), 'other'];

// ---------------------------------------------------------------------------------------------------------------------------
// The model: stacked series, bucket totals, what is uncounted
// ---------------------------------------------------------------------------------------------------------------------------

export type WaSeries = {
  id: string;
  color: string;
  /** A white series: its fill is drawn with the outline edge. */
  outline: boolean;
  label: string;
  keys: string[];
  /** One value per bucket; null = the bucket has no counted day. */
  cells: (number | null)[];
  total: number;
};

export type WaModel = {
  series: WaSeries[];
  styles: Map<string, KeyStyle>;
  /** Per bucket: the sum over every key, or null when the bucket is not counted. */
  bucketTotals: (number | null)[];
  maxTotal: number;
  noun: string;
  anyUncounted: boolean;
  /** Some bucket is counted on only part of its days (its bar understates the bucket). */
  anyPartlyCounted: boolean;
};

const FOLDED_LABEL = 'Other and smaller tags';

function sumCells(cells: (number | null)[][], pos: number): number | null {
  let seen = false;
  let sum = 0;
  for (const c of cells) {
    const v = c[pos];
    if (v === null || v === undefined) continue;
    seen = true;
    sum += v;
  }
  return seen ? sum : null;
}

export function buildModel(r: WaReport): WaModel {
  const styles = assignStyles(r.keys);
  const byId = new Map<string, { rows: WaKeyRow[]; color: string; outline: boolean }>();
  for (const k of r.keys) {
    const st = styles.get(k.key) as KeyStyle;
    const cur = byId.get(st.seriesId) ?? { rows: [], color: st.color, outline: st.outline };
    cur.rows.push(k);
    byId.set(st.seriesId, cur);
  }
  const series: WaSeries[] = [];
  for (const id of SERIES_ORDER) {
    const g = byId.get(id);
    if (!g) continue;
    const merged = g.rows.length > 1 || g.rows.some((k) => styles.get(k.key)?.folded);
    series.push({
      id,
      color: g.color,
      outline: g.outline,
      label: merged ? FOLDED_LABEL : g.rows[0].label,
      keys: g.rows.map((k) => k.key),
      cells: r.buckets.map((_, pos) => sumCells(g.rows.map((k) => k.cells), pos)),
      total: g.rows.reduce((a, k) => a + k.total, 0),
    });
  }
  const bucketTotals = r.buckets.map((b, pos) => (b.counted === 0 ? null : sumCells(r.keys.map((k) => k.cells), pos) ?? 0));
  return {
    series,
    styles,
    bucketTotals,
    maxTotal: Math.max(0, ...bucketTotals.map((v) => v ?? 0)),
    noun: groupNoun(r.group),
    anyUncounted: r.buckets.some((b) => b.counted === 0),
    anyPartlyCounted: r.buckets.some((b) => b.counted > 0 && b.counted < b.days),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Buckets
// ---------------------------------------------------------------------------------------------------------------------------

/** What to say about a bucket that is not whole: why its bar (or its "—") is not the full story. undefined = nothing to say. */
export function bucketTag(b: WaBucket): string | undefined {
  if (b.counted === 0) return 'not counted';
  if (b.counted < b.days) return `${b.counted} of ${b.days} days counted`;
  if (b.partial) return 'not over yet';
  return undefined;
}

/** A column heading: the label, plus * on a part-week / part-month. (A day bucket is partial only while it is today.) */
export function bucketHead(b: WaBucket, group: WaGroup): string {
  return b.partial && group !== 'day' ? `${b.label}*` : b.label;
}

/** Runs of consecutive buckets with no counted day, as [first, last] positions: the hatched gaps on the chart. */
export function uncountedRuns(buckets: readonly Pick<WaBucket, 'counted'>[]): { first: number; last: number }[] {
  const runs: { first: number; last: number }[] = [];
  let first = -1;
  buckets.forEach((b, i) => {
    if (b.counted === 0) {
      if (first < 0) first = i;
    } else if (first >= 0) {
      runs.push({ first, last: i - 1 });
      first = -1;
    }
  });
  if (first >= 0) runs.push({ first, last: buckets.length - 1 });
  return runs;
}

export type TipLine = { label: string; value: string; color?: string; outline?: boolean; total?: boolean };
export type TipView = { title: string; tag?: string; rows: TipLine[]; note?: string };

/** The tooltip for bucket `pos`: top of the stack first (as it is drawn), only tags with views, then the total. */
export function bucketTip(r: WaReport, m: WaModel, pos: number): TipView {
  const b = r.buckets[pos];
  const tag = bucketTag(b);
  if (b.counted === 0) return { title: b.title, tag, rows: [], note: 'Not counted: this is not zero.' };
  const rows: TipLine[] = [...m.series]
    .reverse()
    .filter((s) => (s.cells[pos] ?? 0) > 0)
    .map((s) => ({ label: s.label, value: fmtCount(s.cells[pos]), color: s.color, outline: s.outline }));
  if (rows.length === 0) return { title: b.title, tag, rows: [], note: 'No WhatsApp views.' };
  rows.push({ label: 'All WhatsApp views', value: fmtCount(m.bucketTotals[pos]), total: true });
  return { title: b.title, tag, rows };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Chart geometry
// ---------------------------------------------------------------------------------------------------------------------------

export type WaLayout = { gutterL: number; gutterR: number; colW: number; barW: number; n: number; width: number };

/**
 * One column per bucket. The columns share the width until they would be thinner than a hairline (2 px, 2.5 on a phone); only then does
 * the chart grow past its container and scroll inside its own box (400 daily buckets on a phone). Bars are capped at 28 px so a week of
 * days is not a wall of colour.
 */
export function chartLayout(containerW: number, n: number, phone: boolean): WaLayout {
  const gutterL = phone ? 40 : 48;
  const gutterR = phone ? 8 : 12;
  const avail = Math.max(containerW - gutterL - gutterR, 0);
  const colW = Math.max(n > 0 ? avail / n : avail, phone ? 2.5 : 2);
  const gap = colW >= 7 ? 2 : colW >= 3 ? 1 : 0;
  return { gutterL, gutterR, colW, barW: Math.max(1, Math.min(colW - gap, 28)), n, width: gutterL + gutterR + colW * n };
}

export type WaAxis = { step: number; top: number; scale: number; baseY: number; ticks: { value: number; y: number }[] };

/** y axis from zero (a count of views is a magnitude), about four gridlines. */
export function yAxis(maxTotal: number, plotTop: number, plotH: number): WaAxis {
  const step = niceStep(Math.max(maxTotal, 1), 4);
  const top = Math.max(Math.ceil(maxTotal / step) * step, step);
  const scale = plotH / top;
  const baseY = plotTop + plotH;
  const ticks: { value: number; y: number }[] = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push({ value: v, y: baseY - v * scale });
  return { step, top, scale, baseY, ticks };
}

/** Show every k-th x label, newest-anchored, so two never touch. */
export function labelEvery(labels: readonly string[], colW: number): number {
  const longest = Math.max(1, ...labels.map((l) => l.length));
  return Math.max(1, Math.ceil((longest * 5.8 + 12) / colW));
}

// ---------------------------------------------------------------------------------------------------------------------------
// Words: headline, the counted-from note
// ---------------------------------------------------------------------------------------------------------------------------

export type HeadlineView = {
  total: string;
  range: string;
  daysLine: string;
  change: ChangeView | null;
  /** "vs the previous 30 days (10 Oct – 8 Nov 2026)" */
  against: string;
  /** Said under the change when the comparison is weak or empty. */
  compareNote: string | null;
  shareOfAll: string | null;
};

export function headlineView(r: WaReport): HeadlineView {
  const t = r.totals;
  const partialBase = r.compare.counted < r.compare.days;
  const change = changeView(t.change, t.changePct, partialBase);
  let compareNote: string | null = null;
  if (t.previous === null) {
    compareNote = 'The previous range has no counted days, so there is nothing to compare with.';
  } else if (partialBase) {
    compareNote = `The previous range was only partly counted (${r.compare.counted} of ${r.compare.days} days), so this is not a like-for-like change.`;
  }
  return {
    // A range with no counted day has NO figure: the server's 0 there means "nothing counted", and a 0 on screen would say "no views".
    total: r.counted === 0 ? DASH : fmtCount(t.whatsapp),
    range: rangeLabel(r.from, r.to),
    daysLine: r.counted < r.days ? `${r.counted} of ${daysWord(r.days)} counted` : daysWord(r.days),
    change,
    against: `vs the previous ${daysWord(r.compare.days)} (${rangeLabel(r.compare.from, r.compare.to)})`,
    compareNote,
    shareOfAll: t.shareOfAll === null ? null : fmtShare(t.shareOfAll),
  };
}

/** What the report says in place of its chart and tables when no WhatsApp view is to be shown. */
export function emptyMessage(r: WaReport): string {
  return r.counted === 0
    ? 'None of the days in this range are counted, so there is nothing to show. Pick a range that includes counted days.'
    : 'No WhatsApp views were recorded on the counted days of this range.';
}

/** A share image needs a figure to share: not a range with no counted day. */
export const canShareRange = (r: WaReport): boolean => r.counted > 0;

/** "Counted from 15 Oct 2026. Days before that are not counted — they are not zero." (+ how much of THIS range is counted, when not all.) */
export function countedNote(r: WaReport): string {
  const from = r.countedFrom ? `Counted from ${fmtDay(r.countedFrom, { year: true })}. Days before that are not counted — they are not zero.` : '';
  const here = r.counted < r.days ? ` In this range ${r.counted} of ${daysWord(r.days)} ${r.counted === 1 ? 'is' : 'are'} counted.` : '';
  return `${from}${here}`.trim();
}

// ---------------------------------------------------------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------------------------------------------------------

export type SummaryRow = {
  key: string;
  label: string;
  color: string;
  outline: boolean;
  folded: boolean;
  views: string;
  ofWhatsApp: string;
  ofAll: string;
  change: ChangeView | null;
  /** "from 1,000 to 1,120" for a tooltip; '' when there is no previous. */
  changeTitle: string;
};

/** One row per key in the server's order (largest first): totals, shares, change vs the previous span. */
export function summaryRows(r: WaReport, m: WaModel): SummaryRow[] {
  const partialBase = r.compare.counted < r.compare.days;
  return r.keys.map((k) => {
    const st = m.styles.get(k.key) as KeyStyle;
    return {
      key: k.key,
      label: k.label,
      color: st.color,
      outline: st.outline,
      folded: st.folded,
      views: fmtCount(k.total),
      ofWhatsApp: fmtShare(k.shareOfWhatsApp),
      ofAll: fmtShare(k.shareOfAll),
      change: changeView(k.change, null, partialBase),
      changeTitle: k.previous === null ? '' : `${fmtCount(k.previous)} before, ${fmtCount(k.total)} now`,
    };
  });
}

export type MatrixCell = { text: string; none: boolean };
export type MatrixHead = { text: string; title: string; uncounted: boolean };
export type MatrixRow = { key: string; label: string; color: string; outline: boolean; cells: MatrixCell[]; total: string };
export type Matrix = { heads: MatrixHead[]; rows: MatrixRow[]; foot: { cells: MatrixCell[]; total: string } };

const cell = (v: number | null): MatrixCell => ({ text: fmtCount(v), none: v === null });

/** The key × bucket grid. A null cell is "—" (not counted), never 0. The foot row sums the keys, so it is the height of each chart bar. */
export function matrix(r: WaReport, m: WaModel): Matrix {
  return {
    heads: r.buckets.map((b) => {
      const tag = bucketTag(b);
      return { text: bucketHead(b, r.group), title: `${b.title}${tag ? ` — ${tag}` : ''}`, uncounted: b.counted === 0 };
    }),
    rows: r.keys.map((k) => ({
      key: k.key,
      label: k.label,
      color: (m.styles.get(k.key) as KeyStyle).color,
      outline: (m.styles.get(k.key) as KeyStyle).outline,
      cells: k.cells.map(cell),
      total: fmtCount(k.total),
    })),
    foot: { cells: m.bucketTotals.map(cell), total: fmtCount(r.totals.whatsapp) },
  };
}

/** The article link, only when it is a plain web address (a value from the server is still never put in an href unchecked). */
export function safeHttpUrl(u: string): string | null {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null;
  } catch {
    return null;
  }
}

export type TopItem = { path: string; headline: string; href: string | null; views: string; pushed: boolean };
export type TopSection = { key: string; label: string; color: string; outline: boolean; /** "2,451 views" */ total: string; items: TopItem[] };

/** The expandable most-read lists, one per key, in the server's key order. A key with no articles keeps an (empty) section. */
export function topSections(r: WaReport, m: WaModel): TopSection[] {
  return r.keys.map((k) => ({
    key: k.key,
    label: k.label,
    color: (m.styles.get(k.key) as KeyStyle).color,
    outline: (m.styles.get(k.key) as KeyStyle).outline,
    total: `${fmtCount(k.total)} ${k.total === 1 ? 'view' : 'views'}`,
    items: k.top.map((a) => ({ path: a.path, headline: a.headline || a.path, href: safeHttpUrl(a.url), views: fmtCount(a.views), pushed: a.fromCampaign })),
  }));
}

// ---------------------------------------------------------------------------------------------------------------------------
// Share card: headline + change + ONE top-5 list (built from the screen's own numbers)
// ---------------------------------------------------------------------------------------------------------------------------

const SHARE_KEYS = 5;

export function buildShareCard(r: WaReport): CardModel {
  const h = headlineView(r);
  const delta = h.change ? { text: h.change.text, dir: h.change.dir } : null;
  // Short on the card (a phone shows it ~390 px wide): the dates of the previous span are on the screen, not here.
  const notes: string[] = [];
  if (r.totals.previous === null) notes.push('No counted days in the previous range to compare with.');
  else if (r.compare.counted < r.compare.days) notes.push(`Previous range only partly counted (${r.compare.counted} of ${r.compare.days} days), so the change is not like for like.`);
  if (r.counted < r.days) notes.push(`This range: ${r.counted} of ${daysWord(r.days)} counted.`);
  return {
    kicker: 'Taxscan · WhatsApp reads',
    title: h.range,
    hero: {
      value: h.total,
      label: 'views from WhatsApp',
      delta,
      deltaNote: delta ? ` vs previous ${daysWord(r.compare.days)}` : '',
    },
    secondary: h.shareOfAll ? [{ label: 'Of all article views', value: h.shareOfAll }] : undefined,
    sections: r.keys.length ? [{ title: `Top ${Math.min(SHARE_KEYS, r.keys.length)} by views`, numbered: true, rows: r.keys.slice(0, SHARE_KEYS).map((k) => ({ label: k.label, value: fmtCount(k.total) })) }] : [],
    note: notes.length ? notes.join(' ') : undefined,
    footer: `Taxscan Reach · WhatsApp reads${r.countedFrom ? ` · counted from ${fmtDay(r.countedFrom, { year: true })}` : ''}`,
  };
}

export function shareFilename(r: WaReport): string {
  return `taxscan-whatsapp-reads-${r.from}-to-${r.to}.png`;
}

/** Days of a custom range, for the "N days, compared with the N before" hint. null when the two dates do not make a range. */
export function customDays(from: string, to: string): number | null {
  if (!from || !to || from > to) return null;
  return daysInclusive(from, to);
}
