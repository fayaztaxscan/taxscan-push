import type { SendQueue } from '@prisma/client';
import { prisma } from '../lib/prisma';

/**
 * Coverage & Quality reports (weekly / monthly). Two heatmaps the editorial
 * team used to build by hand:
 *   - Category × dates — are we publishing across all subject areas, enough?
 *   - Bench × dates    — which courts/tribunals are we covering, where are gaps?
 * Plus an insight layer (totals, vs-previous-period, coverage gaps, quality
 * split) and a no-undercount cross-check. Counts every UNIQUE captured article
 * in the window (any status), keyed by its URL and bucketed by capture date —
 * the report is about what was published, not what we sent. "Unique" means by
 * taxscan's article id (see articleKey), and an article captured in the 90 days
 * before the window is a re-capture, not new output. A re-send of the
 * same article (the morning backfill clones yesterday's piece into a fresh row
 * keeping the original createdAt; an editor may also manually re-push) shares
 * the article's URL, so it is counted ONCE, not again. Manual pushes that link
 * out to the academy/shop storefronts are not editorial articles and are
 * excluded by host.
 */

const IST_OFFSET_MIN = 5 * 60 + 30;

/** IST calendar-day key (YYYY-MM-DD) for an instant. */
export function istDateKey(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MIN * 60_000).toISOString().slice(0, 10);
}

/** Inclusive list of IST day keys from `start` (IST midnight) up to but not including `end`. */
function dayKeys(start: Date, end: Date): string[] {
  const out: string[] = [];
  for (let t = start.getTime(); t < end.getTime(); t += 86_400_000) {
    out.push(istDateKey(new Date(t)));
  }
  return out;
}

// --- Category from RSS <category> tags ---------------------------------------
// Cross-cutting tags that aren't a subject area — skip them when picking the
// row a piece belongs to.
const CROSS_CUTTING = /^(top stories|news updates|featured|latest news|trending)$/i;
// Display aliases so taxscan's verbose tags read cleanly as heatmap rows.
const CATEGORY_ALIASES: { re: RegExp; label: string }[] = [
  { re: /cst.*vat.*gst|^gst$/i, label: 'GST' },
  { re: /income[\s-]*tax/i, label: 'Income Tax' },
  { re: /excise.*customs|^customs$/i, label: 'Customs' },
  { re: /service[\s-]*tax/i, label: 'Service Tax' },
  { re: /corporate/i, label: 'Corporate Law' },
  { re: /sebi|rbi/i, label: 'SEBI/RBI' },
  { re: /fema|foreign exchange/i, label: 'FEMA' },
  { re: /international tax|transfer pricing|\btp\b/i, label: 'International Tax/TP' },
  { re: /benami|pmla|money laundering/i, label: 'Benami/PMLA' },
  { re: /labour|labor/i, label: 'Labour Law' },
  { re: /round[\s-]*up|digest|weekly/i, label: 'Round-Ups/Digests' },
  { re: /job[\s-]*scan/i, label: 'JobScan' },
  // taxscan's practitioner guides/how-tos section. The feed emits ONE
  // comma-joined tag string (e.g. "Other Taxations,Top Stories"), so without
  // this alias the raw compound string becomes the heatmap row — and each
  // tag-combination variant would fragment into its own row.
  { re: /other taxation/i, label: 'Other Taxations' },
];

