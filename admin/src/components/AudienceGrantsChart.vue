<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import AudienceTip, { type Tip } from './AudienceTip.vue';
import AudienceStickyAxis from './AudienceStickyAxis.vue';
import {
  addDaysKey,
  chartLayout,
  colX,
  daysBetween,
  daysInclusive,
  fmtDay,
  niceStep,
  xOfDay,
  type AudienceModel,
  type PromptVersion,
} from '../composables/audienceView';

/**
 * Prompt grants per day: a daily column for each day people allowed notifications after our soft prompt, a step line for each prompt
 * version's average, and a vertical rule where a version began. Days before the funnel was measured (15 Oct) are a hatched blank band
 * labelled "not measured" — never zero bars. On desktop, in weeks / months mode, each day sits inside the column of the week / month
 * that holds it, so this lines up with the charts and the table; in range mode and on phones it is its own daily axis.
 */
const props = defineProps<{ model: AudienceModel; width: number; phone: boolean }>();

const PLOT_H = computed(() => (props.phone ? 110 : 130));
const AXIS_H = 24;
const aligned = computed(() => !props.phone && props.model.payload.mode !== 'range');
const layout = computed(() => chartLayout(props.width, props.model.cols.length, props.phone));

const daily = computed(() => props.model.payload.grantsDaily);
/** The days the x-axis spans (range: the chosen span; otherwise the days we have). */
const span = computed(() => {
  const p = props.model.payload;
  if (p.mode === 'range') {
    const c = p.columns[p.compare.current];
    return c ? { first: c.start, last: c.end } : null;
  }
  const d = daily.value;
  return d.length ? { first: d[0].day, last: d[d.length - 1].day } : null;
});
const nDays = computed(() => (span.value ? daysInclusive(span.value.first, span.value.last) : 0));

/** Linear axis (range mode, phones): dayW per day. */
const dayW = computed(() => {
  if (aligned.value || !nDays.value) return 0;
  if (props.phone) return Math.max(3, (props.width - layout.value.gutterL - layout.value.gutterR) / nDays.value);
  return (layout.value.n * layout.value.colW) / nDays.value;
});
const baseW = computed(() => (aligned.value ? layout.value.width : layout.value.gutterL + layout.value.gutterR + nDays.value * dayW.value));
/** On a phone the box scrolls, so the chart grows to hold a version label that would run past the newest day; elsewhere the label flips. */
const svgW = computed(() => baseW.value + (props.phone ? labelOverhang.value : 0));

function xDay(day: string): number | null {
  if (aligned.value) return xOfDay(props.model, layout.value, day);
  if (!span.value || day < span.value.first || day > span.value.last) return null;
  return layout.value.gutterL + daysBetween(span.value.first, day) * dayW.value;
}
function wDay(day: string): number {
  if (!aligned.value) return dayW.value;
  const col = props.model.cols.find((c) => day >= c.col.start && day <= c.col.end)?.col;
  return col ? layout.value.colW / daysInclusive(col.start, col.end) : 0;
}
/** Pointer x → the day under it. */
function dayAt(x: number): string | null {
  if (aligned.value) {
    for (let j = 0; j < props.model.cols.length; j++) {
      const c = props.model.cols[j].col;
      const left = colX(layout.value, j);
      if (x >= left && x < left + layout.value.colW) {
        const i = Math.floor(((x - left) / layout.value.colW) * daysInclusive(c.start, c.end));
        return addDaysKey(c.start, i);
      }
    }
    return null;
  }
  if (!span.value || !dayW.value) return null;
  const i = Math.floor((x - layout.value.gutterL) / dayW.value);
  return i >= 0 && i < nDays.value ? addDaysKey(span.value.first, i) : null;
}

// ----- measured / not measured -----
const measured = computed(() => daily.value.filter((d) => d.grants !== null) as { day: string; grants: number }[]);
const maxGrants = computed(() => Math.max(0, ...measured.value.map((d) => d.grants)));
const yStep = computed(() => niceStep(Math.max(maxGrants.value, 1), 3));
const yTop = computed(() => Math.max(Math.ceil(maxGrants.value / yStep.value) * yStep.value, yStep.value));

