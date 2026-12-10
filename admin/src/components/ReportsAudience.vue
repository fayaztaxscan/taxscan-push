<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { apiErrorMessage, useApi, type ApiError } from '../composables/useApi';
import { useShareImage } from '../composables/useShareImage';
import ShareCard from './ShareCard.vue';
import TrendLine from './TrendLine.vue';
import AudienceLineChart from './AudienceLineChart.vue';
import AudienceFlowChart from './AudienceFlowChart.vue';
import AudienceGrantsChart from './AudienceGrantsChart.vue';
import {
  buildModel,
  buildShareCard,
  changeTone,
  chartLayout,
  colHead,
  colTitle,
  fmtCell,
  fmtChange,
  fmtDay,
  headlineView,
  plainLabel,
  rowChange,
  shareFilename,
  sparkValues,
  type AudienceResponse,
  type AudienceRow,
  type Tone,
} from '../composables/audienceView';

/**
 * Reports → Audience (brief 2026-12-03-reports-audience): is the push audience growing or shrinking, and why? The whole tab lives here
 * so Reports.vue stays small. It fetches `GET /api/reports/audience` itself (the shared useApi: retry, 401 handling), draws the headline,
 * three hand-written SVG charts and the period-by-period table from one payload, and owns its own share image.
 *
 * Every "vs previous" figure goes through the server's `compare` (audienceView.rowChange) — never a guess from column order.
 */
type Mode = 'weeks' | 'months' | 'custom';

const api = useApi();
const mode = ref<Mode>('weeks');
const loading = ref(false);
const error = ref<string | null>(null);
const payload = ref<AudienceResponse | null>(null);

// ----- dates for the custom range (editors are in IST; the server re-validates in IST and is the authority on every refusal) -----
const dayKey = (d: Date) => d.toLocaleDateString('en-CA');
const todayKey = dayKey(new Date());
const customFrom = ref('');
const customTo = ref('');
const customDays = computed(() => {
  if (!customFrom.value || !customTo.value) return null;
  const ms = new Date(customTo.value).getTime() - new Date(customFrom.value).getTime();
  return Number.isNaN(ms) ? null : Math.round(ms / 86_400_000) + 1;
});

let seq = 0; // the newest request wins: a slow answer for an old choice must not overwrite a newer one
async function load() {
  const mine = ++seq;
  if (mode.value === 'custom' && (!customFrom.value || !customTo.value)) {
    error.value = 'Pick both dates.';
    return;
  }
  loading.value = true;
  error.value = null;
  share.reset();
  try {
    const q = mode.value === 'custom' ? `from=${customFrom.value}&to=${customTo.value}` : `mode=${mode.value}`;
    const res = await api.get<AudienceResponse>(`/api/reports/audience?${q}`);
    if (mine === seq) payload.value = res;
  } catch (e) {
    if (mine !== seq) return;
    // A refused range (4xx) is the server's own sentence; a failure to load (5xx, no reply) says what to do next.
    const status = (e as ApiError | undefined)?.status;
    error.value = status && status < 500 ? apiErrorMessage(e) : `Couldn’t load the Audience report (${apiErrorMessage(e)}). Press Refresh to try again.`;
    // A refused custom range leaves the report that was showing; any other failure must not leave stale numbers under a new heading.
    if (mode.value !== 'custom') payload.value = null;
  } finally {
    if (mine === seq) loading.value = false;
  }
}
function setMode(m: Mode) {
  if (mode.value === m) return;
  mode.value = m;
  if (m === 'custom' && (!customFrom.value || !customTo.value)) {
    // The last 28 complete days: the span most likely wanted, and one with a full day of data at its end.
    customTo.value = dayKey(new Date(Date.now() - 86_400_000));
    customFrom.value = dayKey(new Date(Date.now() - 28 * 86_400_000));
  }
  void load();
}

// ----- the model -----
const ready = computed(() => (payload.value && payload.value.ready ? payload.value : null));
const model = computed(() => (ready.value ? buildModel(ready.value) : null));
const head = computed(() => (model.value ? headlineView(model.value) : null));
const notReadyMessage = computed(() =>
  payload.value && !payload.value.ready ? (payload.value.message ?? 'Audience figures aren’t ready yet.') : null,
);

