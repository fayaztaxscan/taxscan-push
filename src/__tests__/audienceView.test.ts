import {
  buildModel,
  buildShareCard,
  changeTone,
  colHead,
  displayOrder,
  estimateSpans,
  chartLayout,
  fmtChange,
  fmtCount,
  fmtSigned,
  flowAxis,
  headlineView,
  isValidCompare,
  lineAxis,
  niceStep,
  rowChange,
  sparkValues,
  type AudienceColumn,
  type AudiencePayload,
  type AudienceRow,
  type AudienceRowKey,
} from '../../admin/src/composables/audienceView';

/**
 * The Reports → Audience screen's pure logic (admin/src/composables/audienceView.ts). The point of these tests is the lesson
 * of the Surfaces tab: weeks / months come oldest → newest, a custom range comes chosen-span FIRST, and a client that infers
 * "newest is last" renders every delta inverted. Current and base are taken ONLY from the server's `compare`.
 */

const col = (
  key: string,
  start: string,
  end: string,
  o: Partial<AudienceColumn> = {},
): AudienceColumn => ({
  key,
  label: key,
  start,
  end,
  days: 7,
  partial: false,
  estimate: false,
  partlyEstimate: false,
  ...o,
});
const row = (
  key: AudienceRowKey,
  cells: (number | null)[],
  o: Partial<AudienceRow> = {},
): AudienceRow => ({
  key,
  label: key,
  kind: 'count',
  cells,
  ...o,
});

/** Three weeks, oldest first; the newest (index 2) is the part week. Active 3000 → 2900 → 2850; compare = last COMPLETE week vs the one before. */
const weeks: AudiencePayload = {
  mode: 'weeks',
  columns: [
    col('2026-11-16', '2026-11-16', '2026-11-22'),
    col('2026-11-23', '2026-11-23', '2026-11-29'),
    col('2026-11-30', '2026-11-30', '2026-12-06', { partial: true, days: 3 }),
  ],
  compare: { current: 1, base: 0 },
  headline: {
    active: 2900,
    asOf: '2026-11-29',
    previous: 3000,
    change: -100,
    since: { change: -50, from: '2026-11-16' },
    gained: 120,
    lost: 220,
    unsubscribed: 4,
    net: -100,
    estimate: false,
  },
  rows: [
    row('active', [3000, 2900, 2850], { asOf: ['2026-11-22', '2026-11-29', '2026-12-02'] }),
    row('gained', [100, 120, 40]),
    row('lost', [60, 220, 90]),
    row('net', [40, -100, -50]),
    row('clickRate', [0.08, 0.084, null], { kind: 'percent' }),
    row('pushes', [140, 138, 60]),
  ],
  grantsDaily: [],
  promptVersions: [],
  snapshotFrom: null,
  dataFrom: '2026-06-09',
  dataThrough: '2026-12-02',
  generatedAt: '2026-12-03T05:00:00.000Z',
};

/** A custom range exactly as the server orders it: the chosen span FIRST (index 0), the earlier span SECOND (index 1). */
const rangeUp: AudiencePayload = {
  ...weeks,
  mode: 'range',
  columns: [
    col('current', '2026-11-01', '2026-11-30', { label: '1 Nov – 30 Nov 2026', days: 30 }),
    col('previous', '2026-10-02', '2026-10-31', { label: 'Previous 30 days', days: 30 }),
  ],
  compare: { current: 0, base: 1 },
  headline: {
    active: 2900,
    asOf: '2026-11-30',
    previous: 2700,
    change: 200,
    since: null,
    gained: 500,
    lost: 300,
    unsubscribed: 10,
    net: 200,
    estimate: false,
  },
  rows: [
    row('active', [2900, 2700]), // the chosen span is LARGER than the one before it: a rise
    row('gained', [500, 400]),
    row('lost', [300, 350]),
    row('net', [200, 50]),
    row('clickRate', [0.09, 0.07], { kind: 'percent' }),
  ],
};
/** The reverse: the chosen span is SMALLER than the earlier one: a fall. Same column order. */
const rangeDown: AudiencePayload = {
  ...rangeUp,
  headline: {
    ...(rangeUp.headline as NonNullable<AudiencePayload['headline']>),
    active: 2500,
    previous: 2700,
    change: -200,
  },
  rows: [
    row('active', [2500, 2700]),
    row('gained', [100, 400]),
    row('lost', [350, 300]),
    row('net', [-250, 100]),
  ],
};

