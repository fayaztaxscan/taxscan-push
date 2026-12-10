import {
  MAX_REPORT_DAYS,
  ROWS_SHOWN,
  adRangeProblem,
  adReportQuery,
  adShareFilename,
  axisLabelIndexes,
  buildAdShareCard,
  canShareReport,
  csvFallbackName,
  defaultPromoId,
  dayChart,
  dispositionFilename,
  fmtPerPost,
  isEmptyReport,
  niceMax,
  promoOptionLabel,
  reportRangeLine,
  shownRows,
  sortPromos,
  topLists,
  type AdReport,
  type PromoPickerItem,
} from '../../admin/src/composables/whatsappAdsView';
import {
  AGAIN_NOTE_MAX,
  NOT_PROMO_LINE,
  againDoneLine,
  againQuickPicks,
  againRequestBody,
  allListKeys,
  chosenLists,
  composeFill,
  composeQuery,
  copiedFromLine,
  customTimeProblem,
  inQuietHours,
  listsChoice,
  listsPhrase,
  listsProblem,
  localInputValue,
  readComposeQuery,
  roundUpMinutes,
  schedulePrefill,
  toggleList,
  type AgainList,
  type ComposeCopy,
} from '../../admin/src/composables/scheduleAgain';

/**
 * WhatsApp Devices Stage B, Follow-ups 4 and 5 (brief 2026-12-10-whatsapp-ads-stage-b): the pure logic of the Ad report tab
 * (admin/src/composables/whatsappAdsView.ts) and of "Schedule again" (admin/src/composables/scheduleAgain.ts). The screens themselves are
 * checked in a browser; what is pinned here is what they must never get wrong: a clicks-per-post of "—" for no posts, a share card built from
 * the report's own numbers, a quick pick that is already in the past never being offered, IST days that are not UTC days, and a request body
 * that names exactly the lists that were ticked.
 */

// Thu 10 Dec 2026, 14:30 IST = 09:00 UTC.
const NOW = Date.parse('2026-12-10T09:00:00Z');

const promoItem = (over: Partial<PromoPickerItem> & Pick<PromoPickerItem, 'campaignId'>): PromoPickerItem => ({
  title: 'Diwali course',
  kind: 'course',
  pushedAt: '2026-12-09T11:30:00.000Z',
  pushedTime: '17:00',
  pushedDay: '2026-12-09',
  ...over,
});

const report = (over: Partial<AdReport> = {}): AdReport => ({
  promo: { campaignId: 'c1', title: 'Diwali course', kind: 'course', url: 'https://academy.taxscan.in/course/diwali', pushedAt: '2026-12-09T11:30:00.000Z', pushedTime: '17:00', imageUrl: null },
  from: '2026-12-04',
  to: '2026-12-10',
  days: 7,
  totals: { posts: 12, clicks: 42, clicksPerPost: 3.5 },
  lists: [
    { listKey: 'device:d1', name: 'ABD', kind: 'device', posts: 5, clicks: 30, clicksPerPost: 6 },
    { listKey: 'device:d2', name: 'Blue', kind: 'device', posts: 4, clicks: 10, clicksPerPost: 2.5 },
    { listKey: 'premium', name: 'WhatsApp Premium Group', kind: 'premium', posts: 3, clicks: 2, clicksPerPost: 0.67 },
  ],
  byDay: [
    { day: '2026-12-04', posts: 0, clicks: 0 },
    { day: '2026-12-05', posts: 2, clicks: 4 },
    { day: '2026-12-06', posts: 1, clicks: 0 },
    { day: '2026-12-07', posts: 3, clicks: 20 },
    { day: '2026-12-08', posts: 2, clicks: 8 },
    { day: '2026-12-09', posts: 3, clicks: 10 },
    { day: '2026-12-10', posts: 1, clicks: 0 },
  ],
  rows: [],
  generatedAt: '2026-12-10T09:00:00.000Z',
  ...over,
});