// ----- width: measured, so the charts and the table below them share ONE column width on desktop -----
const inner = ref<HTMLElement | null>(null);
const width = ref(0);
const phone = ref(false);
let ro: ResizeObserver | null = null;
let mq: MediaQueryList | null = null;
const onMq = () => (phone.value = !!mq?.matches);
watch(inner, (el) => {
  ro?.disconnect();
  if (!el) return;
  width.value = el.clientWidth;
  ro = new ResizeObserver((es) => {
    const w = Math.floor(es[0].contentRect.width);
    if (w > 0) width.value = w;
  });
  ro.observe(el);
});

const n = computed(() => model.value?.cols.length ?? 0);
const deskLayout = computed(() => chartLayout(width.value, n.value, false));
const tableDims = computed(() =>
  phone.value
    ? // Few columns (a custom range has two) share the width that is left; many columns keep 64 px and scroll sideways.
      { labelW: 124, trendW: 0, colW: Math.max(64, Math.floor((width.value - 124 - 68) / Math.max(n.value, 1))), deltaW: 68 }
    : { labelW: deskLayout.value.labelW, trendW: deskLayout.value.trendW, colW: deskLayout.value.colW, deltaW: deskLayout.value.gutterR },
);
const tableW = computed(() => tableDims.value.labelW + tableDims.value.trendW + n.value * tableDims.value.colW + tableDims.value.deltaW);
/** Desktop: the charts and the table are one block this wide (it scrolls together when the window is narrower than a readable column). */
const alignedW = computed(() => (phone.value ? 0 : deskLayout.value.width));

// ----- table -----
const SPARK_COLOR: Partial<Record<string, string>> = { gained: '#16a34a', lost: '#dc2626' };
function sparkColor(row: AudienceRow): string {
  const key = row.parent ?? row.key;
  if (row.key === 'active' || row.key === 'net') return '#0b2545';
  return SPARK_COLOR[key] ?? '#64748b';
}

const tableRows = computed(() => {
  const m = model.value;
  const p = ready.value;
  if (!m || !p) return [];
  const cur = p.columns[p.compare.current];
  const base = p.columns[p.compare.base];
  return p.rows.map((row) => {
    const shown = m.cols.map((c) => row.cells[c.idx] ?? null);
    const change = rowChange(row, p.compare);
    const tone: Tone = changeTone(row.key, change);
    return {
      row,
      child: !!row.parent,
      cells: m.cols.map((c, i) => ({
        text: fmtCell(row, shown[i]),
        none: shown[i] === null,
        // the Active row's figure is as of a day: said when it is not the period's last day
        asOf: row.key === 'active' && row.asOf?.[c.idx] && row.asOf[c.idx] !== c.col.end ? fmtDay(row.asOf[c.idx] as string) : null,
      })),
      delta: {
        text: fmtChange(change, row.kind),
        tone,
        title:
          change === null || !cur || !base
            ? ''
            : `${plainLabel(base.label)}: ${fmtCell(row, row.cells[p.compare.base])} → ${plainLabel(cur.label)}: ${fmtCell(row, row.cells[p.compare.current])}`,
      },
      spark: sparkValues({ key: row.key, kind: row.kind, cells: shown }),
      color: sparkColor(row),
    };
  });
});
const compareNote = computed(() => {
  const p = ready.value;
  if (!p) return '';
  const cur = p.columns[p.compare.current];
  const base = p.columns[p.compare.base];
  return cur && base ? `Δ compares ${plainLabel(cur.label)} with ${plainLabel(base.label)}.` : 'Nothing to compare yet.';
});
const partialUnit = computed(() => (model.value?.unit === 'month' ? 'month' : model.value?.unit === 'week' ? 'week' : 'period'));
const anyPartial = computed(() => !!model.value?.cols.some((c) => c.col.partial));

// On a phone the table scrolls sideways: start at the newest columns, next to the Δ, not at the oldest week.
const tableWrap = ref<HTMLElement | null>(null);
watch(
  () => [model.value, phone.value, tableW.value] as const,
  async () => {
    await nextTick();
    if (phone.value && tableWrap.value) tableWrap.value.scrollLeft = tableWrap.value.scrollWidth;
  },
  { flush: 'post' },
);