const rowOf = (p: AudiencePayload, key: AudienceRowKey) =>
  p.rows.find((r) => r.key === key) as AudienceRow;

describe('rowChange — current minus base, through compare only', () => {
  it('weeks: the last complete week against the one before (a fall, NOT 2850 vs 2900)', () => {
    expect(rowChange(rowOf(weeks, 'active'), weeks.compare)).toBe(-100); // 2900 − 3000
    expect(fmtChange(-100)).toBe('▼ 100');
  });

  it('range, chosen span larger than the one before: a RISE (the order is [chosen, previous], so "newest is last" would say a fall)', () => {
    expect(rowChange(rowOf(rangeUp, 'active'), rangeUp.compare)).toBe(200); // 2900 − 2700
    expect(fmtChange(200)).toBe('▲ 200');
    // what the Surfaces tab once did: take the last column as current. Pinned as WRONG so nobody reintroduces it.
    const cells = rowOf(rangeUp, 'active').cells as number[];
    const inverted = cells[cells.length - 1] - cells[0]; // 'last minus first'
    expect(inverted).toBe(-200);
    expect(rowChange(rowOf(rangeUp, 'active'), rangeUp.compare)).not.toBe(inverted);
  });

  it('range, chosen span smaller than the one before: a FALL', () => {
    expect(rowChange(rowOf(rangeDown, 'active'), rangeDown.compare)).toBe(-200); // 2500 − 2700
    expect(fmtChange(-200)).toBe('▼ 200');
    expect(rowChange(rowOf(rangeDown, 'net'), rangeDown.compare)).toBe(-350); // −250 − 100
  });

  it('the headline change equals the active row change at the server-named columns, in every mode', () => {
    for (const p of [weeks, rangeUp, rangeDown]) {
      expect(rowChange(rowOf(p, 'active'), p.compare)).toBe(p.headline?.change);
      expect(rowOf(p, 'active').cells[p.compare.current]).toBe(p.headline?.active);
      expect(rowOf(p, 'active').cells[p.compare.base]).toBe(p.headline?.previous);
    }
  });

  it('no data on either side is null ("—"), never 0; nothing to compare is null', () => {
    expect(rowChange({ cells: [100, null] }, { current: 0, base: 1 })).toBeNull();
    expect(rowChange({ cells: [null, 100] }, { current: 0, base: 1 })).toBeNull();
    expect(rowChange(rowOf(weeks, 'clickRate'), { current: 2, base: 1 })).toBeNull(); // the part week has no click rate yet
    expect(rowChange({ cells: [5] }, { current: 0, base: -1 })).toBeNull();
    expect(rowChange({ cells: [5, 5] }, { current: 0, base: 0 })).toBeNull(); // a column is never compared with itself
    expect(rowChange({ cells: [5, 6] }, { current: -1, base: -1 })).toBeNull();
    expect(fmtChange(null)).toBe('—');
    expect(fmtCount(null)).toBe('—');
    expect(fmtCount(0)).toBe('0'); // a measured zero is not "no data"
    expect(fmtChange(0)).toBe('flat');
  });

  it('a percent row moves in percentage points, taken between the figures AS SHOWN (7.3% then 7.4% is ▲ 0.1 pts, not flat)', () => {
    expect(rowChange(rowOf(weeks, 'clickRate'), weeks.compare)).toBeCloseTo(0.004, 10);
    const shown = rowChange(
      { kind: 'percent', cells: [0.07304, 0.07361] },
      { current: 1, base: 0 },
    ); // 7.3% → 7.4%, 0.06 pts apart unrounded
    expect(fmtChange(shown, 'percent')).toBe('▲ 0.1 pts');
    expect(fmtChange(0.004, 'percent')).toBe('▲ 0.4 pts');
    expect(fmtChange(-0.02, 'percent')).toBe('▼ 2.0 pts');
    expect(fmtChange(0.0001, 'percent')).toBe('flat');
  });

  it('percent change is judged on the figures AS SHOWN in both directions: 7.3% → 7.4% moves even when the raw gap is tiny, 7.3% → 7.3% does not even when the raw gap is not', () => {
    const c = { current: 1, base: 0 };
    // raw gap 0.002 pts would read "flat", but the screen shows 7.3% then 7.4%
    expect(fmtChange(rowChange({ kind: 'percent', cells: [0.07349, 0.07351] }, c), 'percent')).toBe('▲ 0.1 pts');
    // raw gap 0.053 pts would read "▲ 0.1 pts", but the screen shows 7.3% then 7.3%
    expect(fmtChange(rowChange({ kind: 'percent', cells: [0.07251, 0.07304] }, c), 'percent')).toBe('flat');
  });
});