// Title-based category inference — the fallback when an article has no usable
// RSS category tag (e.g. reconciler back-fills from the sitemap, or older rows
// captured before category storage). Keeps the heatmap in known buckets instead
// of "Uncategorized". First match wins.
const TITLE_CATEGORY: { label: string; re: RegExp }[] = [
  // Distinct content FORMS first — a "GST Weekly Round-Up" is a round-up, not
  // a GST case, and a "CA Vacancy" is a job post, not a profession story.
  { label: 'Round-Ups/Digests', re: /round[\s-]*up|\bdigest\b/i },
  { label: 'JobScan', re: /\bvacanc(y|ies)\b|\brecruitment\b|\bhiring\b|job opening|walk[\s-]*in|\binternship\b/i },
  // Specialist subjects before the broad tax rules — a transfer-pricing or
  // benami matter usually also mentions ITAT/income tax, and the specific
  // label is the one the coverage report cares about.
  { label: 'International Tax/TP', re: /transfer pricing|international tax(ation)?|\bDTAA\b/i },
  {
    label: 'Benami/PMLA',
    // NOTE: only "unexplained asset(s)" (PMLA attachment). Do NOT add unexplained
    // cash/credit/income/investment — those are s.68/69 Income-Tax additions.
    re: /\bPMLA\b|\bbenami\b|money[\s-]*laundering|enforcement directorate|unexplained\s+assets?\b/i,
  },
  { label: 'FEMA', re: /\bFEMA\b|foreign exchange/i },
  // Broad tax subjects. Keyword sets widened per the 2026-07 editorial review
  // (News-vs-Articles study) — safe, unambiguous forms only.
  {
    label: 'Income Tax',
    re: /income[\s‐-―-]*tax|\bITAT\b|\bCBDT\b|\bITR\b|\bTDS\b|\bTCS\b|\bsalary\b|\bESOPs?\b|\bRSUs?\b|\bPAN\s?card\b|\bPAN[-\s]?aadhaar\b|\bCIT\s?\(A\)|re-?assessment|\bs\.?\s?(?:80[a-z]{0,3}|14A|147A?|148A?|151A?)\b|section\s?80|\bcharit(?:y|able)\b|section\s?12A|\b12AA\b|\bIT Dept\b|tax planning|capital gains|advance tax/i,
  },
  // Fix: the old /\bGST\b/ missed GSTR / GSTN / IGST / CGST / SGST / GSTAT
  // because the trailing/leading letter breaks the word boundary.
  {
    label: 'GST',
    re: /\b(?:[ICUS]|UT)?GST(?:R|N|AT)?\b|\bCST\b|\bVAT\b|input tax credit|e-?way bill|\bAATO\b/i,
  },
  {
    label: 'Customs',
    re: /\bcustoms?\b|\bexcise\b|CESTAT\b|\bDGFT\b|\bDGTR\b|\bimports?\b|\bCENVAT\b|anti[-\s]?dumping|\bDIGIT\b/i,
  },
  { label: 'SEBI/RBI', re: /\bSEBI\b|\bRBI\b/i },
  {
    label: 'Corporate Law',
    re: /\bNCLAT\b|\bNCLT\b|\bIBBI\b|\binsolvency\b|\bIBC\b|companies act|\bcorporate\b|\bMCA\b|\bSARFAESI\b|\bDRAT\b|\bDRT\b|\bNPA\b|\bCIRP\b|resolution professional|liquidation|winding[\s-]?up|cheque\s+(?:dishonou?r|bounce)|\bNI Act\b|section\s?138|\bFATF\b/i,
  },
  { label: 'Service Tax', re: /\bservice tax\b/i },
  // Other state/indirect taxes with their own identity — after the mainstream
  // tax rules so "GST on mining royalty" stays GST.
  {
    label: 'Other Taxations',
    re: /\bmining\b|entry tax|property tax|\bKVAT\b|\bMVAT\b|\broyalty\b|state budget|\bbudget\b|vehicle tax|\bOET Act\b/i,
  },
  // After the tax rules, so "TDS on EPF withdrawal" stays Income Tax.
  { label: 'Labour Law', re: /\blabou?r\b|\bEPFO?\b|provident fund|\bgratuity\b/i },
  // Profession/audit pieces (ICAI/NFRA news, audit guides) — last, so a subject
  // keyword ("GST audit") wins over the generic profession vocabulary.
  {
    label: 'Audit/Profession',
    re: /\btax audit\b|\bICAI\b|\bICSI\b|\bNFRA\b|chartered accountants?\b|\bCA firms?\b|\bCA (?:foundation|final|inter|intermediate)\b|books of accounts|\bauditing\b|statutory audit/i,
  },
];

/** The title-inferred category rows, in rule order (the Ads screen offers them as ad topics). */
export function reportCategoryLabels(): string[] {
  return [...new Set(TITLE_CATEGORY.map((c) => c.label))];
}

export function categoryFromTitle(title: string): string | null {
  const t = title ?? '';
  for (const { label, re } of TITLE_CATEGORY) if (re.test(t)) return label;
  return null;
}

/**
 * The report-category row for an article. A strong title keyword wins first
 * (per the 2026-07 editorial review): taxscan's RSS tags are often a generic
 * "Corporate"/"Other Taxations"/"Top Stories" umbrella on the long tail, so a
 * definite subject signal in the headline (DGFT, MCA, GSTR, DRT…) is more
 * reliable than the tag. Falls back to the RSS tag alias, then the raw tag,
 * then Uncategorized.
 */
export function reportCategory(categories: string[], title = ''): string {
  const inferred = categoryFromTitle(title);
  if (inferred) return inferred;
  const subjects = (categories ?? []).map((c) => c.trim()).filter((c) => c && !CROSS_CUTTING.test(c));
  for (const c of subjects) {
    const alias = CATEGORY_ALIASES.find((a) => a.re.test(c));
    if (alias) return alias.label;
  }
  if (subjects.length > 0) return subjects[0]; // unknown subject tag → show as-is
  return 'Uncategorized';
}

/**
 * Content type of an article from its title grammar: News reports an actor + an
 * act ("CBDT Condones…", "Kerala HC Dismisses…"); an Article is knowledge
 * content a professional uses in daily work (guides, explainers, checklists,
 * reader questions); a Job post is a JobScan vacancy. Used to split the report's
 * residual rows ("Uncategorized"/"Unspecified") into news vs knowledge content.
 * Title-only (no RSS/markup signal exists); ~97% agreement with a manual read of
 * the 240-item study set — misses default safely to News.
 */
