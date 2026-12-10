<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { LIST_REQUEST, useApi, type ApiError, type RequestOptions } from '../composables/useApi';
import { listSlowMessage } from '../composables/listSlow';
import { rowChips, type PromoCard } from '../composables/deviceView';
import WaAdCard from '../components/WaAdCard.vue';

/**
 * WhatsApp "Premium group" (brief 2026-12-03-whatsapp-premium-group): every taxscan.in article captured in the last 48 hours, newest
 * first, each with a ready WhatsApp post, so the team can paste a pair of stories into the paid readers' groups every 15-20 minutes.
 * Nothing is sent from here; Posted / Skip marks are shared by the whole team. The post text is built on the server and is copied
 * verbatim: this screen never assembles or edits a link.
 *
 * Ads (2026-12-10): a course, product or page push scheduled in Compose is listed here too, marked "Ad", with its own Posted / Skip. It is never
 * part of "Copy next 2": the ad card below the pair (WaAdCard.vue, shared with every device list) is where the next ad is copied and marked.
 */
type Status = 'TODO' | 'POSTED' | 'SKIPPED';
type Row = {
  articleKey: string;
  campaignId: string;
  capturedAt: string;
  /** "HH:MM" IST. */
  capturedTime: string;
  headline: string;
  category: string | null;
  status: Status;
  actedBy: { id: string; email: string } | null;
  actedAt: string | null;
  /** The exact WhatsApp post, built on the server. Copy uses it verbatim. */
  text: string;
  /** true = a course / product / page push (an ad): marked "Ad", kept out of Copy next 2, offered on the ad card. */
  ad?: boolean;
  kind?: 'course' | 'product' | 'page';
};
type Next2 = { keys: string[]; text: string } | null;
type Counts = { todo: number; posted: number; skipped: number; all: number };
type ListResponse = { rows: Row[]; next2: Next2; counts: Counts; adCard?: PromoCard };
type Filter = 'todo' | 'posted' | 'skipped' | 'all';

const api = useApi();

const POLL_MS = 60_000;
// A mark is a write: if no reply comes, it may still have landed, so never invite a blind retry.
const MARK_REQUEST: RequestOptions = {
  unknownMessage: 'No reply from the server in time — the mark may still have gone through. Check the list before pressing again.',
};

// ---- State ------------------------------------------------------------------------------------------------------------
const rows = ref<Row[]>([]);
const next2 = ref<Next2>(null);
const adCard = ref<PromoCard | null>(null);
const counts = ref<Counts>({ todo: 0, posted: 0, skipped: 0, all: 0 });
const filter = ref<Filter>('todo');
const loaded = ref(false); // the first list has arrived (an empty list is an answer; "not yet" is not)
const loading = ref(false); // a manual or first load is running (the Refresh button)
const updatedAt = ref<Date | null>(null);
const loadProblem = ref<string | null>(null); // the last load failed; the rows already shown are kept
const error = ref<string | null>(null); // a mark or copy that did not work
const notice = ref<string | null>(null); // a mark that did
const live = ref(''); // read out by screen readers (copy confirmations, marks)
const marking = ref(0); // marks in flight: no background refresh while > 0
const busyKey = ref<string | null>(null);
const copiedKey = ref<string | null>(null);
const copyFail = ref<{ key: string; text: string } | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

// What "Copy next 2" copied. A snapshot: a refresh must never change which articles "Mark both posted" marks.
type Pair = { keys: string[]; heads: string[]; text: string; copied: boolean; at: Date };
const pair = ref<Pair | null>(null);
const pairBusy = ref(false);
const pairJustCopied = ref(false);
let pairTimer: ReturnType<typeof setTimeout> | null = null;

const copyBtn = ref<HTMLButtonElement | null>(null);
const pairBox = ref<HTMLTextAreaElement | null>(null);
const listCard = ref<HTMLElement | null>(null);
const msgBox = ref<HTMLElement | null>(null);

