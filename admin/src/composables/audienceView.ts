/**
 * Pure logic behind Reports → Audience (brief 2026-12-03-reports-audience). No Vue, no DOM: everything here is unit-tested
 * (src/__tests__/audienceView.test.ts) because this screen once rendered every delta inverted.
 *
 * THE RULE THAT MATTERS — `compare`
 *   `payload.compare` = {current, base}, INDEXES into `payload.columns`, stated by the server. Weeks / months come oldest → newest;
 *   a custom range comes chosen-span FIRST, earlier span SECOND. So "newest is last" is false in range mode. Every "vs previous"
 *   figure on the screen goes through `rowChange(row, compare)` below and nothing else; the columns are only ever RE-ORDERED for
 *   display (`displayOrder`, by their own start date), never used to guess which one is current.
 *
 * The server's types (src/services/audienceReport.ts) are mirrored here, because the admin build cannot import from src/.
 */

// ---------------------------------------------------------------------------------------------------------------------------
// Payload types (mirror of src/services/audienceReport.ts)
// ---------------------------------------------------------------------------------------------------------------------------

export type AudienceMode = 'weeks' | 'months' | 'range';

export type AudienceColumn = {
  key: string;
  label: string;
  start: string;
  end: string;
  days: number;
  partial: boolean;
  estimate: boolean;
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
  /** `count` = a whole number; `percent` = a fraction 0..1. */
  kind: 'count' | 'percent';
  parent?: AudienceRowKey;
  /** One value per column (server order). null = no data, never 0. */
  cells: (number | null)[];
  asOf?: (string | null)[];
};

export type AudienceHeadline = {
  active: number | null;
  asOf: string | null;
  previous: number | null;
  change: number | null;
  since: { change: number | null; from: string } | null;
  gained: number | null;
  lost: number | null;
  unsubscribed: number | null;
  net: number | null;
  estimate: boolean;
};

export type PromptVersion = {
  key: 'v1' | 'v2' | 'real-scroll' | 'second-chance';
  label: string;
  from: string;
  fromDay: string;
  avgPerDay: number | null;
  days: number;
};

export type AudiencePayload = {
  mode: AudienceMode;
  columns: AudienceColumn[];
  compare: { current: number; base: number };
  headline: AudienceHeadline | null;
  rows: AudienceRow[];
  grantsDaily: { day: string; grants: number | null }[];
  promptVersions: PromptVersion[];
  snapshotFrom: string | null;
  dataFrom: string | null;
  dataThrough: string | null;
  generatedAt: string;
};

/** What the route answers: the payload, or "not ready" when there is no subscriber at all. */
export type AudienceResponse = ({ ready: true } & AudiencePayload) | { ready: false; message?: string };

export type Compare = { current: number; base: number };

// ---------------------------------------------------------------------------------------------------------------------------
// Dates (IST day keys are plain `YYYY-MM-DD`; arithmetic is on the calendar, so no zone can shift a day)
// ---------------------------------------------------------------------------------------------------------------------------

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function parts(key: string): { y: number; m: number; d: number } {
  const [y, m, d] = key.split('-').map(Number);
  return { y, m, d };
}

/** Whole days since 1970-01-01 for a day key. */
export function dayNumber(key: string): number {
  const { y, m, d } = parts(key);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}
export function daysBetween(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from);
}
/** Both ends inclusive. */
export function daysInclusive(from: string, to: string): number {
  return daysBetween(from, to) + 1;
}
export function addDaysKey(key: string, n: number): string {
  return new Date((dayNumber(key) + n) * 86_400_000).toISOString().slice(0, 10);
}