const JOB_TITLE_RE = /\bvacanc(y|ies)\b|\brecruitment\b|\bhiring\b|job opening|walk[\s-]*in|\binternship\b/i;
const ARTICLE_TITLE_PATTERNS: RegExp[] = [
  /\bhow to\b/i,
  /\bguide\b/i,
  /\bexplained\b|\bexplainer\b|\bdecoding\b|\bunderstanding\b|\bsimplified\b/i,
  /step[\s-]*by[\s-]*step/i,
  /\bchecklist\b/i,
  /\bknow\b/i, // "All you need to Know", "Know the rules"
  /\bdeep dive\b/i,
  /\bcase (digest|analysis)\b|\banalytical study\b/i,
  /\bmistakes?\b|\btraps\b|\bnightmares?\b|\bhidden costs?\b/i, // 'traps' plural only: "CBI Trap Case" is news
  /\btaxation of\b/i,
  /\brole of\b/i,
  /\bkey (changes|expenses|considerations|risk areas?|rules)\b/i,
  /\bpractical\b/i,
  /\bcompliance calendar\b/i,
  /\btds rate chart\b|\brate chart\b/i,
  /\bcomplete list\b|\[pdf download\]|\bdownload pdf\b|\(.*pdf\)/i,
  /\bmaximis/i,
  /\bfuture of\b/i,
  /\ba day in the life\b/i,
  /\bset[\s-]?off and carry forward\b/i,
  // Topic-declaration titles ("GST on X…", "RCM on Y…") — knowledge pieces open
  // with the subject; news opens with an actor + verb.
  /^(gst|rcm|tds|itc|lut|tax)\s+(on|in|under|for)\b/i,
  // Noun phrase + colon + enumerated aspects.
  /:\s[^:]*\b(applicability|taxability|rules|benefits|implications|essentials|challenges|landscape|way forward|considerations|compliance)\b[^:]*$/i,
  /\bwhy .* matters\b|\bcheck these\b/i,
  /\bthe (evolving|ultimate|misunderstood|new goldmine)\b/i,
];
// A question addressed to the reader reads as knowledge content — unless the
// title answers it as news ("the department replied / issued FAQs").
const QUESTION_NEWS_RE = /dept\.? replies|issues? faqs?|faqs? answered/i;

export type ContentType = 'News' | 'Article' | 'Job post';
export function detectContentType(title: string): ContentType {
  const t = (title ?? '').trim();
  if (JOB_TITLE_RE.test(t)) return 'Job post';
  for (const re of ARTICLE_TITLE_PATTERNS) if (re.test(t)) return 'Article';
  if (t.includes('?') && !QUESTION_NEWS_RE.test(t)) return 'Article';
  return 'News';
}

/**
 * Heatmap row key for the Category grid. When an article can't be filed under a
 * known subject ("Uncategorized"), split it by content type so news and
 * knowledge content are visible separately.
 */
export function categoryRowKey(c: { title: string; categories: string[] }): string {
  const cat = reportCategory(c.categories, c.title);
  if (cat !== 'Uncategorized') return cat;
  const type = detectContentType(c.title);
  return type === 'Article' ? 'Articles – General' : type === 'Job post' ? 'JobScan' : 'Other News';
}

/**
 * Heatmap row key for the Bench grid. When the headline names no court
 * ("Unspecified"), split by content type: department news vs knowledge content
 * vs job posts.
 */
export function benchRowKey(title: string): string {
  const bench = detectBench(title);
  if (bench !== 'Unspecified') return bench;
  const type = detectContentType(title);
  return type === 'Article' ? 'No bench – Articles' : type === 'Job post' ? 'No bench – Job posts' : 'No bench – News';
}

// --- Bench from the article title --------------------------------------------
// Priority-ordered; first match wins. Specific High Courts before the generic
// "High Court"; the apex Supreme Court first.
const BENCHES: { bench: string; re: RegExp }[] = [
  { bench: 'Supreme Court', re: /\bsupreme court\b|\bSC\b/i },
  { bench: 'Bombay High Court', re: /\bbombay\s+(?:high court|HC)\b/i },
  { bench: 'Delhi High Court', re: /\bdelhi\s+(?:high court|HC)\b/i },
  { bench: 'Madras High Court', re: /\bmadras\s+(?:high court|HC)\b/i },
  { bench: 'Calcutta High Court', re: /\bcalcutta\s+(?:high court|HC)\b/i },
  { bench: 'Karnataka High Court', re: /\bkarnataka\s+(?:high court|HC)\b/i },
  { bench: 'Kerala High Court', re: /\bkerala\s+(?:high court|HC)\b/i },
  { bench: 'Gujarat High Court', re: /\bgujarat\s+(?:high court|HC)\b/i },
  { bench: 'Rajasthan High Court', re: /\brajasthan\s+(?:high court|HC)\b/i },
  { bench: 'Punjab & Haryana High Court', re: /\bpunjab\b.*\bharyana\b.*(?:high court|HC)|\bp&h\s+(?:high court|HC)\b/i },
  { bench: 'Allahabad High Court', re: /\ballahabad\s+(?:high court|HC)\b/i },
  { bench: 'Telangana High Court', re: /\btelangana\s+(?:high court|HC)\b/i },
  { bench: 'Andhra Pradesh High Court', re: /\bandhra\s*pradesh\s+(?:high court|HC)\b/i },
  { bench: 'Orissa High Court', re: /\boris(?:s)?a\s+(?:high court|HC)\b/i },
  { bench: 'Patna High Court', re: /\bpatna\s+(?:high court|HC)\b/i },
  { bench: 'Madhya Pradesh High Court', re: /\bmadhya\s*pradesh\s+(?:high court|HC)\b/i },
  { bench: 'Himachal Pradesh High Court', re: /\bhimachal\s*pradesh\s+(?:high court|HC)\b/i },
  { bench: 'Chhattisgarh High Court', re: /\bchh?at(?:t)?isgarh\s+(?:high court|HC)\b/i },
  { bench: 'Uttarakhand High Court', re: /\buttarakhand\s+(?:high court|HC)\b/i },
  { bench: 'J&K High Court', re: /\b(?:j&k|jammu).*?(?:high court|HC)\b/i },
  { bench: 'Gauhati High Court', re: /\bgauhati\s+(?:high court|HC)\b/i },
  { bench: 'Jharkhand High Court', re: /\bjharkhand\s+(?:high court|HC)\b/i },
  { bench: 'High Court', re: /\bhigh court\b|\bHC\b/i }, // generic, after the named ones
  { bench: 'ITAT', re: /\bITAT\b|income tax appellate tribunal/i },
  { bench: 'CESTAT', re: /CESTAT\b/i }, // no leading \b so "PCESTAT" also matches
  { bench: 'GSTAT', re: /\bGSTAT\b/i },
  { bench: 'NCLAT', re: /\bNCLAT\b/i },
  { bench: 'NCLT', re: /\bNCLT\b/i },
  { bench: 'DRAT', re: /\bDRAT\b/i }, // Debts Recovery Appellate Tribunal
  { bench: 'DRT', re: /\bDRT\b/i }, // Debts Recovery Tribunal
  { bench: 'AAAR', re: /\bAAAR\b/i },
  { bench: 'AAR', re: /\bAAR\b/i },
];

