<script setup lang="ts">
import { computed, ref } from 'vue';
import AudienceTip, { type Tip } from './AudienceTip.vue';
import {
  NET_COLOR,
  chartLayout,
  colHead,
  colTitle,
  colX,
  estimateSpans,
  fmtCount,
  fmtDay,
  lineAxis,
  rowLabel,
  snapshotX,
  type AudienceModel,
} from '../composables/audienceView';

/**
 * Active subscribers over the columns: a navy line, y-axis NOT from zero (and said so). Estimated columns are hatched and their line
 * segments dashed; the first exact day is marked once. Shares its column width with the other charts and the table (chartLayout), so a
 * week lines up top to bottom. Hand-drawn SVG, no chart library.
 */
const props = defineProps<{ model: AudienceModel; width: number; phone: boolean }>();

const PLOT_TOP = 28;
const AXIS_H = 26;
const plotH = computed(() => (props.phone ? 120 : 150));
const svgH = computed(() => PLOT_TOP + plotH.value + AXIS_H);
const layout = computed(() => chartLayout(props.width, props.model.cols.length, props.phone, { fit: true }));

const axis = computed(() => lineAxis(props.model.cols.map((c) => c.active), PLOT_TOP, plotH.value));

type Pt = { pos: number; x: number; y: number | null; v: number | null; est: boolean; hollow: boolean };
const points = computed<Pt[]>(() =>
  props.model.cols.map((c, pos) => ({
    pos,
    x: colX(layout.value, pos) + layout.value.colW / 2,
    y: c.active !== null && axis.value ? axis.value.y(c.active) : null,
    v: c.active,
    // an estimate whose last day is itself an estimate; a column that ends on an exact day is drawn solid
    est: c.col.estimate && !c.col.partlyEstimate,
    hollow: c.col.partial,
  })),
);

const segments = computed(() => {
  const out: { x1: number; y1: number; x2: number; y2: number; dashed: boolean }[] = [];
  const pts = points.value;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (a.y === null || b.y === null) continue; // a column with no figure breaks the line: never a drop to zero
    out.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, dashed: a.est || b.est });
  }
  return out;
});

const spans = computed(() => estimateSpans(props.model, layout.value));
const exactX = computed(() => snapshotX(props.model, layout.value));
const exactLabel = computed(() => (props.model.payload.snapshotFrom ? `exact from ${fmtDay(props.model.payload.snapshotFrom)}` : ''));

/** Thin the x labels when columns are narrower than a label; the newest is always kept. */
const labelEvery = computed(() => {
  const longest = Math.max(1, ...props.model.cols.map((c) => colHead(c.col).length));
  return Math.max(1, Math.ceil((longest * 5.8 + 8) / layout.value.colW));
});
const showLabel = (pos: number) => (props.model.cols.length - 1 - pos) % labelEvery.value === 0;

const labelled = computed(() => points.value.find((p) => p.pos === props.model.currentPos && p.y !== null) ?? null);

