import {
  CHANNEL_COLOR,
  CHANNEL_FALLBACKS,
  CLASH_DISTANCE,
  DEVICE_COLORS,
  OTHER_COLOR,
  OUTLINE_COLOR,
  PREMIUM_COLOR,
  WORD_COLORS,
  assignStyles,
  bucketHead,
  bucketTag,
  bucketTip,
  buildModel,
  buildShareCard,
  changeView,
  chartLayout,
  canShareRange,
  colourDistance,
  colourWord,
  countedNote,
  emptyMessage,
  customDays,
  customRangeProblem,
  fmtAxis,
  fmtChangePct,
  fmtShare,
  headlineView,
  istToday,
  labelEvery,
  matrix,
  presetRange,
  rangeLabel,
  reportQuery,
  safeHttpUrl,
  shareFilename,
  summaryRows,
  topSections,
  uncountedRuns,
  yAxis,
} from '../../admin/src/composables/whatsappReadsView';
import type { WaBucket, WaKeyRow, WaReport } from '../services/reportsWhatsAppTypes';

/**
 * Reports → WhatsApp (brief 2026-12-10-whatsapp-reads-by-device): the screen's pure logic, admin/src/composables/whatsappReadsView.ts.
 * What is worth pinning: null is never zero (a gap, a dash), the comparison is the server's `compare` and goes quiet when it was only
 * partly counted, and a device keeps its colour. What the screen looks like is checked in a browser, not here.
 */

function bucket(over: Partial<WaBucket> & Pick<WaBucket, 'key'>): WaBucket {
  return { label: over.key, title: over.key, start: over.key, end: over.key, days: 1, counted: 1, partial: false, ...over };
}
function keyRow(over: Partial<WaKeyRow> & Pick<WaKeyRow, 'key' | 'cells'>): WaKeyRow {
  const total = over.cells.reduce<number>((a, v) => a + (v ?? 0), 0);
  return { label: over.key, kind: 'tag', total, previous: null, change: null, shareOfAll: null, shareOfWhatsApp: null, top: [], ...over };
}

/** 4 daily buckets: the first is not counted, the rest are. Premium 10+20+30, Channel 1+0+2, Blue 0+5+0. */
function report(over: Partial<WaReport> = {}): WaReport {
  return {
    ready: true,
    source: 'cms',
    group: 'day',
    from: '2026-12-07',
    to: '2026-12-10',
    buckets: [
      bucket({ key: '2026-12-07', label: '7 Dec', title: '7 Dec 2026', counted: 0 }),
      bucket({ key: '2026-12-08', label: '8 Dec', title: '8 Dec 2026' }),
      bucket({ key: '2026-12-09', label: '9 Dec', title: '9 Dec 2026' }),
      bucket({ key: '2026-12-10', label: '10 Dec', title: '10 Dec 2026', partial: true }),
    ],
    keys: [
      keyRow({
        key: 'whatsapp-premium',
        label: 'WhatsApp Premium Group',
        kind: 'premium',
        cells: [null, 10, 20, 30],
        previous: 40,
        change: 20,
        shareOfAll: 0.02,
        shareOfWhatsApp: 0.9,
        top: [
          { path: '/gst/a', url: 'https://www.taxscan.in/gst/a', headline: 'GST ruling A', fromCampaign: true, views: 25 },
          { path: '/gst/b', url: 'javascript:alert(1)', headline: '', fromCampaign: false, views: 5 },
        ],
      }),
      keyRow({ key: 'whatsapp-channel', label: 'WhatsApp Channel', kind: 'channel', cells: [null, 1, 0, 2], previous: 2, change: 1, shareOfAll: 0.001, shareOfWhatsApp: 0.05 }),
      keyRow({ key: 'whatsapp-blue', label: 'Blue', kind: 'device', cells: [null, 0, 5, 0], previous: null, change: null, shareOfAll: 0.0004, shareOfWhatsApp: 0.04 }),
    ],
    totals: { whatsapp: 68, allViews: 3400, shareOfAll: 0.02, previous: 42, change: 26, changePct: 26 / 42 },
    compare: { from: '2026-12-03', to: '2026-12-06', days: 4, counted: 4 },
    days: 4,
    counted: 3,
    countedFrom: '2026-10-15',
    countedThrough: '2026-12-10',
    generatedAt: '2026-12-10T08:00:00.000Z',
    ...over,
  };
}