describe('isValidCompare / changeTone', () => {
  it('both indexes must name different real columns', () => {
    expect(isValidCompare({ current: 1, base: 0 }, 3)).toBe(true);
    expect(isValidCompare({ current: 0, base: 1 }, 2)).toBe(true);
    expect(isValidCompare({ current: 0, base: -1 }, 2)).toBe(false);
    expect(isValidCompare({ current: 2, base: 1 }, 2)).toBe(false);
    expect(isValidCompare({ current: 1, base: 1 }, 2)).toBe(false);
    expect(isValidCompare(undefined, 2)).toBe(false);
  });

  it('colour is good / bad, not up / down: more people lost is red, more subscribers is green, more notifications is neither', () => {
    expect(changeTone('active', 23)).toBe('good');
    expect(changeTone('active', -23)).toBe('bad');
    expect(changeTone('lost', 23)).toBe('bad');
    expect(changeTone('lost', -23)).toBe('good');
    expect(changeTone('lostDropped', 5)).toBe('bad');
    expect(changeTone('net', -1)).toBe('bad');
    expect(changeTone('pushes', 40)).toBe('flat');
    expect(changeTone('active', 0)).toBe('flat');
    expect(changeTone('active', null)).toBe('flat');
  });
});

describe('displayOrder — layout only: earliest period on the left, whatever order the server sent', () => {
  it('weeks and months are already chronological: unchanged', () => {
    expect(displayOrder(weeks.columns)).toEqual([0, 1, 2]);
  });
  it('a range comes chosen-first and is flipped for display, yet current / base still point at the chosen / earlier span', () => {
    expect(displayOrder(rangeUp.columns)).toEqual([1, 0]);
    const m = buildModel(rangeUp);
    expect(m.cols.map((c) => c.col.key)).toEqual(['previous', 'current']); // earlier span left, chosen span right
    expect(m.currentPos).toBe(1);
    expect(m.basePos).toBe(0);
    expect(m.cols[m.currentPos].col.key).toBe('current');
    expect(m.cols[m.currentPos].active).toBe(2900);
    expect(m.cols[m.basePos].active).toBe(2700);
    expect(m.cols[m.currentPos].isCurrent).toBe(true);
    expect(m.cols[m.basePos].isBase).toBe(true);
  });
  it('weeks: current is the second-to-last column (the part week is not compared)', () => {
    const m = buildModel(weeks);
    expect(m.currentPos).toBe(1);
    expect(m.basePos).toBe(0);
    expect(m.cols[2].col.partial).toBe(true);
    expect(m.cols[2].isCurrent).toBe(false);
  });
});

