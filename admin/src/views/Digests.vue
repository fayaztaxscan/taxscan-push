<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { DISPATCH_TIMEOUT_MS, apiErrorMessage, useApi, type ApiError } from '../composables/useApi';
import AudienceCard from '../components/AudienceCard.vue';
import ConfirmPush from '../components/ConfirmPush.vue';
import EmailPreviewFrame from '../components/EmailPreviewFrame.vue';
import StaffPushCard from '../components/StaffPushCard.vue';
import ListSendPanel from '../components/ListSendPanel.vue';
import ListSendResults from '../components/ListSendResults.vue';
import OtherListsCard from '../components/OtherListsCard.vue';
import { useAuth } from '../composables/useAuth';
import { hasOpenSend, type ListSend, type ListSendPanelData } from '../composables/listSendView';
import {
  AUDIENCES,
  AUDIENCE_LABEL,
  MAILERCLOUD_CAMPAIGN_URL,
  approvalLine,
  manualFreeNote,
  SEND_FREE_UNKNOWN,
  count,
  dateLabel,
  doorMessage,
  freeConfirmDetail,
  freeConfirmTitle,
  kb,
  readLabel,
  runStateLabel,
  sendStateBadge,
  sendStateLabel,
  timeIst,
  type Audience,
  type DoorMessage,
  type DoorResult,
  type RunState,
  type SendState,
  PREVIEW_WIDTHS,
  type PreviewWidth,
} from '../composables/digestView';

/**
 * Digests (docs/EMAIL_DIGEST_DESIGN.md §7): today's automatic email digest —
 * its state, approve / hold / Send now / Retry now, the frozen email as the
 * reader will get it, the stories and why they ranked, and the last 14 days.
 *
 * The server decides which buttons exist (`actions`); this screen never
 * infers a gate. Send now and Retry now go through ConfirmPush.
 *
 * Those buttons are only as good as the last load, so the screen reloads when
 * someone comes back to it, and after any press that is refused or unanswered.
 * That press's red message is then brought into view, and nothing fetched
 * before the press may replace it.
 */

type ScreenAction = { show: boolean; enabled: boolean; reason: string | null };
type Status = {
  enabled: boolean;
  config: { sendLive: boolean; approvalRequired: boolean; sendAt: string; buildAt: string | null; cutoff: string };
  today: null | {
    runId: string;
    builtAt: string | null;
    /** Task 13: the last Mailercloud health check (06:15 / 07:15, hourly while it is rejected). */
    health?: { ok: boolean | null; checkedAt: string | null; error: string | null };
  };
  attention: { code: string; headline: string; action: string } | null;
};
type Variant = {
  audience: Audience;
  state: SendState;
  subject: string;
  /** Whether the subject can still be edited (until the run is approved), else why not. */
  subjectEdit: { editable: boolean; reason: string | null };
  preheader: string;
  htmlBytes: number;
  hasPreview: boolean;
  /** Frozen without content: its ad slots could not be filled yet. */
  contentPending?: boolean;
  mcCampaignId: string | null;
  sendAfter: string;
  scheduledAt: string | null;
  sentConfirmedAt: string | null;
  nextAttemptAt: string | null;
  attempts: number;
  lastError: string | null;
  reached: number | null;
  /** Per variant (2026-10-23): a variant built after the approval needs its own. */
  approval?: 'not_needed' | 'waiting' | 'approved';
  ownApproval?: boolean;
  approvedBy?: string | null;
  approvedAt?: string | null;
  /** The custom template failed at send time; this copy uses the built-in template. */
  templateFallback?: { fromId: string; reason: string | null } | null;
  /** Task 13: Mailercloud already had this draft (e.g. after a restore); a person checks it and approves. */
  adoptedDraft?: boolean;
  /** DIGEST_FREE_MANUAL: this version goes out only on Send Free. */
  manual?: boolean;
  pressedAt?: string | null;
  pressedBy?: string | null;
  /** Free was not pressed before the cut-off: a routine "Not sent today". */
  notSentToday?: boolean;
  /** CMS audience sync task 7: the send guard is holding this variant (null = not held / guard off). */
  audienceHold?: { check: string; plain: string } | null;
};
type Item = {
  rank: number;
  section: 'MAIN' | 'ICYMI';
  title: string;
  url: string;
  authority: string | null;
  tier: number;
  category: string;
  readRate: number | null;
  readBasis: 'reads' | 'new' | 'none';
};
type Detail = {
  runId: string;
  runDate: string;
  isToday: boolean;
  state: RunState;
  build: string;
  skipText: string | null;
  candidateCount: number;
  approval: string;
  approvedBy: string | null;
  approvedAt: string | null;
  readsLine: string | null;
  variants: Variant[];
  items: Record<Audience, Item[]>;
  actions: {
    approve: ScreenAction;
    hold: ScreenAction;
    sendNow: ScreenAction;
    retry: ScreenAction;
    sendFree?: ScreenAction;
    testSend: Record<Audience, ScreenAction>;
  };
  /** The Free digest targets a Mailercloud segment (DIGEST_FREE_SEGMENT_IDS): the Send Free dialog adds a check-the-count line. The id never reaches the screen. */
  freeTargetsSegment?: boolean;
  audienceEstimate: Record<Audience, number | null>;
  timeline: { at: string; text: string; by: string | null }[];
  /** "Send to other lists": absent while the feature is off. */
  listSends?: ListSendPanelData;
};
type HistoryRow = {
  runId: string;
  runDate: string;
  state: RunState;
  items: Record<Audience, number>;
  variants: {
    audience: Audience;
    state: SendState;
    mcCampaignId: string | null;
    delivered: number | null;
    clicks: number | null;
    unsubscribes: number | null;
    bounces: number | null;
    complaints: number | null;
  }[];
  listSends?: ListSend[];
};