// ---- IST dates (the server's captured time is "HH:MM" IST; the day comes from capturedAt) --------------------------------
const IST_MS = 5.5 * 3600 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const istOf = (ms: number): Date => new Date(ms + IST_MS); // read with the getUTC* methods
const istDayKey = (ms: number): string => istOf(ms).toISOString().slice(0, 10);
const istHM = (ms: number): string => istOf(ms).toISOString().slice(11, 16);
/** null = today; else "Yesterday" or "2 Dec". The list spans up to three IST days, so a bare HH:MM is not enough. */
function dayLabel(iso: string): string | null {
  const ms = new Date(iso).getTime();
  const key = istDayKey(ms);
  if (key === istDayKey(Date.now())) return null;
  if (key === istDayKey(Date.now() - 86_400_000)) return 'Yesterday';
  const d = istOf(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}
/** "Today 16:42", "Yesterday 17:00", "2 Dec 17:00" (IST). */
function stamp(iso: string): string {
  return `${dayLabel(iso) ?? 'Today'} ${istHM(new Date(iso).getTime())}`;
}
const updatedLabel = computed(() => (updatedAt.value ? `${istHM(updatedAt.value.getTime())} IST` : ''));
const clip = (s: string, n = 60): string => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

// ---- Filter and list --------------------------------------------------------------------------------------------------
const CHIPS: { key: Filter; label: string }[] = [
  { key: 'todo', label: 'To do' },
  { key: 'posted', label: 'Posted' },
  { key: 'skipped', label: 'Skipped' },
  { key: 'all', label: 'All' },
];
const shown = computed(() => {
  const want: Record<Filter, Status | null> = { todo: 'TODO', posted: 'POSTED', skipped: 'SKIPPED', all: null };
  const s = want[filter.value];
  return s ? rows.value.filter((r) => r.status === s) : rows.value;
});
const emptyText = computed(() => {
  if (counts.value.all === 0) return 'No articles were captured in the last 48 hours.';
  if (filter.value === 'todo') return 'All done — nothing left to post. New articles appear here as they are captured.';
  if (filter.value === 'posted') return 'Nothing marked Posted yet.';
  return 'Nothing skipped.';
});
const rowOf = (key: string): Row | undefined => rows.value.find((r) => r.articleKey === key);

// ---- Loading ----------------------------------------------------------------------------------------------------------
let loadSeq = 0;
let inflight = 0;

/** The row at the top of the viewport, so a refresh that adds rows above it (Safari has no scroll anchoring) can put it back. */
function scrollAnchor(): { key: string; top: number } | null {
  if (window.scrollY < 4) return null; // at the top, new articles simply appear above the rest
  for (const tr of Array.from(document.querySelectorAll<HTMLElement>('tr[data-key]'))) {
    const r = tr.getBoundingClientRect();
    if (r.bottom > 0) return { key: tr.dataset.key ?? '', top: r.top };
  }
  return null;
}
async function restoreAnchor(a: { key: string; top: number } | null): Promise<void> {
  if (!a) return;
  await nextTick();
  const tr = findRow(a.key);
  if (!tr) return;
  const delta = tr.getBoundingClientRect().top - a.top;
  if (Math.abs(delta) > 1) window.scrollBy(0, delta);
}

/**
 * GET the list. `quiet` = the auto-refresh / a refresh after a mark: no spinner on the button. A newer request supersedes an
 * older one (a slow, stale answer never overwrites a fresh one). A failure keeps the rows already on screen.
 */
async function load(quiet = false): Promise<boolean> {
  const seq = ++loadSeq;
  inflight++;
  if (!quiet) {
    // A press on Refresh starts afresh: what an earlier mark said is no longer news.
    loading.value = true;
    error.value = null;
    notice.value = null;
  }
  try {
    const data = await api.get<ListResponse>('/api/whatsapp/premium', LIST_REQUEST);
    if (seq !== loadSeq) return true;
    const anchor = scrollAnchor();
    rows.value = data.rows;
    next2.value = data.next2;
    adCard.value = data.adCard ?? null;
    counts.value = data.counts;
    loaded.value = true;
    updatedAt.value = new Date();
    loadProblem.value = null;
    await restoreAnchor(anchor);
    return true;
  } catch (e) {
    if (seq === loadSeq) {
      const why =
        (e as ApiError)?.status === 404 ? 'The WhatsApp Premium Group list is switched off.' : listSlowMessage(e) ?? (e as Error)?.message ?? 'Request failed';
      loadProblem.value = why;
    }
    return false;
  } finally {
    inflight--;
    if (!quiet) loading.value = false;
  }
}

function tick(): void {
  if (document.hidden || marking.value > 0 || inflight > 0) return;
  void load(true);
}
function onVisibility(): void {
  if (!document.hidden) tick(); // back on the tab: catch up now, not at the next minute
}

// ---- Announcements and focus ------------------------------------------------------------------------------------------
async function announce(msg: string): Promise<void> {
  live.value = '';
  await nextTick();
  live.value = msg;
}
function findRow(key: string): HTMLElement | null {
  return Array.from(document.querySelectorAll<HTMLElement>('tr[data-key]')).find((tr) => tr.dataset.key === key) ?? null;
}
/** Put a message that just appeared in view (the page may be scrolled down a long list); only moves the page when it is off screen. */
async function showMessage(): Promise<void> {
  await nextTick();
  msgBox.value?.scrollIntoView({ block: 'nearest' });
}
/**
 * A press changes the row (it may leave the filtered list, or swap Posted/Skip for Undo), which can drop the focused button.
 * Put focus where the person is working: the row's next action, else the row that took its place, else the list.
 * Never steals focus the person has already moved elsewhere.
 */
async function restoreFocus(key: string, idx: number, status: Status | null): Promise<void> {
  await nextTick();
  const active = document.activeElement as HTMLElement | null;
  const row = findRow(key);
  const lost = !active || active === document.body || !document.contains(active) || (row?.contains(active) ?? false);
  if (!lost) return;
  if (row) {
    const want = status === 'TODO' ? 'posted' : 'undo';
    (row.querySelector<HTMLElement>(`[data-act="${want}"]`) ?? row.querySelector<HTMLElement>('button'))?.focus({ preventScroll: true });
    return;
  }
  const next = shown.value[Math.min(idx, shown.value.length - 1)];
  const nextRow = next ? findRow(next.articleKey) : null;
  (nextRow?.querySelector<HTMLElement>('[data-act="copy"]') ?? listCard.value)?.focus({ preventScroll: true });
}

// ---- Clipboard (as WhatsApp.vue does: the async API, then a hidden-textarea fallback) -----------------------------------
async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea route
  }
  const prev = document.activeElement as HTMLElement | null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.opacity = '0';
  ta.style.fontSize = '16px'; // no iOS zoom
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  prev?.focus?.(); // the pressed button keeps focus
  return ok;
}

