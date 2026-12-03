<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import AudienceTip, { type Tip, type TipRow } from './AudienceTip.vue';
import AudienceStickyAxis from './AudienceStickyAxis.vue';
import {
  GAIN_SERIES,
  LOSS_SERIES,
  NET_COLOR,
  chartLayout,
  colHead,
  colTitle,
  colX,
  estimateSpans,
  flowAxis,
  fmtCount,
  fmtDay,
  fmtSigned,
  roundedEndPath,
  rowLabel,
  snapshotX,
  type AudienceModel,
  type ViewColumn,
} from '../composables/audienceView';

/**
 * Gained vs lost on ONE axis — the new idea on this screen. Gains go up from a zero line, stacked by where they came from (new people
 * from the prompt sit on the zero line, so that slice is comparable week to week); losses go down, stacked as "Unsubscribed" (the
 * reader chose) over "Dropped by the browser"; a navy dot is the net. A run of dots below the line is a shrinking base.
 *
 * The box never clips: the axis is sized from the tallest gain and the tallest loss, the plot has headroom for the end tick labels, and
 * the tooltip is `position: fixed` and clamped to the viewport. On a phone the box scrolls sideways when there are more than ~8 columns,
 * with the newest column scrolled into view.
 */
const props = defineProps<{ model: AudienceModel; width: number; phone: boolean }>();

const PLOT_TOP = 18;
const AXIS_H = 26;
const plotH = computed(() => (props.phone ? 200 : 240));
const svgH = computed(() => PLOT_TOP + plotH.value + AXIS_H);
const layout = computed(() => chartLayout(props.width, props.model.cols.length, props.phone));
const axis = computed(() => flowAxis(props.model.cols, PLOT_TOP, plotH.value));
const barW = computed(() => Math.min(layout.value.colW * 0.56, 36));

type Seg = { key: string; color: string; d: string; v: number };
type Stack = { pos: number; segs: Seg[]; net: { cx: number; cy: number; v: number } | null; empty: boolean; cx: number };

/** Segments of one column. The base segment sits on the zero line; each next one has a 2 px gap of surface colour; only the outer end is rounded. */
function stackOf(c: ViewColumn, pos: number): Stack {
  const a = axis.value;
  const cx = colX(layout.value, pos) + layout.value.colW / 2;
  const x = cx - barW.value / 2;
  const segs: Seg[] = [];
  const build = (list: readonly { key: string; color: string; value: number | null }[], dir: 1 | -1) => {
    let cum = 0;
    const present = list.filter((s) => s.value !== null && s.value > 0);
    present.forEach((s, i) => {
      const h = Math.max((s.value as number) * a.scale, 1.5);
      const gap = i > 0 && h > 4 ? 2 : 0;
      const y0 = a.zeroY - dir * (cum + gap);
      const y1 = a.zeroY - dir * (cum + h);
      segs.push({ key: s.key, color: s.color, d: roundedEndPath(x, y0, y1, barW.value, i === present.length - 1 ? 4 : 0), v: s.value as number });
      cum += h;
    });
  };
  build(GAIN_SERIES.map((s) => ({ key: s.key, color: s.color, value: c.gains[s.key] })), 1);
  build(LOSS_SERIES.map((s) => ({ key: s.key, color: s.color, value: c.losses[s.key] })), -1);
  return {
    pos,
    cx,
    segs,
    empty: c.gained === null && c.lost === null,
    net: c.net === null ? null : { cx, cy: a.zeroY - c.net * a.scale, v: c.net },
  };
}
const stacks = computed(() => props.model.cols.map((c, i) => stackOf(c, i)));

const spans = computed(() => estimateSpans(props.model, layout.value));
const exactX = computed(() => snapshotX(props.model, layout.value));
const estimateCols = computed(() => new Set(props.model.cols.map((c, i) => (c.col.estimate ? i : -1)).filter((i) => i >= 0)));

const labelEvery = computed(() => {
  const longest = Math.max(1, ...props.model.cols.map((c) => colHead(c.col).length));
  return Math.max(1, Math.ceil((longest * 5.8 + 8) / layout.value.colW));
});
const showLabel = (pos: number) => (props.model.cols.length - 1 - pos) % labelEvery.value === 0;

// Legend: the server's own row names, ordered as the chart is (top of the stack first).
const legend = computed(() => {
  const m = props.model;
  const gains = [...GAIN_SERIES].reverse().map((s) => ({ color: s.color, label: rowLabel(m, s.row, s.row), dot: false }));
  const losses = LOSS_SERIES.map((s) => ({ color: s.color, label: rowLabel(m, s.row, s.row), dot: false }));
  return { gains, losses, net: { color: NET_COLOR, label: rowLabel(m, 'net', 'Net change'), dot: true } };
});