const api = useApi();
const { user } = useAuth();
const isAdmin = computed(() => user.value?.role === 'ADMIN');
const status = ref<Status | null>(null);
const detail = ref<Detail | null>(null);
const history = ref<HistoryRow[]>([]);
const selectedRunId = ref<string | null>(null);
const loading = ref(false);
const busy = ref<string | null>(null);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const confirming = ref<'send_now' | 'retry' | 'send_free' | null>(null);

const audience = ref<Audience>('FREE');
const WIDTHS = PREVIEW_WIDTHS;
const width = ref<PreviewWidth>(WIDTHS[0]);

const sendLive = computed(() => status.value?.config.sendLive ?? false);
const variant = computed(() => detail.value?.variants.find((v) => v.audience === audience.value) ?? null);
const items = computed(() => detail.value?.items[audience.value] ?? []);
const previewSrc = computed(() =>
  detail.value && variant.value?.hasPreview
    ? `/api/digest/runs/${detail.value.runId}/preview/${audience.value.toLowerCase()}`
    : null,
);
const viewingPast = computed(() => !!detail.value && !detail.value.isToday);

/** The newest request for a run wins: a slower, older reply must not put old buttons back. */
let detailAsk = 0;
async function loadDetail(runId: string | null) {
  const ask = ++detailAsk;
  selectedRunId.value = runId;
  if (!runId) {
    detail.value = null;
    return;
  }
  const next = await api.get<Detail>(`/api/digest/runs/${runId}`);
  if (ask === detailAsk) detail.value = next;
}

/* Subject edit: one version at a time, inline. */
const SUBJECT_LIMIT = 150;
const SUBJECT_WARN = 90;
const editingSubject = ref(false);
const subjectDraft = ref('');
const subjectBusy = ref(false);
const subjectError = ref<string | null>(null);
const subjectCount = computed(() => subjectDraft.value.trim().length);

/** The subject as it stood when the box was opened. A reload underneath must not move it, or the server could not tell that someone else changed it. */
let subjectFrom = '';
function startSubjectEdit() {
  if (!variant.value) return;
  subjectFrom = variant.value.subject;
  subjectDraft.value = variant.value.subject;
  subjectError.value = null;
  editingSubject.value = true;
}
function cancelSubjectEdit() {
  editingSubject.value = false;
  subjectError.value = null;
}
async function saveSubject() {
  if (!detail.value || !variant.value) return;
  subjectBusy.value = true;
  subjectError.value = null;
  const before = presses;
  try {
    await api.post(`/api/digest/runs/${detail.value.runId}/subject/${audience.value.toLowerCase()}`, {
      subject: subjectDraft.value,
      from: subjectFrom, // what this editor saw: if someone else changed it meanwhile, the server says so
    });
    editingSubject.value = false;
    notice.value = `${AUDIENCE_LABEL[audience.value]} subject updated.`;
    // A press made while this was saving owns the red message: the reload keeps it.
    await load(before === presses ? null : error.value);
  } catch (e) {
    subjectError.value = apiErrorMessage(e);
  } finally {
    subjectBusy.value = false;
  }
}
// Switching version (or run) closes an open edit: the draft belongs to one version.
watch([audience, () => detail.value?.runId], () => cancelSubjectEdit());

/** When the screen last loaded successfully; 0 after a failed load, so the next return tries again. */
let loadedAt = 0;
/** Each load takes a number, and only the newest one writes to the screen. */
let loadSeq = 0;
/** Presses of Approve, Hold and the send buttons so far. Nothing started before a press may talk over its answer. */
let presses = 0;

/** A press wins over whatever is already being fetched: neither its result nor its failure lands. */
function startPress() {
  presses += 1;
  loadSeq += 1;
  detailAsk += 1;
  loading.value = false;
}

/**
 * `keep`: the red message of the press that caused this reload. It stays on screen through the
 * reload, and a reload that fails does not replace it.
 */
