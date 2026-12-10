/**
 * WhatsApp Devices, Stage B (brief 2026-12-10-whatsapp-ads-stage-b, Follow-up 4): the pure logic of the Ad report tab. No Vue, no DOM:
 * everything here is unit-tested (src/__tests__/whatsappAdsStageBView.test.ts).
 *
 * An ad is a course, product or page push scheduled in Compose; the report is about ONE such push. The contract is
 * `src/services/whatsapp/deviceTypes.ts` (the "Stage B" block; types only, imported with `import type`). The client never builds the CSV, a
 * link or a count: it draws what the server counted, and shows the server's own sentence for a refusal.
 *
 * THE RULES THAT MATTER
 *  - Clicks per post is "—" when there are no posts (the server sends null): dividing by nothing is not a zero.
 *  - The share card and every figure on the screen come from the one report payload, so they cannot disagree.
 *  - One range (IST days) both lists the pushes to choose from and counts the report: "Last 7 days" sends no dates, which is the
 *    server's own default for both calls.
 */
import type { AdReport, AdReportCell, AdReportDayRow, AdReportListRow, PromoPickerItem } from '../../../src/services/whatsapp/deviceTypes';
import { promoKindLabel } from './deviceView';
import { fmtCount, fmtDay, type CardModel } from './audienceView';
import { customRangeProblem, presetRange, rangeLabel } from './whatsappReadsView';

export type { AdReport, AdReportCell, AdReportDayRow, AdReportListRow, PromoPicker, PromoPickerItem } from '../../../src/services/whatsapp/deviceTypes';

const DASH = '—';

// ---------------------------------------------------------------------------------------------------------------------------
// The range controls (IST; the server re-validates and its sentence is shown as it comes)
// ---------------------------------------------------------------------------------------------------------------------------

export type AdRangePreset = 7 | 30 | 'custom';
/** The most days one report may span (the server refuses more with 400 bad_range). */
export const MAX_REPORT_DAYS = 400;

/**
 * The query for `GET …/promos` and `GET …/promos/:campaignId/report` (the same range for both). "Last 7 days" sends no dates: that is the server's own default, so the first view is exactly what
 * the API calls its default. Returns "" or "?from=…&to=…".
 */