function flash(fn: () => void): ReturnType<typeof setTimeout> {
  return setTimeout(fn, 2000);
}

async function copyRow(r: Row): Promise<void> {
  error.value = null;
  const ok = await writeClipboard(r.text);
  if (!ok) {
    // There is no post text on the row to press-and-hold, so the failed copy shows it right there, selected.
    copyFail.value = { key: r.articleKey, text: r.text };
    copiedKey.value = null;
    await nextTick();
    const box = findRow(r.articleKey)?.querySelector<HTMLTextAreaElement>('.wa-fallback textarea');
    box?.focus();
    box?.select();
    return;
  }
  copyFail.value = null;
  copiedKey.value = r.articleKey;
  void announce(`Copied the post: ${clip(r.headline, 80)}`);
  if (copiedTimer) clearTimeout(copiedTimer);
  copiedTimer = flash(() => (copiedKey.value = null));
}

// ---- Copy next 2 → Mark both posted -------------------------------------------------------------------------------------
const next2Rows = computed(() => (next2.value ? next2.value.keys.map(rowOf).filter((r): r is Row => !!r) : []));
const copyLabel = computed(() => {
  if (pair.value) return pairJustCopied.value ? 'Copied' : 'Copy again';
  return next2.value && next2.value.keys.length === 1 ? 'Copy next 1' : 'Copy next 2';
});
const pairHint = computed(() => {
  if (pair.value) {
    if (!pair.value.copied) return '';
    return pair.value.keys.length > 1 ? 'Copied. Paste them into the group, then mark them posted.' : 'Copied. Paste it into the group, then mark it posted.';
  }
  if (!loaded.value) return loadProblem.value ? 'The list has not loaded.' : 'Loading the list…';
  if (next2.value) return next2.value.keys.length === 1 ? 'Only one article is left to do.' : 'The two newest articles still to do:';
  return counts.value.all === 0 ? 'No articles were captured in the last 48 hours.' : 'Nothing left to post — every article is marked.';
});
const markLabel = computed(() => (pair.value && pair.value.keys.length > 1 ? 'Mark both posted' : 'Mark posted'));
/** The copied articles someone has since marked (or that left the list): said plainly, so nobody posts a story twice. */
const pairChanged = computed(() => {
  const p = pair.value;
  if (!p || pairBusy.value) return [] as string[];
  const out: string[] = [];
  p.keys.forEach((k, i) => {
    const r = rowOf(k);
    if (!r) out.push(`“${clip(p.heads[i])}” has left the 48-hour list.`);
    else if (r.status !== 'TODO') out.push(`“${clip(p.heads[i])}” is now marked ${r.status === 'POSTED' ? 'Posted' : 'Skipped'}${r.actedBy ? ' by ' + r.actedBy.email : ''}.`);
  });
  return out;
});