describe('the report range', () => {
  it('Last 7 days sends no dates (the server default); 30 days and a custom range send IST dates', () => {
    expect(adReportQuery({ preset: 7, from: '', to: '' })).toBe('');
    expect(adReportQuery({ preset: 30, from: '', to: '', now: NOW })).toBe('?from=2026-11-11&to=2026-12-10');
    expect(adReportQuery({ preset: 'custom', from: '2026-11-01', to: '2026-11-30' })).toBe('?from=2026-11-01&to=2026-11-30');
  });

  it('"today" is the IST day: 20:00 UTC on the 10th is already the 11th in India', () => {
    expect(adReportQuery({ preset: 30, from: '', to: '', now: Date.parse('2026-12-10T20:00:00Z') })).toContain('to=2026-12-11');
  });

  it('catches an empty, backwards or over-long custom range (the server still has the last word)', () => {
    expect(adRangeProblem('', '2026-12-10')).toMatch(/both dates/i);
    expect(adRangeProblem('2026-12-10', '2026-12-01')).toMatch(/on or before/i);
    expect(adRangeProblem('2025-01-01', '2026-12-10')).toBe(`Choose at most ${MAX_REPORT_DAYS} days.`);
    expect(adRangeProblem('2026-11-01', '2026-12-10')).toBeNull();
    // 400 days inclusive is allowed, 401 is not.
    expect(adRangeProblem('2025-11-06', '2026-12-10')).toBeNull();
    expect(adRangeProblem('2025-11-05', '2026-12-10')).not.toBeNull();
  });

  it('names the range and its length', () => {
    expect(reportRangeLine({ from: '2026-12-04', to: '2026-12-10', days: 7 })).toBe('4 Dec – 10 Dec 2026 · 7 days (IST)');
    expect(reportRangeLine({ from: '2026-12-10', to: '2026-12-10', days: 1 })).toBe('10 Dec 2026 · 1 day (IST)');
  });
});

describe('clicks per post', () => {
  it('is a dash for no posts or no figure, never a zero', () => {
    expect(fmtPerPost(null)).toBe('—');
    expect(fmtPerPost(undefined)).toBe('—');
    expect(fmtPerPost(0, 0)).toBe('—');
    expect(fmtPerPost(5, 0)).toBe('—');
    expect(fmtPerPost(Number.NaN)).toBe('—');
  });
  it('is a real zero when there were posts and no clicks, and trims trailing zeros', () => {
    expect(fmtPerPost(0, 4)).toBe('0');
    expect(fmtPerPost(3, 4)).toBe('3');
    expect(fmtPerPost(3.5, 4)).toBe('3.5');
    expect(fmtPerPost(0.67, 3)).toBe('0.67');
    expect(fmtPerPost(1234.5, 2)).toBe('1,234.5');
  });
});

describe('the push picker', () => {
  const older = promoItem({ campaignId: 'a', title: 'Older', pushedAt: '2026-12-07T09:00:00.000Z', pushedDay: '2026-12-07', pushedTime: '14:30' });
  const newer = promoItem({ campaignId: 'b', title: 'Newer', pushedAt: '2026-12-09T11:30:00.000Z' });
  const newest = promoItem({ campaignId: 'c', title: 'Newest', kind: 'page', pushedAt: '2026-12-10T03:00:00.000Z', pushedDay: '2026-12-10', pushedTime: '08:30' });

  it('lists the newest push first, whatever order the server sent', () => {
    expect(sortPromos([older, newest, newer]).map((p) => p.campaignId)).toEqual(['c', 'b', 'a']);
  });
  it('opens on the newest push, and on none when the range has none', () => {
    expect(defaultPromoId([older, newest, newer])).toBe('c');
    expect(defaultPromoId([])).toBeNull();
  });
  it('does not reorder the caller’s list', () => {
    const list = [older, newest];
    defaultPromoId(list);
    expect(list.map((p) => p.campaignId)).toEqual(['a', 'c']);
  });
  it('says title, kind and when it was pushed (IST) in one line', () => {
    expect(promoOptionLabel(newer)).toBe('Newer · Course · 9 Dec 17:00');
    expect(promoOptionLabel(newest)).toBe('Newest · Page · 10 Dec 08:30');
  });
});