async function load(keep: string | null = null) {
  const seq = ++loadSeq;
  loading.value = true;
  error.value = keep;
  try {
    const next = await api.get<Status>('/api/digest/status');
    if (seq !== loadSeq) return;
    status.value = next;
    if (next.enabled) {
      const [h] = await Promise.all([
        api.get<{ runs: HistoryRow[] }>('/api/digest/runs?days=14'),
        loadDetail(selectedRunId.value ?? next.today?.runId ?? null),
      ]);
      if (seq !== loadSeq) return;
      history.value = h.runs;
    }
    loadedAt = Date.now();
  } catch (e) {
    if (seq !== loadSeq) return;
    loadedAt = 0;
    error.value = keep ?? apiErrorMessage(e);
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

/**
 * Re-reads the shown run and the history, quietly: after a list send, or while one is still on its way. A failed read
 * changes nothing (the next tick asks again), and it never touches the banners.
 */
async function refreshSends() {
  const before = presses;
  try {
    const [h] = await Promise.all([api.get<{ runs: HistoryRow[] }>('/api/digest/runs?days=14'), loadDetail(selectedRunId.value)]);
    if (before === presses) history.value = h.runs;
  } catch {
    // Kept as shown.
  }
}
const SEND_REFRESH_MS = 30_000;
let sendTimer: ReturnType<typeof setInterval> | null = null;
function refreshOpenSends() {
  if (document.visibilityState !== 'visible' || loading.value || busy.value) return;
  if (hasOpenSend(detail.value?.listSends?.sends)) void refreshSends();
}

/** The history's list sends, newest first, each with its digest's date. */
const pastSends = computed(() => history.value.flatMap((r) => r.listSends ?? []));
const runDates = computed(() => Object.fromEntries(history.value.map((r) => [r.runId, r.runDate])));

const errorBanner = ref<HTMLElement | null>(null);

/**
 * After a press that was refused or unanswered: the red banner sits above the cards, usually far
 * off screen from the button just pressed. Bring it into view and give it focus, so it is read out.
 */
async function showPressError() {
  await nextTick();
  const el = errorBanner.value;
  if (!el) return;
  el.focus({ preventScroll: true });
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ behavior: still ? 'instant' : 'smooth', block: 'start' });
}

/*
 * Coming back to the screen. A phone tab or a Home Screen window can hold buttons that are hours
 * old (27 Nov 2026: Approve was still on offer an hour after the approval). Never under a press or
 * an open confirm box, and not when what is shown is under 30 seconds old.
 */
const RETURN_RELOAD_AFTER_MS = 30_000;
function reloadOnReturn() {
  if (loading.value || busy.value || subjectBusy.value || confirming.value) return;
  if (Date.now() - loadedAt < RETURN_RELOAD_AFTER_MS) return;
  void load();
}
function onVisibilityChange() {
  if (document.visibilityState === 'visible') reloadOnReturn();
}
/** `persisted`: brought back from the back-forward cache (iOS). A page's first show is not. */
function onPageShow(e: PageTransitionEvent) {
  if (e.persisted) reloadOnReturn();
}
onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pageshow', onPageShow);
  sendTimer = setInterval(refreshOpenSends, SEND_REFRESH_MS);
  void load();
});
onUnmounted(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange);
  window.removeEventListener('pageshow', onPageShow);
  if (sendTimer) clearInterval(sendTimer);
});

/** A history row or "Back to today": if a press comes meanwhile, this neither scrolls nor reports. */
async function showRun(runId: string | null, scroll: boolean) {
  const before = presses;
  try {
    await loadDetail(runId);
    if (!scroll || before !== presses) return;
    await nextTick();
    document.getElementById('digest-today')?.scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    if (before === presses) error.value = apiErrorMessage(e);
  }
}

function viewRun(runId: string) {
  error.value = null;
  void showRun(runId, true);
}

function backToToday() {
  void showRun(status.value?.today?.runId ?? null, false);
}

async function act(kind: 'approve' | 'hold') {
  if (!detail.value) return;
  startPress();
  busy.value = kind;
  error.value = null;
  notice.value = null;
  let failed: string | null = null;
  try {
    // Approve names the variants this screen shows as built and waiting: one built after the
    // run was approved is covered only by an approval given while it was on screen.
    const audiences = detail.value.variants.filter((v) => v.hasPreview && v.approval === 'waiting').map((v) => v.audience);
    await api.post(`/api/digest/runs/${detail.value.runId}/${kind}`, kind === 'approve' ? { audiences } : {});
    notice.value = kind === 'approve' ? 'Approved.' : 'Held. It will not send until someone approves it.';
  } catch (e) {
    failed = apiErrorMessage(e);
  }
  // Reload whatever the answer, or with none: a refused press usually means this screen was out of date.
  await load(failed);
  busy.value = null;
  if (failed) await showPressError();
}

const DOOR_UNKNOWN =
  'No reply from the server in time — the digest may still be sending. Refresh this page before trying again.';