describe('headlineView', () => {
  it('reads the server headline: direction from its change, "vs previous week", since', () => {
    const h = headlineView(buildModel(weeks));
    expect(h).toMatchObject({
      active: '2,900',
      asOf: 'Sun 29 Nov',
      against: 'vs previous week',
      gained: '120',
      lost: '220',
    });
    expect(h?.change).toEqual({ text: '▼ 100', dir: 'down' });
    expect(h?.since).toEqual({ text: '▼ 50', dir: 'down', from: '16 Nov' });
  });
  it('a one-day range says "1 day", not "1 days"', () => {
    const p: AudiencePayload = {
      ...rangeUp,
      columns: [
        col('current', '2026-12-02', '2026-12-02'),
        col('previous', '2026-12-01', '2026-12-01'),
      ],
    };
    expect(headlineView(buildModel(p))?.against).toBe('vs previous 1 day');
    expect(colHead(col('previous', '2026-12-01', '2026-12-01', { label: 'Previous 1 days' }))).toBe(
      'Previous 1 day',
    );
  });
  it('range: "vs previous 30 days", a rise reads up, no "since"', () => {
    const h = headlineView(buildModel(rangeUp));
    expect(h?.against).toBe('vs previous 30 days');
    expect(h?.change).toEqual({ text: '▲ 200', dir: 'up' });
    expect(h?.since).toBeNull();
  });
  it('range, chosen span smaller: a fall', () => {
    expect(headlineView(buildModel(rangeDown))?.change).toEqual({ text: '▼ 200', dir: 'down' });
  });
  it('a null active reads "—", never 0', () => {
    const p: AudiencePayload = {
      ...weeks,
      headline: {
        ...(weeks.headline as NonNullable<AudiencePayload['headline']>),
        active: null,
        previous: null,
        change: null,
        gained: null,
        lost: null,
      },
    };
    const h = headlineView(buildModel(p));
    expect(h).toMatchObject({ active: '—', gained: '—', lost: '—', change: null });
  });
  it('no headline (nothing to compare) is null', () => {
    expect(headlineView(buildModel({ ...weeks, headline: null }))).toBeNull();
  });
});