// ----- words -----
const rangeLine = computed(() => {
  const p = ready.value;
  if (!p) return '';
  const through = p.dataThrough ? `data through ${fmtDay(p.dataThrough, { weekday: true })}` : '';
  const what =
    p.mode === 'weeks'
      ? 'Weeks, Monday to Sunday (IST)'
      : p.mode === 'months'
        ? 'Calendar months (IST)'
        : `${plainLabel(p.columns[p.compare.current]?.label ?? '')} against the ${plainLabel(p.columns[p.compare.base]?.label ?? '').toLowerCase()}`;
  return [what, through].filter(Boolean).join(' · ');
});
const estimateLine = computed(() => {
  const p = ready.value;
  const m = model.value;
  if (!p || !m) return '';
  const anyEstimate = m.cols.some((c) => c.col.estimate);
  if (!p.snapshotFrom) return 'There is no exact daily count yet, so every column is an estimate (hatched), rebuilt from sign-up and expiry history.';
  const from = fmtDay(p.snapshotFrom);
  return anyEstimate
    ? `Columns before ${from} are estimates (hatched), rebuilt from sign-up and expiry history. From ${from} each day is counted exactly, every night.`
    : `Every day shown is counted exactly, every night (from ${from}).`;
});

// ----- share image -----
const cardHost = ref<HTMLElement | null>(null);
const card = computed(() => (ready.value ? buildShareCard(ready.value) : null));
const share = useShareImage(
  cardHost,
  () => (ready.value ? shareFilename(ready.value) : 'taxscan-audience.png'),
  () => !!card.value,
);
const canShare = computed(() => !!card.value && !loading.value);

onMounted(() => {
  mq = window.matchMedia('(max-width: 720px)');
  phone.value = mq.matches;
  mq.addEventListener('change', onMq);
  share.detectFileShare();
  void load();
});
onBeforeUnmount(() => {
  ro?.disconnect();
  mq?.removeEventListener('change', onMq);
});
</script>

