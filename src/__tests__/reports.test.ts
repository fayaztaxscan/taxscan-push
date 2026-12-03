import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prisma } from '../lib/prisma';
import {
  articleKey,
  benchRowKey,
  buildReport,
  categoryRowKey,
  customReportWindow,
  detectBench,
  detectContentType,
  istDateKey,
  reportCategory,
} from '../services/reports';

const IST_OFFSET_MIN = 5 * 60 + 30;
function ist(y: number, m: number, d: number, h = 0, min = 0): Date {
  return new Date(Date.UTC(y, m - 1, d, h, min) - IST_OFFSET_MIN * 60 * 1000);
}

const portal = `test-report-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
const ids: string[] = [];

// Each article gets a unique permalink (as in production) unless an explicit
// `url` is passed — a shared URL models a re-send (backfill clone / re-push).
let urlSeq = 0;
async function art(opts: {
  title: string;
  categories: string[];
  at: Date;
  queue?: 'QUALIFIED' | 'FALLBACK' | 'REVIEW';
  url?: string;
  portal?: string;
}) {
  const c = await prisma.campaign.create({
    data: {
      portal: opts.portal ?? portal,
      title: opts.title,
      body: '.',
      url: opts.url ?? `https://taxscan.in/a/${(urlSeq += 1)}`,
      target: { type: 'all' },
      status: 'DRAFT',
      sendQueue: opts.queue ?? null,
      categories: opts.categories,
      createdAt: opts.at,
    },
  });
  ids.push(c.id);
  return c;
}