async function confirmDoor() {
  const kind = confirming.value;
  if (!kind || !detail.value) return;
  if (busy.value) return; // one press at a time: a second confirm while one is running does nothing
  startPress();
  busy.value = kind;
  error.value = null;
  notice.value = null;
  let outcome: DoorMessage | null = null;
  const path = kind === 'send_now' ? 'send-now' : kind === 'send_free' ? 'send-free' : 'retry';
  const unknown = kind === 'send_free' ? SEND_FREE_UNKNOWN : DOOR_UNKNOWN;
  try {
    const res = await api.post<{ result?: DoorResult; message?: string }>(
      `/api/digest/runs/${detail.value.runId}/${path}`,
      { confirm: true },
      { timeoutMs: DISPATCH_TIMEOUT_MS, unknownMessage: unknown },
    );
    // What really happened to each version, not a fixed sentence: red when a version failed.
    // Send Free answers in the server's own plain words.
    outcome = kind === 'send_free' ? { tone: 'ok', text: res.message || 'Send Free pressed.' } : doorMessage(kind, sendLive.value, res.result as DoorResult);
  } catch (e) {
    const err = e as ApiError;
    outcome = { tone: 'err', text: err.outcomeUnknown ? unknown : apiErrorMessage(e) };
  } finally {
    busy.value = null;
    confirming.value = null;
    // Reload whatever the answer, or with none; a red message is handed to load() so it stays up.
    const red = outcome?.tone === 'err' ? outcome.text : null;
    await load(red);
    if (red) await showPressError();
    else if (outcome) notice.value = outcome.text;
  }
}

async function testSend() {
  if (!detail.value) return;
  const a = audience.value;
  busy.value = `test-${a}`;
  error.value = null;
  notice.value = null;
  try {
    await api.post(`/api/digest/runs/${detail.value.runId}/test-send/${a.toLowerCase()}`, {}, {
      timeoutMs: 45_000,
      unknownMessage: 'No reply in time — the test may still arrive. Check your inbox before sending another.',
    });
    notice.value = `Test of the ${AUDIENCE_LABEL[a]} digest sent to your address. Nothing was scheduled.`;
  } catch (e) {
    error.value = apiErrorMessage(e);
  } finally {
    busy.value = null;
  }
}

/** "Free: ~10,066 readers; Premium: ~2,700 readers" when Mailercloud has reported list sizes before. */
const confirmTitle = computed(() => {
  const present = AUDIENCES.filter((a) => detail.value?.variants.some((v) => v.audience === a));
  const est = detail.value?.audienceEstimate;
  if (!present.some((a) => est?.[a])) return `${present.map((a) => AUDIENCE_LABEL[a]).join(' and ')}, to their full lists`;
  return present.map((a) => `${AUDIENCE_LABEL[a]}: ${est?.[a] ? `~${est[a]!.toLocaleString()} readers` : 'full list'}`).join('; ');
});

/** The Send Free dialog's title: "Free: the Free segment" for a segment target, else the last Free send's size (rules in digestView). */
const sendFreeTitle = computed(() => freeConfirmTitle(detail.value?.freeTargetsSegment, detail.value?.audienceEstimate?.FREE));

/** One plain line per variant about what happens next. */
function variantNote(v: Variant): string | null {
  if (v.audienceHold && (v.state === 'PENDING' || v.state === 'CREATED' || v.state === 'FAILED')) {
    return `Held — ${v.audienceHold.plain}. It is checked again every minute and goes out by itself once it passes; approval does not override it.`;
  }
  if (v.manual) {
    const failing = !!v.lastError && (v.state === 'FAILED' || v.state === 'PENDING' || v.state === 'CREATED');
    const note = failing ? null : manualFreeNote(v);
    if (note) return note;
  }
  if (v.adoptedDraft && v.approval === 'waiting' && (v.state === 'PENDING' || v.state === 'CREATED')) {
    return 'Mailercloud already had this draft (it may be from before a database restore). Check it in Mailercloud, then approve — or delete it there and a fresh one is made.';
  }
  if (v.ownApproval && v.approval === 'waiting' && v.hasPreview && (v.state === 'PENDING' || v.state === 'CREATED')) {
    return 'Waiting for approval: built after today’s approval, so it needs its own.';
  }
  if (v.templateFallback && (v.state === 'PENDING' || v.state === 'CREATED' || v.state === 'SCHEDULED')) {
    return `Uses the built-in template: its own template failed${v.templateFallback.reason ? ` (${v.templateFallback.reason})` : ''}.`;
  }
  if (v.lastError && (v.state === 'FAILED' || v.state === 'PENDING' || v.state === 'CREATED')) {
    const next = v.nextAttemptAt ? ` Next try at ${timeIst(v.nextAttemptAt)} IST.` : '';
    return `${v.lastError}.${next}`;
  }
  if (v.state === 'CREATED' && sendLive.value) return `Planned for ${timeIst(v.sendAfter)} IST.`;
  if (v.state === 'SCHEDULED' && v.scheduledAt) return `Handed to Mailercloud at ${timeIst(v.scheduledAt)} IST.`;
  if (v.state === 'SENT' && v.sentConfirmedAt) return `Confirmed sent at ${timeIst(v.sentConfirmedAt)} IST.`;
  return null;
}

const freeManual = computed(() => !!detail.value?.variants.some((v) => v.manual));
const disabledReasons = computed(() => {
  const a = detail.value?.actions;
  if (!a) return [];
  return [...new Set([a.sendNow, a.retry].filter((x) => x.show && !x.enabled && x.reason).map((x) => x.reason as string))];
});
const anyButton = computed(() => {
  const a = detail.value?.actions;
  return !!a && (a.approve.show || a.hold.show || a.sendNow.show || a.retry.show);
});