<template>
  <div class="aud">
    <div class="aud-toolbar">
      <div class="seg" role="group" aria-label="Audience period">
        <button :class="{ on: mode === 'weeks' }" @click="setMode('weeks')">Weeks</button>
        <button :class="{ on: mode === 'months' }" @click="setMode('months')">Months</button>
        <button :class="{ on: mode === 'custom' }" @click="setMode('custom')">Custom…</button>
      </div>
      <span class="spacer" />
      <div class="aud-actions" :class="{ 'has-share': share.canShareFiles.value }">
        <button
          v-if="share.canShareFiles.value"
          class="btn btn-primary"
          :disabled="!canShare"
          @click="share.share()"
        >
          Share image
        </button>
        <button class="btn" :disabled="!canShare" @click="share.download()">Download image</button>
        <button class="btn copy-btn" :disabled="!canShare" @click="share.copy()">Copy image</button>
        <button class="btn" :disabled="loading" @click="load">{{ loading ? 'Loading…' : 'Refresh' }}</button>
      </div>
    </div>

    <div v-if="mode === 'custom'" class="custom-range">
      <label>From <input v-model="customFrom" type="date" :max="todayKey" /></label>
      <label>To <input v-model="customTo" type="date" :max="todayKey" /></label>
      <button class="btn btn-primary" :disabled="loading || !customFrom || !customTo" @click="load">Apply</button>
      <span v-if="customDays !== null && customDays > 0" class="muted">
        {{ customDays }} day{{ customDays === 1 ? '' : 's' }}, compared with the {{ customDays }} before
      </span>
    </div>

    <div v-if="error" class="banner err" role="alert">{{ error }}</div>
    <div v-if="share.error.value" class="banner err">{{ share.error.value }}</div>
    <div v-if="share.notice.value" class="banner ok">{{ share.notice.value }}</div>

    <div v-if="notReadyMessage" class="card">
      <p style="margin: 0 0 6px"><strong>{{ notReadyMessage }}</strong></p>
      <p class="muted" style="margin: 0">There is nothing to fix: the figures appear as soon as the first subscriber is recorded.</p>
    </div>

    <div v-else-if="model && ready" class="report-sheet aud-sheet" :class="{ refreshing: loading }">
      <div class="report-head">
        <div class="report-title">Taxscan Reach Audience Report</div>
        <div class="report-range">{{ rangeLine }}</div>
      </div>

      <div ref="inner" class="aud-inner">
        <!-- Headline: the active count and which way it moved. -->
        <div v-if="head" class="headline">
          <div class="hl-main">
            <div class="hl-num">
              {{ head.active }}
              <span v-if="head.estimate" class="hl-est" title="Rebuilt from history, not counted that day">estimate</span>
            </div>
            <div class="hl-label">active subscribers</div>
            <div v-if="head.asOf" class="hl-sub">at end of {{ head.asOf }}</div>
            <div v-else-if="head.active === '—'" class="hl-sub">No active count for this period yet</div>
          </div>
          <div class="hl-change">
            <div v-if="head.against" class="hl-line">
              <span class="hl-delta" :class="head.change?.dir ?? 'flat'">{{ head.change?.text ?? '—' }}</span>
              <span class="hl-sub">{{ head.against }}</span>
            </div>
            <div v-if="head.since" class="hl-line">
              <span class="hl-delta" :class="head.since.dir">{{ head.since.text }}</span>
              <span class="hl-sub">{{ head.since.text === '—' ? `no count before ${head.since.from} to measure from` : `since ${head.since.from}` }}</span>
            </div>
          </div>
          <div class="hl-flows">
            <span class="hl-sub">Gained</span> <strong class="up">{{ head.gained }}</strong>
            <span class="hl-dot" aria-hidden="true">·</span>
            <span class="hl-sub">Lost</span> <strong class="down">{{ head.lost }}</strong>
          </div>
        </div>
        <p v-else class="muted" style="margin: 14px 0">There is no period to compare yet.</p>

        <div class="aud-aligned" :class="{ desk: !phone }">
          <div class="aud-block" :style="phone ? undefined : { width: `${alignedW}px` }">
            <AudienceLineChart :model="model" :width="width" :phone="phone" />
            <AudienceFlowChart :model="model" :width="width" :phone="phone" />
            <AudienceGrantsChart :model="model" :width="width" :phone="phone" />
          </div>

          <!-- Said once, in plain words. -->
          <div class="aud-note" :style="phone ? undefined : { maxWidth: `${Math.max(width, 320)}px` }">
            <p>
              <strong>Gained and Lost overlap.</strong> When a browser gets a new push address, the new one counts as Gained and the old one counts
              as Lost a few days later, when it is dropped. The same browser is in both, so they cancel in the net. That is why the headline is
              the active count and its change, not Gained on its own.
            </p>
            <p>
              When an address stops working we only know when it was last updated, so a loss can fall a day or so away from the day the browser
              really left.
            </p>
            <p>{{ estimateLine }}</p>
          </div>

          <div ref="tableWrap" class="heat-scroll aud-tablewrap">
            <table class="heat aud-table" :class="{ tight: !phone && deskLayout.colW < 66 }" :style="{ width: `${tableW}px` }">
              <caption class="sr-only">
                Push audience by {{ model.unit }}
              </caption>
              <colgroup>
                <col :style="{ width: `${tableDims.labelW}px` }" />
                <col v-if="tableDims.trendW" :style="{ width: `${tableDims.trendW}px` }" />
                <col v-for="c in model.cols" :key="c.idx" :style="{ width: `${tableDims.colW}px` }" />
                <col :style="{ width: `${tableDims.deltaW}px` }" />
              </colgroup>
              <thead>
                <tr>
                  <th class="heat-label">{{ model.unit === 'period' ? 'By period' : `${model.unit === 'week' ? 'Week' : 'Month'} by ${model.unit}` }}</th>
                  <th v-if="tableDims.trendW" class="th-trend">Trend</th>
                  <th
                    v-for="c in model.cols"
                    :key="c.idx"
                    :class="{ 'th-est': c.col.estimate, 'th-cur': c.isCurrent }"
                    :title="`${colTitle(c.col, model.payload.mode)}${c.col.estimate ? ' — estimate' : ''}${c.col.partial ? ` — part ${partialUnit}` : ''}`"
                  >
                    {{ colHead(c.col) }}
                  </th>
                  <th class="th-delta" :title="compareNote">Δ</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in tableRows" :key="r.row.key" :class="[`k-${r.row.key}`, { child: r.child }]">
                  <td class="heat-label">{{ r.row.label }}</td>
                  <td v-if="tableDims.trendW" class="td-trend">
                    <TrendLine
                      :values="r.spark"
                      :label="`${r.row.label} across the columns shown`"
                      :stroke="r.color"
                      :width="tableDims.trendW - 16"
                    />
                  </td>
                  <td
                    v-for="(cell, i) in r.cells"
                    :key="i"
                    :class="{ none: cell.none, 'td-cur': model.cols[i].isCurrent }"
                  >
                    {{ cell.text }}
                    <span v-if="cell.asOf" class="asof">as of {{ cell.asOf }}</span>
                  </td>
                  <td class="td-delta" :class="r.delta.tone" :title="r.delta.title">{{ r.delta.text }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="report-foot">
          <template v-if="anyPartial">* part {{ partialUnit }}: data runs through {{ ready.dataThrough ? fmtDay(ready.dataThrough, { weekday: true }) : 'yesterday' }}, and today is not counted until the night count runs. </template>
          “—” means no data, not zero. {{ compareNote }} The shaded column is the one the headline and Δ use.
        </div>
      </div>
    </div>

    <div v-else-if="!loading && !error" class="card"><p class="muted" style="margin: 0">No audience data yet.</p></div>
    <div v-else-if="loading && !model" class="card"><p class="muted" style="margin: 0">Loading…</p></div>

    <!-- The share image's source: rendered off-screen at its fixed width, never shown, captured on Download / Copy / Share. -->
    <div ref="cardHost" class="share-card-host" aria-hidden="true">
      <ShareCard v-if="card" :card="card" />
    </div>
  </div>
</template>

<style scoped>
.aud-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 4px;
}
.spacer {
  flex: 1;
}
.aud-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.seg {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}
.seg button {
  border: 0;
  background: var(--surface);
  padding: 6px 14px;
  font-size: 13px;
  cursor: pointer;
}
.seg button.on {
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}
.custom-range {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin: 10px 0 4px;
  font-size: 13px;
}
.custom-range label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--muted);
}
.custom-range input[type='date'] {
  font-size: 13px;
}
.share-card-host {
  position: fixed;
  left: -10000px;
  top: 0;
  pointer-events: none;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}