/** The court/bench for an article from its title; 'Unspecified' when none matches. */
export function detectBench(title: string): string {
  const t = (title ?? '').trim();
  for (const { bench, re } of BENCHES) {
    if (re.test(t)) return bench;
  }
  return 'Unspecified';
}

// Canonical bench order for the heatmap (NOT by volume): Supreme Court first,
// then priority High Courts (Bombay …), then the other named High Courts, the
// generic High Court, then tribunals (ITAT/CESTAT/…), with 'Unspecified' last.
// This is exactly the order BENCHES is declared in (priority HCs sit right after
// the Supreme Court), so the heatmap reads top-down by judicial hierarchy.
const BENCH_ORDER = BENCHES.map((b) => b.bench);
// The three residual "no bench" rows sort after every real bench, in this order.
const RESIDUAL_BENCH_ORDER = ['No bench – News', 'No bench – Articles', 'No bench – Job posts'];
export function benchRank(label: string): number {
  const i = BENCH_ORDER.indexOf(label);
  if (i !== -1) return i;
  const j = RESIDUAL_BENCH_ORDER.indexOf(label);
  if (j !== -1) return BENCH_ORDER.length + j; // residual rows last, in a fixed order
  return BENCH_ORDER.length + RESIDUAL_BENCH_ORDER.length; // truly unknown → very last
}

export type HeatmapRow = { label: string; perDay: number[]; total: number };
export type Heatmap = { rows: HeatmapRow[]; dates: string[]; dayTotals: number[]; grandTotal: number };
export type ReportPeriod = 'weekly' | 'monthly' | 'custom';
export type Report = {
  period: ReportPeriod;
  start: string; // IST day key (inclusive)
  end: string; // IST day key (inclusive)
  dates: string[];
  total: number;
  prevTotal: number;
  byCategory: Heatmap;
  byBench: Heatmap;
  quality: { qualified: number; fallback: number; review: number; uncategorized: number };
  gaps: { categoriesWithNothing: string[]; benchesWithNothing: string[] };
};

function buildHeatmap(
  rowKeyOf: (c: { title: string; categories: string[] }) => string,
  rows: { title: string; categories: string[]; day: string }[],
  dates: string[],
  compare?: (a: HeatmapRow, b: HeatmapRow) => number,
): Heatmap {
  const dayIndex = new Map(dates.map((d, i) => [d, i]));
  const byRow = new Map<string, number[]>();
  for (const r of rows) {
    const key = rowKeyOf(r);
    const i = dayIndex.get(r.day);
    if (i === undefined) continue;
    if (!byRow.has(key)) byRow.set(key, new Array(dates.length).fill(0));
    byRow.get(key)![i] += 1;
  }
  const out: HeatmapRow[] = [...byRow.entries()].map(([label, perDay]) => ({
    label,
    perDay,
    total: perDay.reduce((a, b) => a + b, 0),
  }));
  out.sort(compare ?? ((a, b) => b.total - a.total || a.label.localeCompare(b.label))); // default: busiest first
  const dayTotals = dates.map((_, i) => out.reduce((s, r) => s + r.perDay[i], 0));
  const grandTotal = dayTotals.reduce((a, b) => a + b, 0);
  return { rows: out, dates, dayTotals, grandTotal };
}

/**
 * Article identity for de-duplication: the permalink, trailing slashes trimmed.
 * Every article has a unique URL; a re-send (backfill clone / manual re-push)
 * carries the same URL. Falls back to the row id when the URL is missing/blank
 * so an unusual urlless row is never collapsed into another.
 */
/**
 * An article's identity. taxscan resolves articles by the trailing numeric id
 * of the slug ("…-1451580") and 301s any path to it, so the id — not the URL —
 * is what stays fixed: the 2026-09-28 CMS migration moved every article from
 * /top-stories/<slug>-<id> to /<section>/<slug>-<id>. Anything without such an
 * id (or off taxscan.in) falls back to its URL.
 */