// --- Preview frame: render at the chosen width, scaled down to fit (EmailPreviewFrame) ---
const frame = ref<InstanceType<typeof EmailPreviewFrame> | null>(null);
const scale = computed(() => frame.value?.scale ?? 1);

function variantFor(row: HistoryRow, a: Audience) {
  return row.variants.find((v) => v.audience === a) ?? null;
}
function pair(row: HistoryRow, pick: (v: HistoryRow['variants'][number]) => number | null): string {
  return AUDIENCES.map((a) => {
    const v = variantFor(row, a);
    return v ? count(pick(v)) : '—';
  }).join(' / ');
}
</script>

<template>
  <main class="page page-wide">
    <div class="toolbar">
      <h1 class="section-title" style="margin: 0">Email digest</h1>
      <button class="btn" :disabled="loading" @click="load()">{{ loading ? 'Loading…' : 'Refresh' }}</button>
    </div>

    <div v-if="status?.enabled && status.attention" class="banner warn" role="status">
      <p class="banner-lead">{{ status.attention.headline }}</p>
      <p class="banner-detail">{{ status.attention.action }}</p>
    </div>
    <div v-if="error" ref="errorBanner" class="banner err screen-error" role="alert" tabindex="-1">{{ error }}</div>
    <div v-if="notice" class="banner ok" role="status">{{ notice }}</div>

    <!-- Task 14: this device's approval notifications (shown whether or not the digest is on). -->
    <StaffPushCard />

    <!-- CMS audience sync: counts, the breaker and Resume (hidden when AUDIENCE_SYNC_ENABLED is off). -->
    <AudienceCard />

    <!-- Off: a calm explainer, nothing to press. -->
    <div v-if="status && !status.enabled" class="card">
      <p class="lead-line">The automatic email digest is switched off.</p>
      <p class="muted">
        When it is on, the morning's digest is built here at {{ status.config.buildAt ?? '06:30' }} IST from
        the stories already approved for push, ready to preview and approve before it goes out at
        {{ status.config.sendAt }} IST. It is switched on with DIGEST_ENABLED in Railway.
      </p>
    </div>

    <template v-else-if="status">
      <!-- Today (or the day picked in the history) -->
      <section id="digest-today" class="card">
        <div class="toolbar">
          <h2 style="margin: 0">{{ viewingPast && detail ? dateLabel(detail.runDate) : 'Today' }}</h2>
          <button v-if="viewingPast && status.today" class="btn btn-mini" @click="backToToday">Back to today</button>
        </div>

        <template v-if="!detail || (detail.build === 'BUILDING' && detail.variants.length === 0 && !viewingPast && !status.today?.builtAt)">
          <p class="lead-line">No digest has been built today yet.</p>
          <p class="muted">
            The next build is at {{ status.config.buildAt ?? '06:30' }} IST; it goes out at
            {{ status.config.sendAt }} IST{{ status.config.approvalRequired ? ' once approved' : '' }}.
          </p>
        </template>

        <template v-else>
          <p class="lead-line">
            {{ runStateLabel(detail.state) }}<span v-if="detail.skipText"> — {{ detail.skipText }}</span>
          </p>
          <div class="variant-rows">
            <div v-for="v in detail.variants" :key="v.audience" class="variant-row">
              <span class="variant-name">{{ AUDIENCE_LABEL[v.audience] }}</span>
              <span class="badge" :class="sendStateBadge(v.state)">{{ v.notSentToday ? 'Not sent today' : sendStateLabel(v.state, sendLive) }}</span>
              <span v-if="variantNote(v)" class="muted variant-note">{{ variantNote(v) }}</span>
              <div v-if="v.audience === 'FREE' && detail.actions.sendFree?.show && !['SCHEDULED', 'SENT', 'PARTIALLY_SENT'].includes(v.state)" class="send-free">
                <button
                  class="btn btn-primary"
                  :disabled="!!busy || !detail.actions.sendFree.enabled"
                  @click="confirming = 'send_free'"
                >
                  {{ busy === 'send_free' ? 'Sending…' : 'Send Free' }}
                </button>
                <p v-if="!detail.actions.sendFree.enabled && detail.actions.sendFree.reason" class="muted reason" data-test="send-free-reason">
                  {{ detail.actions.sendFree.reason }}
                </p>
              </div>
            </div>
          </div>
          <p class="facts">
            <span>{{ approvalLine(detail.approval, detail.approvedBy, detail.approvedAt, freeManual) }}.</span>
            <span v-if="detail.readsLine">{{ detail.readsLine }}</span>
            <span v-if="!sendLive">Preview only: nothing is sent to readers while DIGEST_SEND_LIVE is off.</span>
            <span v-if="!viewingPast && status.today?.health?.checkedAt">
              Mailercloud check at {{ timeIst(status.today.health.checkedAt) }} IST:
              {{ status.today.health.ok ? 'answering' : 'failing' }}.
            </span>
          </p>

          <div v-if="anyButton" class="action-row">
            <button
              v-if="detail.actions.approve.show"
              class="btn btn-primary"
              :disabled="!!busy || !detail.actions.approve.enabled"
              @click="act('approve')"
            >
              {{ busy === 'approve' ? 'Approving…' : 'Approve' }}
            </button>
            <button v-if="detail.actions.hold.show" class="btn" :disabled="!!busy" @click="act('hold')">
              {{ busy === 'hold' ? 'Holding…' : 'Hold' }}
            </button>
            <button
              v-if="detail.actions.sendNow.show"
              class="btn"
              :disabled="!!busy || !detail.actions.sendNow.enabled"
              :title="detail.actions.sendNow.reason ?? undefined"
              @click="confirming = 'send_now'"
            >
              Send now
            </button>
            <button
              v-if="detail.actions.retry.show"
              class="btn"
              :disabled="!!busy || !detail.actions.retry.enabled"
              :title="detail.actions.retry.reason ?? undefined"
              @click="confirming = 'retry'"
            >
              Retry now
            </button>
          </div>
          <p v-for="r in disabledReasons" :key="r" class="muted reason">{{ r }}</p>

          <ListSendPanel
            v-if="detail.listSends && (detail.listSends.button.show || detail.listSends.sends.length)"
            :key="detail.runId"
            :run-id="detail.runId"
            :panel="detail.listSends"
            @changed="refreshSends"
          />

          <details v-if="detail.timeline.length" class="timeline">
            <summary>What happened ({{ detail.timeline.length }})</summary>
            <ol>
              <li v-for="(t, i) in detail.timeline" :key="i">
                <span class="t-time">{{ timeIst(t.at) }}</span>
                <span>{{ t.text }}<span v-if="t.by" class="muted"> by {{ t.by }}</span></span>
              </li>
            </ol>
          </details>
        </template>
      </section>

      <!-- Preview: the frozen email, as the inbox and the reader see it -->
      <section v-if="detail && detail.variants.length" class="card">
        <div class="toolbar preview-bar">
          <h2 style="margin: 0">Preview</h2>
          <div class="seg" role="group" aria-label="Version">
            <button
              v-for="a in AUDIENCES"
              :key="a"
              :class="{ on: audience === a }"
              :aria-pressed="audience === a"
              @click="audience = a"
            >
              {{ AUDIENCE_LABEL[a] }}
            </button>
          </div>
          <div class="seg" role="group" aria-label="Screen width">
            <button
              v-for="w in WIDTHS"
              :key="w.key"
              :class="{ on: width.key === w.key }"
              :aria-pressed="width.key === w.key"
              @click="width = w"
            >
              {{ w.label }} <span class="seg-px">{{ w.px }}</span>
            </button>
          </div>
        </div>

        <template v-if="variant">
          <!-- The inbox row: what a reader decides on before opening. -->
          <div class="inbox-row" aria-label="How it appears in the inbox">
            <span class="inbox-from">Taxscan</span>
            <span class="inbox-text">
              <span class="inbox-subject">{{ variant.subject }}</span>
              <span class="inbox-pre">{{ variant.preheader }}</span>
            </span>
          </div>
          <div class="subject-edit">
            <template v-if="!editingSubject">
              <button v-if="variant.subjectEdit.editable" type="button" class="btn btn-mini" @click="startSubjectEdit">Edit subject</button>
              <span v-else-if="variant.subjectEdit.reason" class="muted subject-lock">{{ variant.subjectEdit.reason }}</span>
            </template>
            <form v-else class="subject-form" @submit.prevent="saveSubject">
              <label for="subject-input">Subject line ({{ AUDIENCE_LABEL[audience] }})</label>
              <input id="subject-input" v-model="subjectDraft" type="text" autocomplete="off" :disabled="subjectBusy" @keydown.esc="cancelSubjectEdit" />
              <p class="muted subject-count" :class="{ over: subjectCount > SUBJECT_LIMIT }">
                {{ subjectCount }} / {{ SUBJECT_LIMIT }}
              </p>
              <p v-if="subjectCount > SUBJECT_WARN && subjectCount <= SUBJECT_LIMIT" class="subject-warn">
                Over {{ SUBJECT_WARN }} characters: it may be cut off on phones.
              </p>
              <p v-if="subjectError" class="f-err" role="alert">{{ subjectError }}</p>
              <div class="subject-actions">
                <button type="submit" class="btn btn-primary" :disabled="subjectBusy || subjectCount === 0 || subjectCount > SUBJECT_LIMIT">
                  {{ subjectBusy ? 'Saving…' : 'Save' }}
                </button>
                <button type="button" class="btn" :disabled="subjectBusy" @click="cancelSubjectEdit">Cancel</button>
              </div>
            </form>
          </div>
          <p class="muted size-line">
            {{ kb(variant.htmlBytes) }}, shown at {{ width.px }} px<span v-if="scale < 1"> (scaled to fit)</span>.
          </p>

          <EmailPreviewFrame ref="frame" :src="previewSrc" :width-px="width.px" :title="`${AUDIENCE_LABEL[audience]} digest preview`">
            <template v-if="variant?.contentPending">
              Not built yet: an ad slot could not be filled. Fix it on the Ads screen, then press Retry now.
            </template>
            <template v-else>No longer stored: a digest email is kept for 30 days. Its stories, ads and counts are kept.</template>
          </EmailPreviewFrame>

          <div class="test-row">
            <button
              class="btn"
              :disabled="!!busy || !detail.actions.testSend[audience].enabled"
              @click="testSend"
            >
              {{ busy === `test-${audience}` ? 'Sending test…' : `Test send ${AUDIENCE_LABEL[audience]} to me` }}
            </button>
            <span v-if="detail.actions.testSend[audience].reason" class="muted">
              {{ detail.actions.testSend[audience].reason }}
            </span>
          </div>
        </template>
      </section>

      <!-- The frozen story order and why -->
      <section v-if="detail && items.length" class="card">
        <div class="toolbar">
          <h2 style="margin: 0">Stories in the {{ AUDIENCE_LABEL[audience] }} digest ({{ items.length }})</h2>
        </div>
        <table class="stack">
          <thead>
            <tr>
              <th style="width: 36px">#</th>
              <th>Story</th>
              <th>Court / authority</th>
              <th>Section</th>
              <th style="text-align: right">Read rate</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="it in items" :key="`${it.section}-${it.rank}`">
              <td class="muted num" data-label="Rank">{{ it.rank }}</td>
              <td class="cell-lead">
                <a :href="it.url" target="_blank" rel="noopener">{{ it.title }}</a>
                <div class="muted">{{ it.category }}</div>
              </td>
              <td data-label="Court / authority">
                {{ it.authority || '—' }} <span class="muted">tier {{ it.tier }}</span>
              </td>
              <td data-label="Section">
                <span v-if="it.section === 'ICYMI'" class="role-badge" title="Carried over from an earlier digest">ICYMI</span>
                <span v-else>Main</span>
              </td>
              <td class="num" data-label="Read rate" style="text-align: right">
                {{ readLabel(it.readBasis, it.readRate) }}
              </td>
            </tr>
          </tbody>
        </table>
        <p class="muted legend">
          Order: Supreme Court and priority courts first (tier 1–4), then within a tier by organic reads per
          hour. A story too new to judge sorts in the middle of its tier (“new — neutral”).
        </p>
      </section>

      <!-- Last 14 days -->
      <section class="card">
        <div class="toolbar">
          <h2 style="margin: 0">Last 14 days</h2>
        </div>
        <table class="stack">
          <thead>
            <tr>
              <th>Date</th>
              <th>Free</th>
              <th>Premium</th>
              <th class="num">Stories</th>
              <th class="num">Delivered <span class="th-sub">Free / Premium</span></th>
              <th class="num">Clicks</th>
              <th class="num">Unsubscribes</th>
              <th class="num">Bounces</th>
              <th class="num">Complaints</th>
              <th>Mailercloud</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in history" :key="row.runId" :class="{ picked: row.runId === selectedRunId }">
              <td class="cell-lead">
                <button class="link-button" @click="viewRun(row.runId)">{{ dateLabel(row.runDate) }}</button>
              </td>
              <td v-for="a in AUDIENCES" :key="a" :data-label="AUDIENCE_LABEL[a]">
                <span v-if="variantFor(row, a)" class="badge" :class="sendStateBadge(variantFor(row, a)!.state)">
                  {{ sendStateLabel(variantFor(row, a)!.state, sendLive) }}
                </span>
                <span v-else class="muted">{{ runStateLabel(row.state) }}</span>
              </td>
              <td class="num" data-label="Stories">{{ row.items.FREE }}</td>
              <td class="num" data-label="Delivered">{{ pair(row, (v) => v.delivered) }}</td>
              <td class="num" data-label="Clicks">{{ pair(row, (v) => v.clicks) }}</td>
              <td class="num" data-label="Unsubscribes">{{ pair(row, (v) => v.unsubscribes) }}</td>
              <td class="num" data-label="Bounces">{{ pair(row, (v) => v.bounces) }}</td>
              <td class="num" data-label="Complaints">{{ pair(row, (v) => v.complaints) }}</td>
              <td class="cell-full" data-label="Mailercloud">
                <template v-for="a in AUDIENCES" :key="a">
                  <a
                    v-if="variantFor(row, a)?.mcCampaignId"
                    class="mc-link"
                    :href="MAILERCLOUD_CAMPAIGN_URL(variantFor(row, a)!.mcCampaignId!)"
                    target="_blank"
                    rel="noopener"
                    >View {{ AUDIENCE_LABEL[a] }}</a
                  >
                </template>
              </td>
            </tr>
            <tr v-if="history.length === 0 && !loading">
              <td colspan="10" class="muted" style="text-align: center; padding: 24px">
                No digests in the last 14 days.
              </td>
            </tr>
          </tbody>
        </table>
        <p class="muted legend">
          Figures read Free / Premium. “—” means no data: unsubscribes, hard bounces and spam complaints come
          from the Mailercloud webhook, and are shown only for digests sent while it was receiving.
        </p>
        <template v-if="pastSends.length">
          <h3 class="past-sends">Sends to other lists</h3>
          <ListSendResults :sends="pastSends" :run-dates="runDates" />
        </template>
      </section>

      <OtherListsCard v-if="isAdmin" @changed="refreshSends" />
    </template>

    <ConfirmPush
      v-if="confirming === 'send_now' && detail"
      heading="Send today's digest to everyone now?"
      :title="confirmTitle"
      detail="Both versions go to their lists straight away instead of at the planned time. A sent email can't be recalled."
      confirm-label="Send now"
      :busy="busy === 'send_now'"
      @confirm="confirmDoor"
      @cancel="confirming = null"
    />
    <ConfirmPush
      v-if="confirming === 'send_free' && detail"
      heading="Send the Free digest to Free readers now?"
      :title="sendFreeTitle"
      :detail="freeConfirmDetail(detail.freeTargetsSegment)"
      confirm-label="Send Free"
      :busy="busy === 'send_free'"
      @confirm="confirmDoor"
      @cancel="confirming = null"
    />
    <ConfirmPush
      v-if="confirming === 'retry' && detail"
      heading="Retry today's digest now?"
      :title="confirmTitle"
      :detail="
        sendLive
          ? 'Tries again straight away with the same frozen email instead of waiting for the next automatic try. It never creates a second campaign.'
          : 'Preview mode: tries again straight away up to the Mailercloud draft, with the same frozen email. Nothing is sent while DIGEST_SEND_LIVE is off, and it never creates a second campaign.'
      "
      confirm-label="Retry now"
      :busy="busy === 'retry'"
      @confirm="confirmDoor"
      @cancel="confirming = null"
    />
  </main>
