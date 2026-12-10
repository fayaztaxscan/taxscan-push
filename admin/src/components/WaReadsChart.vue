<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AudienceTip, { type Tip } from './AudienceTip.vue';
import AudienceStickyAxis from './AudienceStickyAxis.vue';
import { roundedEndPath, fmtCount } from '../composables/audienceView';
import {
  bucketTip,
  chartLayout,
  fmtAxis,
  labelEvery,
  OUTLINE_COLOR,
  uncountedRuns,
  yAxis,
  type WaModel,
  type WaReport,
} from '../composables/whatsappReadsView';

/**
 * WhatsApp views per day / week / month, stacked by tag. The new meaning on this screen is the GAP: a bucket the CMS did not count is a
 * hatched band labelled "not counted", never a bar of zero height (null is not zero). Bars are thin, share the plot width, and keep one
 * colour per tag (see whatsappReadsView.assignStyles). One transparent overlay takes the pointer, so a 2 px bar is as easy to read as a
 * 28 px one; the same overlay takes the arrow keys, so the whole chart is ONE tab stop (the table below is the full, readable copy).
 *
 * On a phone the box scrolls sideways only when there are more buckets than ~120 (a 400-day range by day); the scale stays pinned.
 */
const props = defineProps<{ report: WaReport; model: WaModel; width: number; phone: boolean }>();

const PLOT_TOP = 14;
const AXIS_H = 26;
const plotH = computed(() => (props.phone ? 200 : 240));
const svgH = computed(() => PLOT_TOP + plotH.value + AXIS_H);
const n = computed(() => props.report.buckets.length);
const layout = computed(() => chartLayout(props.width, n.value, props.phone));
const axis = computed(() => yAxis(props.model.maxTotal, PLOT_TOP, plotH.value));
const colX = (pos: number) => layout.value.gutterL + pos * layout.value.colW;

type Seg = { id: string; color: string; outline: boolean; d: string };
type Bar = { pos: number; segs: Seg[]; hatch: boolean };

/** Segments of one bucket, bottom up. A 2 px surface gap between touching segments (when there is room); only the outer end is rounded. */
const bars = computed<Bar[]>(() => {
  const a = axis.value;
  const l = layout.value;
  return props.report.buckets.map((b, pos) => {
    if (b.counted === 0) return { pos, segs: [], hatch: false };
    const x = colX(pos) + (l.colW - l.barW) / 2;
    const present = props.model.series.filter((s) => (s.cells[pos] ?? 0) > 0);
    let cum = 0;
    const segs: Seg[] = present.map((s, i) => {
      const h = Math.max((s.cells[pos] as number) * a.scale, 1.5);
      const gap = i > 0 && h > 4 ? 2 : 0;
      const d = roundedEndPath(x, a.baseY - (cum + gap), a.baseY - (cum + h), l.barW, i === present.length - 1 ? 4 : 0);
      cum += h;
      return { id: s.id, color: s.color, outline: s.outline, d };
    });
    return { pos, segs, hatch: b.counted < b.days };
  });
});

const runs = computed(() =>
  uncountedRuns(props.report.buckets).map((r) => {
    const x0 = colX(r.first);
    const w = (r.last - r.first + 1) * layout.value.colW;
    return { x0, w, label: w >= 92 };
  }),
);

const every = computed(() =>
  labelEvery(props.report.buckets.map((b) => b.label), layout.value.colW),
);
const showLabel = (pos: number) => (n.value - 1 - pos) % every.value === 0;
/** An axis label sits under its column; the newest one is pulled in so it never runs past the right edge of the box. */
function labelAt(pos: number): { x: number; anchor: 'middle' | 'end' } {
  const cx = colX(pos) + layout.value.colW / 2;
  const half = (props.report.buckets[pos].label.length * 5.8) / 2;
  return cx + half > layout.value.width ? { x: layout.value.width - 1, anchor: 'end' } : { x: cx, anchor: 'middle' };
}

