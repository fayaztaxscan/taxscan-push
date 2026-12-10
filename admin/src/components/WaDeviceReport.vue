<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useApi } from '../composables/useApi';
import { useShareImage } from '../composables/useShareImage';
import { downloadAuthed } from '../composables/downloadAuthed';
import { deviceErrorMessage, errorCode, promoKindLabel, stamp } from '../composables/deviceView';
import { fmtCount, fmtDay } from '../composables/audienceView';
import { istToday } from '../composables/whatsappReadsView';
import {
  adRangeProblem,
  adReportQuery,
  adShareFilename,
  axisLabel,
  axisLabelIndexes,
  buildAdShareCard,
  canShareReport,
  csvFallbackName,
  dayChart,
  defaultPromoId,
  fmtPerPost,
  isEmptyReport,
  promoOptionLabel,
  reportRangeLine,
  shownRows,
  sortPromos,
  type AdRangePreset,
  type AdReport,
  type PromoPicker,
  type PromoPickerItem,
} from '../composables/whatsappAdsView';
import ShareCard from './ShareCard.vue';

/**
 * The Ad report tab (seniors): what one ad earned for its advertiser. An ad is a course, product or page push scheduled in Compose, posted on
 * the WhatsApp lists (each device, and the Premium Group) with a Taxscan tracked link per list. Posts come from the lists' own "Posted" marks,
 * clicks from that link; both are counted per list and per IST day. One range (Last 7 days / Last 30 days / Custom) chooses which pushes are
 * offered AND which days are counted. The page shows the totals, the lists and the days, and hands out two things the advertiser can use: a CSV
 * the SERVER makes (this screen never builds one), and a summary image in the house share-card style.
 *
 * Every figure comes from the one `GET /promos/:campaignId/report` payload, and the image is drawn from that same payload, so the screen,
 * the CSV and the card cannot disagree. A refused range (400 bad_range) is the server's own sentence, shown as it comes. The pure logic is
 * admin/src/composables/whatsappAdsView.ts (unit-tested).
 */
const api = useApi();
const base = '/api/whatsapp-devices';

const promos = ref<PromoPickerItem[]>([]);
const promosLoaded = ref(false);
const promoId = ref('');
const preset = ref<AdRangePreset>(7);
const todayKey = istToday();
const customFrom = ref('');
const customTo = ref('');

const report = ref<AdReport | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const fileNotice = ref<string | null>(null);
const fileError = ref<string | null>(null);
const csvBusy = ref(false);

const options = computed(() => sortPromos(promos.value));

// ---- Loading ----------------------------------------------------------------------------------------------------------
let seq = 0; // the newest request wins: a slow answer for an old choice must not overwrite a newer one

/** The range the screen asks for ("" = the server's own default, the last 7 days), or null when a custom range is not valid yet. */
function rangeQuery(): string | null {
  if (preset.value === 'custom') {
    const problem = adRangeProblem(customFrom.value, customTo.value);
    if (problem) {
      error.value = problem;
      return null;
    }
  }
  return adReportQuery({ preset: preset.value, from: customFrom.value, to: customTo.value });
}

/** The pushes of the range, then the report of the chosen one (the newest unless the person's choice is still in the list). */
async function loadPromos(): Promise<void> {
  error.value = null;
  const q = rangeQuery();
  if (q === null) return;
  const mine = ++seq;
  loading.value = true;
  try {
    const res = await api.get<PromoPicker>(`${base}/promos${q}`);
    if (mine !== seq) return;
    promos.value = res.promos;
    promosLoaded.value = true;
    if (!res.promos.some((x) => x.campaignId === promoId.value)) promoId.value = defaultPromoId(res.promos) ?? '';
    if (!promoId.value) {
      report.value = null;
      share.reset();
      return;
    }
  } catch (e) {
    if (mine !== seq) return;
    // The server's own sentence wins (a refused range says what to change); what was on screen stays, because it names its own dates.
    error.value = deviceErrorMessage(e, 'Could not load the pushes.');
    if (errorCode(e) !== 'bad_range') report.value = null;
    return;
  } finally {
    if (mine === seq) loading.value = false;
  }
  await loadReport();
}

