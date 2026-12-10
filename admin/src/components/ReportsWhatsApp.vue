<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { apiErrorMessage, useApi, type ApiError } from '../composables/useApi';
import { useShareImage } from '../composables/useShareImage';
import ShareCard from './ShareCard.vue';
import WaReadsChart from './WaReadsChart.vue';
import { fmtDay } from '../composables/audienceView';
import {
  buildModel,
  buildShareCard,
  countedNote,
  customDays,
  customRangeProblem,
  daysWord,
  emptyMessage,
  canShareRange,
  headlineView,
  istToday,
  matrix,
  presetRange,
  rangeLabel,
  reportQuery,
  shareFilename,
  summaryRows,
  topSections,
  type RangePreset,
  type WaGroup,
  type WaNotReady,
  type WaReport,
} from '../composables/whatsappReadsView';

/**
 * Reports → WhatsApp (brief 2026-12-10-whatsapp-reads-by-device): how many article views came in through WhatsApp links, by tag (the
 * Premium group, the Channel, each staff phone), over a range the editor picks. The whole tab lives here so Reports.vue stays small: it
 * fetches `GET /api/reports/whatsapp` itself (the shared useApi: retry, 401 handling), draws one stacked chart, two tables and the
 * top-10 lists from that one payload, and owns its own share image.
 *
 * NULL IS NOT ZERO: a day the CMS did not count is a hatched gap and a "—", never a 0. Every figure below comes from the payload; the
 * span compared with is the server's `compare`. The pure logic is admin/src/composables/whatsappReadsView.ts (unit-tested).
 */
const api = useApi();
const preset = ref<RangePreset>(30);
const group = ref<WaGroup>('day');
const loading = ref(false);
const error = ref<string | null>(null);
const payload = ref<WaReport | WaNotReady | null>(null);

const todayKey = istToday();
const customFrom = ref('');
const customTo = ref('');
const customDayCount = computed(() => customDays(customFrom.value, customTo.value));

let seq = 0; // the newest request wins: a slow answer for an old choice must not overwrite a newer one
async function load() {
  const mine = ++seq;
  if (preset.value === 'custom') {
    const problem = customRangeProblem(customFrom.value, customTo.value);
    if (problem) {
      error.value = problem;
      return;
    }
  }
  loading.value = true;
  error.value = null;
  share.reset();
  try {
    const q = reportQuery({ preset: preset.value, group: group.value, from: customFrom.value, to: customTo.value });
    const res = await api.get<WaReport | WaNotReady>(`/api/reports/whatsapp?${q}`);
    if (mine === seq) payload.value = res;
  } catch (e) {
    if (mine !== seq) return;
    // A refused range (4xx) is the server's own sentence; a failure to load (5xx, no reply) says what to do next.
    const status = (e as ApiError | undefined)?.status;
    error.value = status && status < 500 ? apiErrorMessage(e) : `Couldn’t load the WhatsApp report (${apiErrorMessage(e)}). Press Refresh to try again.`;
    // A refused custom range leaves the report that was showing (it names its own dates); any other failure must not leave stale numbers.
    if (preset.value !== 'custom') payload.value = null;
  } finally {
    if (mine === seq) loading.value = false;
  }
}
function setPreset(p: RangePreset) {
  if (preset.value === p) return;
  preset.value = p;
  if (p === 'custom' && (!customFrom.value || !customTo.value)) {
    const r = presetRange(30);
    customFrom.value = r.from;
    customTo.value = r.to;
  }
  void load();
}
function setGroup(g: WaGroup) {
  if (group.value === g) return;
  group.value = g;
  void load();
}