/** Runs of consecutive "not measured" days that have a drawable x. */
const unmeasured = computed(() => {
  const runs: { x0: number; x1: number; first: string; last: string }[] = [];
  let cur: { first: string; last: string } | null = null;
  const flush = () => {
    if (!cur) return;
    const x0 = xDay(cur.first);
    const x1 = xDay(cur.last);
    if (x0 !== null && x1 !== null) runs.push({ x0, x1: x1 + wDay(cur.last), first: cur.first, last: cur.last });
    cur = null;
  };
  for (const d of daily.value) {
    if (d.grants === null) cur = cur ? { first: cur.first, last: d.day } : { first: d.day, last: d.day };
    else flush();
  }
  flush();
  return runs;
});

// ----- versions: rules, labels, step lines -----
const versions = computed(() => props.model.payload.promptVersions);
const num = (v: number) => (v >= 10 ? String(Math.round(v)) : v >= 1 ? v.toFixed(1) : v.toFixed(2));

type Lab = { v: PromptVersion; x: number; tx: number; anchor: 'start' | 'end'; rule: boolean; line1: string; line2: string; row: number };
type RawLab = { v: PromptVersion; x: number; w: number; rule: boolean; line1: string; line2: string };
const rawLabels = computed<RawLab[]>(() => {
  const out: RawLab[] = [];
  for (const v of versions.value) {
    if (v.avgPerDay === null || v.days === 0) continue;
    const inside = xDay(v.fromDay);
    const firstMeasured = daily.value.find((d) => d.grants !== null && d.day >= v.fromDay)?.day;
    const x = inside ?? (firstMeasured ? xDay(firstMeasured) : null);
    if (x === null) continue;
    const line1 = inside !== null ? `${v.label} · ${fmtDay(v.fromDay)}` : `${v.label}`;
    const line2 = `${num(v.avgPerDay)}/day`;
    out.push({ v, x, w: Math.max(line1.length, line2.length) * 6.1 + 6, rule: inside !== null, line1, line2 });
  }
  return out;
});
const labelOverhang = computed(() => Math.max(0, ...rawLabels.value.map((l) => l.x + 4 + l.w - (baseW.value - 2))));

const labels = computed<Lab[]>(() => {
  const out: Lab[] = [];
  const placed: { a: number; b: number; row: number }[] = [];
  for (const l of rawLabels.value) {
    // The label sits right of its rule; where the box cannot grow (not a phone) it flips left of the rule rather than being cut off.
    const flip = !props.phone && l.x + 4 + l.w > svgW.value - 2;
    const a = flip ? l.x - 4 - l.w : l.x + 4;
    const b = flip ? l.x - 4 : l.x + 4 + l.w;
    // Lowest row where the text meets no other text, and where this label's rule (which runs from its row down) crosses no label above it.
    const fits = (row: number) =>
      placed.every((p) => !(p.row === row && a < p.b + 6 && b + 6 > p.a) && !(p.row >= row && l.x >= p.a - 2 && l.x <= p.b + 2));
    let row = 0;
    while (row < 2 && !fits(row)) row++;
    placed.push({ a, b, row });
    out.push({ v: l.v, x: l.x, tx: flip ? l.x - 4 : l.x + 4, anchor: flip ? 'end' : 'start', rule: l.rule, line1: l.line1, line2: l.line2, row });
  }
  return out;
});
const rows = computed(() => (labels.value.length ? Math.max(...labels.value.map((l) => l.row)) + 1 : 0));
const plotTop = computed(() => 8 + rows.value * 27);
const svgH = computed(() => plotTop.value + PLOT_H.value + AXIS_H);
const yOf = (g: number) => plotTop.value + PLOT_H.value - (g / yTop.value) * PLOT_H.value;

const steps = computed(() =>
  versions.value.flatMap((v, i) => {
    if (v.avgPerDay === null || v.days === 0) return [];
    const next = versions.value[i + 1]?.fromDay ?? null;
    const mine = measured.value.filter((d) => d.day >= v.fromDay && (next === null || d.day < next));
    if (!mine.length) return [];
    const a = mine[0].day;
    const b = mine[mine.length - 1].day;
    const x0 = xDay(a);
    const x1 = xDay(b);
    if (x0 === null || x1 === null) return [];
    return [{ key: v.key, x0, x1: x1 + wDay(b), y: yOf(v.avgPerDay) }];
  }),
);

const bars = computed(() =>
  measured.value.flatMap((d) => {
    if (d.grants <= 0) return [];
    const x = xDay(d.day);
    if (x === null) return [];
    const w = Math.max(wDay(d.day) - (wDay(d.day) > 4 ? 2 : 0.6), 0.8);
    const h = Math.max((d.grants / yTop.value) * PLOT_H.value, 1);
    return [{ day: d.day, x: x + (wDay(d.day) - w) / 2, y: plotTop.value + PLOT_H.value - h, w, h }];
  }),
);