describe('the by-day chart', () => {
  it('rounds the axis top up to a clean number', () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(3)).toBe(3);
    expect(niceMax(7)).toBe(8);
    expect(niceMax(20)).toBe(20);
    expect(niceMax(42)).toBe(50);
    expect(niceMax(101)).toBe(120);
    expect(niceMax(900)).toBe(1000);
  });

  it('draws every day of the range, zeros as empty slots, heights as a share of the axis top', () => {
    const c = dayChart(report().byDay);
    expect(c.bars).toHaveLength(7);
    expect(c.clicksMax).toBe(20);
    expect(c.postsMax).toBe(3);
    expect(c.bars[0]).toMatchObject({ day: '2026-12-04', clicksH: 0, postsH: 0, tip: '0 clicks · 0 posts' });
    expect(c.bars[3].clicksH).toBe(1);
    expect(c.bars[3].postsH).toBe(1);
    expect(c.bars[5].clicksH).toBeCloseTo(0.5);
    expect(c.bars[1].label).toBe('Sat 5 Dec');
    expect(c.bars[2].tip).toBe('0 clicks · 1 post');
  });

  it('a report of all zeros does not divide by zero', () => {
    const c = dayChart([{ day: '2026-12-10', posts: 0, clicks: 0 }]);
    expect(c.bars[0]).toMatchObject({ clicksH: 0, postsH: 0 });
  });

  it('labels the newest day and never more labels than fit', () => {
    expect([...axisLabelIndexes(7, false)].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    const phone7 = axisLabelIndexes(7, true);
    expect(phone7.has(6)).toBe(true);
    expect(phone7.size).toBeLessThanOrEqual(5);
    const long = axisLabelIndexes(400, true);
    expect(long.has(399)).toBe(true);
    expect(long.size).toBeLessThanOrEqual(5);
    expect(axisLabelIndexes(0, false).size).toBe(0);
  });

  it('lists at most ROWS_SHOWN day × list rows and says how many were left out', () => {
    const rows = Array.from({ length: ROWS_SHOWN + 25 }, (_, i) => ({ day: '2026-12-10', listKey: `device:d${i}`, list: `D${i}`, posts: 1, clicks: 0 }));
    const s = shownRows(rows);
    expect(s.rows).toHaveLength(ROWS_SHOWN);
    expect(s.hidden).toBe(25);
    expect(shownRows(rows.slice(0, 3)).hidden).toBe(0);
  });
});