export function adReportQuery(o: { preset: AdRangePreset; from: string; to: string; now?: number }): string {
  const q = new URLSearchParams();
  if (o.preset === 'custom') {
    q.set('from', o.from);
    q.set('to', o.to);
  } else if (o.preset !== 7) {
    const r = presetRange(o.preset, o.now);
    q.set('from', r.from);
    q.set('to', r.to);
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** What is wrong with a custom range before it is sent, or null. The server checks again and its message wins. */
export function adRangeProblem(from: string, to: string): string | null {
  const basic = customRangeProblem(from, to);
  if (basic) return basic;
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  return days > MAX_REPORT_DAYS ? `Choose at most ${MAX_REPORT_DAYS} days.` : null;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Words and numbers
// ---------------------------------------------------------------------------------------------------------------------------

/** Clicks per post: "—" for no posts (null from the server, or 0 posts), else up to two decimals with no trailing zeros ("3", "3.5", "0.33"). */
export function fmtPerPost(v: number | null | undefined, posts?: number): string {
  if (v === null || v === undefined || !Number.isFinite(v) || posts === 0) return DASH;
  return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** "10 Nov – 9 Dec 2026 · 30 days" (a single day reads "9 Dec 2026 · 1 day"). */
export function reportRangeLine(r: Pick<AdReport, 'from' | 'to' | 'days'>): string {
  return `${rangeLabel(r.from, r.to)} · ${r.days} day${r.days === 1 ? '' : 's'} (IST)`;
}

/** Nothing happened in the range: no post and no click. */
export const isEmptyReport = (r: Pick<AdReport, 'totals'>): boolean => r.totals.posts === 0 && r.totals.clicks === 0;

// ---------------------------------------------------------------------------------------------------------------------------
// The push picker
// ---------------------------------------------------------------------------------------------------------------------------

/** The pushes of the range, newest first (the server already sends them that way; sorted again so the default is always the newest). */
export function sortPromos(promos: readonly PromoPickerItem[]): PromoPickerItem[] {
  return [...promos].sort((a, b) => Date.parse(b.pushedAt) - Date.parse(a.pushedAt) || a.title.localeCompare(b.title));
}

/** The push the report opens on: the newest in the range. null = none. */
export const defaultPromoId = (promos: readonly PromoPickerItem[]): string | null => sortPromos(promos)[0]?.campaignId ?? null;

/** "Diwali offer · Course · 9 Dec 17:05": title, kind and when it was pushed (IST), in one line a phone's picker can show. */
export function promoOptionLabel(p: Pick<PromoPickerItem, 'title' | 'kind' | 'pushedDay' | 'pushedTime'>): string {
  return `${p.title} · ${promoKindLabel(p.kind)} · ${fmtDay(p.pushedDay)} ${p.pushedTime}`;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The by-day chart
// ---------------------------------------------------------------------------------------------------------------------------

/** The top of a chart axis: the next "round" number at or above the biggest value (1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20 … ×10ⁿ). */
export function niceMax(max: number): number {
  if (!(max > 0)) return 1;
  if (max <= 6) return Math.ceil(max);
  const pow = Math.pow(10, Math.floor(Math.log10(max)));
  const f = max / pow;
  const step = f <= 1 ? 1 : f <= 1.2 ? 1.2 : f <= 1.5 ? 1.5 : f <= 2 ? 2 : f <= 3 ? 3 : f <= 4 ? 4 : f <= 5 ? 5 : f <= 6 ? 6 : f <= 8 ? 8 : 10;
  return Math.round(step * pow * 100) / 100;
}

export type DayBar = {
  day: string;
  /** "Tue 8 Dec" */
  label: string;
  posts: number;
  clicks: number;
  /** 0..1 of the axis top (0 = no bar). */
  clicksH: number;
  postsH: number;
  /** "12 clicks · 3 posts" for the readout. */
  tip: string;
};
export type DayChart = { bars: DayBar[]; clicksMax: number; postsMax: number };

const countWord = (n: number, one: string, many: string): string => `${fmtCount(n)} ${n === 1 ? one : many}`;

/** The by-day series, one bar per day of the range (zeros included: a day with nothing is a real 0, drawn as an empty slot). */
export function dayChart(byDay: readonly AdReportDayRow[]): DayChart {
  const clicksMax = niceMax(Math.max(0, ...byDay.map((d) => d.clicks)));
  const postsMax = niceMax(Math.max(0, ...byDay.map((d) => d.posts)));
  const bars = byDay.map((d) => ({
    day: d.day,
    label: fmtDay(d.day, { weekday: true }),
    posts: d.posts,
    clicks: d.clicks,
    clicksH: d.clicks > 0 ? d.clicks / clicksMax : 0,
    postsH: d.posts > 0 ? d.posts / postsMax : 0,
    tip: `${countWord(d.clicks, 'click', 'clicks')} · ${countWord(d.posts, 'post', 'posts')}`,
  }));
  return { bars, clicksMax, postsMax };
}

/** The x-axis labels: the newest day always, then every `step` days back, so the labels never collide. Returns the set of indexes to label. */
export function axisLabelIndexes(n: number, phone: boolean): Set<number> {
  const out = new Set<number>();
  if (n <= 0) return out;
  const most = phone ? 5 : 9;
  const step = Math.max(1, Math.ceil(n / most));
  for (let i = n - 1; i >= 0; i -= step) out.add(i);
  return out;
}
/** "8 Dec" for an axis label. */
export const axisLabel = (day: string): string => fmtDay(day);

/** The day × list rows the screen lists (the CSV carries them all), capped so a 400-day report does not draw thousands of lines. */
export const ROWS_SHOWN = 300;
export function shownRows(rows: readonly AdReportCell[]): { rows: AdReportCell[]; hidden: number } {
  return { rows: rows.slice(0, ROWS_SHOWN), hidden: Math.max(0, rows.length - ROWS_SHOWN) };
}

/** The file name in a Content-Disposition header (`filename="x.csv"` or `filename*=UTF-8''x.csv`), or null. */
export function dispositionFilename(header: string | null | undefined): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      // fall through to the plain form
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/.exec(header);
  return plain ? plain[1].trim() : null;
}

/** The file name when the server's Content-Disposition cannot be read. */
export const csvFallbackName = (r: Pick<AdReport, 'from' | 'to'>): string => `taxscan-whatsapp-ad-${r.from}-to-${r.to}.csv`;

// ---------------------------------------------------------------------------------------------------------------------------
// The share card (house ShareCard: one headline number + at most two top-5 lists, built only from the report)
// ---------------------------------------------------------------------------------------------------------------------------

const CARD_LISTS = 5;
const CARD_TITLE_MAX = 90;

/** The top lists for the card: most clicks first, then most posts, then name. Lists with nothing to show are left out. */
export function topLists(r: Pick<AdReport, 'lists'>, n = CARD_LISTS): AdReportListRow[] {
  return [...r.lists]
    .filter((l) => l.clicks > 0 || l.posts > 0)
    .sort((a, b) => b.clicks - a.clicks || b.posts - a.posts || a.name.localeCompare(b.name))
    .slice(0, n);
}

/** A card needs something to show: at least one post or click in the range. */
export const canShareReport = (r: Pick<AdReport, 'totals'>): boolean => !isEmptyReport(r);

const clipTitle = (t: string): string => (t.length > CARD_TITLE_MAX ? t.slice(0, CARD_TITLE_MAX - 1).trimEnd() + '…' : t);

/** The image the advertiser can be sent: the push, the range, the clicks, and the lists that earned them. Built from the report alone. */
export function buildAdShareCard(r: AdReport): CardModel {
  const top = topLists(r);
  return {
    kicker: `WhatsApp ad report · ${rangeLabel(r.from, r.to)}`,
    title: clipTitle(r.promo.title),
    hero: { value: fmtCount(r.totals.clicks), label: r.totals.clicks === 1 ? 'click' : 'clicks' },
    secondary: [
      { label: 'Posts', value: fmtCount(r.totals.posts) },
      { label: 'Clicks per post', value: fmtPerPost(r.totals.clicksPerPost, r.totals.posts) },
    ],
    sections: top.length
      ? [
          {
            title: 'Top lists by clicks',
            numbered: true,
            rows: top.map((l) => ({ label: l.name, value: countWord(l.clicks, 'click', 'clicks') })),
          },
        ]
      : [],
    footer: `Taxscan WhatsApp · ${promoKindLabel(r.promo.kind)} · ${r.days} day${r.days === 1 ? '' : 's'} · IST`,
  };
}

export function adShareFilename(r: Pick<AdReport, 'from' | 'to'>): string {
  return `taxscan-whatsapp-ad-${r.from}-to-${r.to}.png`;
}