const yTicks = computed(() => {
  const out: { v: number; y: number }[] = [];
  for (let v = 0; v <= yTop.value + 1e-9; v += yStep.value) out.push({ v, y: yOf(v) });
  return out;
});

/** x ticks: the 1st of each month on long spans, Mondays on short ones. */
const xTicks = computed(() => {
  const d = daily.value;
  if (!d.length) return [];
  const long = nDays.value > 70;
  const out: { x: number; label: string }[] = [];
  for (const { day } of d) {
    const dom = Number(day.slice(8, 10));
    const monday = new Date(`${day}T00:00:00Z`).getUTCDay() === 1;
    if (long ? dom === 1 : monday) {
      const x = xDay(day);
      if (x !== null) out.push({ x, label: long ? fmtDay(day).replace(/^1 /, '') : fmtDay(day) });
    }
  }
  return out;
});
const colLines = computed(() => (aligned.value ? props.model.cols.slice(1).map((_, i) => colX(layout.value, i + 1)) : []));

// ----- hover -----
const hoverDay = ref<string | null>(null);
const tip = ref<Tip | null>(null);
function versionOf(day: string): PromptVersion | null {
  let found: PromptVersion | null = null;
  for (const v of versions.value) if (v.fromDay <= day) found = v;
  return found;
}
function onMove(ev: PointerEvent) {
  const svg = (ev.currentTarget as Element).closest('svg') as SVGSVGElement;
  const r = svg.getBoundingClientRect();
  const day = dayAt(ev.clientX - r.left);
  if (!day) return closeTip();
  const rec = daily.value.find((d) => d.day === day);
  hoverDay.value = day;
  const v = versionOf(day);
  tip.value = {
    x: ev.clientX,
    y: ev.clientY,
    title: fmtDay(day, { weekday: true, year: true }),
    tag: rec && rec.grants === null ? 'not measured' : undefined,
    rows: rec ? (rec.grants === null ? [] : [{ label: 'Allowed the prompt', value: String(rec.grants) }]) : [],
    note: !rec
      ? 'No data for this day yet.'
      : rec.grants === null
        ? 'The prompt funnel was not recorded before 15 Oct.'
        : v && v.avgPerDay !== null
          ? `${v.label}: average ${num(v.avgPerDay)} a day.`
          : undefined,
  };
}
function closeTip() {
  hoverDay.value = null;
  tip.value = null;
}
const hoverX = computed(() => (hoverDay.value ? xDay(hoverDay.value) : null));

// phones: newest in view
const scroller = ref<HTMLElement | null>(null);
async function toNewest() {
  await nextTick();
  const el = scroller.value;
  if (el && props.phone) el.scrollLeft = el.scrollWidth;
}
onMounted(toNewest);
watch(() => [svgW.value, props.model.payload.generatedAt, props.phone], toNewest);

const summary = computed(() => {
  const v = [...versions.value].reverse().find((x) => x.avgPerDay !== null);
  return `Prompt grants per day${v && v.avgPerDay !== null ? `; ${v.label} averages ${num(v.avgPerDay)} a day` : ''}.`;
});
const hasAny = computed(() => daily.value.length > 0);
</script>