async function loadReport(): Promise<void> {
  if (!promoId.value) return;
  const q = rangeQuery();
  if (q === null) return;
  const mine = ++seq;
  loading.value = true;
  error.value = null;
  fileNotice.value = null;
  fileError.value = null;
  share.reset();
  active.value = null;
  try {
    const res = await api.get<AdReport>(`${base}/promos/${encodeURIComponent(promoId.value)}/report${q}`);
    if (mine === seq) report.value = res;
  } catch (e) {
    if (mine !== seq) return;
    error.value = deviceErrorMessage(e, 'Could not load the report.');
    if (preset.value !== 'custom' || errorCode(e) !== 'bad_range') report.value = null;
  } finally {
    if (mine === seq) loading.value = false;
  }
}

function onPromoChange(ev: Event): void {
  promoId.value = (ev.target as HTMLSelectElement).value;
  report.value = null;
  void loadReport();
}
function setPreset(p: AdRangePreset): void {
  if (preset.value === p) return;
  preset.value = p;
  if (p === 'custom') {
    if (!customFrom.value || !customTo.value) {
      const r = report.value;
      customFrom.value = r?.from ?? todayKey;
      customTo.value = r?.to ?? todayKey;
    }
    return; // the dates are applied with the Apply button
  }
  void loadPromos();
}

// ---- The figures ------------------------------------------------------------------------------------------------------
const empty = computed(() => !!report.value && isEmptyReport(report.value));
const rangeLine = computed(() => (report.value ? reportRangeLine(report.value) : ''));
const perPost = computed(() => (report.value ? fmtPerPost(report.value.totals.clicksPerPost, report.value.totals.posts) : '—'));
const chart = computed(() => (report.value ? dayChart(report.value.byDay) : null));
const labelAt = computed(() => axisLabelIndexes(chart.value?.bars.length ?? 0, phone.value));
const dense = computed(() => (chart.value?.bars.length ?? 0) > 60);
const rowList = computed(() => (report.value ? shownRows(report.value.rows) : { rows: [], hidden: 0 }));
const dayFmt = (day: string): string => fmtDay(day, { weekday: true });

// Hover / tap on a day shows its numbers above the chart (the table views below carry the same numbers for everyone).
const active = ref<number | null>(null);
const readout = computed(() => {
  const c = chart.value;
  if (!c) return '';
  const b = active.value === null ? null : c.bars[active.value];
  return b ? `${b.label} · ${b.tip}` : 'Hover or tap a day to see its numbers.';
});
function tapDay(i: number): void {
  active.value = active.value === i ? null : i;
}

// ---- Downloads --------------------------------------------------------------------------------------------------------
async function downloadCsv(): Promise<void> {
  const r = report.value;
  if (!r || csvBusy.value) return;
  csvBusy.value = true;
  fileNotice.value = null;
  fileError.value = null;
  share.reset();
  // The range the screen shows (the server's own resolved dates), so the file always matches what is on the page.
  const path = `${base}/promos/${encodeURIComponent(r.promo.campaignId)}/report.csv?from=${r.from}&to=${r.to}`;
  const res = await downloadAuthed(path, csvFallbackName(r));
  if (res.ok) fileNotice.value = `Downloaded ${res.filename}. Open it in Excel or Sheets.`;
  else fileError.value = res.message;
  csvBusy.value = false;
}

const cardHost = ref<HTMLElement | null>(null);
const card = computed(() => (report.value && canShareReport(report.value) ? buildAdShareCard(report.value) : null));
const share = useShareImage(
  cardHost,
  () => (report.value ? adShareFilename(report.value) : 'taxscan-whatsapp-ad.png'),
  () => !!card.value,
);
const canShare = computed(() => !!card.value && !loading.value);

// ---- Phone or not (the chart's label spacing) -------------------------------------------------------------------------
const phone = ref(false);
let mq: MediaQueryList | null = null;
const onMq = (): void => {
  phone.value = !!mq?.matches;
};

onMounted(() => {
  mq = window.matchMedia('(max-width: 720px)');
  phone.value = mq.matches;
  mq.addEventListener('change', onMq);
  share.detectFileShare();
  void loadPromos();
});
onBeforeUnmount(() => mq?.removeEventListener('change', onMq));
</script>