// ----- tooltip / hover / keyboard -----
const hover = ref<number | null>(null);
const tip = ref<Tip | null>(null);
const overlay = ref<SVGRectElement | null>(null);

function openTip(pos: number, x: number, y: number) {
  const v = bucketTip(props.report, props.model, pos);
  hover.value = pos;
  tip.value = { x, y, title: v.title, tag: v.tag, rows: v.rows.map((r) => ({ ...r, shape: 'box' as const })), note: v.note };
}
function closeTip() {
  hover.value = null;
  tip.value = null;
}
function posAt(ev: PointerEvent): number {
  const r = overlay.value?.getBoundingClientRect();
  if (!r || r.width === 0) return 0;
  return Math.min(n.value - 1, Math.max(0, Math.floor(((ev.clientX - r.left) / r.width) * n.value)));
}
function onPointer(ev: PointerEvent) {
  openTip(posAt(ev), ev.clientX, ev.clientY);
}
function onLeave(ev: PointerEvent) {
  // A finger lifting is not "leaving": on touch the tip stays until the next tap elsewhere.
  if (ev.pointerType === 'mouse') closeTip();
}
function openAtBucket(pos: number) {
  const r = overlay.value?.getBoundingClientRect();
  if (!r) return;
  openTip(pos, r.left + ((pos + 0.5) / n.value) * r.width, r.top + r.height / 2);
}
function onKey(ev: KeyboardEvent) {
  const cur = hover.value ?? n.value;
  let next: number | null = null;
  if (ev.key === 'ArrowLeft') next = Math.max(0, cur - 1);
  else if (ev.key === 'ArrowRight') next = Math.min(n.value - 1, cur + 1);
  else if (ev.key === 'Home') next = 0;
  else if (ev.key === 'End') next = n.value - 1;
  else if (ev.key === 'Escape') return closeTip();
  if (next === null) return;
  ev.preventDefault();
  openAtBucket(next);
}
function onDocPointerDown(ev: PointerEvent) {
  if (tip.value && !(ev.target as Element | null)?.closest?.('.wa-plot')) closeTip();
}

// Phones: when the box scrolls, start at the newest bucket.
const scroller = ref<HTMLElement | null>(null);
async function toNewest() {
  await nextTick();
  const el = scroller.value;
  if (el && props.phone) el.scrollLeft = el.scrollWidth;
}
onMounted(() => {
  void toNewest();
  document.addEventListener('pointerdown', onDocPointerDown);
});
onBeforeUnmount(() => document.removeEventListener('pointerdown', onDocPointerDown));
watch(() => [layout.value.width, props.report.generatedAt, props.phone], toNewest);
watch(() => props.report.generatedAt, closeTip);

const summary = computed(() => {
  const r = props.report;
  return `WhatsApp views by ${props.model.noun}, ${n.value} ${props.model.noun}s, ${r.from} to ${r.to}: ${fmtCount(r.totals.whatsapp)} in all.`;
});
</script>