<template>
  <section class="aud-chart" :class="{ phone }">
    <div class="aud-meta" :style="phone ? undefined : { width: `${layout.gutterL - 56}px` }">
      <h3 class="aud-h">Prompt grants per day</h3>
      <p class="aud-sub">People who allowed notifications after our prompt. The lines are each version’s average a day.</p>
    </div>

    <div ref="scroller" class="aud-plot" :class="{ scrolls: phone }">
     <div class="aud-inner" :style="{ width: `${svgW}px` }">
      <AudienceStickyAxis
        v-if="phone && hasAny"
        :ticks="yTicks.map((t) => ({ y: t.y, label: String(t.v) }))"
        :width="layout.gutterL"
        :height="svgH"
      />
      <svg
        v-if="hasAny"
        :width="svgW"
        :height="svgH"
        :viewBox="`0 0 ${svgW} ${svgH}`"
        role="img"
        :aria-label="summary"
        class="aud-svg"
      >
        <defs>
          <pattern id="aud-grants-band" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(135)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(148,163,184,0.34)" stroke-width="2.5" />
          </pattern>
        </defs>

        <rect
          v-for="(u, i) in unmeasured"
          :key="`u${i}`"
          :x="u.x0"
          :y="plotTop"
          :width="Math.max(0, u.x1 - u.x0)"
          :height="PLOT_H"
          fill="url(#aud-grants-band)"
        />
        <text
          v-for="(u, i) in unmeasured.filter((r) => r.x1 - r.x0 >= 84)"
          :key="`ul${i}`"
          :x="phone ? u.x1 - 8 : (u.x0 + u.x1) / 2"
          :y="plotTop + PLOT_H / 2 + 4"
          :text-anchor="phone ? 'end' : 'middle'"
          class="band"
        >
          not measured
        </text>

        <line v-for="x in colLines" :key="`c${x}`" :x1="x" :x2="x" :y1="plotTop" :y2="plotTop + PLOT_H" stroke="#f1f5f9" stroke-width="1" />
        <g v-for="t in yTicks" :key="t.v">
          <line :x1="layout.gutterL" :x2="baseW - layout.gutterR" :y1="t.y" :y2="t.y" stroke="#e2e8f0" stroke-width="1" />
          <text v-if="!phone" :x="layout.gutterL - 8" :y="t.y + 4" text-anchor="end" class="ax">{{ t.v }}</text>
        </g>

        <rect v-for="b in bars" :key="b.day" :x="b.x" :y="b.y" :width="b.w" :height="b.h" fill="#94a3b8" shape-rendering="crispEdges" />

        <!-- version rules, labels and averages -->
        <g v-for="l in labels" :key="l.v.key">
          <line
            v-if="l.rule"
            :x1="l.x"
            :x2="l.x"
            :y1="8 + l.row * 27"
            :y2="plotTop + PLOT_H"
            stroke="#64748b"
            stroke-width="1"
          />
          <text :x="l.tx" :y="8 + l.row * 27 + 10" :text-anchor="l.anchor" class="vl">{{ l.line1 }}</text>
          <text :x="l.tx" :y="8 + l.row * 27 + 22" :text-anchor="l.anchor" class="vs">{{ l.line2 }}</text>
        </g>
        <line
          v-for="s in steps"
          :key="s.key"
          :x1="s.x0"
          :x2="s.x1"
          :y1="s.y"
          :y2="s.y"
          stroke="#0b2545"
          stroke-width="2"
          stroke-linecap="round"
        />

        <template v-for="t in xTicks" :key="`x${t.x}`">
          <line :x1="t.x" :x2="t.x" :y1="plotTop + PLOT_H" :y2="plotTop + PLOT_H + 4" stroke="#94a3b8" stroke-width="1" />
          <text :x="t.x" :y="plotTop + PLOT_H + 17" text-anchor="middle" class="ax">{{ t.label }}</text>
        </template>

        <line
          v-if="hoverX !== null"
          :x1="hoverX + wDay(hoverDay as string) / 2"
          :x2="hoverX + wDay(hoverDay as string) / 2"
          :y1="plotTop"
          :y2="plotTop + PLOT_H"
          stroke="#0b2545"
          stroke-width="1"
        />
        <rect
          :x="layout.gutterL"
          :y="plotTop"
          :width="Math.max(0, svgW - layout.gutterL - layout.gutterR)"
          :height="PLOT_H"
          fill="transparent"
          class="hit"
          @pointermove="onMove"
          @pointerleave="closeTip"
        />
      </svg>
      <p v-else class="aud-empty">No prompt data in this span.</p>
     </div>
    </div>
    <AudienceTip :tip="tip" />
  </section>
</template>

<style scoped>
.aud-chart {
  position: relative;
  margin-top: 22px;
}
.aud-meta {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 1;
  pointer-events: none;
}
.aud-h {
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: #0f172a;
}
.aud-sub {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.35;
}
.aud-plot {
  position: relative;
}
.aud-svg {
  display: block;
  overflow: visible;
  font-variant-numeric: tabular-nums;
}
.ax {
  font-size: 11px;
  fill: #64748b;
}
.band {
  font-size: 11px;
  fill: #64748b;
}
.vl {
  font-size: 11px;
  font-weight: 700;
  fill: #0f172a;
}
.vs {
  font-size: 11px;
  fill: #475569;
}
.hit {
  cursor: crosshair;
}
.aud-empty {
  margin: 6px 0;
  font-size: 12px;
  color: var(--muted);
}
.aud-chart.phone .aud-meta {
  position: static;
  margin-bottom: 4px;
}
.aud-plot.scrolls {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  padding-bottom: 2px;
}
</style>
