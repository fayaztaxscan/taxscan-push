<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { LIST_REQUEST, useApi, type RequestOptions } from '../composables/useApi';
import {
  deviceErrorMessage,
  errorCode,
  plural,
  repostLine,
  rowChips,
  stamp,
  statusWord,
  dayLabel,
  istHM,
  type AdListRef,
  type BundleItemRef,
  type DeviceList,
  type DeviceRepostRow,
  type DeviceRow,
  type DeviceSummary,
  type PlanOverview,
  type RowStatus,
} from '../composables/deviceView';
import { canTouchShare, shareText, writeClipboard } from '../composables/waBrowser';
import WaAdCard from './WaAdCard.vue';
import WaNextCard, { type PairItem, type PairOutcome, type PairRowState } from './WaNextCard.vue';

/**
 * The Post tab: one device's list. Top to bottom: the senior's plan for today, the red mark when articles have gone out without ads,
 * the reposts a senior asked for, then TWO SEPARATE CARDS (articles and ad are never posted together), then every push of the last
 * 48 hours with per-row Copy / Posted / Skip.
 *   1. The articles card is Premium Group's "Copy next 2" (WaNextCard.vue): the next two to post, due reposts first, then the newest.
 *   2. The ad card below it (WaAdCard.vue, shared with the WhatsApp Premium Group) is the next ad, a course, product or page push scheduled
 *      in Compose, with its own Copy / Share / "Mark ad posted" and an Undo that has no time limit. It says "Ad due now" once the device has
 *      posted as many articles since its last ad as its rhythm asks, else how many more. Ad rows on the list carry an "Ad" badge.
 * The text copied is exactly the server's (`next.text`, `adCard.text`). Copy never marks Posted; the person marks after pasting.
 */
const props = defineProps<{ devices: DeviceSummary[]; deviceId: string | null; senior: boolean; isAdmin: boolean }>();
const emit = defineEmits<{ 'update:deviceId': [id: string]; ask: [] }>();

const api = useApi();
const POLL_MS = 60_000;
// A mark is a write: with no reply it may still have landed, so never invite a blind retry.
const MARK_REQUEST: RequestOptions = {
  unknownMessage: 'No reply from the server in time — the mark may still have gone through. Check the list before pressing again.',
};

type Filter = 'todo' | 'posted' | 'skipped' | 'all';
const CHIPS: { key: Filter; label: string }[] = [
  { key: 'todo', label: 'To do' },
  { key: 'posted', label: 'Posted' },
  { key: 'skipped', label: 'Skipped' },
  { key: 'all', label: 'All' },
];

// ---- State ------------------------------------------------------------------------------------------------------------
const list = ref<DeviceList | null>(null);
const loaded = ref(false);
const loading = ref(false);
const loadProblem = ref<string | null>(null);
const updatedAt = ref<Date | null>(null);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const live = ref('');
const marking = ref(0);
const busyKey = ref<string | null>(null);
const copiedKey = ref<string | null>(null);
const copyFail = ref<{ key: string; text: string } | null>(null);
const filter = ref<Filter>('todo');
const canShare = canTouchShare();
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

const msgBox = ref<HTMLElement | null>(null);
const listCard = ref<HTMLElement | null>(null);

const updatedLabel = computed(() => (updatedAt.value ? `${istHM(updatedAt.value.getTime())} IST` : ''));
const clip = (s: string, n = 60): string => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

// ---- The admin's strip: every device's count for today (the Plan data) ---------------------------------------------------
const strip = ref<Record<string, { articlesPosted: number; adsPosted: number; gap: number }>>({});
async function loadStrip(): Promise<void> {
  if (!props.isAdmin) return;
  try {
    const plan = await api.get<PlanOverview>('/api/whatsapp-devices/plan', LIST_REQUEST);
    const next: typeof strip.value = {};
    for (const d of plan.devices) next[d.device.id] = d.today;
    strip.value = next;
  } catch {
    // The strip is a convenience: without it the chips are just names.
  }
}

// ---- Loading ----------------------------------------------------------------------------------------------------------
let loadSeq = 0;
let inflight = 0;