/**
 * The old CMS's numeric article id at the end of a taxscan.in slug ("…-1451580"): SIX or more digits.
 * Real old ids in Campaign.url run from 202,526 to 1,452,282 (prod check, 3 Dec 2026), so every one has
 * at least six. A shorter tail is part of a new-CMS slug, not an id ("…-income-tax-act-1961", "…-gst-2024"):
 * with 4+ digits two different articles ending in the same year merged into one key. The single
 * definition: `articleKey` here, `externalIdOfPath` (reads.ts) and `articleContentOf` (whatsapp/postText.ts).
 */
export const ARTICLE_ID = /-(\d{6,})$/;
const TAXSCAN_HOST = /(^|\.)taxscan\.in$/i;
export function articleKey(c: { id: string; url?: string | null }): string {
  const u = (c.url ?? '').trim().replace(/\/+$/, '');
  if (!u) return `__id:${c.id}`;
  try {
    const parsed = new URL(u);
    if (TAXSCAN_HOST.test(parsed.hostname)) {
      const m = parsed.pathname.replace(/\/+$/, '').match(ARTICLE_ID);
      if (m) return `article:${m[1]}`;
    }
  } catch {
    // unparseable — key on the raw string
  }
  return u;
}

/**
 * How far back a capture still marks an article as "already seen". When the
 * source site re-issues its RSS GUIDs (it did on 2026-09-28) the poller
 * re-captures recent articles as new rows; without this the report counts them
 * as that day's output (235 "articles" on 09-28, ~198 of them weeks old).
 * Re-captures only ever reach articles still in the feeds, so 90 days is ample.
 */
const RECAPTURE_LOOKBACK_DAYS = 90;

/**
 * Coverage is about taxscan.in editorial articles. Manual pushes that link out
 * to the academy/shop storefronts (a course/product URL) are not articles, so
 * they don't belong in the report. Exclude them by host. URL-less or
 * unparseable rows are kept (they aren't academy/shop and counted before).
 */
const NON_ARTICLE_HOSTS = /(^|\.)(?:(?:academy|shop)\.taxscan\.in|shopscan\.in)$/i;
export function isArticleUrl(url?: string | null): boolean {
  const u = (url ?? '').trim();
  if (!u) return true;
  try {
    return !NON_ARTICLE_HOSTS.test(new URL(u).hostname);
  } catch {
    return true;
  }
}

/**
 * Stricter than `isArticleUrl` (which keeps URL-less rows for counting): a
 * parseable http(s) URL on taxscan.in itself that is an article, not an
 * academy/shop storefront link. The email digest needs a real link to show.
 */
export function isTaxscanArticleUrl(url?: string | null): boolean {
  const u = (url ?? '').trim();
  if (!u || !isArticleUrl(u)) return false;
  try {
    const parsed = new URL(u);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && TAXSCAN_HOST.test(parsed.hostname);
  } catch {
    return false;
  }
}

type ReportRow = { title: string; categories: string[]; day: string; sendQueue: SendQueue | null };

/**
 * Collapse re-sends into one row per unique article. Within a URL group the
 * representative is the most-richly-classified row (has RSS categories, then a
 * send queue) — the backfill clone drops categories, so this keeps the
 * original's. The day bucket is the earliest capture instant in the group.
 */
function dedupeByArticle(
  campaigns: { id: string; url: string | null; title: string; categories: string[]; createdAt: Date; sendQueue: SendQueue | null }[],
): ReportRow[] {
  const groups = new Map<string, typeof campaigns>();
  for (const c of campaigns) {
    const key = articleKey(c);
    const g = groups.get(key);
    if (g) g.push(c);
    else groups.set(key, [c]);
  }
  const score = (c: { categories: string[]; sendQueue: SendQueue | null }): number =>
    (c.categories?.length ? 2 : 0) + (c.sendQueue ? 1 : 0);
  const out: ReportRow[] = [];
  for (const g of groups.values()) {
    const rep = g.reduce((best, c) => (score(c) > score(best) ? c : best), g[0]);
    const earliest = g.reduce((min, c) => (c.createdAt < min ? c.createdAt : min), g[0].createdAt);
    out.push({ title: rep.title, categories: rep.categories, day: istDateKey(earliest), sendQueue: rep.sendQueue });
  }
  return out;
}

/**
 * Build a report over [start, end) (both IST-midnight instants), comparing to
 * the equally-long window immediately before it.
 */