describe('buildShareCard', () => {
  it('weeks: hero = active at the compared week with its change; Gained / Lost; all four sources in the fixed order; net, newest first', () => {
    const p: AudiencePayload = {
      ...weeks,
      rows: [
        ...weeks.rows,
        row('gainedSoftPrompt', [8, 12, 3], { label: 'New people (prompt)', parent: 'gained' }),
        row('gainedRecapture', [80, 90, 30], { label: 'Returning browsers', parent: 'gained' }),
        row('gainedRotation', [10, 15, 5], { label: 'Address renewed', parent: 'gained' }),
        row('gainedOther', [2, 3, 2], { label: 'Other', parent: 'gained' }),
      ],
    };
    const c = buildShareCard(p);
    expect(c?.title).toBe('23 Nov – 29 Nov 2026');
    expect(c?.hero).toEqual({
      value: '2,900',
      label: 'active subscribers · end of Sun 29 Nov',
      delta: { text: '▼ 100', dir: 'down' },
      deltaNote: ' vs previous week',
    });
    expect(c?.secondary).toEqual([
      { label: 'Gained', value: '120' },
      { label: 'Lost', value: '220' },
    ]);
    expect(c?.sections[0].title).toBe('Where this week’s gains came from');
    expect(c?.sections[0].rows).toEqual([
      { label: 'New people (prompt)', value: '12' },
      { label: 'Returning browsers', value: '90' },
      { label: 'Address renewed', value: '15' },
      { label: 'Other', value: '3' },
    ]);
    expect(c?.sections[1].title).toBe('Net change, last 2 weeks'); // only periods up to the compared one: never the part week
    expect(c?.sections[1].rows.map((r) => [r.label, r.value])).toEqual([
      ['23 Nov', '−100'],
      ['16 Nov', '+40'],
    ]);
    expect(c?.sections[1].rows[0].delta).toEqual({ text: '▼', dir: 'down' });
    expect(c?.note).toBeUndefined();
  });

  describe('the "where gains came from" list always carries New people (prompt), in a fixed order', () => {
    const sourcesOf = (soft: (number | null)[], recapture: number[], rotation: number[], other: number[], base: AudiencePayload = weeks) =>
      buildShareCard({
        ...base,
        rows: [
          ...base.rows,
          row('gainedSoftPrompt', soft, { label: 'New people (prompt)', parent: 'gained' }),
          row('gainedRecapture', recapture, { label: 'Returning browsers', parent: 'gained' }),
          row('gainedRotation', rotation, { label: 'Address renewed', parent: 'gained' }),
          row('gainedOther', other, { label: 'Other', parent: 'gained' }),
        ],
      })?.sections[0];
    const NAMES = ['New people (prompt)', 'Returning browsers', 'Address renewed', 'Other'];

    it('New people is listed FIRST even when it is the smallest source and the others are far bigger', () => {
      const s = sourcesOf([1, 2, 1], [900, 800, 700], [500, 400, 300], [300, 200, 100]);
      expect(s?.rows.map((r) => r.label)).toEqual(NAMES);
      expect(s?.rows[0]).toEqual({ label: 'New people (prompt)', value: '2' });
    });

    it('a zero is shown as 0 — all four rows, none dropped', () => {
      const s = sourcesOf([0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]);
      expect(s?.rows).toEqual(NAMES.map((label) => ({ label, value: '0' })));
    });

    it('the order is the legend order whatever the sizes (never sorted by value)', () => {
      expect(sourcesOf([5, 5, 5], [1, 1, 1], [9, 9, 9], [3, 3, 3])?.rows.map((r) => r.label)).toEqual(NAMES);
      expect(sourcesOf([5, 1, 5], [9, 90, 9], [3, 5, 3], [1, 2, 1])?.rows.map((r) => r.label)).toEqual(NAMES);
    });

    it('no figure at all for a source reads "—", still listed', () => {
      const s = sourcesOf([null, null, null], [90, 90, 90], [1, 1, 1], [2, 2, 2]);
      expect(s?.rows[0]).toEqual({ label: 'New people (prompt)', value: '—' });
      expect(s?.rows).toHaveLength(4);
    });

    it('a payload that carries no source rows still lists all four, under their plain names', () => {
      const s = buildShareCard(weeks)?.sections[0];
      expect(s?.rows.map((r) => r.label)).toEqual(NAMES);
      expect(s?.rows.map((r) => r.value)).toEqual(['—', '—', '—', '—']);
    });

    it('custom range: the figures come from compare.current (index 0), not the last column, and New people is still first', () => {
      const s = sourcesOf([20, 3], [100, 300], [10, 30], [5, 15], rangeUp);
      expect(s?.rows).toEqual([
        { label: 'New people (prompt)', value: '20' },
        { label: 'Returning browsers', value: '100' },
        { label: 'Address renewed', value: '10' },
        { label: 'Other', value: '5' },
      ]);
    });
  });

  it('range: the chosen span is the hero, and a rise is up (not read from the last column)', () => {
    const c = buildShareCard(rangeUp);
    expect(c?.title).toBe('1 Nov – 30 Nov 2026');
    expect(c?.hero.delta).toEqual({ text: '▲ 200', dir: 'up' });
    expect(c?.hero.deltaNote).toBe(' vs previous 30 days');
    expect(c?.sections.at(-1)?.title).toBe('Net change, this range and the one before');
    expect(c?.sections.at(-1)?.rows.map((r) => r.value)).toEqual(['+200', '+50']); // chosen first, then the earlier span
    expect(buildShareCard(rangeDown)?.hero.delta).toEqual({ text: '▼ 200', dir: 'down' });
  });

  it('an estimate period says so; a null active is "—" with no change line', () => {
    const p: AudiencePayload = {
      ...weeks,
      headline: {
        ...(weeks.headline as NonNullable<AudiencePayload['headline']>),
        active: null,
        change: null,
        asOf: null,
        estimate: true,
      },
    };
    const c = buildShareCard(p);
    expect(c?.hero.value).toBe('—');
    expect(c?.hero.delta).toBeNull();
    expect(c?.note).toMatch(/estimated/);
  });

  it('nothing to report is null', () => {
    expect(buildShareCard({ ...weeks, headline: null })).toBeNull();
  });
});