/** The row at the top of the viewport, so a refresh that adds rows above it (Safari has no scroll anchoring) can put it back. */
function scrollAnchor(): { key: string; top: number } | null {
  if (window.scrollY < 4) return null;
  for (const tr of Array.from(document.querySelectorAll<HTMLElement>('tr[data-key]'))) {
    const r = tr.getBoundingClientRect();
    if (r.bottom > 0) return { key: tr.dataset.key ?? '', top: r.top };
  }
  return null;
}
async function restoreAnchor(a: { key: string; top: number } | null): Promise<void> {
  if (!a) return;
  await nextTick();
  const tr = Array.from(document.querySelectorAll<HTMLElement>('tr[data-key]')).find((t) => t.dataset.key === a.key);
  if (!tr) return;
  const delta = tr.getBoundingClientRect().top - a.top;
  if (Math.abs(delta) > 1) window.scrollBy(0, delta);
}

/** GET the list. `quiet` = the auto-refresh / a refresh after a mark. A newer request supersedes an older one; a failure keeps what is shown. */
async function load(quiet = false): Promise<boolean> {
  const id = props.deviceId;
  if (!id) return false;
  const seq = ++loadSeq;
  inflight++;
  if (!quiet) {
    loading.value = true;
    error.value = null;
    notice.value = null;
  }
  try {
    const data = await api.get<DeviceList>(`/api/whatsapp-devices/${encodeURIComponent(id)}/list`, LIST_REQUEST);
    if (seq !== loadSeq || id !== props.deviceId) return true;
    const anchor = scrollAnchor();
    list.value = data;
    loaded.value = true;
    updatedAt.value = new Date();
    loadProblem.value = null;
    await restoreAnchor(anchor);
    return true;
  } catch (e) {
    if (seq === loadSeq) loadProblem.value = deviceErrorMessage(e, 'Request failed');
    return false;
  } finally {
    inflight--;
    if (!quiet) loading.value = false;
  }
}
function refreshAll(): void {
  void load();
  void loadStrip();
}
function tick(): void {
  if (document.hidden || marking.value > 0 || inflight > 0) return;
  void load(true);
  void loadStrip();
}
function onVisibility(): void {
  if (!document.hidden) tick();
}

async function announce(msg: string): Promise<void> {
  live.value = '';
  await nextTick();
  live.value = msg;
}
async function showMessage(): Promise<void> {
  await nextTick();
  msgBox.value?.scrollIntoView({ block: 'nearest' });
}

// A new device: nothing of the old one may stay on screen (the ad card is keyed by device, so a half-finished ad copy goes too).
watch(
  () => props.deviceId,
  () => {
    list.value = null;
    loaded.value = false;
    loadProblem.value = null;
    error.value = null;
    notice.value = null;
    copyFail.value = null;
    refreshAll();
  },
);

// ---- Rows and filter --------------------------------------------------------------------------------------------------
const rows = computed<DeviceRow[]>(() => list.value?.rows ?? []);
const counts = computed(() => list.value?.counts ?? { todo: 0, posted: 0, skipped: 0, all: 0, repostsTodo: 0 });
const shownRows = computed(() => {
  const want: Record<Filter, RowStatus | null> = { todo: 'TODO', posted: 'POSTED', skipped: 'SKIPPED', all: null };
  const s = want[filter.value];
  return s ? rows.value.filter((r) => r.status === s) : rows.value;
});
const emptyText = computed(() => {
  if (counts.value.all === 0) return 'Nothing was pushed in the last 48 hours.';
  if (filter.value === 'todo') return 'All done — nothing left to post. New pushes appear here as they go out.';
  if (filter.value === 'posted') return 'Nothing marked Posted yet.';
  return 'Nothing skipped.';
});
const markedLine = (who: { email: string } | null, at: string | null): string => `by ${who?.email ?? 'someone'}${at ? ' · ' + stamp(at) : ''}`;

// ---- Reposts ----------------------------------------------------------------------------------------------------------
const openReposts = computed(() => (list.value?.reposts ?? []).filter((r) => r.status === 'TODO'));
const doneReposts = computed(() => (list.value?.reposts ?? []).filter((r) => r.status !== 'TODO'));