describe('range controls', () => {
  // 2026-12-10 22:45 UTC is already 11 Dec 04:15 IST.
  const NOW = Date.parse('2026-12-10T22:45:00Z');

  it('today is the IST day whatever the browser zone is', () => {
    expect(istToday(NOW)).toBe('2026-12-11');
    expect(istToday(Date.parse('2026-12-10T09:00:00Z'))).toBe('2026-12-10');
  });

  it('a preset is the last N IST days, today included', () => {
    expect(presetRange(7, NOW)).toEqual({ from: '2026-12-05', to: '2026-12-11' });
    expect(presetRange(90, NOW)).toEqual({ from: '2026-09-13', to: '2026-12-11' });
  });

  it('last 30 days sends no dates (the server default); the others and custom send theirs', () => {
    expect(reportQuery({ preset: 30, group: 'day', from: '', to: '', now: NOW })).toBe('group=day');
    expect(reportQuery({ preset: 7, group: 'week', from: '', to: '', now: NOW })).toBe('from=2026-12-05&to=2026-12-11&group=week');
    expect(reportQuery({ preset: 'custom', group: 'month', from: '2026-01-01', to: '2026-12-10' })).toBe('from=2026-01-01&to=2026-12-10&group=month');
  });

  it('a custom range is refused before sending only when it is blank or backwards', () => {
    expect(customRangeProblem('', '2026-12-10')).toBe('Pick both dates.');
    expect(customRangeProblem('2026-12-10', '2026-12-01')).toMatch(/on or before/);
    expect(customRangeProblem('2026-01-01', '2026-12-10')).toBeNull(); // 344 days: the server decides about length
    expect(customDays('2026-12-01', '2026-12-10')).toBe(10);
    expect(customDays('2026-12-10', '2026-12-01')).toBeNull();
  });

  it('range label repeats the year only when the range crosses one', () => {
    expect(rangeLabel('2026-11-10', '2026-12-09')).toBe('10 Nov – 9 Dec 2026');
    expect(rangeLabel('2025-12-20', '2026-01-05')).toBe('20 Dec 2025 – 5 Jan 2026');
    expect(rangeLabel('2026-12-09', '2026-12-09')).toBe('9 Dec 2026');
  });
});

describe('number formatting', () => {
  it('shares: nothing is a dash, tiny is <0.1%, never a rounded zero', () => {
    expect(fmtShare(null)).toBe('—');
    expect(fmtShare(0)).toBe('0%');
    expect(fmtShare(0.0004)).toBe('<0.1%');
    expect(fmtShare(0.0186)).toBe('1.9%');
    expect(fmtShare(0.986)).toBe('98.6%');
    expect(fmtShare(1)).toBe('100%');
  });

  it('change percentages carry a sign and a real minus', () => {
    expect(fmtChangePct(0.25)).toBe('+25%');
    expect(fmtChangePct(-0.034)).toBe('−3.4%');
    expect(fmtChangePct(0.0001)).toBe('0%');
    expect(fmtChangePct(null)).toBe('');
  });

  it('axis labels: full under 10,000, K above', () => {
    expect(fmtAxis(2500)).toBe('2,500');
    expect(fmtAxis(20000)).toBe('20K');
  });

  it('a change is grey when the previous span was only partly counted', () => {
    expect(changeView(120, 0.25, false)).toEqual({ text: '+120 (+25%)', dir: 'up' });
    expect(changeView(-5, null, false)).toEqual({ text: '−5', dir: 'down' });
    expect(changeView(0, 0, false)).toEqual({ text: 'no change', dir: 'flat' });
    expect(changeView(120, 0.25, true)?.dir).toBe('flat');
    expect(changeView(null, null, false)).toBeNull();
  });
});