describe('axes and layout', () => {
  it('niceStep: 1 / 2 / 5 × 10^k', () => {
    expect(niceStep(300, 3)).toBe(100);
    expect(niceStep(176, 3)).toBe(100);
    expect(niceStep(60, 3)).toBe(20);
    expect(niceStep(7, 3)).toBe(5);
    expect(niceStep(0, 3)).toBe(1);
  });

  it('flowAxis: gains up, losses down on ONE scale; the zero line sits where the two extremes put it', () => {
    const a = flowAxis(
      [
        { gained: 176, lost: 40 },
        { gained: 30, lost: 237 },
        { gained: null, lost: null },
      ],
      10,
      300,
    );
    expect(a.step).toBe(100);
    expect(a.up).toBe(200);
    expect(a.down).toBe(300);
    expect(a.scale).toBeCloseTo(300 / 500, 10);
    expect(a.zeroY).toBeCloseTo(10 + 200 * a.scale, 10);
    expect(a.ticks.map((t) => t.value)).toEqual([-300, -200, -100, 0, 100, 200]);
    // the tallest bar of each kind stays inside the plot: nothing can clip
    expect(a.zeroY - 176 * a.scale).toBeGreaterThanOrEqual(10);
    expect(a.zeroY + 237 * a.scale).toBeLessThanOrEqual(310);
  });

  it('lineAxis hugs the data (not from zero) and maps higher to higher on screen', () => {
    const a = lineAxis([2819, 2842, 3062, null], 0, 150);
    expect(a).not.toBeNull();
    expect(a?.min).toBeGreaterThan(2000);
    expect(a?.max).toBeGreaterThanOrEqual(3062);
    expect((a?.y(3062) as number) < (a?.y(2819) as number)).toBe(true); // up is smaller y
    expect(lineAxis([null, null], 0, 150)).toBeNull();
    expect(lineAxis([100, 100], 0, 150)).not.toBeNull(); // flat: no divide-by-zero
  });

  it('estimateSpans: a straddling column is hatched only up to the first exact day', () => {
    const p: AudiencePayload = {
      ...weeks,
      snapshotFrom: '2026-11-26',
      columns: [
        col('a', '2026-11-16', '2026-11-22', { estimate: true }),
        col('b', '2026-11-23', '2026-11-29', { estimate: true, partlyEstimate: true }),
        col('c', '2026-11-30', '2026-12-06', { partial: true }),
      ],
    };
    const m = buildModel(p);
    const l = chartLayout(1186, 3, false);
    const spans = estimateSpans(m, l);
    expect(spans).toHaveLength(2);
    expect(spans[0].x1 - spans[0].x0).toBeCloseTo(l.colW, 6); // whole column
    expect(spans[1].part).toBe(true);
    expect(spans[1].x1 - spans[1].x0).toBeCloseTo((3 / 7) * l.colW, 6); // 23, 24, 25 Nov of 7 days
  });

  it('chartLayout: charts and table share colW; a range of two columns is capped; phones scroll rather than squeeze', () => {
    const d = chartLayout(1186, 12, false);
    expect(d.gutterL).toBe(d.labelW + d.trendW);
    expect(d.width).toBeCloseTo(1186, 6);
    expect(chartLayout(1186, 2, false).colW).toBe(170);
    const phone = chartLayout(340, 12, true);
    expect(phone.colW).toBe(36);
    expect(phone.width).toBeGreaterThan(340);
    expect(chartLayout(340, 6, true).width).toBeLessThanOrEqual(340 + 0.001); // few columns fit without scrolling
  });
});

describe('sparkValues — what the table sparklines draw', () => {
  it('drops no-data cells; counts stay from zero; level / sign rows get a floor so a small move is visible', () => {
    expect(sparkValues({ key: 'gained', kind: 'count', cells: [1, null, 3] })).toEqual([1, 3]);
    const lvl = sparkValues({ key: 'active', kind: 'count', cells: [3000, 2900, 2850] });
    expect(Math.min(...lvl)).toBeGreaterThan(0);
    expect(lvl[0]).toBeGreaterThan(lvl[2]); // still falling
    const net = sparkValues({ key: 'net', kind: 'count', cells: [40, -100, -50] });
    expect(Math.min(...net)).toBeGreaterThan(0); // negatives never go below the box
    expect(sparkValues({ key: 'gained', kind: 'count', cells: [5, null, null] })).toEqual([]); // one point is not a trend
  });
});

describe('formatting', () => {
  it('signed counts use a real minus', () => {
    expect(fmtSigned(-23)).toBe('−23');
    expect(fmtSigned(12)).toBe('+12');
    expect(fmtSigned(0)).toBe('0');
    expect(fmtSigned(null)).toBe('—');
  });
});