async function autosizeBox(): Promise<void> {
  await nextTick();
  const el = pairBox.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 2 + 'px';
}

async function copyNext2(): Promise<void> {
  error.value = null;
  notice.value = null;
  // The text copied is the one the server gave, as it stands: no refresh first (iOS drops the tap's permission across a wait).
  const snap = pair.value
    ? { keys: pair.value.keys, heads: pair.value.heads, text: pair.value.text }
    : next2.value
      ? {
          keys: [...next2.value.keys],
          heads: next2.value.keys.map((k) => rowOf(k)?.headline ?? ''),
          text: next2.value.text,
        }
      : null;
  if (!snap) return;
  const ok = await writeClipboard(snap.text);
  pair.value = { ...snap, copied: ok, at: new Date() };
  pairJustCopied.value = ok;
  if (pairTimer) clearTimeout(pairTimer);
  if (ok) pairTimer = flash(() => (pairJustCopied.value = false));
  if (ok) void announce(`Copied ${snap.keys.length === 1 ? 'the post' : 'both posts'}. The text is shown below.`);
  await autosizeBox();
  if (!ok) {
    pairBox.value?.focus();
    pairBox.value?.select();
    // select() scrolls a long text to its end (after this call, on the next frame): put it back at the headline.
    requestAnimationFrame(() => {
      if (pairBox.value) pairBox.value.scrollTop = 0;
    });
  }
}

function closePair(): void {
  pair.value = null;
  pairJustCopied.value = false;
  void nextTick(() => copyBtn.value?.focus());
}

/** Why one mark did not go through, in words (never a status code). */
function whyMarkFailed(e: unknown): string {
  const err = e as ApiError;
  if (err?.status === 404) return 'it has left the 48-hour list';
  if (err?.outcomeUnknown) return 'no reply from the server, so it may still have been marked';
  return 'the server did not accept it';
}
function markError(e: unknown): string {
  const err = e as ApiError;
  if (err?.status === 404) return 'That article has left the 48-hour list, so it cannot be marked. The list has been refreshed.';
  if (err?.outcomeUnknown) return `${err.message} The list has been refreshed.`;
  if (err?.status === 401) return err.message;
  return 'The mark was not saved — the server did not accept it. The list has been refreshed; check it.';
}