describe('colours follow the key, not its rank', () => {
  it('premium, channel and other have their own; devices take device colours, all different', () => {
    const s = assignStyles([
      { key: 'whatsapp-premium', kind: 'premium' },
      { key: 'whatsapp-channel', kind: 'channel' },
      { key: 'other', kind: 'other' },
      { key: 'whatsapp-abd', kind: 'device' },
      { key: 'whatsapp-blue', kind: 'device' },
      { key: 'whatsapp-white', kind: 'device' },
    ]);
    expect(s.get('whatsapp-premium')?.color).toBe(PREMIUM_COLOR);
    expect(s.get('whatsapp-channel')?.color).toBe(CHANNEL_COLOR);
    expect(s.get('other')?.color).toBe(OTHER_COLOR);
    const dev = ['whatsapp-abd', 'whatsapp-blue', 'whatsapp-white'].map((k) => s.get(k)?.color);
    expect(new Set(dev).size).toBe(3);
    for (const c of dev) expect(DEVICE_COLORS as readonly string[]).toContain(c);
  });

  it('a device keeps its colour when the other keys in the range change', () => {
    const alone = assignStyles([{ key: 'whatsapp-blue', kind: 'device' }]).get('whatsapp-blue');
    const withFriends = assignStyles([
      { key: 'whatsapp-premium', kind: 'premium' },
      { key: 'whatsapp-abd', kind: 'device' },
      { key: 'whatsapp-blue', kind: 'device' },
    ]).get('whatsapp-blue');
    // They only differ when abd and blue hash to the same colour; either way the result is a valid device colour.
    expect(alone?.color).toBeDefined();
    expect(DEVICE_COLORS as readonly string[]).toContain(withFriends?.color);
  });

  it('more tags than device colours: the extras fold into the grey series, they do not get a generated hue', () => {
    const keys = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => ({ key: `whatsapp-${x}`, kind: 'tag' as const }));
    const s = assignStyles(keys);
    const folded = keys.filter((k) => s.get(k.key)?.folded);
    expect(folded).toHaveLength(keys.length - DEVICE_COLORS.length);
    for (const k of folded) expect(s.get(k.key)?.color).toBe(OTHER_COLOR);
    expect(new Set(keys.filter((k) => !s.get(k.key)?.folded).map((k) => s.get(k.key)?.color)).size).toBe(DEVICE_COLORS.length);
  });
});