<template>
  <section class="rep">
    <div class="toolbar">
      <h2 class="rep-h2">Ad report</h2>
      <button type="button" class="btn" :disabled="loading" @click="loadPromos">{{ loading ? 'Loading…' : 'Refresh' }}</button>
    </div>
    <p class="muted rep-rule">
      An ad is a course, product or page push scheduled in Compose. Posts are what the lists marked as posted; clicks are taps on the Taxscan link in
      each post. Choose the days and the push, then send the advertiser the CSV or the summary image.
    </p>

    <p v-if="!promosLoaded && !error" class="muted" style="font-size: 14px">Loading…</p>

    <template v-if="promosLoaded || error">
      <div class="rep-controls">
        <div class="rep-bar">
          <div class="seg" role="group" aria-label="Days">
            <button type="button" :class="{ on: preset === 7 }" :aria-pressed="preset === 7" @click="setPreset(7)">Last 7 days</button>
            <button type="button" :class="{ on: preset === 30 }" :aria-pressed="preset === 30" @click="setPreset(30)">Last 30 days</button>
            <button type="button" :class="{ on: preset === 'custom' }" :aria-pressed="preset === 'custom'" @click="setPreset('custom')">Custom…</button>
          </div>
          <span class="spacer" />
          <div class="rep-actions" :class="{ 'has-share': share.canShareFiles.value }">
            <button v-if="share.canShareFiles.value" type="button" class="btn btn-primary" :disabled="!canShare" @click="share.share()">Share image</button>
            <button type="button" class="btn" :disabled="!report || csvBusy" @click="downloadCsv">{{ csvBusy ? 'Preparing…' : 'Download CSV' }}</button>
            <button type="button" class="btn" :disabled="!canShare" @click="share.download()">Download image</button>
            <button type="button" class="btn copy-btn" :disabled="!canShare" @click="share.copy()">Copy image</button>
          </div>
        </div>
        <div v-if="preset === 'custom'" class="custom-range">
          <label>From <input v-model="customFrom" type="date" :max="todayKey" /></label>
          <label>To <input v-model="customTo" type="date" :max="todayKey" /></label>
          <button type="button" class="btn btn-primary" :disabled="loading || !customFrom || !customTo" @click="loadPromos">Apply</button>
          <span class="muted">At most 400 days.</span>
        </div>
        <div v-if="options.length" class="rep-pick">
          <label for="rep-promo">Push</label>
          <select id="rep-promo" :value="promoId" @change="onPromoChange">
            <option v-for="p in options" :key="p.campaignId" :value="p.campaignId">{{ promoOptionLabel(p) }}</option>
          </select>
        </div>
      </div>

      <div v-if="promosLoaded && options.length === 0 && !error" class="card" style="margin-top: 12px">
        <p class="rep-none">No course, product or page push was sent in these days. Try a longer range, or schedule one in Compose.</p>
      </div>

      <div v-if="error" class="banner err" role="alert">
        {{ error }}
        <button v-if="!promosLoaded" type="button" class="btn btn-mini" style="margin-left: 8px" @click="loadPromos">Try again</button>
      </div>
      <div v-if="fileError" class="banner err" role="alert">{{ fileError }}</div>
      <div v-if="share.error.value" class="banner err" role="alert">{{ share.error.value }}</div>
      <div v-if="fileNotice" class="banner ok" role="status">{{ fileNotice }}</div>
      <div v-if="share.notice.value" class="banner ok" role="status">{{ share.notice.value }}</div>

      <div v-if="report && chart" class="report-sheet" :class="{ refreshing: loading }">
        <div class="report-head">
          <div class="report-title-row">
            <div class="report-title">{{ report.promo.title }}</div>
            <span class="rep-kind">{{ promoKindLabel(report.promo.kind) }}</span>
          </div>
          <div class="report-range">
            <template v-if="report.promo.pushedAt">Pushed {{ stamp(report.promo.pushedAt) }} IST · </template>{{ rangeLine }}
          </div>
        </div>

        <!-- The headline: what the advertiser paid for. Clicks lead; the proof the posts happened sits beside it. -->
        <div class="headline">
          <div class="hl-main">
            <div class="hl-num">{{ fmtCount(report.totals.clicks) }}</div>
            <div class="hl-label">{{ report.totals.clicks === 1 ? 'click' : 'clicks' }}</div>
          </div>
          <div class="hl-side">
            <div class="hl-num hl-num-sm">{{ fmtCount(report.totals.posts) }}</div>
            <div class="hl-label">{{ report.totals.posts === 1 ? 'post' : 'posts' }}</div>
          </div>
          <div class="hl-side">
            <div class="hl-num hl-num-sm">{{ perPost }}</div>
            <div class="hl-label">clicks per post</div>
          </div>
        </div>

        <p v-if="empty" class="muted rep-empty">No posts or clicks for this push in these days. Try a longer range.</p>

        <template v-else>
          <section class="rep-block">
            <h3 class="rep-h">By list</h3>
            <table class="rep-tbl rep-dev stack">
              <caption class="sr-only">
                Posts, clicks and clicks per post for each WhatsApp list
              </caption>
              <thead>
                <tr>
                  <th class="l">List</th>
                  <th>Posts</th>
                  <th>Clicks</th>
                  <th>Clicks per post</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="l in report.lists" :key="l.listKey">
                  <td class="cell-lead l">{{ l.name }}</td>
                  <td data-label="Posts" class="num">{{ fmtCount(l.posts) }}</td>
                  <td data-label="Clicks" class="num strong">{{ fmtCount(l.clicks) }}</td>
                  <td data-label="Clicks per post" class="num">{{ fmtPerPost(l.clicksPerPost, l.posts) }}</td>
                </tr>
              </tbody>
            </table>
          </section>

          <section class="rep-block">
            <h3 class="rep-h">By day</h3>
            <p class="rep-readout" aria-live="polite">{{ readout }}</p>
            <div class="rep-chart" :class="{ dense }" aria-hidden="true" @pointerleave="active = null">
              <div class="strip named">
                <div class="strip-name">Clicks per day</div>
                <div class="strip-y"><span>{{ fmtCount(chart.clicksMax) }}</span><span>0</span></div>
                <div class="strip-plot strip-tall">
                  <div class="slots">
                    <div
                      v-for="(b, i) in chart.bars"
                      :key="b.day"
                      class="slot"
                      :class="{ on: active === i }"
                      @pointerenter="active = i"
                      @click="tapDay(i)"
                    >
                      <i class="bar bar-clicks" :class="{ some: b.clicksH > 0 }" :style="{ height: b.clicksH * 100 + '%' }"></i>
                    </div>
                  </div>
                </div>
              </div>
              <div class="strip named">
                <div class="strip-name">Posts per day</div>
                <div class="strip-y"><span>{{ fmtCount(chart.postsMax) }}</span><span>0</span></div>
                <div class="strip-plot strip-short">
                  <div class="slots">
                    <div
                      v-for="(b, i) in chart.bars"
                      :key="b.day"
                      class="slot"
                      :class="{ on: active === i }"
                      @pointerenter="active = i"
                      @click="tapDay(i)"
                    >
                      <i class="bar bar-posts" :class="{ some: b.postsH > 0 }" :style="{ height: b.postsH * 100 + '%' }"></i>
                    </div>
                  </div>
                </div>
              </div>
              <div class="strip">
                <div class="strip-y"></div>
                <div class="xaxis">
                  <div v-for="(b, i) in chart.bars" :key="b.day" class="xslot">
                    <span v-if="labelAt.has(i)">{{ axisLabel(b.day) }}</span>
                  </div>
                </div>
              </div>
            </div>

            <details class="rep-details">
              <summary>Days as a table</summary>
              <table class="rep-tbl stack">
                <caption class="sr-only">
                  Posts and clicks for each day of the range
                </caption>
                <thead>
                  <tr>
                    <th class="l">Day</th>
                    <th>Posts</th>
                    <th>Clicks</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="d in report.byDay" :key="d.day">
                    <td class="cell-lead l">{{ dayFmt(d.day) }}</td>
                    <td data-label="Posts" class="num">{{ fmtCount(d.posts) }}</td>
                    <td data-label="Clicks" class="num">{{ fmtCount(d.clicks) }}</td>
                  </tr>
                </tbody>
              </table>
            </details>
          </section>

          <section class="rep-block">
            <details class="rep-details rep-details-solo">
              <summary>Day by list · {{ fmtCount(report.rows.length) }} {{ report.rows.length === 1 ? 'row' : 'rows' }}</summary>
              <p class="muted rep-sub">The same rows as the CSV. Days and lists with no post and no click are left out.</p>
              <table class="rep-tbl stack">
                <caption class="sr-only">
                  Posts and clicks for each day and list
                </caption>
                <thead>
                  <tr>
                    <th class="l">Day</th>
                    <th class="l">List</th>
                    <th>Posts</th>
                    <th>Clicks</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="c in rowList.rows" :key="c.day + c.listKey">
                    <td class="cell-lead l">{{ dayFmt(c.day) }}</td>
                    <td data-label="List" class="l">{{ c.list }}</td>
                    <td data-label="Posts" class="num">{{ fmtCount(c.posts) }}</td>
                    <td data-label="Clicks" class="num">{{ fmtCount(c.clicks) }}</td>
                  </tr>
                </tbody>
              </table>
              <p v-if="rowList.hidden" class="muted rep-sub">
                Showing the first {{ fmtCount(rowList.rows.length) }} of {{ fmtCount(report.rows.length) }} rows. The CSV has all of them.
              </p>
            </details>
          </section>
        </template>

        <div class="report-foot">
          Days are IST. Clicks are taps on the push’s Taxscan link; link previews and crawlers are not counted. Posts are what a list marked as posted.
        </div>
      </div>
      <div v-else-if="loading" class="card" style="margin-top: 12px"><p class="muted" style="margin: 0">Loading…</p></div>
    </template>

    <!-- The share image's source: rendered off-screen at its fixed width, never shown, captured on Download / Copy / Share. -->
    <div ref="cardHost" class="share-card-host" aria-hidden="true">
      <ShareCard v-if="card" :card="card" />
    </div>
  </section>