async function markBoth(): Promise<void> {
  const p = pair.value;
  if (!p || pairBusy.value) return;
  pairBusy.value = true;
  marking.value++;
  error.value = null;
  notice.value = null;
  try {
    const results = await Promise.allSettled(
      p.keys.map((k) => api.post(`/api/whatsapp/premium/${encodeURIComponent(k)}`, { status: 'POSTED' }, MARK_REQUEST)),
    );
    await load(true);
    const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [{ i, why: whyMarkFailed(r.reason) }] : []));
    if (failed.length === 0) {
      pair.value = null;
      pairJustCopied.value = false;
      notice.value = p.keys.length > 1 ? 'Both articles are marked Posted.' : 'The article is marked Posted.';
      void announce(notice.value);
      await nextTick();
      copyBtn.value?.focus();
      return;
    }
    const done = results.flatMap((r, i) => (r.status === 'fulfilled' ? [`“${clip(p.heads[i])}”`] : []));
    const bad = failed.map((f) => `“${clip(p.heads[f.i])}” (${f.why})`);
    error.value =
      (done.length ? `Marked Posted: ${done.join(', ')}. ` : '') +
      `Not marked: ${bad.join(', ')}. The list has been refreshed.`;
    // Only the ones that did not go through stay in the box's "Mark" action.
    pair.value = { ...p, keys: failed.map((f) => p.keys[f.i]), heads: failed.map((f) => p.heads[f.i]) };
    await showMessage();
  } finally {
    pairBusy.value = false;
    marking.value--;
  }
}

// ---- Marking one row --------------------------------------------------------------------------------------------------
async function mark(r: Row, status: Status): Promise<void> {
  if (busyKey.value === r.articleKey) return;
  busyKey.value = r.articleKey;
  marking.value++;
  error.value = null;
  notice.value = null;
  const idx = shown.value.findIndex((x) => x.articleKey === r.articleKey);
  try {
    await api.post(`/api/whatsapp/premium/${encodeURIComponent(r.articleKey)}`, { status }, MARK_REQUEST);
    // The server owns who/when and the counts; reload rather than guess.
    await load(true);
    const word = status === 'POSTED' ? 'Posted' : status === 'SKIPPED' ? 'Skipped' : 'back on the To do list';
    void announce(status === 'TODO' ? `Undone: ${clip(r.headline, 80)} is ${word}.` : `Marked ${word}: ${clip(r.headline, 80)}.`);
  } catch (e) {
    error.value = markError(e);
    await load(true); // 404, a lost reply, a refusal: in every case look at the list as it is now
    await showMessage();
  } finally {
    busyKey.value = null;
    marking.value--;
    await restoreFocus(r.articleKey, idx, rowOf(r.articleKey)?.status ?? null);
  }
}

function markedLine(r: Row): string {
  const who = r.actedBy?.email ?? 'someone';
  return `by ${who}${r.actedAt ? ' · ' + stamp(r.actedAt) : ''}`;
}
const statusWord = (s: Status): string => (s === 'TODO' ? 'To do' : s === 'POSTED' ? 'Posted' : 'Skipped');

// The ad card (WaAdCard.vue) marks through its own call and asks for a reload; `marking` holds the background refresh meanwhile.
const reloadAfterAd = async (): Promise<void> => {
  await load(true);
};
function onAdBusy(on: boolean): void {
  marking.value += on ? 1 : -1;
}

let pollTimer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  void load();
  pollTimer = setInterval(tick, POLL_MS);
  document.addEventListener('visibilitychange', onVisibility);
});
onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer);
  document.removeEventListener('visibilitychange', onVisibility);
  if (copiedTimer) clearTimeout(copiedTimer);
  if (pairTimer) clearTimeout(pairTimer);
});
</script>