describe('the share card', () => {
  it('leads with clicks, then posts and clicks per post, then the top lists by clicks, all from the report', () => {
    const card = buildAdShareCard(report());
    expect(card.title).toBe('Diwali course');
    expect(card.kicker).toContain('4 Dec – 10 Dec 2026');
    expect(card.hero).toEqual({ value: '42', label: 'clicks' });
    expect(card.secondary).toEqual([
      { label: 'Posts', value: '12' },
      { label: 'Clicks per post', value: '3.5' },
    ]);
    expect(card.sections).toHaveLength(1);
    expect(card.sections[0].title).toBe('Top lists by clicks');
    expect(card.sections[0].numbered).toBe(true);
    expect(card.sections[0].rows).toEqual([
      { label: 'ABD', value: '30 clicks' },
      { label: 'Blue', value: '10 clicks' },
      { label: 'WhatsApp Premium Group', value: '2 clicks' },
    ]);
    expect(card.footer).toBe('Taxscan WhatsApp · Course · 7 days · IST');
  });

  it('one click reads "click", one day reads "1 day"', () => {
    const card = buildAdShareCard(report({ days: 1, totals: { posts: 1, clicks: 1, clicksPerPost: 1 }, lists: [{ listKey: 'premium', name: 'WhatsApp Premium Group', kind: 'premium', posts: 1, clicks: 1, clicksPerPost: 1 }] }));
    expect(card.hero.label).toBe('click');
    expect(card.sections[0].rows[0].value).toBe('1 click');
    expect(card.footer).toContain('1 day ·');
  });

  it('shows at most five lists, most clicks first whatever order the server sent, and none with nothing to show', () => {
    const lists = [
      ...Array.from({ length: 8 }, (_, i) => ({ listKey: `device:d${i}`, name: `Phone ${i}`, kind: 'device' as const, posts: 1, clicks: i, clicksPerPost: i })),
      { listKey: 'device:zero', name: 'Idle', kind: 'device' as const, posts: 0, clicks: 0, clicksPerPost: null },
    ];
    const top = topLists({ lists });
    expect(top).toHaveLength(5);
    expect(top.map((l) => l.clicks)).toEqual([7, 6, 5, 4, 3]);
    expect(topLists({ lists: [lists[8]] })).toEqual([]);
  });

  it('breaks a tie on clicks by posts, then by name', () => {
    const lists = [
      { listKey: 'b', name: 'Blue', kind: 'device' as const, posts: 2, clicks: 5, clicksPerPost: 2.5 },
      { listKey: 'a', name: 'ABD', kind: 'device' as const, posts: 2, clicks: 5, clicksPerPost: 2.5 },
      { listKey: 'c', name: 'White', kind: 'device' as const, posts: 4, clicks: 5, clicksPerPost: 1.25 },
    ];
    expect(topLists({ lists }).map((l) => l.name)).toEqual(['White', 'ABD', 'Blue']);
  });

  it('a very long push title is cut on the card so the card keeps its shape', () => {
    const long = 'A'.repeat(200);
    const card = buildAdShareCard(report({ promo: { ...report().promo, title: long } }));
    expect(card.title.length).toBeLessThanOrEqual(90);
    expect(card.title.endsWith('…')).toBe(true);
  });

  it('clicks per post is a dash when there were clicks counted but no post', () => {
    const card = buildAdShareCard(report({ totals: { posts: 0, clicks: 5, clicksPerPost: null }, lists: [] }));
    expect(card.secondary?.[1]).toEqual({ label: 'Clicks per post', value: '—' });
    expect(card.sections).toEqual([]);
  });

  it('there is no card for a range with nothing in it', () => {
    expect(isEmptyReport({ totals: { posts: 0, clicks: 0, clicksPerPost: null } })).toBe(true);
    expect(canShareReport(report({ totals: { posts: 0, clicks: 0, clicksPerPost: null } }))).toBe(false);
    expect(canShareReport(report())).toBe(true);
  });

  it('names the files from the range', () => {
    expect(adShareFilename({ from: '2026-12-04', to: '2026-12-10' })).toBe('taxscan-whatsapp-ad-2026-12-04-to-2026-12-10.png');
    expect(csvFallbackName({ from: '2026-12-04', to: '2026-12-10' })).toBe('taxscan-whatsapp-ad-2026-12-04-to-2026-12-10.csv');
  });
});

describe('the CSV file name', () => {
  it('reads the server’s own name from Content-Disposition', () => {
    expect(dispositionFilename('attachment; filename="taxscan-ad-acme-2026-12-04-to-2026-12-10.csv"')).toBe('taxscan-ad-acme-2026-12-04-to-2026-12-10.csv');
    expect(dispositionFilename("attachment; filename*=UTF-8''ad%20report.csv")).toBe('ad report.csv');
    expect(dispositionFilename('attachment; filename=plain.csv')).toBe('plain.csv');
    expect(dispositionFilename(null)).toBeNull();
    expect(dispositionFilename('inline')).toBeNull();
  });
});