/** "29 Nov", "Sun 29 Nov", "29 Nov 2026" — as asked. */
export function fmtDay(key: string, o: { weekday?: boolean; year?: boolean } = {}): string {
  const { y, m, d } = parts(key);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${o.weekday ? `${DOW[dow]} ` : ''}${d} ${MONTHS[m - 1]}${o.year ? ` ${y}` : ''}`;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Number formatting. null is "no data" and reads "—", never 0.
// ---------------------------------------------------------------------------------------------------------------------------

const DASH = '—';
const MINUS = '−';
const nf = (n: number) => n.toLocaleString('en-US');

export function fmtCount(n: number | null | undefined): string {
  return n === null || n === undefined ? DASH : nf(n);
}
/** "+12" / "−23" / "0" (a typographic minus, so it lines up with the plus). */
export function fmtSigned(n: number | null | undefined): string {
  if (n === null || n === undefined) return DASH;
  if (n === 0) return '0';
  return `${n > 0 ? '+' : MINUS}${nf(Math.abs(n))}`;
}
export function fmtPercent(frac: number | null | undefined): string {
  return frac === null || frac === undefined ? DASH : `${(frac * 100).toFixed(1)}%`;
}
export function fmtCell(row: Pick<AudienceRow, 'kind' | 'key'>, v: number | null): string {
  if (v === null) return DASH;
  if (row.kind === 'percent') return fmtPercent(v);
  return row.key === 'net' ? fmtSigned(v) : nf(v);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Compare and Δ — written ONCE
// ---------------------------------------------------------------------------------------------------------------------------

/** Both indexes name a real column, and they are different columns. */
export function isValidCompare(cmp: Compare | undefined | null, n: number): boolean {
  return !!cmp && Number.isInteger(cmp.current) && Number.isInteger(cmp.base) && cmp.current >= 0 && cmp.base >= 0 && cmp.current < n && cmp.base < n && cmp.current !== cmp.base;
}

/**
 * The movement of one row: the `compare.current` column minus the `compare.base` column. null when either side has no data (or there
 * is nothing to compare). Percent rows return a fraction difference (the caller formats it as points).
 */
export function rowChange(row: Pick<AudienceRow, 'cells'> & { kind?: AudienceRow['kind'] }, cmp: Compare | undefined | null): number | null {
  if (!cmp || !isValidCompare(cmp, row.cells.length)) return null;
  const cur = row.cells[cmp.current];
  const base = row.cells[cmp.base];
  if (cur === null || cur === undefined || base === null || base === undefined) return null;
  // A percent row's cells are shown to 0.1%, so the change is taken between the figures AS SHOWN: 7.3% then 7.4% must read "▲ 0.1 pts",
  // never "flat" because the unrounded values were 0.04 apart.
  if (row.kind === 'percent') return (Math.round(cur * 1000) - Math.round(base * 1000)) / 1000;
  return cur - base;
}

/** "▲ 23" / "▼ 23" / "flat" / "—"; a percent row's change reads in percentage points. */
export function fmtChange(change: number | null, kind: 'count' | 'percent' = 'count'): string {
  if (change === null) return DASH;
  if (kind === 'percent') {
    const pts = change * 100;
    if (Math.abs(pts) < 0.05) return 'flat';
    return `${pts > 0 ? '▲' : '▼'} ${Math.abs(pts).toFixed(1)} pts`;
  }
  if (change === 0) return 'flat';
  return `${change > 0 ? '▲' : '▼'} ${nf(Math.abs(change))}`;
}

/** Which direction is GOOD for a row: more subscribers is good, more losses is not, and "notifications sent" is neither. */
export const GOOD_DIRECTION: Record<AudienceRowKey, 'up' | 'down' | 'none'> = {
  active: 'up',
  gained: 'up',
  gainedSoftPrompt: 'up',
  gainedRecapture: 'up',
  gainedRotation: 'up',
  gainedOther: 'up',
  lost: 'down',
  lostUnsubscribed: 'down',
  lostDropped: 'down',
  net: 'up',
  pushes: 'none',
  clickRate: 'up',
  delivery: 'up',
};

export type Tone = 'good' | 'bad' | 'flat';
/** green = the move is good for us, red = bad, grey = no move or no judgement. (A rise in "Lost" is red even though it points up.) */
export function changeTone(key: AudienceRowKey, change: number | null): Tone {
  if (change === null || change === 0) return 'flat';
  const good = GOOD_DIRECTION[key];
  if (good === 'none') return 'flat';
  return (change > 0) === (good === 'up') ? 'good' : 'bad';
}

/** Direction for a plain up/down colour (the headline and the share card: up green, down red). */
export type Dir = 'up' | 'down' | 'flat';
export function dirOf(change: number | null): Dir {
  return change === null || change === 0 ? 'flat' : change > 0 ? 'up' : 'down';
}

// ---------------------------------------------------------------------------------------------------------------------------
// Columns for display
// ---------------------------------------------------------------------------------------------------------------------------

/**
 * Column indexes in the order they are DRAWN: earliest period on the left, by each column's own start date. Weeks / months already come
 * that way; a range comes chosen-span-first, so it flips. This is only a layout order — `compare` still names current / base by index.
 */
export function displayOrder(columns: Pick<AudienceColumn, 'start'>[]): number[] {
  return columns.map((_, i) => i).sort((a, b) => (columns[a].start < columns[b].start ? -1 : columns[a].start > columns[b].start ? 1 : a - b));
}

export type ViewColumn = {
  /** Index into payload.columns (the index `compare` uses). */
  idx: number;
  col: AudienceColumn;
  isCurrent: boolean;
  isBase: boolean;
  active: number | null;
  asOf: string | null;
  gained: number | null;
  lost: number | null;
  net: number | null;
  gains: { softPrompt: number | null; recapture: number | null; rotation: number | null; other: number | null };
  losses: { unsubscribed: number | null; dropped: number | null };
};

export type AudienceModel = {
  payload: AudiencePayload;
  /** Display order: earliest first. */
  cols: ViewColumn[];
  /** Positions in `cols` of the compared columns (-1 = none). */
  currentPos: number;
  basePos: number;
  unit: 'week' | 'month' | 'period';
  rowByKey: Map<AudienceRowKey, AudienceRow>;
};

export function buildModel(p: AudiencePayload): AudienceModel {
  const rowByKey = new Map(p.rows.map((r) => [r.key, r] as const));
  const cell = (k: AudienceRowKey, i: number): number | null => rowByKey.get(k)?.cells[i] ?? null;
  const order = displayOrder(p.columns);
  const cmp = isValidCompare(p.compare, p.columns.length) ? p.compare : { current: p.compare?.current ?? -1, base: -1 };
  const cols: ViewColumn[] = order.map((idx) => ({
    idx,
    col: p.columns[idx],
    isCurrent: idx === cmp.current,
    isBase: idx === cmp.base,
    active: cell('active', idx),
    asOf: rowByKey.get('active')?.asOf?.[idx] ?? null,
    gained: cell('gained', idx),
    lost: cell('lost', idx),
    net: cell('net', idx),
    gains: {
      softPrompt: cell('gainedSoftPrompt', idx),
      recapture: cell('gainedRecapture', idx),
      rotation: cell('gainedRotation', idx),
      other: cell('gainedOther', idx),
    },
    losses: { unsubscribed: cell('lostUnsubscribed', idx), dropped: cell('lostDropped', idx) },
  }));
  return {
    payload: p,
    cols,
    currentPos: cols.findIndex((c) => c.idx === cmp.current),
    basePos: cols.findIndex((c) => c.idx === cmp.base),
    unit: p.mode === 'weeks' ? 'week' : p.mode === 'months' ? 'month' : 'period',
    rowByKey,
  };
}

/** The label of a row as the SERVER names it (never invented here), with a fallback only for a payload that lacks it. */
export function rowLabel(m: AudienceModel, key: AudienceRowKey, fallback: string): string {
  return m.rowByKey.get(key)?.label ?? fallback;
}

/** A column's heading: its label, and an asterisk when the period is not over / data stops short of its end. */
/** The server writes the earlier span of a one-day range as "Previous 1 days"; say it properly. */
export const plainLabel = (label: string): string => label.replace(/\b1 days\b/, '1 day');

export function colHead(c: AudienceColumn): string {
  return c.partial ? `${plainLabel(c.label)}*` : plainLabel(c.label);
}

/** The full period a column covers, for tooltips and titles: "23 Nov – 29 Nov 2026". Month and range columns use the server's label. */
export function colTitle(c: AudienceColumn, mode: AudienceMode): string {
  if (mode === 'weeks') return `${fmtDay(c.start)} – ${fmtDay(c.end, { year: true })}`;
  return plainLabel(c.label);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Headline
// ---------------------------------------------------------------------------------------------------------------------------

export type HeadlineView = {
  active: string;
  asOf: string | null;
  change: { text: string; dir: Dir } | null;
  /** "vs previous week" / "vs previous 28 days". */
  against: string;
  since: { text: string; dir: Dir; from: string } | null;
  gained: string;
  lost: string;
  estimate: boolean;
};

export function previousNoun(m: AudienceModel): string {
  const cur = m.payload.columns[m.payload.compare.current];
  if (m.unit === 'period' && cur) {
    const n = daysInclusive(cur.start, cur.end);
    return `${n} day${n === 1 ? '' : 's'}`;
  }
  return m.unit;
}

/**
 * The headline strip. The figures are the server's `headline` (built from `compare`); the direction words are derived from the same
 * numbers. `change` is also what `rowChange(active row, compare)` returns — a test pins that, in both column orders.
 */
export function headlineView(m: AudienceModel): HeadlineView | null {
  const h = m.payload.headline;
  if (!h) return null;
  const hasBase = isValidCompare(m.payload.compare, m.payload.columns.length);
  return {
    active: fmtCount(h.active),
    asOf: h.asOf ? fmtDay(h.asOf, { weekday: true }) : null,
    change: hasBase && h.change !== null ? { text: fmtChange(h.change), dir: dirOf(h.change) } : null,
    against: hasBase ? `vs previous ${previousNoun(m)}` : '',
    since: h.since ? { text: fmtChange(h.since.change), dir: dirOf(h.since.change), from: fmtDay(h.since.from) } : null,
    gained: fmtCount(h.gained),
    lost: fmtCount(h.lost),
    estimate: h.estimate,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Axes (pure geometry)
// ---------------------------------------------------------------------------------------------------------------------------

/** A 1 / 2 / 5 × 10^k step that gives about `target` gridlines over `max`. */
export function niceStep(max: number, target = 3): number {
  if (!(max > 0)) return 1;
  const raw = max / target;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / pow;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nice * pow;
}

export type Tick = { value: number; y: number };

/** The shared axis of the gained / lost chart: gains up, losses down, one scale, the zero line placed by the two extremes. */
export type FlowAxis = { step: number; up: number; down: number; scale: number; zeroY: number; ticks: Tick[] };
export function flowAxis(cols: Pick<ViewColumn, 'gained' | 'lost'>[], plotTop: number, plotH: number): FlowAxis {
  let maxUp = 0;
  let maxDown = 0;
  for (const c of cols) {
    if (c.gained !== null) maxUp = Math.max(maxUp, c.gained);
    if (c.lost !== null) maxDown = Math.max(maxDown, c.lost);
  }
  const step = niceStep(Math.max(maxUp, maxDown, 1), 4);
  const up = Math.max(Math.ceil(maxUp / step) * step, step);
  const down = Math.max(Math.ceil(maxDown / step) * step, step);
  const scale = plotH / (up + down);
  const zeroY = plotTop + up * scale;
  const ticks: Tick[] = [];
  for (let v = -down; v <= up; v += step) ticks.push({ value: v, y: zeroY - v * scale });
  return { step, up, down, scale, zeroY, ticks };
}

/** The active line's axis. NOT from zero: the domain hugs the data (a fall of 30 on 2,800 must be visible). null = no value to plot. */
export type LineAxis = { min: number; max: number; step: number; ticks: Tick[]; y: (v: number) => number };
export function lineAxis(values: (number | null)[], plotTop: number, plotH: number): LineAxis | null {
  const vs = values.filter((v): v is number => v !== null);
  if (vs.length === 0) return null;
  const lo = Math.min(...vs);
  const hi = Math.max(...vs);
  const range = Math.max(hi - lo, 1);
  const step = Math.max(1, niceStep(range * 1.3, 3));
  let min = Math.floor((lo - range * 0.08) / step) * step;
  let max = Math.ceil((hi + range * 0.08) / step) * step;
  if (max === min) max = min + step;
  if (max - min < step) max = min + step;
  min = Math.max(0, min);
  const ticks: Tick[] = [];
  const y = (v: number) => plotTop + plotH - ((v - min) / (max - min)) * plotH;
  for (let v = min; v <= max + 1e-9; v += step) ticks.push({ value: v, y: y(v) });
  return { min, max, step, ticks, y };
}

/** Values for a table-row sparkline. TrendLine draws from zero; rows whose story is a level or a sign get a floor under the minimum. */
export function sparkValues(row: Pick<AudienceRow, 'key' | 'kind' | 'cells'>): number[] {
  const vs = row.cells.filter((v): v is number => v !== null);
  if (vs.length < 2) return [];
  const levelRow = row.key === 'active' || row.key === 'net' || row.kind === 'percent';
  if (!levelRow) return vs;
  const lo = Math.min(...vs);
  const hi = Math.max(...vs);
  const floor = Math.max(hi - lo, 1e-9) * 0.2;
  return vs.map((v) => v - lo + floor);
}

// ---------------------------------------------------------------------------------------------------------------------------
// Layout: ONE column width shared by the three charts and the table below them (desktop)
// ---------------------------------------------------------------------------------------------------------------------------

export type Layout = {
  phone: boolean;
  /** Left of the first column: on desktop the table's label + trend columns, on a phone just the axis labels. */
  gutterL: number;
  gutterR: number;
  labelW: number;
  trendW: number;
  colW: number;
  n: number;
  /** gutterL + n × colW + gutterR. May exceed the container: the wrapper then scrolls. */
  width: number;
};

export function chartLayout(containerW: number, n: number, phone: boolean, o: { fit?: boolean } = {}): Layout {
  const wide = containerW >= 1000;
  const labelW = phone ? 112 : wide ? 190 : 168;
  const trendW = phone ? 0 : wide ? 76 : 60;
  const gutterL = phone ? 40 : labelW + trendW;
  const gutterR = phone ? 8 : wide ? 76 : 64;
  const avail = Math.max(containerW - gutterL - gutterR, 0);
  // `fit` (the line chart on a phone) squeezes to the width; everywhere else a column never goes below a readable minimum and the box scrolls.
  const minCol = o.fit && phone ? 12 : phone ? 36 : 62; // 62: "3,414" and "30 NOV*" fit a table cell without an ellipsis
  let colW = Math.max(n > 0 ? avail / n : avail, minCol);
  if (n <= 4 && !phone) colW = Math.min(colW, 170);
  return { phone, gutterL, gutterR, labelW, trendW, colW, n, width: gutterL + gutterR + colW * n };
}

export const colX = (l: Layout, pos: number): number => l.gutterL + pos * l.colW;

/** x of a day inside the column that holds it (the column's days are spread evenly across its width). null when no column holds it. */
export function xOfDay(m: AudienceModel, l: Layout, day: string): number | null {
  for (let j = 0; j < m.cols.length; j++) {
    const c = m.cols[j].col;
    if (day >= c.start && day <= c.end) return colX(l, j) + (daysBetween(c.start, day) / daysInclusive(c.start, c.end)) * l.colW;
  }
  return null;
}

/** The hatched "estimate" spans: whole columns, or only the part before the first exact day for a column that straddles it. */
export type EstimateSpan = { pos: number; x0: number; x1: number; part: boolean };
export function estimateSpans(m: AudienceModel, l: Layout): EstimateSpan[] {
  const out: EstimateSpan[] = [];
  const from = m.payload.snapshotFrom;
  m.cols.forEach((v, pos) => {
    if (!v.col.estimate) return;
    const x0 = colX(l, pos);
    const straddles = v.col.partlyEstimate && from !== null && from > v.col.start && from <= v.col.end;
    out.push({ pos, x0, x1: straddles ? (xOfDay(m, l, from as string) ?? x0 + l.colW) : x0 + l.colW, part: v.col.partlyEstimate });
  });
  return out;
}

/** x of the first exact day, when it falls inside the span shown (null: nothing exact, or exact before the first column). */
export function snapshotX(m: AudienceModel, l: Layout): number | null {
  const from = m.payload.snapshotFrom;
  if (!from || !m.cols.some((c) => c.col.estimate)) return null;
  return xOfDay(m, l, from);
}

/** A bar from the baseline `y0` (square end) to `y1` (rounded end), either direction. */
export function roundedEndPath(x: number, y0: number, y1: number, w: number, r: number): string {
  const h = Math.abs(y1 - y0);
  const rr = Math.max(0, Math.min(r, w / 2, h));
  const up = y1 < y0;
  const f = (n: number) => n.toFixed(2);
  if (rr === 0) return `M${f(x)},${f(y0)}L${f(x)},${f(y1)}L${f(x + w)},${f(y1)}L${f(x + w)},${f(y0)}Z`;
  return up
    ? `M${f(x)},${f(y0)}L${f(x)},${f(y1 + rr)}Q${f(x)},${f(y1)} ${f(x + rr)},${f(y1)}L${f(x + w - rr)},${f(y1)}Q${f(x + w)},${f(y1)} ${f(x + w)},${f(y1 + rr)}L${f(x + w)},${f(y0)}Z`
    : `M${f(x)},${f(y0)}L${f(x)},${f(y1 - rr)}Q${f(x)},${f(y1)} ${f(x + rr)},${f(y1)}L${f(x + w - rr)},${f(y1)}Q${f(x + w)},${f(y1)} ${f(x + w)},${f(y1 - rr)}L${f(x + w)},${f(y0)}Z`;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Series (names come from the server's row labels; colours are fixed per series, never by rank)
// ---------------------------------------------------------------------------------------------------------------------------

export const GAIN_SERIES = [
  // `name` is only the fallback when the payload carries no label for the row; the server's `rows[].label` wins everywhere.
  { key: 'softPrompt', row: 'gainedSoftPrompt', color: '#16a34a', name: 'New people (prompt)' },
  { key: 'recapture', row: 'gainedRecapture', color: '#4ade80', name: 'Returning browsers' },
  { key: 'rotation', row: 'gainedRotation', color: '#bbf7d0', name: 'Address renewed' },
  { key: 'other', row: 'gainedOther', color: '#cbd5e1', name: 'Other' },
] as const;
export const LOSS_SERIES = [
  { key: 'unsubscribed', row: 'lostUnsubscribed', color: '#dc2626' },
  { key: 'dropped', row: 'lostDropped', color: '#fca5a5' },
] as const;
export const NET_COLOR = '#0b2545';

// ---------------------------------------------------------------------------------------------------------------------------
// Share card (same shape as ShareCard.vue's CardModel — redeclared so this file stays free of .vue imports and runs under jest)
// ---------------------------------------------------------------------------------------------------------------------------

export type CardDelta = { text: string; dir: 'up' | 'down' | 'flat' };
export type CardModel = {
  kicker: string;
  title: string;
  hero: { value: string; label: string; delta?: CardDelta | null; deltaNote?: string };
  secondary?: { label: string; value: string; delta?: CardDelta | null }[];
  sections: { title: string; rows: { label: string; value: string; delta?: CardDelta | null }[]; numbered?: boolean }[];
  note?: string;
  footer: string;
};

const SHARE_NET_PERIODS = 5;

/** The forwardable summary: active, its change vs the previous period, gained / lost, the top gain sources, the last few nets. */
export function buildShareCard(p: AudiencePayload): CardModel | null {
  const m = buildModel(p);
  const h = p.headline;
  const cur = p.columns[p.compare.current];
  if (!h || !cur) return null;
  const hasBase = isValidCompare(p.compare, p.columns.length);
  const unit = m.unit;

  const title =
    p.mode === 'months'
      ? `${MONTHS_LONG[parts(cur.start).m - 1]} ${parts(cur.start).y}`
      : `${fmtDay(cur.start)} – ${fmtDay(cur.end, { year: true })}`;

  const changeDelta: CardDelta | null =
    hasBase && h.change !== null
      ? { text: h.change === 0 ? 'no change' : fmtChange(h.change), dir: dirOf(h.change) }
      : null;

  // ALL FOUR sources, in the legend's fixed order (New people first), never trimmed or re-sorted by size: "New people (prompt)" is the one
  // figure that means real growth, so it is always on the card even when it is the smallest. A zero reads 0; no figure at all reads "—".
  const sources = GAIN_SERIES.map((s) => ({
    label: rowLabel(m, s.row, s.name),
    value: m.rowByKey.get(s.row)?.cells[p.compare.current] ?? null,
  }));

  // Net by period, newest first, from the compared period backwards (never into a still-filling period).
  const upTo = m.currentPos >= 0 ? m.currentPos : m.cols.length - 1;
  const nets = m.cols
    .slice(Math.max(0, upTo - (SHARE_NET_PERIODS - 1)), upTo + 1)
    .reverse()
    .map((c) => ({
      label: p.mode === 'weeks' ? fmtDay(c.col.start) : c.col.label,
      value: fmtSigned(c.net),
      delta: c.net === null ? null : ({ text: c.net === 0 ? '' : c.net > 0 ? '▲' : '▼', dir: dirOf(c.net) } as CardDelta),
    }));

  const noun = unit === 'period' ? 'period' : unit;
  return {
    kicker: 'Taxscan · Push audience',
    title,
    hero: {
      value: fmtCount(h.active),
      label: `active subscribers${h.asOf ? ` · end of ${fmtDay(h.asOf, { weekday: true })}` : ''}`,
      delta: changeDelta,
      deltaNote: changeDelta ? ` vs previous ${previousNoun(m)}` : '',
    },
    secondary: [
      { label: 'Gained', value: fmtCount(h.gained) },
      { label: 'Lost', value: fmtCount(h.lost) },
    ],
    sections: [
      { title: `Where this ${noun}’s gains came from`, rows: sources.map((s) => ({ label: s.label, value: fmtCount(s.value) })) },
      {
        title: p.mode === 'range' ? 'Net change, this range and the one before' : `Net change, last ${nets.length} ${unit}s`,
        rows: nets,
      },
    ].filter((s) => s.rows.length > 0),
    note: h.estimate ? 'Includes estimated days: rebuilt from sign-up history, not counted daily.' : undefined,
    footer: `Taxscan Reach · push audience · data through ${p.dataThrough ? fmtDay(p.dataThrough, { year: true }) : fmtDay(p.generatedAt.slice(0, 10), { year: true })}`,
  };
}

/** The file name a downloaded card gets. */
export function shareFilename(p: AudiencePayload): string {
  const cur = p.columns[p.compare.current];
  const tag = p.mode === 'range' ? `${cur?.start ?? ''}-to-${cur?.end ?? ''}` : (cur?.key ?? p.dataThrough ?? '');
  return `taxscan-audience-${p.mode}-${tag}.png`;
}