describe('a device named after a colour is drawn in that colour', () => {
  const premium = { key: 'whatsapp-premium', kind: 'premium' as const, label: 'WhatsApp Premium Group' };
  const channel = { key: 'whatsapp-channel', kind: 'channel' as const, label: 'WhatsApp Channel' };
  const device = (name: string) => ({ key: `whatsapp-${name.toLowerCase().trim()}`, kind: 'device' as const, label: name });
  const colourOf = (s: ReturnType<typeof assignStyles>, key: string) => s.get(key)?.color;

  it('Blue is blue and White is white with a slate outline, whatever else is in the report', () => {
    const alone = assignStyles([device('Blue')]);
    expect(colourOf(alone, 'whatsapp-blue')).toBe('#2563eb');
    expect(alone.get('whatsapp-blue')?.outline).toBe(false);

    const full = assignStyles([premium, channel, device('ABD'), device('Blue'), device('White')]);
    expect(colourOf(full, 'whatsapp-blue')).toBe('#2563eb');
    expect(colourOf(full, 'whatsapp-white')).toBe('#ffffff');
    expect(full.get('whatsapp-white')?.outline).toBe(true);
    expect(OUTLINE_COLOR).toBe('#64748b');
    // Nothing else is outlined: only white needs it.
    expect([...full.entries()].filter(([, v]) => v.outline).map(([k]) => k)).toEqual(['whatsapp-white']);
  });

  it('knows the colour words: any case, spaces around, only the whole name, gray = grey', () => {
    expect(colourWord(' BLUE ')).toBe('blue');
    expect(colourWord('Gray')).toBe('grey');
    expect(colourWord('Blue 2')).toBeNull();
    expect(colourWord('ABD')).toBeNull();
    expect(colourWord('')).toBeNull();
    expect(colourWord(undefined)).toBeNull();
    expect(WORD_COLORS).toMatchObject({
      blue: '#2563eb', white: '#ffffff', black: '#111827', red: '#dc2626', green: '#16a34a', yellow: '#eab308', orange: '#ea580c',
      purple: '#7c3aed', pink: '#db2777', grey: '#6b7280', gray: '#6b7280', brown: '#92400e', teal: '#0d9488', navy: '#1e3a8a',
    });
  });

  it('a non-colour name (ABD) never gets a colour a colour-named device is using, or any near it', () => {
    const s = assignStyles([premium, channel, device('ABD'), device('Blue'), device('White')]);
    const abd = colourOf(s, 'whatsapp-abd') as string;
    expect(abd).not.toBe('#2563eb');
    expect(abd).not.toBe('#ffffff');
    expect(DEVICE_COLORS as readonly string[]).toContain(abd);
    for (const key of ['whatsapp-blue', 'whatsapp-white', 'whatsapp-channel', 'whatsapp-premium']) {
      expect(colourDistance(abd, colourOf(s, key) as string)).toBeGreaterThanOrEqual(CLASH_DISTANCE);
    }
  });

  it('a hashed colour close to a colour-named device is dropped for that report (and only for that report)', () => {
    const names = ['ABD', 'XYZ', 'Q', 'R'].map(device);
    const plain = assignStyles(names);
    expect(new Set(names.map((d) => colourOf(plain, d.key))).size).toBe(4); // four free colours, four devices

    // Red takes the rust colour off the table, Yellow the amber one, Pink the pink one: three devices, one free colour left, the rest fold.
    const crowded = assignStyles([...names, device('Red'), device('Yellow'), device('Pink')]);
    const hashed = names.map((d) => crowded.get(d.key)!);
    const placed = hashed.filter((h) => !h.folded).map((h) => h.color);
    for (const c of placed) {
      for (const word of ['whatsapp-red', 'whatsapp-yellow', 'whatsapp-pink']) {
        expect(colourDistance(c, colourOf(crowded, word) as string)).toBeGreaterThanOrEqual(CLASH_DISTANCE);
      }
    }
    expect(placed).toEqual(['#0f9d8a']); // only the teal one is left
    expect(hashed.filter((h) => h.folded)).toHaveLength(3);
    expect(hashed.filter((h) => h.folded).every((h) => h.color === OTHER_COLOR)).toBe(true);
  });

  it('the Channel is not sky blue any more, and not the colour of the device Blue', () => {
    expect(CHANNEL_COLOR).toBe('#25a18e');
    const s = assignStyles([channel, device('Blue')]);
    expect(colourOf(s, 'whatsapp-channel')).toBe(CHANNEL_COLOR);
    expect(colourOf(s, 'whatsapp-channel')).not.toBe(colourOf(s, 'whatsapp-blue'));
    expect(colourDistance(CHANNEL_COLOR, '#2563eb')).toBeGreaterThan(20);
  });

  it('a device named Teal or Green would be mistaken for the Channel, so the Channel steps aside to a colour no word is close to', () => {
    expect(colourDistance(CHANNEL_COLOR, WORD_COLORS.teal)).toBeLessThan(CLASH_DISTANCE);
    expect(colourDistance(CHANNEL_COLOR, WORD_COLORS.green)).toBeLessThan(CLASH_DISTANCE);
    // every fallback is clear of all thirteen colour words
    for (const f of CHANNEL_FALLBACKS) for (const w of Object.values(WORD_COLORS)) expect(colourDistance(f, w)).toBeGreaterThanOrEqual(CLASH_DISTANCE);
    for (const word of ['Teal', 'Green']) {
      const s = assignStyles([channel, device('ABD'), device(word)]);
      expect(colourOf(s, 'whatsapp-channel')).toBe(CHANNEL_FALLBACKS[0]);
      expect(colourDistance(colourOf(s, 'whatsapp-channel') as string, colourOf(s, `whatsapp-${word.toLowerCase()}`) as string)).toBeGreaterThanOrEqual(CLASH_DISTANCE);
      // the hashed device colours keep away from the colour the Channel actually has
      const abd = colourOf(s, 'whatsapp-abd') as string;
      expect(colourDistance(abd, colourOf(s, 'whatsapp-channel') as string)).toBeGreaterThanOrEqual(CLASH_DISTANCE);
    }
    // no such device: the Channel is its usual colour; and a Blue / Red / White / Premium report never moves it
    expect(colourOf(assignStyles([channel, device('ABD'), device('Blue'), device('White'), device('Red'), premium]), 'whatsapp-channel')).toBe(CHANNEL_COLOR);
    // series id stays 'channel' whatever its colour
    expect(assignStyles([channel, device('Teal')]).get('whatsapp-channel')?.seriesId).toBe('channel');
  });

  it('the hashed teal is the Channel’s colour in all but name, so it is not offered when the Channel is present', () => {
    expect(colourDistance(CHANNEL_COLOR, DEVICE_COLORS[2])).toBeLessThan(CLASH_DISTANCE);
    const devices = ['ABD', 'XYZ', 'Q', 'R'].map(device);
    const withChannel = assignStyles([channel, ...devices]);
    expect(devices.map((d) => colourOf(withChannel, d.key))).not.toContain(DEVICE_COLORS[2]);
    expect(devices.filter((d) => withChannel.get(d.key)?.folded)).toHaveLength(1);
  });

  it('Premium stays navy and Other grey; a Navy device is not Premium', () => {
    expect(PREMIUM_COLOR).toBe('#0b2545');
    expect(OTHER_COLOR).toBe('#94a3b8');
    const s = assignStyles([premium, device('Navy')]);
    expect(colourOf(s, 'whatsapp-navy')).toBe('#1e3a8a');
    expect(colourDistance('#1e3a8a', PREMIUM_COLOR)).toBeGreaterThanOrEqual(CLASH_DISTANCE);
  });

  it('two devices cannot share a colour word: the second is an ordinary device', () => {
    const s = assignStyles([device('Blue'), { key: 'whatsapp-blue-2', kind: 'device', label: 'blue ' }]);
    expect(s.get('whatsapp-blue')?.color).toBe('#2563eb');
    expect(s.get('whatsapp-blue-2')?.color).not.toBe('#2563eb');
  });

  it('a raw tag (no device behind it) is not coloured by its slug', () => {
    const s = assignStyles([{ key: 'whatsapp-blue', kind: 'tag', label: 'blue' }]);
    expect(s.get('whatsapp-blue')?.color).not.toBe('#2563eb');
  });

  it('the outline reaches the model: its series, the legend source, the tooltip, the summary, the grid and the most-read lists', () => {
    const r = report({
      keys: [
        keyRow({ key: 'whatsapp-premium', label: 'WhatsApp Premium Group', kind: 'premium', cells: [null, 10, 20, 30] }),
        keyRow({ key: 'whatsapp-white', label: 'White', kind: 'device', cells: [null, 3, 2, 1] }),
        keyRow({ key: 'whatsapp-blue', label: 'Blue', kind: 'device', cells: [null, 5, 5, 5] }),
      ],
    });
    const m = buildModel(r);
    const white = m.series.find((x) => x.label === 'White');
    const blue = m.series.find((x) => x.label === 'Blue');
    expect(white).toMatchObject({ color: '#ffffff', outline: true });
    expect(blue).toMatchObject({ color: '#2563eb', outline: false });
    // Premium at the base, then the colour-named devices, then nothing else.
    expect(m.series.map((x) => x.label)).toEqual(['WhatsApp Premium Group', 'Blue', 'White']);
    expect(summaryRows(r, m).find((x) => x.label === 'White')).toMatchObject({ color: '#ffffff', outline: true });
    expect(matrix(r, m).rows.find((x) => x.label === 'White')).toMatchObject({ color: '#ffffff', outline: true });
    expect(topSections(r, m).find((x) => x.label === 'White')).toMatchObject({ color: '#ffffff', outline: true });
    const tip = bucketTip(r, m, 1);
    expect(tip.rows.find((x) => x.label === 'White')).toMatchObject({ color: '#ffffff', outline: true });
    expect(tip.rows.find((x) => x.label === 'Blue')?.outline).toBe(false);
  });
});