// ----- the model -----
const ready = computed(() => (payload.value && payload.value.ready ? payload.value : null));
const notReady = computed(() => (payload.value && !payload.value.ready ? payload.value : null));
const notReadyMessage = computed(() => {
  const nr = notReady.value;
  if (!nr) return null;
  return nr.message || (nr.reason === 'source' ? 'WhatsApp reads come from the CMS feed.' : 'No WhatsApp views have been counted yet.');
});
const model = computed(() => (ready.value ? buildModel(ready.value) : null));
const head = computed(() => (ready.value ? headlineView(ready.value) : null));
const note = computed(() => (ready.value ? countedNote(ready.value) : ''));
const hasViews = computed(() => !!ready.value && ready.value.keys.length > 0);
const legend = computed(() => {
  const m = model.value;
  if (!m) return [];
  return [...m.series].sort((a, b) => b.total - a.total).map((s) => ({ id: s.id, color: s.color, outline: s.outline, label: s.label }));
});
const summary = computed(() => (ready.value && model.value ? summaryRows(ready.value, model.value) : []));
const grid = computed(() => (ready.value && model.value ? matrix(ready.value, model.value) : null));
const tops = computed(() => (ready.value && model.value ? topSections(ready.value, model.value) : []));
const rangeLine = computed(() => {
  const r = ready.value;
  return r ? `${rangeLabel(r.from, r.to)} · by ${r.group} (IST)` : '';
});
const manyBuckets = computed(() => (ready.value?.buckets.length ?? 0) > 120);
const footLine = computed(() => {
  const r = ready.value;
  const m = model.value;
  if (!r || !m) return '';
  const parts = ['“—” means not counted, not zero.'];
  if (m.anyPartlyCounted) parts.push(`A hatched bar has only some of its days counted, so it understates that ${m.noun}.`);
  if (r.group !== 'day' && r.buckets.some((b) => b.partial)) parts.push(`* part ${m.noun}: it is not over yet, or only part of it falls inside this range.`);
  if (r.countedThrough) parts.push(`Counted through ${fmtDay(r.countedThrough, { year: true })}.`);
  return parts.join(' ');
});

// ----- width: measured, so the chart fills its box -----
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

// ----- the key × bucket table: label pinned left, columns sized to fit (or scroll), newest + Total in view first -----
const dims = computed(() => {
  const nn = ready.value?.buckets.length ?? 0;
  const labelW = phone.value ? 104 : 192;
  const totalW = phone.value ? 60 : 68;
  const colW = phone.value ? 48 : Math.min(90, Math.max(40, Math.floor((width.value - labelW - totalW) / Math.max(nn, 1))));
  return { labelW, totalW, colW, tableW: labelW + nn * colW + totalW };
});
const gridWrap = ref<HTMLElement | null>(null);
watch(
  () => [grid.value, phone.value, dims.value.tableW] as const,
  async () => {
    await nextTick();
    if (gridWrap.value) gridWrap.value.scrollLeft = gridWrap.value.scrollWidth;
  },
  { flush: 'post' },
);