// ---- Copy / Share for one post ----------------------------------------------------------------------------------------
async function copyPost(id: string, text: string, label: string): Promise<void> {
  error.value = null;
  const ok = await writeClipboard(text);
  if (!ok) {
    copyFail.value = { key: id, text };
    copiedKey.value = null;
    await nextTick();
    const box = document.querySelector<HTMLTextAreaElement>(`[data-fallback="${CSS.escape(id)}"] textarea`);
    box?.focus();
    box?.select();
    return;
  }
  copyFail.value = null;
  copiedKey.value = id;
  void announce(`Copied the post: ${clip(label, 80)}`);
  if (copiedTimer) clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => (copiedKey.value = null), 2000);
}
async function sharePost(text: string): Promise<void> {
  error.value = null;
  const r = await shareText(text);
  if (r === 'failed') error.value = 'Sharing did not work — use Copy instead.';
}

// ---- Marks ------------------------------------------------------------------------------------------------------------
async function afterWrite(): Promise<void> {
  await load(true);
  void loadStrip();
}
async function mark(r: DeviceRow, status: RowStatus): Promise<void> {
  if (busyKey.value || !props.deviceId) return;
  busyKey.value = r.key;
  marking.value++;
  error.value = null;
  notice.value = null;
  try {
    await api.post(`/api/whatsapp-devices/${encodeURIComponent(props.deviceId)}/mark`, { key: r.key, status }, MARK_REQUEST);
    await afterWrite();
    void announce(status === 'TODO' ? `Undone: ${clip(r.headline, 80)} is back on the To do list.` : `Marked ${statusWord(status)}: ${clip(r.headline, 80)}.`);
  } catch (e) {
    error.value = errorCode(e) === 'not_found' ? 'That item has left the 48-hour list, so it cannot be marked. The list has been refreshed.' : deviceErrorMessage(e);
    await afterWrite();
    await showMessage();
  } finally {
    busyKey.value = null;
    marking.value--;
    await settleFocus();
  }
}
async function markRepost(r: DeviceRepostRow, status: RowStatus): Promise<void> {
  if (busyKey.value || !props.deviceId) return;
  busyKey.value = 'rp:' + r.targetId;
  marking.value++;
  error.value = null;
  notice.value = null;
  try {
    await api.post(`/api/whatsapp-devices/${encodeURIComponent(props.deviceId)}/repost-mark`, { targetId: r.targetId, status }, MARK_REQUEST);
    await afterWrite();
    void announce(status === 'TODO' ? `Undone: ${clip(r.headline, 80)} is open again.` : `Marked ${statusWord(status)}: ${clip(r.headline, 80)}.`);
  } catch (e) {
    error.value = deviceErrorMessage(e);
    await afterWrite();
    await showMessage();
  } finally {
    busyKey.value = null;
    marking.value--;
    await settleFocus();
  }
}
/** A press can remove the focused button from the page (the row leaves the filter): keep keyboard focus somewhere useful. */
async function settleFocus(): Promise<void> {
  await nextTick();
  const a = document.activeElement;
  if (!a || a === document.body || !document.contains(a)) listCard.value?.focus({ preventScroll: true });
}

const rhythm = computed(() => {
  const n = list.value?.device.articlesPerAd ?? 1;
  return n === 1 ? 'an ad after every article' : `an ad after every ${n} articles`;
});

// ---- The articles card: "Copy next 2" ----------------------------------------------------------------------------------
const articleId = (key: string): string => 'a:' + key;
const repostId = (targetId: string): string => 'r:' + targetId;
/** The server's item reference for a card id. */
function refOf(id: string): BundleItemRef {
  return id.startsWith('r:') ? { type: 'repost', targetId: id.slice(2) } : { type: 'article', key: id.slice(2) };
}
const pairItems = computed<PairItem[]>(() =>
  (list.value?.next?.items ?? []).map((it) => {
    if (it.type === 'repost') {
      const r = (list.value?.reposts ?? []).find((x) => x.targetId === it.targetId);
      return { id: repostId(it.targetId), time: r?.postFromTime ?? '', headline: r?.headline ?? 'An item that has left the list', tag: 'Post again' };
    }
    const r = rows.value.find((x) => x.key === it.key);
    return { id: articleId(it.key), time: r?.pushedTime ?? '', headline: r?.headline ?? 'An item that has left the list' };
  }),
);
function statusOf(id: string): PairRowState {
  const row = id.startsWith('r:') ? (list.value?.reposts ?? []).find((r) => r.targetId === id.slice(2)) : rows.value.find((r) => r.key === id.slice(2));
  return row ? { status: row.status, by: row.actedBy?.email ?? null } : null;
}
/** One call for both: both are marked or neither (the server does it in one transaction). */
async function writeNext(ids: string[], status: 'POSTED' | 'TODO'): Promise<PairOutcome> {
  const id = props.deviceId;
  if (!id) return { error: 'No device is open.' };
  marking.value++;
  error.value = null;
  notice.value = null;
  try {
    await api.post(`/api/whatsapp-devices/${encodeURIComponent(id)}/mark-next`, { items: ids.map(refOf), status }, MARK_REQUEST);
    await afterWrite();
    return {};
  } catch (e) {
    await afterWrite();
    return {
      error:
        errorCode(e) === 'bad_items'
          ? 'The list has changed since you copied these, so nothing was marked. It has been refreshed: check it, then copy again.'
          : deviceErrorMessage(e, 'The mark was not saved.'),
    };
  } finally {
    marking.value--;
  }
}
const markNext = (ids: string[]): Promise<PairOutcome> => writeNext(ids, 'POSTED');
const undoNext = (ids: string[]): Promise<PairOutcome> => writeNext(ids, 'TODO');
const nextEmpty = computed(() => (counts.value.all === 0 ? 'Nothing was pushed in the last 48 hours.' : 'Nothing left to post. New pushes appear here as they go out.'));