<template>
  <main class="page page-wide">
    <div class="toolbar">
      <h1 class="section-title" style="margin: 0">WhatsApp Premium Group</h1>
      <div class="wa-refresh">
        <span v-if="updatedAt" class="muted">Updated {{ updatedLabel }}</span>
        <button type="button" class="btn" :disabled="loading || marking > 0" @click="load()">
          {{ loading ? 'Loading…' : 'Refresh' }}
        </button>
      </div>
    </div>
    <p class="muted wa-rule" style="font-size: 13px; margin: 4px 0 12px">
      Every article captured in the last 48 hours, newest first. Copy the next two, paste them into the paid readers' groups, then mark
      them posted. Ads (courses, products and pages) are posted on their own, from the ad card. The whole team sees the marks. Links carry
      tracking — don't edit them.
    </p>

    <!-- Read out by screen readers: copy confirmations and mark results. -->
    <div class="sr-only" role="status" aria-live="polite">{{ live }}</div>

    <div ref="msgBox" class="wa-msgs">
      <div v-if="error" class="banner err" role="alert">{{ error }}</div>
      <div v-if="notice" class="banner ok">{{ notice }}</div>
      <div v-if="loadProblem && !loaded" class="banner err" role="alert">Could not load the list: {{ loadProblem }}</div>
      <div v-else-if="loadProblem" class="banner warn">
        Could not refresh the list ({{ loadProblem }}). Showing it as of {{ updatedLabel }}; it will try again in a minute.
      </div>
    </div>

    <!-- The one new thing: the pair. Copy it, see exactly what was copied, then mark both. -->
    <div class="card wa-pair">
      <div class="wa-pair-head">
        <button
          ref="copyBtn"
          type="button"
          class="btn btn-primary wa-pair-btn"
          :class="{ 'wa-copied': pairJustCopied }"
          :disabled="!pair && !next2"
          aria-describedby="wa-pair-hint"
          @click="copyNext2"
        >
          {{ copyLabel }}
        </button>
        <p id="wa-pair-hint" class="wa-pair-hint">{{ pairHint }}</p>
      </div>

      <ul v-if="!pair && next2Rows.length" class="wa-pair-list">
        <li v-for="r in next2Rows" :key="r.articleKey">
          <strong>{{ r.capturedTime }}</strong>
          <span>{{ r.headline }}</span>
        </li>
      </ul>

      <div v-if="pair" class="wa-pair-out">
        <!-- The next step sits ABOVE the text: on a phone the text is long and the button would be a scroll away when the person comes back from WhatsApp. -->
        <div class="wa-pair-actions">
          <button type="button" class="btn btn-primary" :disabled="pairBusy" @click="markBoth">
            {{ pairBusy ? 'Marking…' : markLabel }}
          </button>
          <button type="button" class="btn" :disabled="pairBusy" @click="closePair">Close</button>
        </div>
        <div v-if="pairChanged.length" class="banner warn" style="margin: 8px 0 0">
          <p v-for="m in pairChanged" :key="m" class="banner-lead" style="font-weight: 400">{{ m }}</p>
        </div>
        <p v-if="!pair.copied" class="banner warn" role="alert" style="margin: 8px 0 0">
          Could not copy automatically. Select the text below and copy it, then paste it into the group.
        </p>
        <textarea
          ref="pairBox"
          class="wa-pair-box"
          readonly
          rows="8"
          :value="pair.text"
          aria-label="The text that was copied"
          @focus="($event.target as HTMLTextAreaElement).select()"
        ></textarea>
      </div>
    </div>

    <!-- The ad: posted on its own, a little later (never part of the pair). -->
    <WaAdCard
      v-if="adCard"
      :card="adCard"
      :list="{ kind: 'premium' }"
      :loaded="loaded"
      :problem="!!loadProblem && !loaded"
      :reload="reloadAfterAd"
      @busy="onAdBusy"
    />

    <div class="wa-controls">
      <div class="wa-chips" role="group" aria-label="Filter by status">
        <button
          v-for="c in CHIPS"
          :key="c.key"
          type="button"
          class="wa-chip"
          :class="{ 'wa-on': filter === c.key }"
          :aria-pressed="filter === c.key"
          @click="filter = c.key"
        >
          {{ c.label }} <span class="wa-count">{{ loaded ? counts[c.key] : '–' }}</span>
        </button>
      </div>
    </div>

    <div v-show="loaded || !loadProblem" ref="listCard" class="card wa-list" tabindex="-1">
      <table class="stack">
        <thead>
          <tr>
            <th>Captured (IST)</th>
            <th>Headline</th>
            <th>Status</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in shown" :key="r.articleKey" :data-key="r.articleKey" :class="{ 'wa-done': r.status !== 'TODO' }">
            <td data-label="Captured" class="wa-when">
              <strong>{{ r.capturedTime }}</strong>
              <div v-if="dayLabel(r.capturedAt)" class="muted">{{ dayLabel(r.capturedAt) }}</div>
            </td>
            <td class="cell-lead wa-head">
              <span class="wa-headline">{{ r.headline }}</span>
              <div v-if="rowChips(r).length" class="wa-cat">
                <span v-for="c in rowChips(r)" :key="c.text" class="wa-kind" :class="{ 'wa-ad-badge': c.ad }" :title="c.ad ? 'An ad: posted on its own, not with the articles' : undefined">{{ c.text }}</span>
              </div>
              <div v-if="copyFail && copyFail.key === r.articleKey" class="wa-fallback">
                <p class="muted" role="alert">Could not copy automatically. Select this text and copy it.</p>
                <textarea
                  readonly
                  rows="5"
                  :value="copyFail.text"
                  aria-label="Post text to copy by hand"
                  @focus="($event.target as HTMLTextAreaElement).select()"
                ></textarea>
              </div>
            </td>
            <td class="cell-wide wa-state" data-label="Status">
              <span class="wa-status" :class="'s-' + r.status">{{ statusWord(r.status) }}</span>
              <div v-if="r.status !== 'TODO'" class="muted wa-by">{{ markedLine(r) }}</div>
            </td>
            <td class="cell-actions wa-actions">
              <button
                type="button"
                class="btn"
                :class="{ 'wa-copied': copiedKey === r.articleKey }"
                data-act="copy"
                :aria-label="(copiedKey === r.articleKey ? 'Copied: ' : 'Copy: ') + r.headline"
                @click="copyRow(r)"
              >
                {{ copiedKey === r.articleKey ? 'Copied' : 'Copy' }}
              </button>
              <template v-if="r.status === 'TODO'">
                <button
                  type="button"
                  class="btn btn-primary"
                  data-act="posted"
                  :disabled="busyKey === r.articleKey"
                  :aria-label="'Mark as posted: ' + r.headline"
                  @click="mark(r, 'POSTED')"
                >
                  Posted
                </button>
                <button
                  type="button"
                  class="btn"
                  data-act="skip"
                  :disabled="busyKey === r.articleKey"
                  :aria-label="'Skip: ' + r.headline"
                  @click="mark(r, 'SKIPPED')"
                >
                  Skip
                </button>
              </template>
              <button
                v-else
                type="button"
                class="btn"
                data-act="undo"
                :disabled="busyKey === r.articleKey"
                :aria-label="'Undo: ' + r.headline"
                @click="mark(r, 'TODO')"
              >
                Undo
              </button>
            </td>
          </tr>
          <tr v-if="shown.length === 0 && loaded">
            <td colspan="4" class="muted" style="text-align: center; padding: 24px; font-size: 14px">{{ emptyText }}</td>
          </tr>
          <tr v-if="!loaded && !loadProblem">
            <td colspan="4" class="muted" style="text-align: center; padding: 24px">Loading…</td>
          </tr>
        </tbody>
      </table>
    </div>
  </main>