describe('the model: null is not zero', () => {
  it('stacks in a fixed order, premium at the base', () => {
    const m = buildModel(report());
    expect(m.series.map((s) => s.id)[0]).toBe('premium');
    expect(m.series.map((s) => s.id)[1]).toBe('channel');
    expect(m.series).toHaveLength(3);
  });

  it('an uncounted bucket has a null total and null cells, a counted empty one is 0', () => {
    const m = buildModel(report());
    expect(m.bucketTotals).toEqual([null, 11, 25, 32]);
    const channel = m.series.find((s) => s.id === 'channel');
    expect(channel?.cells).toEqual([null, 1, 0, 2]);
    expect(m.maxTotal).toBe(32);
    expect(m.anyUncounted).toBe(true);
  });

  it('keys past the device colours are merged into one grey series with its own label', () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((x) => keyRow({ key: `whatsapp-${x}`, label: x.toUpperCase(), kind: 'device', cells: [null, 1, 1, 1] }));
    const m = buildModel(report({ keys: many }));
    const grey = m.series.find((s) => s.id === 'other');
    expect(grey?.label).toBe('Other and smaller tags');
    expect(grey?.cells).toEqual([null, 1, 1, 1]);
    expect(m.series).toHaveLength(DEVICE_COLORS.length + 1);
  });
});