describe('Schedule again: the time quick picks', () => {
  it('rounds a time UP to the next 5 minutes, and leaves an exact one alone', () => {
    const at = (iso: string) => Date.parse(iso);
    expect(roundUpMinutes(at('2026-12-10T12:02:10Z'), 5)).toBe(at('2026-12-10T12:05:00Z'));
    expect(roundUpMinutes(at('2026-12-10T12:05:00Z'), 5)).toBe(at('2026-12-10T12:05:00Z'));
    expect(roundUpMinutes(at('2026-12-10T12:05:01Z'), 5)).toBe(at('2026-12-10T12:10:00Z'));
  });

  it('offers In 3 hours, This evening 18:00, Tomorrow 09:00 and Tomorrow 13:00 (IST), in that order', () => {
    const picks = againQuickPicks(NOW);
    expect(picks.map((p) => p.name)).toEqual(['In 3 hours', 'This evening', 'Tomorrow 09:00', 'Tomorrow 13:00']);
    expect(picks.map((p) => p.at)).toEqual([
      '2026-12-10T17:30:00+05:30',
      '2026-12-10T18:00:00+05:30',
      '2026-12-11T09:00:00+05:30',
      '2026-12-11T13:00:00+05:30',
    ]);
    expect(picks[2].local).toBe('2026-12-11T09:00');
    expect(picks[2].when).toBe('Fri 11 Dec, 09:00');
  });

  it('"In 3 hours" is three hours from now, rounded up to the next 5 minutes', () => {
    expect(againQuickPicks(Date.parse('2026-12-10T09:02:10Z'))[0].at).toBe('2026-12-10T17:35:00+05:30'); // 14:32:10 IST + 3 h = 17:32:10 → 17:35
    expect(againQuickPicks(Date.parse('2026-12-10T09:02:10Z'))[0].local).toBe('2026-12-10T17:35');
  });

  it('leaves out "This evening" once 18:00 IST has passed, or is about to', () => {
    const after = againQuickPicks(Date.parse('2026-12-10T12:30:30Z')); // 18:00:30 IST
    expect(after.map((p) => p.key)).toEqual(['in3h', 'tomorrow9', 'tomorrow13']);
    const justBefore = againQuickPicks(Date.parse('2026-12-10T12:29:00Z')); // 17:59 IST: under the 2-minute lead
    expect(justBefore.some((p) => p.key === 'evening')).toBe(false);
    const earlier = againQuickPicks(Date.parse('2026-12-10T12:27:00Z')); // 17:57 IST
    expect(earlier.some((p) => p.key === 'evening')).toBe(true);
  });

  it('"Tomorrow" is the next IST day: 00:30 IST on the 11th is 19:00 UTC on the 10th', () => {
    const picks = againQuickPicks(Date.parse('2026-12-10T19:00:00Z'));
    expect(picks.find((p) => p.key === 'evening')?.at).toBe('2026-12-11T18:00:00+05:30');
    expect(picks.find((p) => p.key === 'tomorrow9')?.at).toBe('2026-12-12T09:00:00+05:30');
  });

  it('never offers a pick that is not in the future', () => {
    for (const hour of [0, 3, 6, 9, 12, 15, 18, 21]) {
      const now = Date.parse(`2026-12-10T${String(hour).padStart(2, '0')}:07:00Z`);
      for (const p of againQuickPicks(now)) expect(Date.parse(p.at)).toBeGreaterThan(now);
    }
  });

  it('checks a typed time in words: past, too soon, too far, or fine', () => {
    expect(customTimeProblem('2026-12-10T14:00', NOW)).toMatch(/already passed/);
    expect(customTimeProblem('2026-12-10T14:31', NOW)).toMatch(/already passed/);
    expect(customTimeProblem('2026-12-10T14:40', NOW)).toBeNull();
    expect(customTimeProblem('2026-12-24T14:00', NOW)).toBeNull();
    expect(customTimeProblem('2026-12-30T10:00', NOW)).toMatch(/within the next 14 days/);
    expect(customTimeProblem('', NOW)).toMatch(/Choose a date/);
    expect(customTimeProblem('31 Feb', NOW)).toMatch(/not a valid/);
  });
});

describe('Schedule again: quiet hours', () => {
  it('23:00 to 07:00 IST is quiet; 07:00 and 22:59 are not', () => {
    expect(inQuietHours('2026-12-11T23:00:00+05:30')).toBe(true);
    expect(inQuietHours('2026-12-11T02:30:00+05:30')).toBe(true);
    expect(inQuietHours('2026-12-11T06:59:00+05:30')).toBe(true);
    expect(inQuietHours('2026-12-11T07:00:00+05:30')).toBe(false);
    expect(inQuietHours('2026-12-11T22:59:00+05:30')).toBe(false);
  });
  it('reads the IST hour of an instant written in another offset, and says no to nonsense', () => {
    expect(inQuietHours('2026-12-10T18:00:00Z')).toBe(true); // 23:30 IST
    expect(inQuietHours('2026-12-10T12:00:00Z')).toBe(false); // 17:30 IST
    expect(inQuietHours('nope')).toBe(false);
  });
});

describe('Schedule again: where it can go', () => {
  it('lists-only is offered for a promo, shown but off for an article, and hidden when the options could not be read', () => {
    expect(listsChoice({ promo: true })).toBe('available');
    expect(listsChoice({ promo: false })).toBe('not_promo');
    expect(listsChoice(null)).toBe('hidden');
    expect(NOT_PROMO_LINE).toBe('Only courses, products and pages can be repeated on the WhatsApp lists.');
  });
});