</template>

<style scoped>
.wa-refresh {
  display: flex;
  align-items: center;
  gap: 10px;
}
.wa-msgs:empty {
  display: none;
}
.wa-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  margin: 14px 0 12px;
}
.wa-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.wa-chip {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  border-radius: 999px;
  padding: 7px 14px;
  font-size: 13px;
  cursor: pointer;
}
.wa-chip.wa-on {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}
.wa-count {
  font-variant-numeric: tabular-nums;
  opacity: 0.8;
  margin-left: 2px;
}

/* The pair block: the one new element. The two articles that go out together are bracketed by a rule on their left edge,
   the same navy as the primary button, so the eye reads "these two" before it reads the button. */
.wa-pair-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
}
.wa-pair-btn {
  font-size: 15px;
  padding: 11px 22px;
  min-height: 44px;
  min-width: 150px;
}
.wa-pair-hint {
  margin: 0;
  font-size: 13px;
  color: var(--muted);
}
.wa-pair-list {
  list-style: none;
  margin: 12px 0 0;
  padding: 2px 0 2px 14px;
  border-left: 3px solid var(--primary);
  display: grid;
  gap: 8px;
}
.wa-pair-list li {
  display: grid;
  grid-template-columns: 3.4rem minmax(0, 1fr);
  gap: 8px;
  font-size: 14px;
  line-height: 1.4;
}
.wa-pair-list strong {
  font-variant-numeric: tabular-nums;
}
.wa-pair-list span {
  overflow-wrap: anywhere;
}
.wa-pair-out {
  margin-top: 12px;
  padding-left: 14px;
  border-left: 3px solid var(--primary);
}
.wa-pair-box,
.wa-fallback textarea {
  display: block;
  width: 100%;
  padding: 8px 10px;
  background: #f8fafc;
  border: 1px solid var(--border);
  border-radius: 8px;
  font: inherit;
  font-size: 13px;
  line-height: 1.45;
  overflow-wrap: anywhere;
  resize: vertical;
}
.wa-pair-box {
  min-height: 120px;
}
.wa-pair-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.wa-pair-box {
  margin-top: 10px;
}