</template>

<style scoped>
/* Scrolled to after a refused press: a little air above it, not flush with the top edge. */
.screen-error {
  scroll-margin-top: 12px;
}
.lead-line {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 600;
}
.variant-rows {
  display: grid;
  gap: 6px;
  margin: 4px 0 10px;
}
.variant-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  font-size: 13px;
}
.variant-name {
  min-width: 64px;
  font-weight: 600;
}
.variant-row .badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}
.variant-note {
  overflow-wrap: anywhere;
}
.facts {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0 0 12px;
  font-size: 13px;
  color: var(--muted);
}
.action-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.reason {
  margin: 6px 0 0;
}
.send-free {
  flex-basis: 100%;
  margin: 4px 0 6px;
}
.send-free .reason {
  margin-top: 6px;
}
.timeline {
  margin-top: 14px;
  font-size: 13px;
}
.timeline summary {
  cursor: pointer;
  color: var(--muted);
}
.timeline ol {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  display: grid;
  gap: 4px;
}
.timeline li {
  display: flex;
  gap: 10px;
}
.t-time {
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  min-width: 44px;
}

/* Preview */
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
.seg-px {
  font-variant-numeric: tabular-nums;
  opacity: 0.7;
}
.preview-bar {
  justify-content: flex-start;
}
.preview-bar h2 {
  margin-right: auto !important;
}
/* The one new element: the message as the inbox lists it, before anyone opens it. */
.inbox-row {
  display: flex;
  gap: 14px;
  align-items: baseline;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-left: 3px solid var(--primary);
  border-radius: 8px;
  background: #fbfcfe;
  font-size: 14px;
  min-width: 0;
}
.inbox-from {
  font-weight: 700;
  flex: 0 0 auto;
}
.inbox-text {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.inbox-subject {
  font-weight: 600;
}
.inbox-pre {
  color: var(--muted);
  margin-left: 8px;
}
.size-line {
  margin: 6px 0 10px;
}
.subject-edit {
  margin: 8px 0 0;
}
.subject-lock {
  font-size: 13px;
}
.subject-form input {
  width: 100%;
  font-size: 16px; /* no iOS zoom */
  box-sizing: border-box;
}
.subject-count {
  margin: 4px 0 0;
  font-size: 12px;
}
.subject-count.over {
  color: var(--danger);
}
.subject-warn {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--warn);
}
.f-err {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--danger);
}
.subject-actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}
.test-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-top: 12px;
}