describe('Schedule again: the lists', () => {
  const lists: AgainList[] = [
    { listKey: 'device:d1', name: 'ABD', kind: 'device', deviceId: 'd1' },
    { listKey: 'device:d2', name: 'Blue', kind: 'device', deviceId: 'd2' },
    { listKey: 'premium', name: 'WhatsApp Premium Group', kind: 'premium', deviceId: null },
  ];
  const AT = '2026-12-11T09:00:00+05:30';

  it('starts with every list ticked, and needs at least one', () => {
    const all = allListKeys(lists);
    expect(all).toEqual(['device:d1', 'device:d2', 'premium']);
    expect(listsProblem(lists, all)).toBeNull();
    expect(listsProblem(lists, [])).toBe('Choose at least one list.');
    expect(listsProblem(lists, ['gone'])).toBe('Choose at least one list.');
  });

  it('ticks and unticks without duplicates', () => {
    expect(toggleList(['device:d1'], 'device:d2', true)).toEqual(['device:d1', 'device:d2']);
    expect(toggleList(['device:d1', 'device:d2'], 'device:d1', false)).toEqual(['device:d2']);
    expect(toggleList(['device:d1'], 'device:d1', true)).toEqual(['device:d1']);
  });

  it('keeps the server’s order whatever order the ticks were made in', () => {
    expect(chosenLists(lists, ['premium', 'device:d1']).map((l) => l.name)).toEqual(['ABD', 'WhatsApp Premium Group']);
  });

  it('every list ticked asks for "all" devices plus the Premium Group', () => {
    expect(againRequestBody(lists, allListKeys(lists), AT, '')).toEqual({ deviceIds: 'all', premium: true, postFrom: AT });
  });
  it('some devices ticked names them, and the Premium Group only when ticked', () => {
    expect(againRequestBody(lists, ['device:d2'], AT, '')).toEqual({ deviceIds: ['d2'], premium: false, postFrom: AT });
    expect(againRequestBody(lists, ['device:d1', 'premium'], AT, '')).toEqual({ deviceIds: ['d1'], premium: true, postFrom: AT });
  });
  it('the Premium Group alone sends no device', () => {
    expect(againRequestBody(lists, ['premium'], AT, '')).toEqual({ deviceIds: [], premium: true, postFrom: AT });
  });
  it('a note is trimmed, sent only when typed, and never longer than the limit', () => {
    expect(againRequestBody(lists, ['premium'], AT, '  offer ends tonight  ').note).toBe('offer ends tonight');
    expect('note' in againRequestBody(lists, ['premium'], AT, '   ')).toBe(false);
    expect(againRequestBody(lists, ['premium'], AT, 'x'.repeat(300)).note).toHaveLength(AGAIN_NOTE_MAX);
  });

  it('names the lists in one phrase', () => {
    expect(listsPhrase([])).toBe('');
    expect(listsPhrase(['ABD'])).toBe('ABD');
    expect(listsPhrase(['ABD', 'Blue'])).toBe('ABD and Blue');
    expect(listsPhrase(['ABD', 'Blue', 'WhatsApp Premium Group'])).toBe('ABD, Blue and WhatsApp Premium Group');
  });
  it('the confirmation names the lists and the time', () => {
    const line = againDoneLine(['ABD', 'Blue'], AT);
    expect(line).toContain('ABD and Blue will show it from');
    expect(line).toContain('11 Dec, 09:00 IST');
    expect(againDoneLine(['A', 'B', 'C', 'D'], AT)).toContain('4 lists will show it from');
  });
});