// ---- The ad card ------------------------------------------------------------------------------------------------------
// The card itself is WaAdCard.vue (shared with the WhatsApp Premium Group); here only the list's reload and the "a mark is in flight" count.
const adList = computed<AdListRef | null>(() => (props.deviceId ? { kind: 'device', deviceId: props.deviceId } : null));
const adCard = computed(() => list.value?.adCard ?? null);
function onAdBusy(on: boolean): void {
  marking.value += on ? 1 : -1;
}
async function reloadAfterAd(): Promise<void> {
  await afterWrite();
}

let pollTimer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  refreshAll();
  pollTimer = setInterval(tick, POLL_MS);
  document.addEventListener('visibilitychange', onVisibility);
});
onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer);
  document.removeEventListener('visibilitychange', onVisibility);
  if (copiedTimer) clearTimeout(copiedTimer);
});
</script>

<template>
  <section>
    <!-- Which device (only when this person can open more than one). The admin's chips carry today's counts, red when ads are behind. -->
    <div class="wad-bar">
      <div v-if="devices.length > 1" class="wad-chips" role="group" aria-label="Device">
        <button
          v-for="d in devices"
          :key="d.id"
          type="button"
          class="wad-chip"
          :class="{ 'wad-on': d.id === deviceId }"
          :aria-pressed="d.id === deviceId"
          @click="emit('update:deviceId', d.id)"
        >
          {{ d.name }}
          <span v-if="isAdmin && strip[d.id]" class="wad-chip-n" :class="{ 'wad-late': strip[d.id].gap > 0 }">
            {{ strip[d.id].articlesPosted }}·{{ strip[d.id].adsPosted }}
          </span>
        </button>
      </div>
      <h2 v-else-if="devices.length === 1" class="wad-device-name">{{ devices[0].name }}</h2>
      <div class="wad-bar-end">
        <span v-if="updatedAt" class="muted">Updated {{ updatedLabel }}</span>
        <button v-if="senior" type="button" class="btn" @click="emit('ask')">Ask to post again</button>
        <button type="button" class="btn" :disabled="loading || marking > 0 || !deviceId" @click="refreshAll">{{ loading ? 'Loading…' : 'Refresh' }}</button>
      </div>
    </div>
    <p v-if="isAdmin && devices.length > 1" class="muted wad-strip-note">On the device buttons: articles · ads posted today. Red = articles are ahead of the ads.</p>

    <div v-if="!deviceId" class="card">
      <p style="margin: 0; font-size: 15px">
        {{ isAdmin ? 'No device has been added yet. Add one on the Devices tab.' : 'No WhatsApp device is linked to your account — ask an admin.' }}
      </p>
    </div>

    <template v-else>
      <div class="sr-only" role="status" aria-live="polite">{{ live }}</div>
      <div ref="msgBox" class="wad-msgs">
        <div v-if="error" class="banner err" role="alert">{{ error }}</div>
        <div v-if="notice" class="banner ok" role="status">{{ notice }}</div>
        <div v-if="loadProblem && !loaded" class="banner err" role="alert">Could not load the list: {{ loadProblem }}</div>
        <div v-else-if="loadProblem" class="banner warn">Could not refresh the list ({{ loadProblem }}). Showing it as of {{ updatedLabel }}; it will try again in a minute.</div>
      </div>

      <template v-if="list">
        <!-- A senior's note for today, then the red mark when articles have gone out without their ad. -->
        <div v-if="list.plan" class="wad-plan" role="note">
          <p class="wad-plan-label">Today’s plan</p>
          <p class="wad-plan-text">{{ list.plan.note }}</p>
          <p class="muted">Written {{ stamp(list.plan.updatedAt) }} IST</p>
        </div>
        <div v-if="list.redMark" class="banner err wad-red" role="status">
          <p class="banner-lead">{{ list.redMark.message }}</p>
          <p class="banner-detail">Post the next ad to catch up.</p>
        </div>

        <!-- Posts a senior asked for again. Open ones first and prominent, done ones dimmed. -->
        <div v-if="list.reposts.length" class="card wad-reposts">
          <h3 class="wad-h">Post again <span class="wad-count">{{ openReposts.length }}</span></h3>
          <ul class="wad-rp-list">
            <li v-for="r in openReposts" :key="r.targetId" class="wad-rp" :data-rp="r.targetId">
              <p class="wad-rp-kicker">{{ repostLine(r) }}</p>
              <p class="wad-rp-head">{{ r.headline }}</p>
              <p class="muted">From {{ r.postFromTime }} IST</p>
              <div v-if="copyFail && copyFail.key === 'rp:' + r.targetId" class="wad-fallback" :data-fallback="'rp:' + r.targetId">
                <p class="muted" role="alert">Could not copy automatically. Select this text and copy it.</p>
                <textarea readonly rows="5" :value="copyFail.text" aria-label="Post text to copy by hand" @focus="($event.target as HTMLTextAreaElement).select()"></textarea>
              </div>
              <div class="wad-acts">
                <button type="button" class="btn" :class="{ 'wad-copied': copiedKey === 'rp:' + r.targetId }" @click="copyPost('rp:' + r.targetId, r.text, r.headline)">
                  {{ copiedKey === 'rp:' + r.targetId ? 'Copied' : 'Copy' }}
                </button>
                <button v-if="canShare" type="button" class="btn" @click="sharePost(r.text)">Share</button>
                <button type="button" class="btn btn-primary" :disabled="busyKey === 'rp:' + r.targetId" :aria-label="'Mark as posted: ' + r.headline" @click="markRepost(r, 'POSTED')">Posted</button>
                <button type="button" class="btn" :disabled="busyKey === 'rp:' + r.targetId" :aria-label="'Skip: ' + r.headline" @click="markRepost(r, 'SKIPPED')">Skip</button>
              </div>
            </li>
            <li v-for="r in doneReposts" :key="r.targetId" class="wad-rp wad-rp-done">
              <p class="wad-rp-head">{{ r.headline }}</p>
              <p class="muted">{{ statusWord(r.status) }} {{ markedLine(r.actedBy, r.actedAt) }}</p>
              <div class="wad-acts">
                <button type="button" class="btn" :disabled="busyKey === 'rp:' + r.targetId" :aria-label="'Undo: ' + r.headline" @click="markRepost(r, 'TODO')">Undo</button>
              </div>
            </li>
          </ul>
        </div>

        <p class="wad-today">
          Today: <strong>{{ plural(list.today.articlesPosted, 'article', 'articles') }}</strong> · <strong>{{ plural(list.today.adsPosted, 'ad', 'ads') }}</strong>
          <span class="muted"> · {{ rhythm }}</span>
        </p>

        <!-- THE ARTICLES: Premium Group's "Copy next 2". No ad in it, ever. -->
        <WaNextCard
          :items="pairItems"
          :text="list.next?.text ?? ''"
          :loaded="loaded"
          :problem="!!loadProblem && !loaded"
          list-hint="The next two to post, a repost someone asked for first:"
          :empty-hint="nextEmpty"
          :status-of="statusOf"
          :mark-both="markNext"
          :undo-both="undoNext"
        />

        <!-- THE AD: posted on its own, a little later. -->
        <WaAdCard
          v-if="adCard && adList"
          :key="deviceId ?? ''"
          :card="adCard"
          :list="adList"
          :loaded="loaded"
          :problem="!!loadProblem && !loaded"
          :reload="reloadAfterAd"
          @busy="onAdBusy"
        />
      </template>

      <div class="wad-controls">
        <div class="wad-chips" role="group" aria-label="Filter by status">
          <button v-for="c in CHIPS" :key="c.key" type="button" class="wad-chip" :class="{ 'wad-on': filter === c.key }" :aria-pressed="filter === c.key" @click="filter = c.key">
            {{ c.label }} <span class="wad-count">{{ loaded ? counts[c.key] : '–' }}</span>
          </button>
        </div>
      </div>

      <div v-show="loaded || !loadProblem" ref="listCard" class="card wad-list" tabindex="-1">
        <table class="stack">
          <thead>
            <tr>
              <th>Pushed (IST)</th>
              <th>Headline</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in shownRows" :key="r.key" :data-key="r.key" :class="{ 'wad-done': r.status !== 'TODO' }">
              <td data-label="Pushed" class="wad-when">
                <strong>{{ r.pushedTime }}</strong>
                <div v-if="dayLabel(r.pushedAt)" class="muted">{{ dayLabel(r.pushedAt) }}</div>
              </td>
              <td class="cell-lead wad-head">
                <span class="wad-headline">{{ r.headline }}</span>
                <div v-if="rowChips(r).length" class="wad-cat">
                  <span v-for="c in rowChips(r)" :key="c.text" class="wad-kind" :class="{ 'wad-ad-badge': c.ad }" :title="c.ad ? 'An ad: posted on its own, not with the articles' : undefined">{{ c.text }}</span>
                </div>
                <div v-if="copyFail && copyFail.key === r.key" class="wad-fallback" :data-fallback="r.key">
                  <p class="muted" role="alert">Could not copy automatically. Select this text and copy it.</p>
                  <textarea readonly rows="5" :value="copyFail.text" aria-label="Post text to copy by hand" @focus="($event.target as HTMLTextAreaElement).select()"></textarea>
                </div>
              </td>
              <td class="cell-wide wad-state" data-label="Status">
                <span class="wad-status" :class="'s-' + r.status">{{ statusWord(r.status) }}</span>
                <div v-if="r.status !== 'TODO'" class="muted wad-by">{{ markedLine(r.actedBy, r.actedAt) }}</div>
              </td>
              <td class="cell-actions wad-actions">
                <button type="button" class="btn" :class="{ 'wad-copied': copiedKey === r.key }" :aria-label="(copiedKey === r.key ? 'Copied: ' : 'Copy: ') + r.headline" @click="copyPost(r.key, r.text, r.headline)">
                  {{ copiedKey === r.key ? 'Copied' : 'Copy' }}
                </button>
                <button v-if="canShare" type="button" class="btn" :aria-label="'Share: ' + r.headline" @click="sharePost(r.text)">Share</button>
                <template v-if="r.status === 'TODO'">
                  <button type="button" class="btn btn-primary" :disabled="busyKey === r.key" :aria-label="'Mark as posted: ' + r.headline" @click="mark(r, 'POSTED')">Posted</button>
                  <button type="button" class="btn" :disabled="busyKey === r.key" :aria-label="'Skip: ' + r.headline" @click="mark(r, 'SKIPPED')">Skip</button>
                </template>
                <button v-else type="button" class="btn" :disabled="busyKey === r.key" :aria-label="'Undo: ' + r.headline" @click="mark(r, 'TODO')">Undo</button>
              </td>
            </tr>
            <tr v-if="shownRows.length === 0 && loaded">
              <td colspan="4" class="muted" style="text-align: center; padding: 24px; font-size: 14px">{{ emptyText }}</td>
            </tr>
            <tr v-if="!loaded && !loadProblem">
              <td colspan="4" class="muted" style="text-align: center; padding: 24px">Loading…</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </section>