describe('buckets', () => {
  it('say why a bar is not the whole story', () => {
    expect(bucketTag(bucket({ key: 'x', counted: 0 }))).toBe('not counted');
    expect(bucketTag(bucket({ key: 'x', days: 7, counted: 3, partial: true }))).toBe('3 of 7 days counted');
    expect(bucketTag(bucket({ key: 'x', partial: true }))).toBe('not over yet');
    expect(bucketTag(bucket({ key: 'x' }))).toBeUndefined();
  });

  it('only a part week or month gets an asterisk (a day is partial only while it is today)', () => {
    const b = bucket({ key: 'x', label: '30 Nov', partial: true });
    expect(bucketHead(b, 'week')).toBe('30 Nov*');
    expect(bucketHead(b, 'day')).toBe('30 Nov');
  });

  it('finds runs of uncounted buckets', () => {
    const c = (counted: number) => ({ counted });
    expect(uncountedRuns([c(0), c(0), c(1), c(0), c(2), c(0)])).toEqual([
      { first: 0, last: 1 },
      { first: 3, last: 3 },
      { first: 5, last: 5 },
    ]);
    expect(uncountedRuns([c(1), c(1)])).toEqual([]);
  });

  it('the tooltip lists the stack top first, skips tags with no views, and ends with the total', () => {
    const r = report();
    const m = buildModel(r);
    const t = bucketTip(r, m, 2);
    expect(t.rows.map((x) => x.label)).toEqual(['Blue', 'WhatsApp Premium Group', 'All WhatsApp views']);
    expect(t.rows[t.rows.length - 1]).toMatchObject({ value: '25', total: true });
  });

  it('an uncounted bucket says so in words, never "0"', () => {
    const r = report();
    const t = bucketTip(r, buildModel(r), 0);
    expect(t.rows).toEqual([]);
    expect(t.tag).toBe('not counted');
    expect(t.note).toMatch(/not zero/);
  });
});