<template>
  <div ref="scroller" class="wa-plot" :class="{ scrolls: phone }" @scroll.passive="closeTip">
    <div class="wa-plot-in" :style="{ width: `${layout.width}px` }">
      <!-- on a phone the scale stays pinned at the left while the box scrolls -->
      <AudienceStickyAxis
        v-if="phone"
        :ticks="axis.ticks.map((t) => ({ y: t.y, label: fmtAxis(t.value) }))"
        :width="layout.gutterL"
        :height="svgH"
      />
      <svg :width="layout.width" :height="svgH" :viewBox="`0 0 ${layout.width} ${svgH}`" role="img" :aria-label="summary" class="wa-svg">
        <defs>
          <pattern id="wa-gap" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(135)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(148,163,184,0.38)" stroke-width="2.5" />
          </pattern>
          <pattern id="wa-part" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(135)">
            <line x1="0" y1="0" x2="0" y2="5" stroke="rgba(255,255,255,0.42)" stroke-width="1.4" />
          </pattern>
        </defs>

        <!-- the gap: buckets the CMS did not count -->
        <g v-for="(g, i) in runs" :key="`g${i}`">
          <rect :x="g.x0" :y="PLOT_TOP" :width="g.w" :height="plotH" fill="url(#wa-gap)" />
          <text v-if="g.label" :x="g.x0 + g.w / 2" :y="PLOT_TOP + plotH / 2 - 2" text-anchor="middle" class="gap-label">not counted</text>
          <text v-if="g.label" :x="g.x0 + g.w / 2" :y="PLOT_TOP + plotH / 2 + 13" text-anchor="middle" class="gap-sub">not zero</text>
        </g>

        <rect
          v-if="hover !== null"
          :x="colX(hover)"
          :y="PLOT_TOP"
          :width="layout.colW"
          :height="plotH"
          fill="rgba(11,37,69,0.06)"
        />

        <g v-for="t in axis.ticks" :key="t.value">
          <line v-if="t.value !== 0" :x1="layout.gutterL" :x2="layout.width - layout.gutterR" :y1="t.y" :y2="t.y" stroke="#e2e8f0" stroke-width="1" />
          <text v-if="!phone" :x="layout.gutterL - 8" :y="t.y + 4" text-anchor="end" class="ax">{{ fmtAxis(t.value) }}</text>
        </g>
        <line :x1="layout.gutterL" :x2="layout.width - layout.gutterR" :y1="axis.baseY" :y2="axis.baseY" stroke="#94a3b8" stroke-width="1.5" />

        <g v-for="b in bars" :key="`b${b.pos}`">
          <path
            v-for="s in b.segs"
            :key="s.id"
            :d="s.d"
            :fill="s.color"
            :stroke="s.outline ? OUTLINE_COLOR : undefined"
            :stroke-width="s.outline ? 1 : undefined"
          />
          <!-- a bucket counted on only some of its days understates itself: its bar is hatched -->
          <template v-if="b.hatch">
            <path v-for="s in b.segs" :key="`h${s.id}`" :d="s.d" fill="url(#wa-part)" />
          </template>
        </g>

        <template v-for="(b, pos) in report.buckets" :key="`x${pos}`">
          <text v-if="showLabel(pos)" :x="labelAt(pos).x" :y="PLOT_TOP + plotH + 17" :text-anchor="labelAt(pos).anchor" class="ax">{{ b.label }}</text>
        </template>

        <rect
          ref="overlay"
          :x="layout.gutterL"
          :y="PLOT_TOP - 6"
          :width="layout.colW * n"
          :height="plotH + AXIS_H + 6"
          fill="transparent"
          tabindex="0"
          class="hit"
          @pointermove="onPointer"
          @pointerdown="onPointer"
          @pointerleave="onLeave"
          @focus="openAtBucket(Math.max(0, n - 1))"
          @blur="closeTip"
          @keydown="onKey"
        />
      </svg>
    </div>
    <AudienceTip :tip="tip" />
  </div>
</template>

<style scoped>
.wa-plot {
  position: relative;
}
.wa-plot.scrolls {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  padding-bottom: 2px;
}
.wa-svg {
  display: block;
  overflow: visible;
  font-variant-numeric: tabular-nums;
}
.ax {
  font-size: 11px;
  fill: #64748b;
}
.gap-label {
  font-size: 12px;
  font-weight: 600;
  fill: #475569;
  paint-order: stroke;
  stroke: #fff;
  stroke-width: 4px;
  stroke-linejoin: round;
}
.gap-sub {
  font-size: 11px;
  fill: #64748b;
  paint-order: stroke;
  stroke: #fff;
  stroke-width: 4px;
  stroke-linejoin: round;
}
.hit {
  cursor: default;
  outline: none;
}
.hit:focus-visible {
  stroke: #0b2545;
  stroke-width: 2;
}
</style>