const hover = ref<number | null>(null);
const tip = ref<Tip | null>(null);
function openTip(pos: number, ev: Event) {
  const c = props.model.cols[pos];
  const m = props.model;
  const r = (ev.currentTarget as Element).getBoundingClientRect();
  const x = ev instanceof PointerEvent ? ev.clientX : r.left + r.width / 2;
  const y = ev instanceof PointerEvent ? ev.clientY : r.top + r.height / 2;
  hover.value = pos;
  const tag = c.col.estimate ? (c.col.partlyEstimate ? 'part estimate' : 'estimate') : undefined;
  if (c.gained === null && c.lost === null) {
    tip.value = { x, y, title: colTitle(c.col, m.payload.mode), tag, rows: [], note: 'No data for this period.' };
    return;
  }
  const rows: TipRow[] = [{ label: rowLabel(m, 'gained', 'Gained'), value: fmtCount(c.gained) }];
  for (const s of [...GAIN_SERIES].reverse()) rows.push({ label: rowLabel(m, s.row, s.row), value: fmtCount(c.gains[s.key]), color: s.color, indent: true });
  rows.push({ label: rowLabel(m, 'lost', 'Lost'), value: fmtCount(c.lost), total: true });
  for (const s of LOSS_SERIES) rows.push({ label: rowLabel(m, s.row, s.row), value: fmtCount(c.losses[s.key]), color: s.color, indent: true });
  rows.push({ label: rowLabel(m, 'net', 'Net change'), value: fmtSigned(c.net), color: NET_COLOR, shape: 'dot', total: true });
  tip.value = {
    x,
    y,
    title: colTitle(c.col, m.payload.mode),
    tag,
    rows,
    note: c.col.partial ? `Part ${m.unit}: data runs through ${m.payload.dataThrough ? fmtDay(m.payload.dataThrough) : 'yesterday'}.` : undefined,
  };
}
function closeTip() {
  hover.value = null;
  tip.value = null;
}

// Phones: when the box scrolls, start at the newest column.
const scroller = ref<HTMLElement | null>(null);
async function toNewest() {
  await nextTick();
  const el = scroller.value;
  if (el && props.phone) el.scrollLeft = el.scrollWidth;
}
onMounted(toNewest);
watch(() => [layout.value.width, props.model.payload.generatedAt, props.phone], toNewest);

const summary = computed(() => {
  const m = props.model;
  const c = m.cols[m.currentPos];
  return c ? `Gained and lost by ${m.unit}. ${colTitle(c.col, m.payload.mode)}: gained ${fmtCount(c.gained)}, lost ${fmtCount(c.lost)}, net ${fmtSigned(c.net)}.` : 'Gained and lost';
});
</script>