describe('Schedule again: Everywhere opens Compose', () => {
  it('builds and reads back the query (the + of +05:30 survives)', () => {
    const q = composeQuery('cmabc123', '2026-12-11T09:00:00+05:30');
    expect(q).toEqual({ from: 'cmabc123', at: '2026-12-11T09:00:00+05:30' });
    expect(readComposeQuery(q)).toEqual(q);
  });
  it('mends a + that a hand-typed address turned into a space, and reads the first of a repeated value', () => {
    expect(readComposeQuery({ from: 'c1', at: '2026-12-11T09:00:00 05:30' })?.at).toBe('2026-12-11T09:00:00+05:30');
    expect(readComposeQuery({ from: ['c1', 'c2'], at: ['2026-12-11T09:00:00Z'] })).toEqual({ from: 'c1', at: '2026-12-11T09:00:00Z' });
  });
  it('an empty, half-there or odd query leaves Compose empty', () => {
    expect(readComposeQuery({})).toBeNull();
    expect(readComposeQuery({ from: 'c1' })).toBeNull();
    expect(readComposeQuery({ at: '2026-12-11T09:00:00Z' })).toBeNull();
    expect(readComposeQuery({ from: 'c1', at: 'tomorrow' })).toBeNull();
    expect(readComposeQuery({ from: '../etc/passwd', at: '2026-12-11T09:00:00Z' })).toBeNull();
    expect(readComposeQuery({ from: 'x'.repeat(61), at: '2026-12-11T09:00:00Z' })).toBeNull();
  });

  it('writes the time for the browser’s own clock: IST, UTC or anywhere', () => {
    expect(localInputValue('2026-12-11T09:00:00+05:30', 330)).toBe('2026-12-11T09:00');
    expect(localInputValue('2026-12-11T09:00:00+05:30', 0)).toBe('2026-12-11T03:30');
    expect(localInputValue('2026-12-11T09:00:00+05:30', -300)).toBe('2026-12-10T22:30');
    expect(localInputValue('nonsense', 330)).toBe('');
  });
  it('a time that has passed is NOT put in the field (Compose would send at once), with a sentence', () => {
    expect(schedulePrefill('2026-12-11T09:00:00+05:30', NOW, 330)).toEqual({ local: '2026-12-11T09:00', problem: null });
    const past = schedulePrefill('2026-12-10T14:00:00+05:30', NOW, 330);
    expect(past.local).toBe('');
    expect(past.problem).toMatch(/has passed/);
    expect(schedulePrefill('2026-12-10T14:30:30+05:30', NOW, 330).local).toBe(''); // under a minute ahead
    expect(schedulePrefill('2027-01-30T10:00:00+05:30', NOW, 330).problem).toMatch(/more than 14 days/);
    expect(schedulePrefill('nope', NOW, 330).problem).toMatch(/not valid/);
  });

  const copy = (over: Partial<ComposeCopy> = {}): ComposeCopy => ({
    campaignId: 'c1',
    title: 'Diwali course',
    body: 'Enrol before Friday',
    url: 'https://academy.taxscan.in/course/diwali',
    icon: null,
    target: { type: 'all' },
    socialSkip: [],
    picture: null,
    ...over,
  });
  it('fills every field from the copy, with the Post-to ticks as the unticked keys', () => {
    expect(composeFill(copy({ icon: 'https://x.in/i.png', socialSkip: ['linkedin', 'whatsapp:device:d2'], picture: { id: 'a'.repeat(64), url: '/social-images/a.jpg' } }))).toEqual({
      title: 'Diwali course',
      body: 'Enrol before Friday',
      url: 'https://academy.taxscan.in/course/diwali',
      icon: 'https://x.in/i.png',
      targetMode: 'all',
      topics: [],
      socialOff: ['linkedin', 'whatsapp:device:d2'],
      picture: { id: 'a'.repeat(64), url: '/social-images/a.jpg' },
    });
  });
  it('keeps the topics of a topic push, and says nothing about a missing picture or icon', () => {
    const f = composeFill(copy({ target: { type: 'topics', topics: ['gst', 'customs'] } }));
    expect(f.targetMode).toBe('topics');
    expect(f.topics).toEqual(['gst', 'customs']);
    expect(f.picture).toBeNull();
    expect(f.icon).toBe('');
  });
  it('does not share the copy’s arrays with the form', () => {
    const c = copy({ socialSkip: ['linkedin'], target: { type: 'topics', topics: ['gst'] } });
    const f = composeFill(c);
    f.socialOff.push('x');
    f.topics.push('y');
    expect(c.socialSkip).toEqual(['linkedin']);
    expect(c.target).toEqual({ type: 'topics', topics: ['gst'] });
  });
  it('says where the form came from, in words', () => {
    expect(copiedFromLine('Diwali course')).toBe('Copied from “Diwali course”. Review it, then press Schedule.');
  });
});