const subText = computed(() => {
  const a = axis.value;
  return a ? `Scale starts at ${fmtCount(a.min)}, not zero.` : '';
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
  tip.value = {
    x,
    y,
    title: colTitle(c.col, m.payload.mode),
    tag: c.col.estimate ? (c.col.partlyEstimate ? 'part estimate' : 'estimate') : undefined,
    rows: [
      { label: rowLabel(m, 'active', 'Active subscribers'), value: fmtCount(c.active), color: NET_COLOR, shape: 'dot' },
      ...(c.asOf && c.asOf !== c.col.end ? [{ label: 'As of', value: fmtDay(c.asOf, { weekday: true }) }] : []),
    ],
    note:
      c.active === null
        ? 'No figure for this period yet.'
        : c.col.partial
          ? `Part ${m.unit}: data runs through ${m.payload.dataThrough ? fmtDay(m.payload.dataThrough) : 'yesterday'}.`
          : undefined,
  };
}
function closeTip() {
  hover.value = null;
  tip.value = null;
}

const summary = computed(() => {
  const m = props.model;
  const c = m.cols[m.currentPos];
  return c ? `Active subscribers by ${m.unit}; ${fmtCount(c.active)} at the end of ${colTitle(c.col, m.payload.mode)}.` : 'Active subscribers';
});
</script>

<template>
  <section class="aud-chart" :class="{ phone }">
    <div class="aud-meta" :style="phone ? undefined : { width: `${layout.gutterL - 56}px` }">
      <h3 class="aud-h">{{ rowLabel(model, 'active', 'Active subscribers') }}</h3>
      <p class="aud-sub">{{ subText }}</p>
    </div>
    <div class="aud-plot">
      <svg
        v-if="axis"
        :width="layout.width"
        :height="svgH"
        :viewBox="`0 0 ${layout.width} ${svgH}`"
        role="img"
        :aria-label="summary"
        class="aud-svg"
      >
        <defs>
          <pattern id="aud-line-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(135)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(148,163,184,0.34)" stroke-width="2.5" />
          </pattern>
        </defs>

        <!-- estimate bands -->
        <rect
          v-for="s in spans"
          :key="`e${s.pos}`"
          :x="s.x0"
          :y="PLOT_TOP"
          :width="Math.max(0, s.x1 - s.x0)"
          :height="plotH"
          fill="url(#aud-line-hatch)"
        />
        <rect
          v-if="hover !== null"
          :x="colX(layout, hover)"
          :y="PLOT_TOP"
          :width="layout.colW"
          :height="plotH"
          fill="rgba(11,37,69,0.05)"
        />

        <!-- gridlines + y labels -->
        <g v-for="t in axis.ticks" :key="t.value">
          <line :x1="layout.gutterL" :x2="layout.width - layout.gutterR" :y1="t.y" :y2="t.y" stroke="#e2e8f0" stroke-width="1" />
          <text :x="layout.gutterL - 8" :y="t.y + 4" text-anchor="end" class="ax">{{ fmtCount(t.value) }}</text>
        </g>

        <!-- the first exact day, said once -->
        <g v-if="exactX !== null">
          <line :x1="exactX" :x2="exactX" :y1="PLOT_TOP - 12" :y2="PLOT_TOP + plotH" stroke="#64748b" stroke-width="1" />
          <text
            :x="exactX > layout.width - 150 ? exactX - 5 : exactX + 5"
            :y="PLOT_TOP - 4"
            :text-anchor="exactX > layout.width - 150 ? 'end' : 'start'"
            class="note"
          >
            {{ exactX > layout.width - 150 ? `← ${exactLabel}` : `${exactLabel} →` }}
          </text>
        </g>
        <text
          v-if="spans.length"
          :x="spans[0].x0 + 6"
          :y="PLOT_TOP - 4"
          class="note"
        >
          {{ spans.some((s) => s.part) && spans.length === 1 ? 'part estimate' : 'estimate' }}
        </text>

        <!-- line -->
        <line
          v-for="(s, i) in segments"
          :key="`s${i}`"
          :x1="s.x1"
          :y1="s.y1"
          :x2="s.x2"
          :y2="s.y2"
          :stroke="NET_COLOR"
          stroke-width="2"
          stroke-linecap="round"
          :stroke-dasharray="s.dashed ? '5 4' : undefined"
        />
        <template v-for="p in points" :key="`p${p.pos}`">
          <circle
            v-if="p.y !== null"
            :cx="p.x"
            :cy="p.y"
            r="5"
            :fill="p.hollow ? '#fff' : NET_COLOR"
            :stroke="p.hollow ? NET_COLOR : '#fff'"
            :stroke-width="p.hollow ? 2 : 2"
          />
          <text v-else :x="p.x" :y="PLOT_TOP + plotH - 8" text-anchor="middle" class="nodata">—</text>
        </template>

        <!-- the headline column's value, on the line -->
        <text
          v-if="labelled && labelled.y !== null"
          :x="labelled.x"
          :y="labelled.y - 12 >= PLOT_TOP + 10 ? labelled.y - 12 : labelled.y + 22"
          text-anchor="middle"
          class="val"
        >
          {{ fmtCount(labelled.v) }}
        </text>

        <!-- x labels -->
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

        <!-- one hit area per column: pointer and keyboard show the same tooltip -->
        <rect
          v-for="(c, pos) in model.cols"
          :key="`h${pos}`"
          :x="colX(layout, pos)"
          :y="PLOT_TOP - 4"
          :width="layout.colW"
          :height="plotH + AXIS_H + 4"
          fill="transparent"
          tabindex="0"
          role="img"
          :aria-label="`${colTitle(c.col, model.payload.mode)}: ${fmtCount(c.active)} active`"
          class="hit"
          @pointermove="openTip(pos, $event)"
          @pointerleave="closeTip"
          @focus="openTip(pos, $event)"
          @blur="closeTip"
        />
      </svg>
      <p v-else class="aud-empty">No active-subscriber figure in these columns yet.</p>
    </div>
    <AudienceTip :tip="tip" />
  </section>
</template>

<style scoped>
.aud-chart {
  position: relative;
  margin-top: 18px;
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
.ax.cur {
  fill: #0b2545;
  font-weight: 700;
}
.note {
  font-size: 11px;
  fill: #64748b;
}
.val {
  font-size: 12px;
  font-weight: 700;
  fill: #0b2545;
  /* a surface-coloured halo keeps the figure legible over a rule or the hatching */
  paint-order: stroke;
  stroke: #fff;
  stroke-width: 4px;
  stroke-linejoin: round;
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
.aud-empty {
  margin: 6px 0;
  font-size: 12px;
  color: var(--muted);
}
/* Phones: the title sits above the plot instead of in the (absent) left gutter. */
.aud-chart.phone .aud-meta {
  position: static;
  margin-bottom: 4px;
}
</style>