export async function buildReport(opts: {
  portal: string;
  period: ReportPeriod;
  start: Date;
  end: Date;
}): Promise<Report> {
  const { portal, period, start, end } = opts;
  const spanMs = end.getTime() - start.getTime();
  const prevStart = new Date(start.getTime() - spanMs);

  const lookbackStart = new Date(prevStart.getTime() - RECAPTURE_LOOKBACK_DAYS * 86_400_000);
  const [campaigns, earlier] = await Promise.all([
    prisma.campaign.findMany({
      where: { portal, createdAt: { gte: start, lt: end } },
      select: { id: true, url: true, title: true, categories: true, createdAt: true, sendQueue: true },
    }),
    // The previous window plus the lookback before it, in one read.
    prisma.campaign.findMany({
      where: { portal, createdAt: { gte: lookbackStart, lt: start } },
      select: { id: true, url: true, createdAt: true },
    }),
  ]);
  const earlierArticles = earlier.filter((c) => isArticleUrl(c.url));
  const seenBeforeStart = new Set(earlierArticles.map(articleKey));
  const seenBeforePrev = new Set(
    earlierArticles.filter((c) => c.createdAt < prevStart).map(articleKey),
  );

  const dates = dayKeys(start, end);
  // Collapse re-sends to one row per unique article (see file header): group by
  // URL, keep the richest-classified row (RSS categories first, then a send
  // queue), and bucket on the earliest capture instant in the group.
  // An article already captured before the window is a re-capture, not new
  // output, in either window.
  const rows = dedupeByArticle(
    campaigns.filter((c) => isArticleUrl(c.url) && !seenBeforeStart.has(articleKey(c))),
  );
  const prevTotal = new Set(
    earlierArticles
      .filter((c) => c.createdAt >= prevStart)
      .map(articleKey)
      .filter((k) => !seenBeforePrev.has(k)),
  ).size;

  const byCategory = buildHeatmap((c) => categoryRowKey(c), rows, dates);
  // Bench heatmap is ordered by judicial hierarchy (SC → priority HCs → other
  // HCs → tribunals → the three "no bench" residual rows last), not by volume.
  const byBench = buildHeatmap(
    (c) => benchRowKey(c.title),
    rows,
    dates,
    (a, b) => benchRank(a.label) - benchRank(b.label) || b.total - a.total,
  );

  const quality = { qualified: 0, fallback: 0, review: 0, uncategorized: 0 };
  for (const r of rows) {
    const q = r.sendQueue as SendQueue | null;
    if (q === 'QUALIFIED') quality.qualified += 1;
    else if (q === 'FALLBACK') quality.fallback += 1;
    else if (q === 'REVIEW') quality.review += 1;
    else quality.uncategorized += 1;
  }

  return {
    period,
    start: dates[0] ?? istDateKey(start),
    end: dates[dates.length - 1] ?? istDateKey(new Date(end.getTime() - 1)),
    dates,
    total: rows.length,
    prevTotal,
    byCategory,
    byBench,
    quality,
    gaps: {
      categoriesWithNothing: [], // categories are emergent from tags; "nothing" = absent row
      benchesWithNothing: BENCHES.map((b) => b.bench).filter(
        (b) => !byBench.rows.some((r) => r.label === b),
      ),
    },
  };
}

// ---- Short-TTL cache for GET /api/reports ----
//
// The Reports screen re-fetches on open and on every "Refresh" click. buildReport
// scans every captured Campaign in the window (and the prior window for the
// trend), so caching shields Postgres from redundant work and keeps Refresh
// snappy — the report only needs to be fresh to the minute, not the second.
//
// TTL is read per-call from REPORTS_CACHE_TTL_MS (default 60s; 0 disables). It
// defaults to 0 under NODE_ENV=test so suites always see freshly-computed data.
// Single-instance only (in-memory); revisit if we scale out.
let reportCache: Record<string, { at: number; data: Report }> = {};

function defaultReportTtlMs(): number {
  const raw = process.env.REPORTS_CACHE_TTL_MS;
  if (raw !== undefined && raw !== '') return Number(raw);
  return process.env.NODE_ENV === 'test' ? 0 : 60_000;
}

/** Test hook — clears the in-process report cache. */
export function __resetReportCache(): void {
  reportCache = {};
}

/**
 * Cached wrapper around buildReport. Keyed by portal+period+window, so the two
 * standing tabs stay one entry each while every distinct custom range caches
 * separately. The route uses this; call buildReport directly for an uncached
 * read (e.g. the scheduled email, which must reflect the exact send moment).
 */
export async function getReport(
  opts: { portal: string; period: ReportPeriod; start: Date; end: Date },
  cfg: { ttlMs?: number; now?: Date } = {},
): Promise<Report> {
  const ttlMs = cfg.ttlMs ?? defaultReportTtlMs();
  if (ttlMs <= 0) return buildReport(opts);

  const t = (cfg.now ?? new Date()).getTime();
  const key = `${opts.portal}:${opts.period}:${istDateKey(opts.start)}:${istDateKey(opts.end)}`;
  const hit = reportCache[key];
  if (hit && t - hit.at < ttlMs) return hit.data;

  const data = await buildReport(opts);
  // Custom ranges mint a new key per distinct window — drop dead entries so the
  // cache can't grow without bound over a long uptime.
  for (const k of Object.keys(reportCache)) {
    if (t - reportCache[k].at >= ttlMs) delete reportCache[k];
  }
  reportCache[key] = { at: t, data };
  return data;
}

// --- Email rendering (inline styles, hex colours — email-client safe) --------
function cellHex(n: number, max: number): string {
  if (n === 0) return '#fbdcdc'; // soft red
  const r = n / Math.max(1, max);
  if (r < 0.34) return '#fde68a'; // amber
  if (r < 0.67) return '#bbf7d0'; // light green
  return '#4ade80'; // green
}