/* Tables */
.num {
  font-variant-numeric: tabular-nums;
}
th.num,
td.num {
  text-align: right;
}
.th-sub {
  display: block;
  text-transform: none;
  letter-spacing: 0;
  font-weight: 400;
}
tr.picked td {
  background: #f1f5f9;
}
.mc-link {
  margin-right: 12px;
  white-space: nowrap;
}
.legend {
  margin: 10px 0 0;
}
.past-sends {
  margin: 18px 0 4px;
  font-size: 14px;
}

@media (max-width: 720px) {
  .preview-bar .seg {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: 1fr;
    width: 100%;
  }
  .seg button {
    padding: 10px 4px;
    min-height: 40px;
  }
  .action-row .btn {
    flex: 1 1 calc(50% - 4px);
  }
  .send-free .btn {
    width: 100%;
    min-height: 44px;
  }
  /* The inbox row wraps on a phone, like a mail app's two-line list item. */
  .inbox-row {
    flex-direction: column;
    gap: 2px;
  }
  .inbox-text {
    white-space: normal;
  }
  .inbox-pre {
    display: block;
    margin-left: 0;
  }
  .subject-actions .btn {
    flex: 1;
  }
  table.stack td.num {
    text-align: left !important;
  }
  .test-row .btn {
    width: 100%;
  }
}
</style>