</template>

<style scoped>
.wad-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  margin-bottom: 10px;
}
.wad-device-name {
  margin: 0;
  font-size: 18px;
}
.wad-bar-end {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 10px;
}
.wad-strip-note {
  margin: -2px 0 10px;
}
.wad-msgs:empty {
  display: none;
}
.wad-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.wad-chip {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  border-radius: 999px;
  padding: 7px 14px;
  font-size: 13px;
  cursor: pointer;
}
.wad-chip.wad-on {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}
.wad-chip:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}
.wad-count,
.wad-chip-n {
  font-variant-numeric: tabular-nums;
  opacity: 0.8;
  margin-left: 2px;
}
.wad-chip-n.wad-late {
  opacity: 1;
  font-weight: 700;
  color: #dc2626;
}
.wad-chip.wad-on .wad-chip-n.wad-late {
  color: #fecaca;
}
.wad-controls {
  margin: 16px 0 12px;
}

/* A senior's note: quiet, but set apart from the list by the navy rule and a tinted ground. */
.wad-plan {
  background: #eef2f7;
  border-left: 3px solid var(--primary);
  border-radius: 0 var(--radius) var(--radius) 0;
  padding: 12px 14px;
  margin: 0 0 12px;
}
.wad-plan-label {
  margin: 0 0 2px;
  font-size: 12px;
  font-weight: 700;
  color: var(--primary);
}
.wad-plan-text {
  margin: 0 0 4px;
  font-size: 15px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.wad-plan .muted {
  margin: 0;
}
.wad-red {
  margin: 0 0 12px;
}

.wad-h {
  margin: 0 0 8px;
  font-size: 15px;
}
.wad-reposts {
  margin-bottom: 12px;
}
.wad-rp-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 12px;
}
.wad-rp {
  border-left: 3px solid var(--primary);
  padding: 2px 0 2px 12px;
}
.wad-rp p {
  margin: 0 0 4px;
}
.wad-rp-kicker {
  font-size: 12px;
  font-weight: 700;
  color: var(--primary);
  overflow-wrap: anywhere;
}
.wad-rp-head {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.wad-rp-done {
  border-left-color: var(--border);
  opacity: 0.65;
}
.wad-rp-done .wad-rp-head {
  font-weight: 400;
  font-size: 14px;
}
.wad-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}