function emailHeatTable(title: string, label: string, h: Heatmap): string {
  const max = Math.max(1, ...h.rows.flatMap((r) => r.perDay));
  const th = (t: string, align = 'center') =>
    `<th style="background:#1e293b;color:#fff;padding:4px 6px;font-size:11px;border:1px solid #fff;text-align:${align};white-space:nowrap">${t}</th>`;
  const cell = (n: number, bg: string, bold = false) =>
    `<td style="padding:4px 6px;border:1px solid #fff;text-align:center;font-size:12px;background:${bg};${bold ? 'font-weight:700' : ''}">${n}</td>`;
  const head = `<tr>${th(label, 'left')}${h.dates.map((d) => th(d.slice(5))).join('')}${th('Total')}</tr>`;
  const body = h.rows
    .map(
      (row) =>
        `<tr><td style="padding:4px 6px;border:1px solid #fff;background:#f1f5f9;font-weight:600;font-size:12px;white-space:nowrap">${row.label}</td>` +
        row.perDay.map((n) => cell(n, cellHex(n, max))).join('') +
        cell(row.total, '#e2e8f0', true) +
        `</tr>`,
    )
    .join('');
  const foot =
    `<tr><td style="padding:4px 6px;border:1px solid #fff;background:#e2e8f0;font-weight:700;font-size:12px">Total</td>` +
    h.dayTotals.map((t) => cell(t, '#e2e8f0', true)).join('') +
    cell(h.grandTotal, '#cbd5e1', true) +
    `</tr>`;
  return `<h3 style="margin:18px 0 6px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#64748b">${title}</h3>
    <table style="width:100%;border-collapse:collapse;font-family:Arial,sans-serif">${head}${body}${foot}</table>`;
}

// Type-only import — erased at compile time, so no runtime cycle with
// readsReport.ts (which imports classifier functions from this module).
import type { ReadsEmailSummary } from './readsReport';

function fmtReadCount(n: number): string {
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}

/** The optional "how it was read" email section (weekly/monthly report). */
function emailReadsSection(reads: ReadsEmailSummary, prevNoun: string): string {
  const catRows = reads.byCategory
    .map(
      (c) =>
        `<tr><td style="padding:3px 8px;border:1px solid #fff;background:#f1f5f9;font-size:12px;white-space:nowrap">${c.label}</td>` +
        `<td style="padding:3px 8px;border:1px solid #fff;background:#eff6ff;font-size:12px;text-align:right">${fmtReadCount(c.reads)}</td>` +
        `<td style="padding:3px 8px;border:1px solid #fff;background:#eff6ff;font-size:12px;text-align:right;color:#64748b">${reads.totalReads > 0 ? ((100 * c.reads) / reads.totalReads).toFixed(1) : '0.0'}%</td></tr>`,
    )
    .join('');
  const topRows = reads.topArticles
    .map(
      (a, i) =>
        `<tr><td style="padding:3px 8px;border:1px solid #fff;background:#f8fafc;font-size:12px;color:#64748b;text-align:right">${i + 1}</td>` +
        `<td style="padding:3px 8px;border:1px solid #fff;background:#f8fafc;font-size:12px">${a.title}</td>` +
        `<td style="padding:3px 8px;border:1px solid #fff;background:#eff6ff;font-size:12px;text-align:right;font-weight:600">${fmtReadCount(a.reads)}</td>` +
        `<td style="padding:3px 8px;border:1px solid #fff;background:#eff6ff;font-size:12px;text-align:right;color:#64748b">${fmtReadCount(a.pushReads)}</td></tr>`,
    )
    .join('');
  const th = (t: string, align = 'left') =>
    `<th style="background:#1e293b;color:#fff;padding:4px 8px;font-size:11px;border:1px solid #fff;text-align:${align};white-space:nowrap">${t}</th>`;
  return `
    <h3 style="margin:22px 0 6px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#64748b">How it was read</h3>
    <div style="font-size:13px;margin-bottom:8px"><strong>${fmtReadCount(reads.totalReads)}</strong> article reads counted so far this ${prevNoun}
      · <strong>${fmtReadCount(reads.pushReads)}</strong> arrived via push</div>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;margin-bottom:12px">
      <tr>${th('Reads by category')}${th('Reads', 'right')}${th('Share', 'right')}</tr>${catRows}</table>
    <table style="width:100%;border-collapse:collapse;font-family:Arial,sans-serif">
      <tr>${th('#', 'right')}${th('Most-read articles')}${th('Reads', 'right')}${th('via Push', 'right')}</tr>${topRows}</table>
    <div style="margin-top:6px;font-size:11px;color:#94a3b8">${
      reads.sourceNote
        ? `${reads.sourceNote}. Reads = article page views from all human traffic (robots and staff excluded), classified like the coverage rows above; “via push” counts from 15 Oct. Numbers for the newest days keep settling for ~48h.`
        : 'Reads = pageviews from all traffic (Google Analytics), classified like the coverage rows above. Numbers for the newest days keep settling for ~48h.'
    }</div>`;
}