</template>

<style scoped>
.rep-h2 {
  margin: 0;
  font-size: 16px;
}
.rep-rule {
  margin: 0 0 12px;
  font-size: 13px;
}
.rep-none {
  margin: 0;
  font-size: 15px;
}
.spacer {
  flex: 1;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
.share-card-host {
  position: fixed;
  left: -10000px;
  top: 0;
  pointer-events: none;
}

/* ---- controls ---- */
.rep-controls {
  display: grid;
  gap: 10px;
}
.rep-pick {
  max-width: 560px;
}
.rep-pick select {
  min-height: 40px;
  padding-right: 34px;
  text-overflow: ellipsis;
}
.rep-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.rep-actions {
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
  color: var(--text);
  padding: 8px 14px;
  font-size: 13px;
  cursor: pointer;
}
.seg button + button {
  border-left: 1px solid var(--border);
}
.seg button.on {
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}
.seg button:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -3px;
}
.seg button.on:focus-visible {
  outline-color: #fff;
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
  margin: 0;
}
.custom-range input[type='date'] {
  width: auto;
  font-size: 13px;
}

/* ---- the sheet ---- */
.report-sheet {
  background: #fff;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 22px;
  margin-top: 12px;
  transition: opacity 0.15s;
}
.report-sheet.refreshing {
  opacity: 0.55;
}
.report-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
}
.report-title {
  font-size: 18px;
  font-weight: 700;
  overflow-wrap: anywhere;
}
.report-range {
  color: var(--muted);
  font-size: 13px;
  margin-top: 2px;
}
.report-foot {
  margin-top: 18px;
  font-size: 11px;
  color: var(--muted);
  max-width: 760px;
}
.rep-kind {
  display: inline-block;
  padding: 2px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: #f1f5f9;
  color: var(--primary);
  font-size: 11px;
  font-weight: 700;
}