/* The two cards: articles (WaNextCard, Premium's pair) and, below it, the ad (WaAdCard). */
.wad-today {
  margin: 0 0 10px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
/* The same drawn chevron as the Ad report's "Days as a table": display:flex drops the browser's own marker. */
.wad-fallback textarea {
  display: block;
  width: 100%;
  margin-top: 6px;
  padding: 8px 10px;
  background: #f8fafc;
  border: 1px solid var(--border);
  border-radius: 8px;
  font: inherit;
  font-size: 13px;
  line-height: 1.45;
  overflow-wrap: anywhere;
  resize: vertical;
  min-height: 110px;
}
.wad-fallback {
  margin-top: 8px;
  max-width: 560px;
}
.wad-fallback p {
  margin: 0 0 4px;
}

/* The 48-hour list: Premium's table, same chips and status words. */
.wad-list {
  padding-top: 8px;
  padding-bottom: 8px;
}
.wad-list:focus {
  outline: none;
}
.wad-list:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}
.wad-list th {
  white-space: nowrap;
}
.wad-when {
  white-space: nowrap;
  min-width: 70px;
}
@media (min-width: 721px) {
  .wad-state {
    min-width: 200px;
  }
}
.wad-headline {
  overflow-wrap: anywhere;
}
.wad-cat {
  margin-top: 4px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.wad-kind {
  display: inline-block;
  padding: 1px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: #f1f5f9;
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
}
.wad-kind.wad-ad-badge {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}
.wad-status {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.wad-status.s-POSTED {
  color: #16a34a;
}
.wad-status.s-SKIPPED {
  color: var(--warn);
}
.wad-by {
  overflow-wrap: anywhere;
}
.wad-actions {
  white-space: nowrap;
}
.wad-actions .btn {
  margin-right: 6px;
}
.btn.wad-copied {
  border-color: #16a34a;
  color: #166534;
}
.btn-primary.wad-copied {
  background: #f0fdf4;
}
tr.wad-done .wad-headline {
  opacity: 0.7;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
@media (max-width: 720px) {
  .wad-chip {
    min-height: 44px;
    flex: 1 1 auto;
  }
  .wad-chips {
    width: 100%;
  }
  .wad-bar-end {
    width: 100%;
  }
  .wad-bar-end .btn {
    flex: 1 1 auto;
    min-height: 44px;
  }
  .wad-bar-end .muted {
    flex: 1 0 100%;
  }
  .wad-acts .btn {
    flex: 1 1 auto;
    min-height: 44px;
  }
  .wad-actions .btn {
    margin-right: 0;
    min-height: 44px;
  }
  /* The global 16px rule for fields is a type selector; this class rule would beat it. */
  .wad-fallback textarea {
    font-size: 16px;
  }
}
</style>