.wa-list {
  padding-top: 8px;
  padding-bottom: 8px;
}
.wa-list:focus {
  outline: none;
}
.wa-list:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}
.wa-list th {
  white-space: nowrap;
}
.wa-when {
  white-space: nowrap;
  min-width: 70px;
}
.wa-state {
  min-width: 200px;
}
.wa-headline {
  overflow-wrap: anywhere;
}
.wa-cat {
  margin-top: 4px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.wa-kind.wa-ad-badge {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}
.wa-kind {
  display: inline-block;
  padding: 1px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: #f1f5f9;
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
}
.wa-fallback {
  margin-top: 8px;
  max-width: 560px;
}
.wa-fallback p {
  margin: 0 0 4px;
}
.wa-status {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.wa-status.s-POSTED {
  color: #16a34a;
}
.wa-status.s-SKIPPED {
  color: var(--warn);
}
.wa-by {
  overflow-wrap: anywhere;
}
.wa-actions {
  white-space: nowrap;
}
.wa-actions .btn {
  margin-right: 6px;
}
.btn.wa-copied {
  border-color: #16a34a;
  color: #166534;
}
.btn-primary.wa-copied {
  background: #f0fdf4;
}
tr.wa-done .wa-headline {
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
  .wa-chip {
    min-height: 44px;
    flex: 1 1 auto;
  }
  .wa-chips {
    width: 100%;
  }
  .wa-pair-head {
    flex-direction: column;
    align-items: stretch;
  }
  .wa-pair-btn,
  .wa-pair-actions .btn {
    min-height: 48px;
  }
  .wa-pair-actions .btn {
    flex: 1 1 auto;
  }
  /* The global 16px rule for fields is a type selector; these classes would beat it. */
  .wa-pair-box,
  .wa-fallback textarea {
    font-size: 16px;
  }
  /* Two long tracked links make a tall box on a phone; it scrolls inside itself (the full text is on the clipboard). */
  .wa-pair-box {
    max-height: 15rem;
  }
  .wa-actions .btn {
    margin-right: 0;
    min-height: 44px;
  }
  .wa-refresh .btn {
    min-height: 44px;
  }
}
</style>