/* ---- headline ---- */
.headline {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 12px 44px;
  margin: 18px 0 2px;
}
.hl-num {
  font-size: 40px;
  font-weight: 800;
  line-height: 1.05;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
}
.hl-num-sm {
  font-size: 26px;
  font-weight: 700;
}
.hl-label {
  font-size: 14px;
  color: #334155;
  margin-top: 2px;
}
.rep-empty {
  margin: 18px 0 4px;
  font-size: 13px;
}

/* ---- sections ---- */
.rep-block {
  margin-top: 26px;
}
.rep-h {
  margin: 0 0 6px;
  font-size: 13px;
  font-weight: 700;
  color: #0f172a;
}
.rep-sub {
  margin: 4px 0 8px;
  line-height: 1.4;
}

/* ---- tables (cards on a phone: app.css table.stack) ---- */
table.rep-tbl {
  width: 100%;
  max-width: 900px;
  border-collapse: collapse;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
table.rep-tbl th {
  padding: 6px 10px;
  text-align: right;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
table.rep-tbl td {
  padding: 9px 10px;
  text-align: right;
  border-bottom: 1px solid #f1f5f9;
}
table.rep-tbl th.l,
table.rep-tbl td.l {
  text-align: left;
}
table.rep-tbl td.strong {
  font-weight: 700;
}

/* ---- the by-day chart: columns on a shared baseline, thin marks, a 2px surface gap, 4px rounded tops ---- */
.rep-readout {
  margin: 0 0 8px;
  min-height: 20px;
  font-size: 13px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.rep-chart {
  --gap: 1px;
  display: grid;
  gap: 6px;
  padding-right: 18px; /* room for the last axis label, centred under its column */
  max-width: 900px;
}
.rep-chart.dense {
  --gap: 0px;
}
.strip {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr);
  column-gap: 6px;
}
.strip-y {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: flex-end;
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  line-height: 1;
}
.strip-plot {
  position: relative;
  border-bottom: 1px solid #cbd5e1;
  border-top: 1px solid #f1f5f9;
}
.strip-tall {
  height: 110px;
}
.strip-short {
  height: 52px;
}
.strip-name {
  grid-column: 2;
  grid-row: 1;
  font-size: 11px;
  color: var(--muted);
  padding: 0 0 3px;
  pointer-events: none;
}
.strip.named .strip-y {
  grid-row: 2;
  grid-column: 1;
}
.strip.named .strip-plot {
  grid-row: 2;
  grid-column: 2;
}
.slots {
  display: flex;
  height: 100%;
}
.slot {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding: 0 var(--gap);
  cursor: default;
}
.slot.on {
  background: #f1f5f9;
}
.bar {
  display: block;
  width: 100%;
  max-width: 24px;
  border-radius: 4px 4px 0 0;
}
.bar.some {
  min-height: 2px;
}
.bar-clicks {
  background: var(--primary);
}
.bar-posts {
  background: #94a3b8;
}
.xaxis {
  display: flex;
}
.xslot {
  flex: 1 1 0;
  min-width: 0;
  position: relative;
  height: 16px;
}
.xslot span {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  white-space: nowrap;
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

/* ---- the table views ---- */
.rep-details {
  margin-top: 10px;
}
.rep-details > summary {
  display: flex;
  align-items: center;
  min-height: 36px;
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
  color: var(--primary);
  list-style: none;
  gap: 8px;
}
/* display:flex drops the browser's own marker, so the open/close cue is drawn here: a chevron that turns when open. */
.rep-details > summary::-webkit-details-marker {
  display: none;
}
.rep-details > summary::before {
  content: '';
  flex: none;
  width: 7px;
  height: 7px;
  border-right: 2px solid currentColor;
  border-bottom: 2px solid currentColor;
  transform: rotate(-45deg);
  transition: transform 0.12s;
  margin: 0 3px 0 2px;
}
.rep-details[open] > summary::before {
  transform: rotate(45deg);
}
.rep-details > summary:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
  border-radius: 4px;
}
.rep-details-solo {
  margin-top: 0;
}

/* ---- phones ---- */
@media (max-width: 720px) {
  .rep-pick {
    max-width: none;
  }
  .rep-pick select {
    min-height: 44px;
  }
  .rep-bar .seg {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    width: 100%;
  }
  .rep-bar .seg button {
    min-height: 44px;
    padding: 10px 4px;
  }
  .rep-actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    width: 100%;
  }
  .rep-actions .btn {
    min-height: 44px;
  }
  /* The phone's share sheet already offers Copy, so where Share exists Copy steps aside. */
  .rep-actions.has-share .copy-btn {
    display: none;
  }
  .rep-actions > .btn:last-child:nth-child(odd) {
    grid-column: 1 / -1;
  }
  .toolbar .btn {
    min-height: 44px;
  }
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
  .hl-num-sm {
    font-size: 24px;
  }
  .headline {
    gap: 10px 28px;
  }
  .rep-details > summary {
    min-height: 44px;
  }
  /* By device as cards: the device on top, the three figures in a row under it. "Clicks per post" is the long label: give it the wider column so it stays on one line. */
  table.rep-dev.stack tr {
    grid-template-columns: minmax(0, 0.75fr) minmax(0, 0.75fr) minmax(0, 1.5fr);
  }
  table.rep-tbl td {
    border-bottom: 0;
  }
  table.rep-tbl td.num {
    font-size: 14px;
  }
  .rep-chart {
    padding-right: 14px;
  }
}
</style>