// ----- share image -----
const cardHost = ref<HTMLElement | null>(null);
const card = computed(() => (ready.value && canShareRange(ready.value) ? buildShareCard(ready.value) : null));
const share = useShareImage(
  cardHost,
  () => (ready.value ? shareFilename(ready.value) : 'taxscan-whatsapp-reads.png'),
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
  <div class="wa">
    <div class="wa-toolbar">
      <template v-if="!notReady">
        <div class="seg seg-range" role="group" aria-label="Range">
          <button :class="{ on: preset === 7 }" :aria-pressed="preset === 7" @click="setPreset(7)"><span class="long">Last </span>7 days</button>
          <button :class="{ on: preset === 30 }" :aria-pressed="preset === 30" @click="setPreset(30)"><span class="long">Last </span>30 days</button>
          <button :class="{ on: preset === 90 }" :aria-pressed="preset === 90" @click="setPreset(90)"><span class="long">Last </span>90 days</button>
          <button :class="{ on: preset === 'custom' }" :aria-pressed="preset === 'custom'" @click="setPreset('custom')">Custom…</button>
        </div>
        <div class="seg seg-group" role="group" aria-label="Group by">
          <button :class="{ on: group === 'day' }" :aria-pressed="group === 'day'" @click="setGroup('day')">By day</button>
          <button :class="{ on: group === 'week' }" :aria-pressed="group === 'week'" @click="setGroup('week')">By week</button>
          <button :class="{ on: group === 'month' }" :aria-pressed="group === 'month'" @click="setGroup('month')">By month</button>
        </div>
      </template>
      <span class="spacer" />
      <div v-if="!notReady" class="wa-actions" :class="{ 'has-share': share.canShareFiles.value }">
        <button v-if="share.canShareFiles.value" class="btn btn-primary" :disabled="!canShare" @click="share.share()">Share image</button>
        <button class="btn" :disabled="!canShare" @click="share.download()">Download image</button>
        <button class="btn copy-btn" :disabled="!canShare" @click="share.copy()">Copy image</button>
        <button class="btn" :disabled="loading" @click="load">{{ loading ? 'Loading…' : 'Refresh' }}</button>
      </div>
    </div>

    <div v-if="preset === 'custom' && !notReady" class="custom-range">
      <label>From <input v-model="customFrom" type="date" :max="todayKey" /></label>
      <label>To <input v-model="customTo" type="date" :max="todayKey" /></label>
      <button class="btn btn-primary" :disabled="loading || !customFrom || !customTo" @click="load">Apply</button>
      <span v-if="customDayCount" class="muted">{{ daysWord(customDayCount) }}, compared with the {{ customDayCount }} before</span>
    </div>

    <div v-if="error" class="banner err" role="alert">{{ error }}</div>
    <div v-if="share.error.value" class="banner err">{{ share.error.value }}</div>
    <div v-if="share.notice.value" class="banner ok">{{ share.notice.value }}</div>

    <!-- Not ready: the server's own sentence and nothing else (no range, no chart, no buttons). -->
    <div v-if="notReadyMessage" class="card"><p class="not-ready">{{ notReadyMessage }}</p></div>

    <div v-else-if="ready && model && head" class="report-sheet wa-sheet" :class="{ refreshing: loading }">
      <div class="report-head">
        <div class="report-title">Taxscan WhatsApp Reads Report</div>
        <div class="report-range">{{ rangeLine }}</div>
      </div>

      <div ref="inner" class="wa-inner">
        <!-- Headline: all WhatsApp views in the range, and which way they moved against the span before. -->
        <div class="headline">
          <div class="hl-main">
            <div class="hl-num">{{ head.total }}</div>
            <div class="hl-label">views from WhatsApp</div>
            <div class="hl-sub">{{ head.daysLine }}</div>
          </div>
          <div class="hl-change">
            <div v-if="head.change" class="hl-line">
              <span class="hl-delta" :class="head.change.dir">{{ head.change.text }}</span>
              <span class="hl-sub">{{ head.against }}</span>
            </div>
            <div v-if="head.compareNote" class="hl-sub hl-weak">{{ head.compareNote }}</div>
          </div>
          <div v-if="head.shareOfAll" class="hl-share">
            <strong>{{ head.shareOfAll }}</strong>
            <span class="hl-sub">of all article views</span>
          </div>
        </div>

        <p v-if="note" class="wa-note"><i class="hatch-sw" aria-hidden="true" />{{ note }}</p>

        <p v-if="!hasViews" class="muted wa-none">{{ emptyMessage(ready) }}</p>

        <template v-else>
          <section class="wa-chart">
            <h3 class="wa-h">WhatsApp views by tag</h3>
            <p class="wa-sub">
              One bar per {{ model.noun }}, stacked by tag.
              <template v-if="manyBuckets"> A long range reads better “By week”.</template>
            </p>
            <ul class="legend" aria-label="Key">
              <li v-for="s in legend" :key="s.id"><i :class="{ outlined: s.outline }" :style="{ backgroundColor: s.color }" />{{ s.label }}</li>
              <li v-if="model.anyUncounted"><i class="hatch-sw" />Not counted (not zero)</li>
              <li v-if="model.anyPartlyCounted"><i class="part-sw" />Some days not counted</li>
            </ul>
            <WaReadsChart :report="ready" :model="model" :width="width" :phone="phone" />
          </section>

          <section class="wa-block">
            <h3 class="wa-h">By tag</h3>
            <table class="wa-sum stack">
              <caption class="sr-only">
                WhatsApp views by tag, with each tag’s share and its change against the previous range
              </caption>
              <thead>
                <tr>
                  <th class="l">Tag</th>
                  <th>Views</th>
                  <th>Change</th>
                  <th>Of WhatsApp</th>
                  <th>Of all views</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in summary" :key="r.key">
                  <td class="cell-lead l">
                    <span class="lead-row">
                      <span class="tagname"><i class="sw" :class="{ outlined: r.outline }" :style="{ backgroundColor: r.color }" />{{ r.label }}</span>
                      <span v-if="r.change" class="chg-sm" :class="r.change.dir" :title="r.changeTitle">{{ r.change.text }}<small> vs previous</small></span>
                    </span>
                  </td>
                  <td data-label="Views" class="num strong">{{ r.views }}</td>
                  <td class="num cell-hide-sm" :class="r.change?.dir ?? 'flat'" :title="r.changeTitle">{{ r.change?.text ?? '—' }}</td>
                  <td data-label="Of WhatsApp" class="num">{{ r.ofWhatsApp }}</td>
                  <td data-label="Of all views" class="num">{{ r.ofAll }}</td>
                </tr>
              </tbody>
            </table>
          </section>

          <section v-if="grid" class="wa-block">
            <h3 class="wa-h">Views by {{ model.noun }}</h3>
            <p v-if="phone && grid.heads.length > 3" class="wa-sub">Swipe sideways for earlier {{ model.noun }}s.</p>
            <div ref="gridWrap" class="heat-scroll">
              <table class="heat wa-grid" :class="{ tight: !phone && dims.colW < 56 }" :style="{ width: `${dims.tableW}px` }">
                <caption class="sr-only">
                  WhatsApp views by tag and by {{ model.noun }}. A dash means the {{ model.noun }} was not counted.
                </caption>
                <colgroup>
                  <col :style="{ width: `${dims.labelW}px` }" />
                  <col v-for="(_h, i) in grid.heads" :key="i" :style="{ width: `${dims.colW}px` }" />
                  <col :style="{ width: `${dims.totalW}px` }" />
                </colgroup>
                <thead>
                  <tr>
                    <th class="heat-label">Tag</th>
                    <th v-for="(h, i) in grid.heads" :key="i" :class="{ 'th-gap': h.uncounted }" :title="h.title">{{ h.text }}</th>
                    <th class="th-total">Total</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="r in grid.rows" :key="r.key">
                    <td class="heat-label" :title="r.label"><i class="sw" :class="{ outlined: r.outline }" :style="{ backgroundColor: r.color }" />{{ r.label }}</td>
                    <td v-for="(c, i) in r.cells" :key="i" :class="{ none: c.none }" :title="c.none ? 'not counted' : undefined">{{ c.text }}</td>
                    <td class="td-total">{{ r.total }}</td>
                  </tr>
                  <tr class="foot">
                    <td class="heat-label">All WhatsApp</td>
                    <td v-for="(c, i) in grid.foot.cells" :key="i" :class="{ none: c.none }" :title="c.none ? 'not counted' : undefined">{{ c.text }}</td>
                    <td class="td-total">{{ grid.foot.total }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section class="wa-block">
            <h3 class="wa-h">Most-read articles by tag</h3>
            <p class="wa-sub">The 10 most-read for each tag over this range. Tap a tag to open its list.</p>
            <details v-for="t in tops" :key="t.key" class="wa-top">
              <summary>
                <span class="t-label"><i class="sw" :class="{ outlined: t.outline }" :style="{ backgroundColor: t.color }" />{{ t.label }}</span>
                <span class="t-total">{{ t.total }}</span>
              </summary>
              <ol v-if="t.items.length" class="top-list">
                <li v-for="(a, i) in t.items" :key="a.path">
                  <span class="rank">{{ i + 1 }}</span>
                  <span class="t-head">
                    <a v-if="a.href" :href="a.href" target="_blank" rel="noopener noreferrer">{{ a.headline }}</a>
                    <template v-else>{{ a.headline }}</template>
                    <span v-if="a.pushed" class="chip" title="We sent this article as a push notification">Pushed by us</span>
                  </span>
                  <span class="t-views">{{ a.views }}</span>
                </li>
              </ol>
              <p v-else class="muted top-none">No article figures for this tag.</p>
            </details>
          </section>
        </template>

        <div class="report-foot">{{ footLine }}</div>
      </div>
    </div>

    <div v-else-if="!loading && !error" class="card"><p class="muted" style="margin: 0">No WhatsApp data yet.</p></div>
    <div v-else-if="loading && !ready" class="card"><p class="muted" style="margin: 0">Loading…</p></div>

    <!-- The share image's source: rendered off-screen at its fixed width, never shown, captured on Download / Copy / Share. -->
    <div ref="cardHost" class="share-card-host" aria-hidden="true">
      <ShareCard v-if="card" :card="card" />
    </div>
  </div>
</template>

<style scoped>
.wa-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 4px;
}
.spacer {
  flex: 1;
}
.wa-actions {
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
.not-ready {
  margin: 0;
  font-weight: 600;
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
  margin-top: 16px;
  font-size: 11px;
  color: var(--muted);
  max-width: 880px;
}

/* ---- headline: the number, its move, the share ---- */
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
  font-variant-numeric: tabular-nums;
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
  max-width: 360px;
}
.hl-line {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 2px 8px;
}
.hl-delta {
  font-size: 18px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.hl-delta.up {
  color: #16a34a;
}
.hl-delta.down {
  color: #dc2626;
}
.hl-delta.flat {
  color: var(--muted);
}
.hl-weak {
  color: #92400e;
}
.hl-share {
  font-size: 15px;
  padding-bottom: 3px;
  font-variant-numeric: tabular-nums;
}
.hl-share strong {
  font-size: 18px;
  margin-right: 6px;
}

/* ---- the counted-from line ---- */
.wa-note {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  margin: 18px 0 4px;
  padding: 9px 13px;
  background: #f8fafc;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 12px;
  color: #334155;
  line-height: 1.5;
}
.wa-none {
  margin: 18px 0 4px;
}
.hatch-sw {
  flex: none;
  display: inline-block;
  width: 11px;
  height: 11px;
  border-radius: 2px;
  margin-top: 3px;
  background: repeating-linear-gradient(135deg, rgba(148, 163, 184, 0.7) 0 2px, #fff 2px 4px);
  border: 1px solid #cbd5e1;
  box-sizing: border-box;
}

/* ---- sections ---- */
.wa-chart,
.wa-block {
  margin-top: 24px;
}
.wa-h {
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: #0f172a;
}
.wa-sub {
  margin: 2px 0 8px;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.35;
}
.legend {
  list-style: none;
  margin: 0 0 8px;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 2px 16px;
  font-size: 12px;
  color: #334155;
}
.legend li {
  display: flex;
  align-items: center;
  gap: 7px;
  line-height: 1.7;
}
.legend i {
  width: 11px;
  height: 11px;
  border-radius: 2px;
  flex: none;
}
.legend i.hatch-sw {
  margin-top: 0;
}
.legend i.part-sw {
  background: repeating-linear-gradient(135deg, rgba(255, 255, 255, 0.5) 0 1.5px, transparent 1.5px 3.5px), #0b2545;
}
.sw {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  margin-right: 7px;
  flex: none;
  vertical-align: baseline;
}
/* A white tag has no edge on a white page: the same 1 px slate outline the chart draws on its bars (OUTLINE_COLOR). */
.sw.outlined,
.legend i.outlined {
  box-shadow: inset 0 0 0 1px #64748b;
}

/* ---- By tag (stacks into cards on a phone: app.css table.stack) ---- */
table.wa-sum {
  width: 100%;
  max-width: 900px;
  border-collapse: collapse;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
table.wa-sum th {
  padding: 6px 10px;
  text-align: right;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
table.wa-sum td {
  padding: 9px 10px;
  text-align: right;
  border-bottom: 1px solid #f1f5f9;
}
table.wa-sum th.l,
table.wa-sum td.l {
  text-align: left;
}
table.wa-sum td.strong {
  font-weight: 700;
}
table.wa-sum td.up,
.chg-sm.up {
  color: #16a34a;
  font-weight: 600;
}
table.wa-sum td.down,
.chg-sm.down {
  color: #dc2626;
  font-weight: 600;
}
table.wa-sum td.flat,
.chg-sm.flat {
  color: var(--muted);
}
.tagname {
  display: inline-flex;
  align-items: center;
  font-weight: 600;
}
.chg-sm {
  display: none;
}
.chg-sm small {
  font-weight: 400;
  color: var(--muted);
  font-size: 11px;
}

/* ---- the key × bucket grid (the same .heat language as the other tabs; those rules are scoped to Reports.vue) ---- */
.heat-scroll {
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
  margin-top: 6px;
}
table.heat {
  /* Separate (not collapsed) borders: a pinned label cell then paints its whole box, so the figures sliding under it never peek out
     of a half-pixel border strip. A cell draws only its right and bottom hairline. */
  border-collapse: separate;
  border-spacing: 0;
  table-layout: fixed;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
table.heat th,
table.heat td {
  border: 0;
  border-right: 1px solid #fff;
  border-bottom: 1px solid #fff;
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
  /* "20 Nov" stacks as 20 / Nov in a narrow column instead of being cut short. */
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  line-height: 1.2;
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
  /* A seam on the pinned edge so a column sliding under it reads as scrolled. background-image (never the shorthand) so the label colour
     survives. */
  background-image: linear-gradient(to left, #94a3b8 2px, transparent 2px);
}
table.heat th.heat-label {
  background-color: #1e293b;
  color: #fff;
}
table.heat td.none {
  color: #94a3b8;
}
/* A bucket the CMS did not count: hatched head, like the gap in the chart. */
table.heat th.th-gap {
  background-image: repeating-linear-gradient(135deg, rgba(148, 163, 184, 0.4) 0 3px, transparent 3px 6px);
}
table.heat th.th-total,
table.heat td.td-total {
  font-weight: 700;
  text-align: right;
}
table.heat td.td-total {
  background-color: #e2e8f0;
}
table.heat tr.foot td {
  font-weight: 700;
  box-shadow: inset 0 2px 0 var(--border);
}
table.heat tr.foot td.td-total {
  background-color: #cbd5e1;
}
table.heat.tight th,
table.heat.tight td {
  padding-left: 4px;
  padding-right: 4px;
}
table.heat td.heat-label .sw {
  margin-right: 6px;
}

/* ---- most-read lists ---- */
.wa-top {
  border-bottom: 1px solid var(--border);
}
.wa-top:first-of-type {
  border-top: 1px solid var(--border);
}
.wa-top summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 44px;
  padding: 6px 4px 6px 24px;
  cursor: pointer;
  list-style: none;
  position: relative;
  font-size: 13px;
}
.wa-top summary::-webkit-details-marker {
  display: none;
}
.wa-top summary::before {
  content: '';
  position: absolute;
  left: 6px;
  top: 50%;
  width: 6px;
  height: 6px;
  margin-top: -5px;
  border-right: 2px solid #64748b;
  border-bottom: 2px solid #64748b;
  transform: rotate(-45deg);
  transition: transform 0.12s;
}
.wa-top[open] summary::before {
  transform: rotate(45deg);
}
.wa-top summary:focus-visible {
  outline: 2px solid #0b2545;
  outline-offset: -2px;
  border-radius: 4px;
}
.t-label {
  display: inline-flex;
  align-items: center;
  font-weight: 600;
  min-width: 0;
}
.t-total {
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.top-list {
  list-style: none;
  margin: 0 0 10px;
  padding: 0 4px 0 24px;
}
.top-list li {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 7px 0;
  border-top: 1px solid #f1f5f9;
  font-size: 13px;
  line-height: 1.4;
}
.rank {
  flex: none;
  width: 18px;
  color: #94a3b8;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.t-head {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.t-head a {
  color: #0f172a;
  text-decoration: underline;
  text-decoration-color: #cbd5e1;
  text-underline-offset: 2px;
}
.t-head a:hover {
  text-decoration-color: #0b2545;
}
.chip {
  display: inline-block;
  margin-left: 8px;
  padding: 0 6px;
  font-size: 11px;
  line-height: 1.6;
  color: #475569;
  background: #e2e8f0;
  border-radius: 4px;
  white-space: nowrap;
}
.t-views {
  flex: none;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.top-none {
  margin: 0 0 10px 24px;
  font-size: 13px;
}

/* ---- phones ---- */
@media (max-width: 720px) {
  .wa-toolbar .seg {
    display: grid;
    width: 100%;
  }
  .seg-range {
    grid-template-columns: repeat(4, 1fr);
  }
  .seg-group {
    grid-template-columns: repeat(3, 1fr);
  }
  .wa-toolbar .seg button {
    padding: 10px 4px;
    min-height: 44px;
  }
  .seg .long {
    display: none;
  }
  .wa-actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    width: 100%;
  }
  .wa-actions .btn {
    min-height: 44px;
  }
  /* An odd button out (Refresh beside two others) takes the whole row rather than sitting alone. */
  .wa-actions > .btn:last-child:nth-child(odd) {
    grid-column: 1 / -1;
  }
  /* The phone share sheet already offers Copy, so where Share exists Copy steps aside. */
  .wa-actions.has-share .copy-btn {
    display: none;
  }
  /* Two date fields side by side, Apply and the hint under them (the row used to wrap unevenly). */
  .custom-range {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px 10px;
  }
  .custom-range label {
    flex-direction: column;
    align-items: stretch;
    gap: 3px;
    min-width: 0;
  }
  .custom-range input[type='date'] {
    font-size: 16px; /* stop iOS zoom-on-focus */
    min-height: 44px;
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
  }
  .custom-range .btn,
  .custom-range .muted {
    grid-column: 1 / -1;
  }
  .custom-range .btn {
    min-height: 44px;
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
  /* "By tag" as cards: the name on top with its change beside it, the three shares in a row under it. */
  table.wa-sum td.l {
    text-align: left !important;
  }
  /* Fixed first column, two equal ones: every card lines up, and "OF WHATSAPP" stays on one line. */
  table.wa-sum.stack tr {
    grid-template-columns: 62px minmax(0, 1fr) minmax(0, 1fr);
  }
  .lead-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
  }
  .chg-sm {
    display: inline;
    white-space: nowrap !important;
    font-size: 13px;
    font-variant-numeric: tabular-nums;
  }
  table.wa-sum td {
    border-bottom: 0;
  }
  table.wa-sum td.num {
    font-size: 14px;
  }
  table.heat th,
  table.heat td {
    padding: 5px 6px;
  }
  /* A row label may wrap on two lines rather than be cut off. */
  table.heat td.heat-label {
    white-space: normal;
    overflow: visible;
    text-overflow: clip;
    line-height: 1.25;
  }
  .wa-top summary {
    padding-left: 22px;
  }
  .top-list {
    padding-left: 4px;
  }
  .top-none {
    margin-left: 4px;
  }
}
</style>