/** Render the report as a self-contained HTML email (subject + body + text). */
export function renderReportEmail(
  report: Report,
  reads?: ReadsEmailSummary,
): { subject: string; html: string; text: string } {
  const periodLabel =
    report.period === 'weekly' ? 'Weekly' : report.period === 'monthly' ? 'Monthly' : 'Custom';
  // The unit the vs-previous trend compares against ("vs previous week/month/period").
  const prevNoun =
    report.period === 'weekly' ? 'week' : report.period === 'monthly' ? 'month' : 'period';
  const subject = `Taxscan ${periodLabel} Coverage Report · ${report.start} → ${report.end}`;
  const trend =
    report.prevTotal > 0 ? Math.round(((report.total - report.prevTotal) / report.prevTotal) * 100) : null;
  const trendStr = trend === null ? '—' : trend >= 0 ? `▲ ${trend}%` : `▼ ${Math.abs(trend)}%`;
  const gaps = report.gaps.benchesWithNothing.slice(0, 8);
  const topBenches = report.byBench.rows.slice(0, 6).map((r) => `${r.label} ${r.total}`).join(', ');
  const readsText = reads
    ? `\n${fmtReadCount(reads.totalReads)} article reads so far (${fmtReadCount(reads.pushReads)} via push). Most read: ${reads.topArticles
        .slice(0, 3)
        .map((a) => `${a.title} (${fmtReadCount(a.reads)})`)
        .join('; ')}.${reads.sourceNote ? ` ${reads.sourceNote}.` : ''}`
    : '';
  const text = `Taxscan ${periodLabel} Coverage Report (${report.start} → ${report.end})
${report.total} articles published, ${trendStr} vs previous ${prevNoun} (${report.prevTotal}).
Top benches: ${topBenches}.${readsText}
Open the Taxscan Reach admin → Reports for the full heatmaps.`;
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#0f172a;background:#f8fafc;padding:16px;margin:0">
  <div style="max-width:920px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:22px">
    <div style="font-size:18px;font-weight:700">Taxscan ${periodLabel} Coverage Report</div>
    <div style="color:#64748b;font-size:13px;margin-top:2px">${report.start} → ${report.end}</div>
    <div style="margin:14px 0 4px;font-size:14px"><strong>${report.total}</strong> articles published ·
      <strong>${trendStr}</strong> vs previous ${prevNoun} (${report.prevTotal}) ·
      ${report.byCategory.rows.length} categories / ${report.byBench.rows.length} benches active</div>
    <div style="font-size:13px;color:#475569">Quality: ${report.quality.qualified} court rulings ·
      ${report.quality.fallback} tribunal filler · ${report.quality.review} in review${report.quality.uncategorized ? ` · ${report.quality.uncategorized} unclassified` : ''}</div>
    ${gaps.length ? `<div style="font-size:12px;background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:8px 12px;margin-top:12px"><strong>No coverage this ${prevNoun}:</strong> ${gaps.join(', ')}${report.gaps.benchesWithNothing.length > gaps.length ? ' …' : ''}</div>` : ''}
    ${emailHeatTable('Courts / benches × dates', 'Bench', report.byBench)}
    ${emailHeatTable('Categories × dates', 'Category', report.byCategory)}
    ${reads ? emailReadsSection(reads, prevNoun) : ''}
    <div style="margin-top:16px;font-size:11px;color:#94a3b8">Generated automatically by Taxscan Reach · internal report — please don't forward outside the team.</div>
  </div></body></html>`;
  return { subject, html, text };
}

/** IST-midnight instant for a given IST day key (YYYY-MM-DD). */
function istMidnight(dayKey: string): Date {
  return new Date(`${dayKey}T00:00:00.000+05:30`);
}

/** Default windows for the in-app/cron report at instant `now`. */
export function reportWindow(period: 'weekly' | 'monthly', now: Date): { start: Date; end: Date } {
  const todayKey = istDateKey(now);
  const endExclusive = istMidnight(todayKey); // up to (not incl.) today → full completed days
  if (period === 'weekly') {
    return { start: new Date(endExclusive.getTime() - 7 * 86_400_000), end: endExclusive };
  }
  // monthly: the previous calendar month (IST)
  const [y, m] = todayKey.split('-').map(Number);
  const firstOfThis = istMidnight(`${y}-${String(m).padStart(2, '0')}-01`);
  const prevMonthY = m === 1 ? y - 1 : y;
  const prevMonthM = m === 1 ? 12 : m - 1;
  const firstOfPrev = istMidnight(`${prevMonthY}-${String(prevMonthM).padStart(2, '0')}-01`);
  return { start: firstOfPrev, end: firstOfThis };
}

/** Longest range a custom report may span (inclusive of both end days). */
export const MAX_CUSTOM_REPORT_DAYS = 30;

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Window for a custom report over the IST days [from, to], both inclusive.
 * Throws with a human-readable message (surfaced as the API's 400 body) when
 * the range is malformed, reversed, in the future, or longer than
 * MAX_CUSTOM_REPORT_DAYS. `to` may be today — a partial day is fine for an
 * ad-hoc "how are we doing so far" look.
 */
export function customReportWindow(from: string, to: string, now: Date = new Date()): { start: Date; end: Date } {
  if (!DAY_KEY_RE.test(from) || !DAY_KEY_RE.test(to)) {
    throw new Error('Dates must be in YYYY-MM-DD format.');
  }
  const start = istMidnight(from);
  const lastDay = istMidnight(to);
  // Round-trip to reject non-existent calendar dates (e.g. 2026-02-31), which
  // Date may either refuse (NaN) or roll over depending on the engine.
  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(lastDay.getTime()) ||
    istDateKey(start) !== from ||
    istDateKey(lastDay) !== to
  ) {
    throw new Error('That date does not exist on the calendar.');
  }
  if (lastDay < start) throw new Error('"From" must be on or before "To".');
  if (to > istDateKey(now)) throw new Error('The range cannot extend into the future.');
  const days = Math.round((lastDay.getTime() - start.getTime()) / 86_400_000) + 1;
  if (days > MAX_CUSTOM_REPORT_DAYS) {
    throw new Error(`The range is limited to ${MAX_CUSTOM_REPORT_DAYS} days — this one spans ${days}.`);
  }
  return { start, end: new Date(lastDay.getTime() + 86_400_000) };
}