.report-sheet {
  background: #fff;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 22px;
  margin-top: 4px;
  /* Refetch keeps the frame: the old picture stays, a little paler, until the new one lands. */
  transition: opacity 0.15s;
}
.report-sheet.refreshing {
  opacity: 0.55;
}
.report-title {
  font-size: 18px;
  font-weight: 700;
}
.report-range {
  color: var(--muted);
  font-size: 13px;
  margin-top: 2px;
}
.report-foot {
  margin-top: 14px;
  font-size: 11px;
  color: var(--muted);
  max-width: 880px;
}

/* ---- headline: the number, its move, the flows ---- */
.headline {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 14px 44px;
  margin: 18px 0 2px;
}
.hl-num {
  font-size: 40px;
  font-weight: 800;
  line-height: 1.05;
  letter-spacing: -0.02em;
  color: var(--text);
}
.hl-est {
  margin-left: 6px;
  vertical-align: middle;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0;
  color: #475569;
  background: #e2e8f0;
  border-radius: 4px;
  padding: 1px 6px;
}
.hl-label {
  font-size: 14px;
  color: #334155;
  margin-top: 2px;
}
.hl-sub {
  font-size: 12px;
  color: var(--muted);
}
.hl-change {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-bottom: 2px;
}
.hl-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.hl-delta {
  font-size: 18px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.hl-delta.up,
.hl-flows .up {
  color: #16a34a;
}
.hl-delta.down,
.hl-flows .down {
  color: #dc2626;
}
.hl-delta.flat {
  color: var(--muted);
}
.hl-flows {
  font-size: 15px;
  padding-bottom: 3px;
  font-variant-numeric: tabular-nums;
}
.hl-flows strong {
  font-size: 18px;
}
.hl-dot {
  color: #94a3b8;
  margin: 0 4px;
}

/* ---- caveats ---- */
.aud-note {
  margin: 20px 0 6px;
  padding: 9px 13px;
  background: #f8fafc;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 12px;
  color: #334155;
  line-height: 1.5;
}
.aud-note p {
  margin: 0 0 5px;
}
.aud-note p:last-child {
  margin: 0;
}

/* ---- desktop: charts + table are one block; it scrolls together only when the window is narrower than a readable column ---- */
.aud-aligned.desk {
  overflow-x: auto;
}
/* The charts and the table are ONE scrolling block here, so the table must not scroll on its own (its row labels still pin left). */
.aud-aligned.desk .aud-tablewrap {
  overflow: visible;
}

/* ---- the table (the same .heat language as the other tabs, kept local: those rules are scoped to Reports.vue) ---- */
.heat-scroll {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}
.aud-tablewrap {
  margin-top: 12px;
}
table.heat {
  border-collapse: collapse;
  table-layout: fixed;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
table.heat th,
table.heat td {
  border: 1px solid #fff;
  padding: 5px 8px;
  text-align: right;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
table.heat th {
  background: #1e293b;
  color: #fff;
  font-weight: 600;
  text-align: center;
}
table.heat td {
  background: #f8fafc;
}
table.heat td.heat-label,
table.heat th.heat-label {
  text-align: left;
  background: #f1f5f9;
  color: #0f172a;
  font-weight: 600;
  position: sticky;
  left: 0;
  z-index: 1;
  /* A seam on the pinned edge so a column sliding under it reads as scrolled. A background layer, not box-shadow: Chrome doesn't paint
     shadows on collapsed-border cells. background-image (never the shorthand) so the label colour survives. */
  background-image: linear-gradient(to left, #94a3b8 2px, transparent 2px);
}
table.heat th.heat-label {
  background-color: #1e293b;
  color: #fff;
}
/* Rows that are "of which" a parent: indented and quieter. */
table.heat tr.child td.heat-label {
  padding-left: 22px;
  font-weight: 400;
  color: #475569;
}
table.heat tr.child td:not(.td-delta) {
  color: #334155;
}
/* A row group starts after a heavier line: the audience, then what we sent. */
table.heat tr.k-pushes td {
  border-top: 2px solid var(--border);
}
table.heat tr.k-net td,
table.heat tr.k-active td {
  font-weight: 700;
}
table.heat td.none {
  color: #94a3b8;
}
/* Estimated columns are hatched in the header (the charts above hatch the same columns); the compared column is shaded. */
table.heat th.th-est {
  background-image: repeating-linear-gradient(135deg, rgba(148, 163, 184, 0.4) 0 3px, transparent 3px 6px);
}
table.heat td.td-cur {
  background-color: #e8eef6;
}
table.heat th.th-cur {
  background-image: linear-gradient(to top, #cbd5e1 3px, transparent 3px);
}
table.heat th.th-cur.th-est {
  background-image:
    linear-gradient(to top, #cbd5e1 3px, transparent 3px),
    repeating-linear-gradient(135deg, rgba(148, 163, 184, 0.4) 0 3px, transparent 3px 6px);
}
th.th-trend,
td.td-trend {
  padding: 2px 6px;
  background: #fff !important;
  text-align: left;
  border-color: var(--border);
}
th.th-trend {
  background: #1e293b !important;
}
th.th-delta,
td.td-delta {
  font-size: 11px;
  font-weight: 700;
  background-color: #f8fafc;
  border-color: var(--border);
  text-align: center;
}
th.th-delta {
  background-color: #1e293b;
}
td.td-delta.good {
  color: #16a34a;
}
td.td-delta.bad {
  color: #dc2626;
}
td.td-delta.flat {
  color: var(--muted);
}
.asof {
  display: block;
  font-size: 10px;
  font-weight: 400;
  color: #64748b;
  line-height: 1.15;
}

/* Between the phone layout and a wide desktop the columns are narrow: trim the cell padding so a figure never meets an ellipsis. */
table.heat.tight th,
table.heat.tight td {
  padding-left: 4px;
  padding-right: 4px;
}

/* ---- phones ---- */
@media (max-width: 720px) {
  .aud-toolbar .seg {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    width: 100%;
  }
  .aud-toolbar .seg button {
    padding: 10px 4px;
    min-height: 40px;
  }
  .aud-actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    width: 100%;
  }
  .aud-actions .btn {
    min-height: 40px;
  }
  /* The phone share sheet already offers Copy, so where Share exists Copy steps aside. */
  .aud-actions.has-share .copy-btn {
    display: none;
  }
  .custom-range input[type='date'] {
    font-size: 16px; /* stop iOS zoom-on-focus */
  }
  .report-sheet {
    padding: 14px 12px;
  }
  .hl-num {
    font-size: 34px;
  }
  .headline {
    gap: 10px 28px;
  }
  table.heat th,
  table.heat td {
    padding: 5px 6px;
  }
  /* A row label or a column heading may wrap on two lines rather than be cut off ("Nov 2026" stacks as Nov / 2026). */
  table.heat td.heat-label,
  table.heat th {
    white-space: normal;
    overflow: visible;
    text-overflow: clip;
    line-height: 1.25;
  }
  table.heat tr.child td.heat-label {
    padding-left: 14px;
  }
}
</style>