<template>
  <section class="aud-chart" :class="{ phone }">
    <div class="aud-meta" :style="phone ? undefined : { width: `${layout.gutterL - 56}px` }">
      <h3 class="aud-h">Gained and lost</h3>
      <p class="aud-sub">Gains go up, losses go down, on one scale. The dot is the net.</p>
      <ul class="legend" aria-label="Key">
        <li v-for="s in legend.gains" :key="s.label"><i :style="{ backgroundColor: s.color }" />{{ s.label }}</li>
        <li class="gap" aria-hidden="true" />
        <li v-for="s in legend.losses" :key="s.label"><i :style="{ backgroundColor: s.color }" />{{ s.label }}</li>
        <li class="gap" aria-hidden="true" />
        <li><i class="dot" :style="{ backgroundColor: legend.net.color }" />{{ legend.net.label }}</li>
      </ul>
    </div>

    <div ref="scroller" class="aud-plot" :class="{ scrolls: phone }">
     <div class="aud-inner" :style="{ width: `${layout.width}px` }">
      <!-- on a phone the scale stays pinned at the left while the box scrolls -->
      <AudienceStickyAxis
        v-if="phone"
        :ticks="axis.ticks.map((t) => ({ y: t.y, label: fmtSigned(t.value) }))"
        :width="layout.gutterL"
        :height="svgH"
      />
      <svg
        :width="layout.width"
        :height="svgH"
        :viewBox="`0 0 ${layout.width} ${svgH}`"
        role="img"
        :aria-label="summary"
        class="aud-svg"
      >
        <defs>
          <pattern id="aud-flow-band" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(135)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(148,163,184,0.34)" stroke-width="2.5" />
          </pattern>
          <pattern id="aud-flow-bar" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(135)">
            <line x1="0" y1="0" x2="0" y2="5" stroke="rgba(255,255,255,0.38)" stroke-width="1.4" />
          </pattern>
        </defs>

        <rect
          v-for="s in spans"
          :key="`e${s.pos}`"
          :x="s.x0"
          :y="PLOT_TOP"
          :width="Math.max(0, s.x1 - s.x0)"
          :height="plotH"
          fill="url(#aud-flow-band)"
        />
        <rect
          v-if="hover !== null"
          :x="colX(layout, hover)"
          :y="PLOT_TOP"
          :width="layout.colW"
          :height="plotH"
          fill="rgba(11,37,69,0.05)"
        />

        <!-- gridlines (the zero line is drawn heavier, below) + signed y labels -->
        <g v-for="t in axis.ticks" :key="t.value">
          <line
            v-if="t.value !== 0"
            :x1="layout.gutterL"
            :x2="layout.width - layout.gutterR"
            :y1="t.y"
            :y2="t.y"
            stroke="#e2e8f0"
            stroke-width="1"
          />
          <text v-if="!phone" :x="layout.gutterL - 8" :y="t.y + 4" text-anchor="end" class="ax">{{ fmtSigned(t.value) }}</text>
        </g>
        <line
          :x1="layout.gutterL"
          :x2="layout.width - layout.gutterR"
          :y1="axis.zeroY"
          :y2="axis.zeroY"
          stroke="#94a3b8"
          stroke-width="1.5"
        />
        <line
          v-if="exactX !== null"
          :x1="exactX"
          :x2="exactX"
          :y1="PLOT_TOP"
          :y2="PLOT_TOP + plotH"
          stroke="#64748b"
          stroke-width="1"
        />

        <!-- bars: a column that has no data is an empty column with a dash, never a zero bar -->
        <g v-for="st in stacks" :key="`b${st.pos}`">
          <template v-if="!st.empty">
            <path v-for="s in st.segs" :key="s.key" :d="s.d" :fill="s.color" />
            <template v-if="estimateCols.has(st.pos)">
              <path v-for="s in st.segs" :key="`h${s.key}`" :d="s.d" fill="url(#aud-flow-bar)" />
            </template>
          </template>
          <text v-else :x="st.cx" :y="axis.zeroY - 7" text-anchor="middle" class="nodata">—</text>
        </g>
        <!-- net dots on top, with a surface ring -->
        <circle
          v-for="st in stacks.filter((s) => s.net)"
          :key="`n${st.pos}`"
          :cx="st.net!.cx"
          :cy="st.net!.cy"
          r="5"
          :fill="NET_COLOR"
          stroke="#fff"
          stroke-width="2"
        />

        <template v-for="(c, pos) in model.cols" :key="`x${pos}`">
          <text
            v-if="showLabel(pos)"
            :x="colX(layout, pos) + layout.colW / 2"
            :y="PLOT_TOP + plotH + 17"
            text-anchor="middle"
            class="ax"
            :class="{ cur: c.isCurrent }"
          >
            {{ colHead(c.col) }}
          </text>
        </template>

        <rect
          v-for="(c, pos) in model.cols"
          :key="`h${pos}`"
          :x="colX(layout, pos)"
          :y="PLOT_TOP - 6"
          :width="layout.colW"
          :height="plotH + AXIS_H + 6"
          fill="transparent"
          tabindex="0"
          role="img"
          :aria-label="`${colTitle(c.col, model.payload.mode)}: gained ${fmtCount(c.gained)}, lost ${fmtCount(c.lost)}, net ${fmtSigned(c.net)}`"
          class="hit"
          @pointermove="openTip(pos, $event)"
          @pointerleave="closeTip"
          @focus="openTip(pos, $event)"
          @blur="closeTip"
        />
      </svg>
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
  margin: 2px 0 8px;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.35;
}
.legend {
  list-style: none;
  margin: 0;
  padding: 0;
  font-size: 12px;
  color: #334155;
}
.legend li {
  display: flex;
  align-items: center;
  gap: 7px;
  line-height: 1.7;
}
.legend li.gap {
  height: 6px;
  line-height: 0;
}
.legend i {
  width: 11px;
  height: 11px;
  border-radius: 2px;
  flex: none;
}
.legend i.dot {
  border-radius: 50%;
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
.ax.cur {
  fill: #0b2545;
  font-weight: 700;
}
.nodata {
  font-size: 13px;
  fill: #94a3b8;
}
.hit {
  cursor: default;
  outline: none;
}
.hit:focus-visible {
  stroke: #0b2545;
  stroke-width: 2;
}

/* Phones: title + key above the box (flowing, not in the absent left gutter); the box scrolls sideways inside its own frame. */
.aud-chart.phone .aud-meta {
  position: static;
  margin-bottom: 6px;
}
.aud-chart.phone .legend {
  display: flex;
  flex-wrap: wrap;
  gap: 0 14px;
}
.aud-chart.phone .legend li.gap {
  display: none;
}
.aud-plot.scrolls {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  padding-bottom: 2px;
}
</style>