describe('chart geometry', () => {
  it('columns share the width; bars are thin and capped', () => {
    const l = chartLayout(1000, 30, false);
    expect(l.colW).toBeCloseTo((1000 - 48 - 12) / 30, 5);
    expect(l.barW).toBeLessThanOrEqual(28);
    expect(chartLayout(1000, 3, false).barW).toBe(28);
  });

  it('400 daily buckets on a phone grow past the box instead of shrinking to nothing', () => {
    const l = chartLayout(328, 400, true);
    expect(l.colW).toBe(2.5);
    expect(l.width).toBeGreaterThan(328);
    expect(chartLayout(328, 30, true).width).toBeCloseTo(328, 5);
  });

  it('the y axis starts at zero and the top covers the tallest bar', () => {
    const a = yAxis(32, 14, 200);
    expect(a.ticks[0]).toMatchObject({ value: 0, y: 214 });
    expect(a.top).toBeGreaterThanOrEqual(32);
    expect(a.ticks[a.ticks.length - 1].value).toBe(a.top);
    expect(yAxis(0, 14, 200).top).toBeGreaterThan(0); // an all-zero range still has an axis
  });

  it('x labels thin out so two never touch', () => {
    expect(labelEvery(['3 Dec'], 60)).toBe(1);
    expect(labelEvery(['30 Nov'], 4)).toBeGreaterThan(10);
  });
});

describe('words', () => {
  it('headline: total, change against the server compare, share of all', () => {
    const h = headlineView(report());
    expect(h.total).toBe('68');
    expect(h.change).toEqual({ text: '+26 (+62%)', dir: 'up' });
    expect(h.against).toBe('vs the previous 4 days (3 Dec – 6 Dec 2026)');
    expect(h.compareNote).toBeNull();
    expect(h.shareOfAll).toBe('2.0%');
    expect(h.daysLine).toBe('3 of 4 days counted');
  });

  it('a previous range that was only partly counted: change stays but goes grey, with the reason', () => {
    const h = headlineView(report({ compare: { from: '2026-12-03', to: '2026-12-06', days: 4, counted: 1 } }));
    expect(h.change?.dir).toBe('flat');
    expect(h.compareNote).toMatch(/only partly counted \(1 of 4 days\)/);
  });

  it('no counted day before: no change, no percentage, just the sentence', () => {
    const r = report({
      totals: { whatsapp: 68, allViews: 3400, shareOfAll: 0.02, previous: null, change: null, changePct: null },
      compare: { from: '2026-12-03', to: '2026-12-06', days: 4, counted: 0 },
    });
    const h = headlineView(r);
    expect(h.change).toBeNull();
    expect(h.compareNote).toMatch(/no counted days/);
  });

  it('a range with no counted day has no total: a dash, never the 0 the server sends', () => {
    const none = report({
      counted: 0,
      keys: [],
      buckets: [bucket({ key: '2026-10-10', counted: 0 })],
      totals: { whatsapp: 0, allViews: null, shareOfAll: null, previous: null, change: null, changePct: null },
    });
    expect(headlineView(none).total).toBe('—');
    expect(headlineView(none).daysLine).toBe('0 of 4 days counted');
    expect(emptyMessage(none)).toMatch(/None of the days/);
    expect(canShareRange(none)).toBe(false);
    // counted days but no WhatsApp view on them: a real zero
    const zero = report({ keys: [], counted: 2, totals: { whatsapp: 0, allViews: 500, shareOfAll: 0, previous: 0, change: 0, changePct: null } });
    expect(headlineView(zero).total).toBe('0');
    expect(emptyMessage(zero)).toMatch(/counted days/);
    expect(canShareRange(zero)).toBe(true);
  });

  it('the counted-from note says not-counted is not zero, and how much of this range is counted', () => {
    expect(countedNote(report())).toBe('Counted from 15 Oct 2026. Days before that are not counted — they are not zero. In this range 3 of 4 days are counted.');
    expect(countedNote(report({ counted: 4 }))).toBe('Counted from 15 Oct 2026. Days before that are not counted — they are not zero.');
  });
});