afterAll(async () => {
  if (ids.length) {
    await prisma.event.deleteMany({ where: { campaignId: { in: ids } } });
    await prisma.campaign.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.$disconnect();
});

describe('detectBench', () => {
  it('detects courts/tribunals by title (specific HC before generic, else Unspecified)', () => {
    expect(detectBench('Supreme Court rules on reassessment [Read Judgment]')).toBe('Supreme Court');
    expect(detectBench('Bombay HC quashes notice [Read Order]')).toBe('Bombay High Court');
    expect(detectBench('Delhi High Court allows appeal')).toBe('Delhi High Court');
    expect(detectBench('Karnataka HC dismisses petition')).toBe('Karnataka High Court');
    expect(detectBench('Relief granted: ITAT [Read Order]')).toBe('ITAT');
    expect(detectBench('CESTAT sets aside demand')).toBe('CESTAT');
    expect(detectBench('Some other High Court order')).toBe('High Court');
    expect(detectBench('Understanding GST on Renting of Property')).toBe('Unspecified');
  });
});

describe('reportCategory', () => {
  it('maps tags to rows, skips cross-cutting, falls back sensibly', () => {
    expect(reportCategory(['Income Tax', 'Top Stories'])).toBe('Income Tax');
    expect(reportCategory(['CST & VAT / GST'])).toBe('GST');
    expect(reportCategory(['Excise & Customs'])).toBe('Customs');
    expect(reportCategory(['SEBI'])).toBe('SEBI/RBI');
    expect(reportCategory(['Top Stories'])).toBe('Uncategorized'); // only cross-cutting
    expect(reportCategory([])).toBe('Uncategorized');
    expect(reportCategory(['Some New Section'])).toBe('Some New Section'); // unknown → as-is
  });

  it('infers the category from the title when no usable RSS tag (back-fill fidelity)', () => {
    expect(reportCategory([], 'Relief: ITAT deletes addition [Read Order]')).toBe('Income Tax');
    expect(reportCategory([], 'CESTAT sets aside customs duty demand')).toBe('Customs');
    expect(reportCategory(['Top Stories'], 'GST on rent: Bombay HC [Read Order]')).toBe('GST');
    expect(reportCategory([], 'NCLT admits insolvency plea')).toBe('Corporate Law');
    expect(reportCategory([], 'A generic update with no subject signal')).toBe('Uncategorized');
  });

  it('maps the comma-joined "Other Taxations" tag to its own clean row', () => {
    // taxscan's feed emits ONE joined tag string, not separate tags.
    expect(reportCategory(['Other Taxations,Top Stories'])).toBe('Other Taxations');
    expect(reportCategory(['Other Taxations'])).toBe('Other Taxations');
    // A strong title keyword now WINS over the generic tag (2026-07 editorial
    // review): "Other Taxations" is taxscan's guides umbrella, so a TDS guide is
    // really Income Tax. Tags still decide when the title has no subject signal.
    expect(reportCategory(['Other Taxations,Top Stories'], 'How to Claim a TDS Refund: A Guide')).toBe(
      'Income Tax',
    );
    expect(reportCategory(['Other Taxations,Top Stories'], 'A generic guide with no subject')).toBe(
      'Other Taxations',
    );
  });

  it('infers profession/audit pieces from the title (were Uncategorized)', () => {
    expect(
      reportCategory([], 'Important Pointers to Finalize Books of Accounts Before Tax Audit: A Guide'),
    ).toBe('Audit/Profession');
    expect(reportCategory([], 'ESG Auditing: The New Goldmine for Indian CA Firms')).toBe('Audit/Profession');
    expect(reportCategory([], 'ICAI releases new guidance note for members')).toBe('Audit/Profession');
    // A subject keyword still wins over the generic profession vocabulary.
    expect(reportCategory([], 'GST Audit: Department issues notices')).toBe('GST');
  });

  it('activates the previously tag-only categories from the title', () => {
    expect(reportCategory([], 'Transfer Pricing: ITAT deletes ALP adjustment')).toBe('International Tax/TP');
    expect(reportCategory([], 'India-Mauritius DTAA benefit allowed')).toBe('International Tax/TP');
    expect(reportCategory([], 'Enforcement Directorate attaches assets in Money Laundering case')).toBe(
      'Benami/PMLA',
    );
    expect(reportCategory([], 'Benami property transaction: appeal dismissed')).toBe('Benami/PMLA');
    expect(reportCategory([], 'FEMA violation: penalty upheld')).toBe('FEMA');
    expect(reportCategory([], 'EPFO issues circular on provident fund withdrawal')).toBe('Labour Law');
    // Tax keywords outrank Labour Law so TDS-on-EPF stays a tax story.
    expect(reportCategory([], 'TDS on EPF withdrawal: what you should know')).toBe('Income Tax');
  });

  it('classifies round-ups and job posts by content form, before subject keywords', () => {
    expect(reportCategory([], 'GST Case Digest: Weekly Round-Up')).toBe('Round-Ups/Digests');
    expect(reportCategory([], 'Supreme Court and High Courts Weekly Round Up')).toBe('Round-Ups/Digests');
    expect(reportCategory([], 'CA Vacancy in Deloitte')).toBe('JobScan');
    expect(reportCategory([], 'Recruitment: Income Tax Department hiring Inspectors')).toBe('JobScan');
  });

  it('catches the GST family the old \\bGST\\b boundary missed (GSTR/GSTN/IGST/…)', () => {
    for (const t of [
      'How to Reconcile Your Books with GSTR-2B in Under 30 Minutes',
      'GSTN Revises AATO Amendment Timeline for FY 2025-26',
      'IGST Refund Proceedings Quashed: Calcutta HC',
      'CGST Officers conduct search',
    ]) {
      expect(reportCategory([], t)).toBe('GST');
    }
  });

  it('applies the 2026-07 editorial keyword widenings (safe forms only)', () => {
    expect(reportCategory([], 'MCA extends Companies Compliance Facilitation Scheme, 2026')).toBe('Corporate Law');
    expect(reportCategory([], 'DRT Quashes Indian Bank Auction for Procedural Violations')).toBe('Corporate Law');
    expect(reportCategory([], 'SARFAESI Recovery Not Subject to Trust Committee Approval: Kerala HC')).toBe(
      'Corporate Law',
    );
    expect(reportCategory([], 'DGFT Notifies Tariff Rate Quotas for UK Vehicle Imports')).toBe('Customs');
    expect(reportCategory([], 'NFRA Urges Auditors to Review Uncorrected Errors')).toBe('Audit/Profession');
    expect(reportCategory([], 'Mining Lease Tenure Row: Orissa HC Questions Penalty Tax Demand')).toBe(
      'Other Taxations',
    );
    expect(reportCategory([], 'Karnataka HC on 8-Year Delay in Filing Before CIT(A), Says s. 264 Revision')).toBe(
      'Income Tax',
    );
    // Unicode non-breaking hyphen (U+2011) in "Income‑Tax" still resolves.
    expect(reportCategory([], 'Income‑Tax (Amendment) Ordinance, 2026: FIIs Gain Exemption')).toBe('Income Tax');
    // Safe-phrasing guardrails: broad words must NOT hijack unrelated stories.
    expect(reportCategory([], 'GST registration cancelled: Madras HC')).toBe('GST'); // not Income Tax
    expect(reportCategory([], 'GST Audit: Department issues notices')).toBe('GST'); // not Audit
    // "unexplained asset" = PMLA; but s.68/69 "unexplained cash/credit/income/
    // investment" are Income-Tax additions and must stay Income Tax.
    expect(reportCategory([], 'Rs. 100 cr Unexplained Asset case: Calcutta HC grants bail')).toBe('Benami/PMLA');
    expect(reportCategory([], 'Advance for Land cannot be Unexplained Cash Credit u/s 68: ITAT')).toBe('Income Tax');
    expect(reportCategory([], 'Cash Deposits treated as Unexplained Income struck down: ITAT')).toBe('Income Tax');
  });
});

describe('detectContentType', () => {
  it('separates news from knowledge content and job posts', () => {
    expect(detectContentType('Kerala HC Dismisses Revenue’s Appeal [Read Order]')).toBe('News');
    expect(detectContentType('CBDT notifies revised ITR-3 form for AY 2025-26')).toBe('News');
    expect(detectContentType('How to Reconcile Your Books with GSTR-2B: A Step-by-Step Guide')).toBe('Article');
    expect(detectContentType('Taxation of ESOPs and RSUs in the Hands of Employees')).toBe('Article');
    expect(detectContentType('GST on Renting of Property: Applicability, Rate and ITC')).toBe('Article');
    expect(detectContentType('Income Below Rs. 12 Lakh? Don’t Skip ITR Filing')).toBe('Article'); // reader question
    expect(detectContentType('CA Vacancy at Deloitte India')).toBe('Job post');
    // 'traps' plural is knowledge content; "Trap Case" (singular) is news.
    expect(detectContentType('5 Hidden Traps in the New TDS Rules')).toBe('Article');
    expect(detectContentType('CBI Trap Case: Officer caught red-handed')).toBe('News');
  });

  it('matches the 240-item study ground truth (regression lock)', () => {
    const items: { title: string; type: string }[] = JSON.parse(
      readFileSync(join(__dirname, 'fixtures', 'content-type-groundtruth.json'), 'utf8'),
    );
    const hits = items.filter((x) => detectContentType(x.title) === x.type).length;
    expect(hits).toBe(items.length);
  });
});

describe('column-G editorial category corrections (2026-07)', () => {
  it('resolves at least 59 of the 71 desk corrections; the shortfall is the known broad-keyword set', () => {
    const corr: { title: string; target: string; note: string }[] = JSON.parse(
      readFileSync(join(__dirname, 'fixtures', 'category-corrections.json'), 'utf8'),
    );
    const hits = corr.filter((c) => reportCategory([], c.title) === c.target);
    expect(hits.length).toBeGreaterThanOrEqual(59);
  });
});

describe('detectBench — recovery tribunals + residual split', () => {
  it('recognises DRT and DRAT (were Unspecified)', () => {
    expect(detectBench('DRT Quashes Indian Bank Auction: Orders Refund [Read Order]')).toBe('DRT');
    expect(detectBench('DRAT upholds DRT’s Cancellation of Auction [Read Order]')).toBe('DRAT');
    expect(detectBench('PCESTAT sets aside demand')).toBe('CESTAT'); // no leading \\b
  });

  it('splits "Unspecified" into news / articles / job-post residual rows', () => {
    expect(benchRowKey('CBDT notifies revised ITR form')).toBe('No bench – News');
    expect(benchRowKey('How to file GST returns: A Complete Guide')).toBe('No bench – Articles');
    expect(benchRowKey('CA Vacancy at a Big-4 firm')).toBe('No bench – Job posts');
    // A named bench is untouched.
    expect(benchRowKey('Bombay HC quashes reassessment [Read Order]')).toBe('Bombay High Court');
  });
});

describe('categoryRowKey — "Uncategorized" residual split', () => {
  it('splits the leftover row into Other News vs Articles – General', () => {
    expect(categoryRowKey({ title: 'Some adjacent-law HC ruling with no tax keyword', categories: [] })).toBe(
      'Other News',
    );
    expect(categoryRowKey({ title: 'A Practical Deep Dive with no subject keyword', categories: [] })).toBe(
      'Articles – General',
    );
    // A known subject is untouched.
    expect(categoryRowKey({ title: 'GST on rent explained', categories: [] })).toBe('GST');
  });
});

describe('customReportWindow', () => {
  // Fixed "now": 2026-07-10 12:00 IST.
  const now = ist(2026, 7, 10, 12);

  it('returns an inclusive [from, to] window (end = to + 1 day) and allows to = today', () => {
    const w = customReportWindow('2026-07-01', '2026-07-10', now);
    expect(istDateKey(w.start)).toBe('2026-07-01');
    expect(istDateKey(w.end)).toBe('2026-07-11'); // exclusive
    // A single-day range is valid too.
    const one = customReportWindow('2026-07-05', '2026-07-05', now);
    expect(istDateKey(one.start)).toBe('2026-07-05');
    expect(istDateKey(one.end)).toBe('2026-07-06');
  });

  it('accepts exactly 30 days and rejects 31', () => {
    expect(() => customReportWindow('2026-06-11', '2026-07-10', now)).not.toThrow(); // 30 days
    expect(() => customReportWindow('2026-06-10', '2026-07-10', now)).toThrow(/limited to 30 days/);
  });

  it('rejects reversed, future, malformed, and non-existent dates', () => {
    expect(() => customReportWindow('2026-07-08', '2026-07-05', now)).toThrow(/on or before/);
    expect(() => customReportWindow('2026-07-09', '2026-07-11', now)).toThrow(/future/);
    expect(() => customReportWindow('07/01/2026', '2026-07-10', now)).toThrow(/YYYY-MM-DD/);
    expect(() => customReportWindow('', '2026-07-10', now)).toThrow(/YYYY-MM-DD/);
    expect(() => customReportWindow('2026-02-31', '2026-03-05', now)).toThrow(/does not exist/);
  });
});

describe('buildReport', () => {
  it('builds a custom-period report over an arbitrary window with a same-length previous window', async () => {
    const p = `test-report-custom-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    // Window: 10 days, 2026-05-11 .. 2026-05-20 (inclusive).
    const { start, end } = customReportWindow('2026-05-11', '2026-05-20', ist(2026, 5, 21, 12));
    await art({ title: 'Prior-window ITAT order [Read Order]', categories: ['Income Tax'], at: ist(2026, 5, 3, 10), portal: p }); // in the preceding 10 days
    await art({ title: 'Bombay HC ruling [Read Order]', categories: ['Income Tax'], at: ist(2026, 5, 12, 10), queue: 'QUALIFIED', portal: p });
    await art({ title: 'GST circular explained', categories: ['CST & VAT / GST'], at: ist(2026, 5, 19, 9), queue: 'REVIEW', portal: p });

    const r = await buildReport({ portal: p, period: 'custom', start, end });
    expect(r.period).toBe('custom');
    expect(r.dates.length).toBe(10);
    expect(r.start).toBe('2026-05-11');
    expect(r.end).toBe('2026-05-20');
    expect(r.total).toBe(2);
    expect(r.prevTotal).toBe(1); // the 05-01..05-10 window right before
  });

  it('aggregates categories, benches, totals, quality and previous-period total', async () => {
    const start = ist(2026, 6, 15);
    const end = ist(2026, 6, 22); // 7 days: 06-15 .. 06-21
    await art({ title: 'old piece', categories: ['Income Tax'], at: ist(2026, 6, 10, 10) }); // prior window
    await art({ title: 'Bombay HC ruling [Read Order]', categories: ['Income Tax', 'Top Stories'], at: ist(2026, 6, 16, 10), queue: 'QUALIFIED' });
    await art({ title: 'Relief: ITAT [Read Order]', categories: ['Income Tax'], at: ist(2026, 6, 16, 11), queue: 'FALLBACK' });
    await art({ title: 'GST on Renting: an explainer', categories: ['CST & VAT / GST'], at: ist(2026, 6, 17, 9), queue: 'REVIEW' });

    const r = await buildReport({ portal, period: 'weekly', start, end });

    expect(r.dates.length).toBe(7);
    expect(r.total).toBe(3);
    expect(r.prevTotal).toBe(1);

    expect(r.byCategory.rows.find((x) => x.label === 'Income Tax')?.total).toBe(2);
    expect(r.byCategory.rows.find((x) => x.label === 'GST')?.total).toBe(1);
    expect(r.byCategory.grandTotal).toBe(3);

    expect(r.byBench.rows.find((x) => x.label === 'Bombay High Court')?.total).toBe(1);
    expect(r.byBench.rows.find((x) => x.label === 'ITAT')?.total).toBe(1);
    // The explainer names no court → "Unspecified" now splits by content type.
    expect(r.byBench.rows.find((x) => x.label === 'No bench – Articles')?.total).toBe(1);

    expect(r.quality).toMatchObject({ qualified: 1, fallback: 1, review: 1 });
  });

  it('orders bench rows by hierarchy (SC → priority HC → other HC → tribunal → residual rows), not volume', async () => {
    const p = `test-report-order-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    const start = ist(2026, 7, 6);
    const end = ist(2026, 7, 13);
    const mk = async (title: string, n: number) => {
      for (let i = 0; i < n; i += 1) {
        await art({ title, categories: [], at: ist(2026, 7, 8, 9), portal: p });
      }
    };
    await mk('Relief: ITAT [Read Order]', 5); // highest volume — must NOT lead
    await mk('Supreme Court ruling [Read Judgment]', 1);
    await mk('Bombay HC quashes notice [Read Order]', 1); // priority HC
    await mk('Delhi High Court allows appeal', 1); // other HC
    await mk('GST explainer with no court', 1); // no bench → residual (Article)

    const r = await buildReport({ portal: p, period: 'weekly', start, end });
    expect(r.byBench.rows.map((x) => x.label)).toEqual([
      'Supreme Court',
      'Bombay High Court',
      'Delhi High Court',
      'ITAT',
      'No bench – Articles',
    ]);
  });

  it('counts a re-sent article once (backfill clone / manual re-push share the URL)', async () => {
    const p = `test-report-resend-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    const start = ist(2026, 8, 3);
    const end = ist(2026, 8, 10); // 7 days: 08-03 .. 08-09
    const url = 'https://taxscan.in/bombay-hc-ruling/999';
    // Original capture — classified, with RSS categories.
    await art({ title: 'Bombay HC ruling [Read Order]', categories: ['Income Tax'], at: ist(2026, 8, 4, 10), queue: 'QUALIFIED', url, portal: p });
    // Morning backfill clone re-sent next day: same URL, same createdAt, but the
    // clone drops categories (cloneForResend doesn't copy them). Must NOT recount.
    await art({ title: 'Bombay HC ruling [Read Order]', categories: [], at: ist(2026, 8, 4, 10), queue: 'QUALIFIED', url, portal: p });
    // A genuinely different article keeps its own URL and still counts.
    await art({ title: 'Delhi High Court allows appeal', categories: ['GST'], at: ist(2026, 8, 5, 9), queue: 'QUALIFIED', url: 'https://taxscan.in/delhi/1', portal: p });

    const r = await buildReport({ portal: p, period: 'weekly', start, end });
    expect(r.total).toBe(2); // re-send collapsed; the distinct article still counts
    expect(r.quality).toMatchObject({ qualified: 2 });
    // The richest row is kept, so the original's RSS category survives the dedupe.
    expect(r.byCategory.rows.find((x) => x.label === 'Income Tax')?.total).toBe(1);
    expect(r.byBench.rows.find((x) => x.label === 'Bombay High Court')?.total).toBe(1);
  });

  it('does not count a re-captured article as new (2026-09-28 CMS migration: new path, same id)', async () => {
    const p = `test-report-recapture-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    const start = ist(2026, 9, 23);
    const end = ist(2026, 9, 30); // 7 days: 09-23 .. 09-29
    const slug = 'itat-rules-only-profit-element-is-taxable';
    // Captured weeks earlier under the old CMS path…
    await art({ title: 'ITAT rules only profit element is taxable [Read Order]', categories: ['Income Tax'], at: ist(2026, 9, 5, 10), url: `https://www.taxscan.in/top-stories/${slug}-1451580`, portal: p });
    // …re-captured on migration day under the new section path, same trailing id.
    await art({ title: 'ITAT rules only profit element is taxable [Read Order]', categories: ['Income Tax'], at: ist(2026, 9, 28, 11), url: `https://www.taxscan.in/income-tax/${slug}-1451580`, portal: p });
    // A genuinely new article that day still counts.
    await art({ title: 'Bombay HC quashes notice [Read Order]', categories: ['Income Tax'], at: ist(2026, 9, 28, 12), url: 'https://www.taxscan.in/income-tax/bombay-hc-quashes-notice-1452001', portal: p });
    // The previous window (09-16 .. 09-22) holds one article, plus a re-capture
    // of something from before it — only the first is new output.
    await art({ title: 'GST circular issued', categories: ['GST'], at: ist(2026, 9, 18, 9), url: 'https://www.taxscan.in/top-stories/gst-circular-issued-1450900', portal: p });
    await art({ title: 'ITAT rules only profit element is taxable [Read Order]', categories: ['Income Tax'], at: ist(2026, 9, 20, 9), url: `https://www.taxscan.in/top-stories/${slug}-1451580/`, portal: p });

    const r = await buildReport({ portal: p, period: 'weekly', start, end });
    expect(r.total).toBe(1);
    expect(r.byBench.rows.find((x) => x.label === 'ITAT')).toBeUndefined();
    expect(r.prevTotal).toBe(1);
  });

  it('counts one article once when it appears under two paths in the same window', async () => {
    const p = `test-report-twopaths-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    const start = ist(2026, 10, 1);
    const end = ist(2026, 10, 8);
    await art({ title: 'CBDT revises Form 169 [Read Notification]', categories: ['Income Tax'], at: ist(2026, 10, 2, 9), url: 'https://www.taxscan.in/top-stories/cbdt-revises-form-169-1451577', portal: p });
    await art({ title: 'CBDT revises Form 169 [Read Notification]', categories: ['Income Tax'], at: ist(2026, 10, 3, 9), url: 'https://www.taxscan.in/income-tax/cbdt-revises-form-169-1451577', portal: p });
    const r = await buildReport({ portal: p, period: 'weekly', start, end });
    expect(r.total).toBe(1);
    expect(r.byCategory.rows.find((x) => x.label === 'Income Tax')?.total).toBe(1);
  });

  it('excludes academy/shop storefront pushes (not editorial articles)', async () => {
    const p = `test-report-stores-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    const start = ist(2026, 9, 7);
    const end = ist(2026, 9, 14); // 7 days: 09-07 .. 09-13
    await art({ title: 'GST ruling [Read Order]', categories: ['GST'], at: ist(2026, 9, 8, 10), queue: 'QUALIFIED', url: 'https://www.taxscan.in/gst/1', portal: p });
    await art({ title: 'New CA course launched', categories: [], at: ist(2026, 9, 8, 11), url: 'https://academy.taxscan.in/courses/123', portal: p });
    await art({ title: 'Tax software 20% off', categories: [], at: ist(2026, 9, 9, 11), url: 'https://shop.taxscan.in/product/9', portal: p });
    // prior-window storefront push must not inflate prevTotal either.
    await art({ title: 'Earlier course promo', categories: [], at: ist(2026, 9, 2, 11), url: 'https://academy.taxscan.in/courses/1', portal: p });

    const r = await buildReport({ portal: p, period: 'weekly', start, end });
    expect(r.total).toBe(1); // only the taxscan.in article
    expect(r.prevTotal).toBe(0); // the prior academy promo is excluded
    expect(r.byCategory.rows.find((x) => x.label === 'GST')?.total).toBe(1);
  });
});

describe('articleKey', () => {
  it("keys taxscan articles by their trailing id, so a path or slug change doesn't make a new article", () => {
    const k = (url: string) => articleKey({ id: 'x', url });
    expect(k('https://www.taxscan.in/top-stories/some-ruling-1451580')).toBe('article:1451580');
    expect(k('https://www.taxscan.in/income-tax/some-ruling-1451580/')).toBe('article:1451580');
    expect(k('https://taxscan.in/gst/renamed-headline-1451580')).toBe('article:1451580');
  });
  it('falls back to the URL without an article id, off taxscan.in, or when empty', () => {
    expect(articleKey({ id: 'x', url: 'https://www.taxscan.in/gst/1' })).toBe('https://www.taxscan.in/gst/1');
    expect(articleKey({ id: 'x', url: 'https://academy.example.com/course-1451580' })).toBe('https://academy.example.com/course-1451580');
    expect(articleKey({ id: 'abc', url: '' })).toBe('__id:abc');
  });
  // Brief 2026-12-03-article-id-six-digits: an old id has 6+ digits (real ids 202,526–1,452,282).
  it('a 4–5 digit tail (a year, a section number) is part of the slug, so two such articles keep two keys', () => {
    const k = (url: string) => articleKey({ id: 'x', url });
    const act1 = 'https://www.taxscan.in/income-tax/reassessment-quashed-under-income-tax-act-1961';
    const act2 = 'https://www.taxscan.in/income-tax/penalty-deleted-under-income-tax-act-1961';
    const gst1 = 'https://www.taxscan.in/gst/itc-refund-allowed-gst-2024';
    const gst2 = 'https://www.taxscan.in/gst/new-return-forms-notified-gst-2024';
    expect(k(act1)).toBe(act1);
    expect(k(act2)).toBe(act2);
    expect(k(act1)).not.toBe(k(act2));
    expect(k(gst1)).toBe(gst1);
    expect(k(gst1)).not.toBe(k(gst2));
    expect(k('https://www.taxscan.in/gst/some-ruling-12345')).toBe('https://www.taxscan.in/gst/some-ruling-12345');
  });
  it('the old 6- and 7-digit ids at both ends of the real range still key as article:<id>', () => {
    const k = (url: string) => articleKey({ id: 'x', url });
    expect(k('https://www.taxscan.in/top-stories/some-ruling-1452282')).toBe('article:1452282');
    expect(k('https://www.taxscan.in/gst/renamed-headline-1452282/')).toBe('article:1452282');
    expect(k('https://www.taxscan.in/top-stories/an-old-ruling-202526')).toBe('article:202526');
  });
});