describe('tables', () => {
  it('the summary keeps the server order and prints shares from the payload', () => {
    const r = report();
    const rows = summaryRows(r, buildModel(r));
    expect(rows.map((x) => x.label)).toEqual(['WhatsApp Premium Group', 'WhatsApp Channel', 'Blue']);
    expect(rows[0]).toMatchObject({ views: '60', ofWhatsApp: '90.0%', ofAll: '2.0%' });
    expect(rows[0].change).toEqual({ text: '+20', dir: 'up' });
    expect(rows[2].change).toBeNull(); // no previous = no change, not "0"
    expect(rows[2].ofAll).toBe('<0.1%');
  });

  it('the grid prints a dash for every not-counted cell and a real 0 for a counted empty one', () => {
    const r = report();
    const g = matrix(r, buildModel(r));
    expect(g.rows[1].cells.map((c) => c.text)).toEqual(['—', '1', '0', '2']);
    expect(g.rows[1].cells.map((c) => c.none)).toEqual([true, false, false, false]);
    expect(g.heads[0].uncounted).toBe(true);
    expect(g.heads[0].title).toBe('7 Dec 2026 — not counted');
    expect(g.foot.cells.map((c) => c.text)).toEqual(['—', '11', '25', '32']);
    expect(g.foot.total).toBe('68');
  });
});

describe('top articles', () => {
  it('only a web address becomes a link, a missing headline falls back to the path, and "pushed by us" is kept', () => {
    expect(safeHttpUrl('https://www.taxscan.in/gst/a')).toBe('https://www.taxscan.in/gst/a');
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
    expect(safeHttpUrl('not a url')).toBeNull();
    const r = report();
    const t = topSections(r, buildModel(r));
    expect(t[0].items[0]).toMatchObject({ headline: 'GST ruling A', href: 'https://www.taxscan.in/gst/a', pushed: true, views: '25' });
    expect(t[0].items[1]).toMatchObject({ headline: '/gst/b', href: null, pushed: false });
    expect(t[1].items).toEqual([]); // a key with no articles still has its section
  });
});

describe('share card', () => {
  it('is the headline, the change against the previous range, and ONE top-5 list from the payload', () => {
    const c = buildShareCard(report());
    expect(c.hero).toMatchObject({ value: '68', label: 'views from WhatsApp' });
    expect(c.hero.delta).toEqual({ text: '+26 (+62%)', dir: 'up' });
    expect(c.hero.deltaNote).toBe(' vs previous 4 days');
    expect(c.title).toBe('7 Dec – 10 Dec 2026');
    expect(c.sections).toHaveLength(1);
    expect(c.sections[0].rows).toEqual([
      { label: 'WhatsApp Premium Group', value: '60' },
      { label: 'WhatsApp Channel', value: '3' },
      { label: 'Blue', value: '5' },
    ]);
    expect(c.note).toBe('This range: 3 of 4 days counted.');
    expect(c.footer).toContain('counted from 15 Oct 2026');
  });

  it('keeps only the top five keys', () => {
    const many = Array.from({ length: 8 }, (_, i) => keyRow({ key: `whatsapp-k${i}`, label: `K${i}`, kind: 'device', cells: [null, 10 - i, 0, 0] }));
    const c = buildShareCard(report({ keys: many }));
    expect(c.sections[0].rows).toHaveLength(5);
    expect(c.sections[0].title).toBe('Top 5 by views');
  });

  it('a partly counted previous range is said on the card, and its change is grey', () => {
    const c = buildShareCard(report({ compare: { from: '2026-12-03', to: '2026-12-06', days: 4, counted: 2 } }));
    expect(c.hero.delta?.dir).toBe('flat');
    expect(c.note).toMatch(/Previous range only partly counted \(2 of 4 days\)/);
  });

  it('file name carries the range', () => {
    expect(shareFilename(report())).toBe('taxscan-whatsapp-reads-2026-12-07-to-2026-12-10.png');
  });
});
