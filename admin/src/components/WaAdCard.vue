<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useApi, type RequestOptions } from '../composables/useApi';
import { adHeadline, adMarkRequest, adStatusLine, deviceErrorMessage, errorCode, promoKindLabel, type AdListRef, type PromoCard, type PromoKind } from '../composables/deviceView';
import { canTouchShare, loadPictureFile, sameOriginPath, shareText, writeClipboard } from '../composables/waBrowser';

/**
 * The AD CARD, one component for every WhatsApp list that has one (a device's Post tab, and the WhatsApp Premium Group). An ad is a course,
 * product or page push scheduled in Compose; the server picks the next one for this list (`PromoCard`) and builds its post, with this
 * list's own tracked link. This card only shows it: "Next ad: <title>" with its kind, or "Again: <title> — asked by <name>" when a senior
 * asked for it to be posted again; "Ad due now" or "Ad after N more articles"; Copy ad / Share ad (the picture goes with it on a phone) /
 * Mark ad posted, and an Undo after a mark (no time limit). It sits below the articles card and is never part of "Copy next 2".
 *
 * What was copied is a SNAPSHOT: a refresh that moves on to another ad must not change which one "Mark ad posted" marks. The parent owns
 * the list: it reloads through `reload`, and `busy` tells it to hold its background refresh while a mark is in flight.
 */
const props = defineProps<{
  card: PromoCard;
  /** Which list this card belongs to: decides which call a mark makes. */
  list: AdListRef;
  /** The list has arrived (an empty answer counts). */
  loaded: boolean;
  /** The list failed to load and nothing is on screen yet. */
  problem: boolean;
  /** Re-read the list after a mark. */
  reload: () => Promise<void>;
}>();
const emit = defineEmits<{ busy: [on: boolean] }>();

const api = useApi();
const canShare = canTouchShare();
// A mark is a write: with no reply it may still have landed, so never invite a blind retry.
const MARK_REQUEST: RequestOptions = {
  unknownMessage: 'No reply from the server in time — the mark may still have gone through. Check the list before pressing again.',
};
const clip = (s: string, n = 48): string => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

type MarkTarget = { key: string; again: { targetId: string } | null };
/** One thing that can be copied: the ad waiting, or the last posted one again (no mark). */
type Shown = { title: string; kind: PromoKind; imageUrl: string | null; text: string; mark: MarkTarget | null };
type Snap = { shown: Shown; how: 'copied' | 'shared'; copyOk: boolean };

const snap = ref<Snap | null>(null);
const busy = ref(false);
const justCopied = ref(false);
const message = ref<{ kind: 'err' | 'ok'; text: string } | null>(null);
const done = ref<{ title: string; target: MarkTarget } | null>(null); // marked Posted a moment ago: Undo is offered
const live = ref('');
let justTimer: ReturnType<typeof setTimeout> | null = null;
const copyBtn = ref<HTMLButtonElement | null>(null);
const box = ref<HTMLTextAreaElement | null>(null);
const textOpen = ref(false);

const liveShown = computed<Shown | null>(() => {
  const p = props.card.promo;
  if (!p || props.card.text === null) return null;
  return { title: p.title, kind: p.kind, imageUrl: p.imageUrl, text: props.card.text, mark: { key: p.key, again: p.again ? { targetId: p.again.targetId } : null } };
});
const lastShown = computed<Shown | null>(() => {
  const l = props.card.lastPosted;
  return l ? { title: l.title, kind: l.kind, imageUrl: l.imageUrl, text: l.text, mark: null } : null;
});
const shown = computed<Shown | null>(() => snap.value?.shown ?? liveShown.value);
/** The card on screen is the ad that was copied, not the one the list has moved on to. */
const heldBack = computed(() => !!snap.value?.shown.mark && snap.value.shown.mark.key !== liveShown.value?.mark?.key);

// A line about an earlier action ("Undone. …") is stale once the list moves on to another ad on its own (someone else marked it, a refresh).
watch(
  () => liveShown.value?.mark?.key ?? null,
  () => {
    message.value = null;
  },
);

const promo = computed(() => props.card.promo);
const statusLine = computed(() => (promo.value && !heldBack.value ? adStatusLine(props.card) : ''));
const headline = computed(() => (promo.value ? adHeadline(promo.value) : ''));
const copyLabel = computed(() => (snap.value?.how === 'copied' ? (justCopied.value ? 'Copied' : 'Copy again') : 'Copy ad'));
const hint = computed(() => {
  const s = snap.value;
  if (s) {
    if (s.how === 'copied' && !s.copyOk) return '';
    if (!s.shown.mark) return s.how === 'shared' ? 'Shared.' : 'Copied. It is already marked posted, so there is nothing to mark.';
    return s.how === 'shared' ? 'Shared. Once the ad is posted, mark it below.' : 'Copied. Paste it into the group, then mark the ad posted.';
  }
  if (!props.loaded) return props.problem ? 'The list has not loaded.' : 'Loading the list…';
  return '';
});

async function announce(msg: string): Promise<void> {
  live.value = '';
  await nextTick();
  live.value = msg;
}

// The picture, fetched when the card appears so Share can open the phone's sheet at the tap (Safari needs a fresh tap).
const pictureFile = ref<File | null>(null);
let pictureSeq = 0;
watch(
  () => [shown.value?.imageUrl ?? null, lastShown.value?.imageUrl ?? null] as const,
  async ([url, lastUrl]) => {
    const seq = ++pictureSeq;
    pictureFile.value = null;
    const want = url ?? lastUrl;
    if (!want || !canShare) return;
    const f = await loadPictureFile(want);
    if (seq === pictureSeq) pictureFile.value = f;
  },
  { immediate: true },
);
const thumb = computed(() => sameOriginPath(shown.value?.imageUrl ?? lastShown.value?.imageUrl));

function resetMessages(): void {
  message.value = null;
  done.value = null;
}
async function copyOf(base: Shown): Promise<void> {
  resetMessages();
  // Copy exactly what the server gave, as it stands: no refresh first (iOS drops the tap's permission across a wait).
  const ok = await writeClipboard(base.text);
  snap.value = { shown: base, how: 'copied', copyOk: ok };
  justCopied.value = ok;
  if (justTimer) clearTimeout(justTimer);
  if (ok) justTimer = setTimeout(() => (justCopied.value = false), 2000);
  if (ok) void announce(`Copied the ad: ${clip(base.title, 60)}.`);
  if (!ok) {
    textOpen.value = true;
    await nextTick();
    box.value?.focus();
    box.value?.select();
    requestAnimationFrame(() => {
      if (box.value) box.value.scrollTop = 0;
    });
  }
}
async function shareOf(base: Shown): Promise<void> {
  resetMessages();
  // The first await is the share itself: the picture was loaded ahead of time.
  const r = await shareText(base.text, base.imageUrl ? pictureFile.value : null);
  if (r === 'failed') {
    message.value = { kind: 'err', text: 'Sharing did not work — use Copy instead.' };
    return;
  }
  if (r === 'shared') snap.value = { shown: base, how: 'shared', copyOk: true };
}
const copyAd = (): Promise<void> => copyOf(snap.value?.shown ?? liveShown.value!);
const shareAd = (): Promise<void> => shareOf(snap.value?.shown ?? liveShown.value!);
const copyLast = (): Promise<void> => copyOf(lastShown.value!);
const shareLast = (): Promise<void> => shareOf(lastShown.value!);
function closeSnap(): void {
  snap.value = null;
  justCopied.value = false;
  textOpen.value = false;
  void nextTick(() => copyBtn.value?.focus());
}

async function write(target: MarkTarget, status: 'POSTED' | 'TODO'): Promise<string | null> {
  const req = adMarkRequest(props.list, target, status);
  busy.value = true;
  emit('busy', true);
  try {
    await api.post(req.path, req.body, MARK_REQUEST);
    await props.reload();
    return null;
  } catch (e) {
    await props.reload();
    return errorCode(e) === 'not_found'
      ? 'That ad has left the 48-hour list, so it cannot be marked. The list has been refreshed.'
      : deviceErrorMessage(e, 'The mark was not saved.');
  } finally {
    busy.value = false;
    emit('busy', false);
  }
}
async function markPosted(): Promise<void> {
  const s = shown.value;
  if (!s?.mark || busy.value) return;
  message.value = null;
  done.value = null;
  const err = await write(s.mark, 'POSTED');
  if (err) {
    message.value = { kind: 'err', text: err };
    return;
  }
  done.value = { title: s.title, target: s.mark };
  snap.value = null;
  justCopied.value = false;
  textOpen.value = false;
  void announce(`The ad “${clip(s.title, 60)}” is marked posted.`);
  await nextTick();
  copyBtn.value?.focus({ preventScroll: true });
}
async function undo(): Promise<void> {
  const d = done.value;
  if (!d || busy.value) return;
  message.value = null;
  const err = await write(d.target, 'TODO');
  if (err) {
    message.value = { kind: 'err', text: err };
    return;
  }
  done.value = null;
  message.value = { kind: 'ok', text: 'Undone. The ad is back on the To do list.' };
  void announce(message.value.text);
}

onBeforeUnmount(() => {
  if (justTimer) clearTimeout(justTimer);
});
</script>

<template>
  <div class="card wac" :class="{ 'wac-due': !!promo && card.due && !heldBack }" aria-label="Next ad">
    <div class="sr-only" role="status" aria-live="polite">{{ live }}</div>

    <template v-if="shown">
      <p v-if="statusLine" class="wac-state" :class="{ 'wac-state-due': card.due }">{{ statusLine }}</p>
      <div class="wac-head">
        <img v-if="thumb" class="wac-thumb" :src="thumb" alt="" />
        <div class="wac-title" :aria-label="promo ? headline : undefined">
          <p class="wac-kicker">{{ promo?.again && !heldBack ? 'Again' : 'Next ad' }}</p>
          <p class="wac-name">{{ shown.title }}</p>
          <p class="wac-meta">
            <span class="wac-kind">{{ promoKindLabel(shown.kind) }}</span>
            <template v-if="promo?.again && !heldBack">
              <span v-if="promo.again.askedBy" class="muted"> asked by {{ promo.again.askedBy }}</span>
            </template>
          </p>
          <p v-if="promo?.again?.note && !heldBack" class="wac-note">“{{ promo.again.note }}”</p>
        </div>
      </div>

      <div v-if="done" class="wac-done" role="status">
        <span>Ad marked posted: “{{ clip(done.title) }}”.</span>
        <button type="button" class="btn btn-mini" :disabled="busy" @click="undo">{{ busy ? 'Undoing…' : 'Undo' }}</button>
      </div>
      <div v-if="message" class="banner wac-msg" :class="message.kind" :role="message.kind === 'err' ? 'alert' : 'status'">{{ message.text }}</div>

      <div class="wac-acts">
        <button
          ref="copyBtn"
          type="button"
          class="btn wac-big"
          :class="{ 'btn-primary': snap?.how !== 'copied', 'wac-copied': justCopied }"
          aria-describedby="wac-hint"
          @click="copyAd"
        >
          {{ copyLabel }}
        </button>
        <button v-if="canShare" type="button" class="btn wac-big" @click="shareAd">Share ad</button>
        <button v-if="shown.mark" type="button" class="btn wac-big" :class="{ 'btn-primary': !!snap }" :disabled="busy" @click="markPosted">
          {{ busy ? 'Marking…' : 'Mark ad posted' }}
        </button>
      </div>
      <p id="wac-hint" class="muted wac-hint">{{ hint }}</p>

      <p v-if="snap && snap.how === 'copied' && !snap.copyOk" class="banner warn" role="alert" style="margin: 8px 0 0">
        Could not copy automatically. Select the text below and copy it, then paste it into the group.
      </p>
      <details class="wac-text" :open="textOpen" @toggle="textOpen = ($event.target as HTMLDetailsElement).open">
        <summary>Preview the text</summary>
        <textarea ref="box" readonly rows="6" :value="shown.text" aria-label="The text that Copy ad puts on the clipboard" @focus="($event.target as HTMLTextAreaElement).select()"></textarea>
      </details>
      <button v-if="snap" type="button" class="btn btn-mini wac-close" @click="closeSnap">Close</button>
    </template>

    <template v-else>
      <p class="wac-kicker">Next ad</p>
      <p class="wac-none">{{ card.message ?? 'No ad from Compose in the last 48 hours.' }}</p>
      <div v-if="done" class="wac-done" role="status">
        <span>Ad marked posted: “{{ clip(done.title) }}”.</span>
        <button type="button" class="btn btn-mini" :disabled="busy" @click="undo">{{ busy ? 'Undoing…' : 'Undo' }}</button>
      </div>
      <div v-if="message" class="banner wac-msg" :class="message.kind" :role="message.kind === 'err' ? 'alert' : 'status'">{{ message.text }}</div>
      <template v-if="lastShown">
        <p class="muted wac-last">The last ad was “{{ clip(lastShown.title, 60) }}” ({{ promoKindLabel(lastShown.kind) }}).</p>
        <div class="wac-acts">
          <button ref="copyBtn" type="button" class="btn wac-big" :class="{ 'wac-copied': justCopied }" @click="copyLast">
            {{ snap && justCopied ? 'Copied' : 'Copy the last ad again' }}
          </button>
          <button v-if="canShare" type="button" class="btn wac-big" @click="shareLast">Share the last ad</button>
        </div>
        <p id="wac-hint" class="muted wac-hint">{{ hint }}</p>
        <p v-if="snap && snap.how === 'copied' && !snap.copyOk" class="banner warn" role="alert" style="margin: 8px 0 0">
          Could not copy automatically. Select the text below and copy it.
        </p>
        <details v-if="snap" class="wac-text" :open="textOpen" @toggle="textOpen = ($event.target as HTMLDetailsElement).open">
          <summary>Preview the text</summary>
          <textarea ref="box" readonly rows="6" :value="snap.shown.text" aria-label="The text of the last ad" @focus="($event.target as HTMLTextAreaElement).select()"></textarea>
        </details>
      </template>
    </template>
  </div>
</template>

<style scoped>
/* The ad card carries the articles card's navy rule DASHED: "the same kind of thing, but not part of the pair". Due = amber, so it is seen from across the room. */
.wac {
  border-left: 3px dashed var(--primary);
  margin-bottom: 12px;
}
.wac.wac-due {
  background: #fffbeb;
  border-color: #fcd34d;
  border-left: 3px solid var(--warn);
}
.wac-state {
  display: inline-block;
  margin: 0 0 8px;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: #f1f5f9;
  color: #334155;
  font-size: 12px;
  font-weight: 600;
}
.wac-state-due {
  background: var(--warn);
  border-color: var(--warn);
  color: #fff;
  font-weight: 700;
}
.wac-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}
.wac-thumb {
  flex: none;
  width: 44px;
  height: 44px;
  object-fit: cover;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: #f1f5f9;
}
.wac-title {
  flex: 1;
  min-width: 0;
}
.wac-kicker {
  margin: 0;
  font-size: 11px;
  font-weight: 700;
  color: var(--muted);
  letter-spacing: 0.02em;
  text-transform: uppercase;
}
.wac-name {
  margin: 1px 0 0;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.3;
  overflow-wrap: anywhere;
}
.wac-meta {
  margin: 3px 0 0;
  font-size: 13px;
}
.wac-kind {
  display: inline-block;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: #f1f5f9;
  color: var(--primary);
  font-size: 11px;
  font-weight: 700;
  margin-right: 6px;
}
.wac-note {
  margin: 4px 0 0;
  font-size: 13px;
  color: #334155;
  overflow-wrap: anywhere;
}
.wac-none {
  margin: 2px 0 0;
  padding-left: 10px;
  border-left: 3px solid var(--warn);
  color: var(--warn);
  font-size: 14px;
  font-weight: 600;
}
.wac-last {
  margin: 10px 0 8px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.wac-done {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  background: #f0fdf4;
  border: 1px solid #bbf7d0;
  color: #166534;
  border-radius: 8px;
  padding: 8px 12px;
  margin: 12px 0 0;
  font-size: 13px;
}
.wac-msg {
  margin: 12px 0 0;
}
.wac-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
.wac-big {
  font-size: 15px;
  padding: 11px 20px;
  min-height: 44px;
}
.btn.wac-copied {
  border-color: #16a34a;
  color: #166534;
}
.btn-primary.wac-copied {
  background: #f0fdf4;
}
.wac-hint {
  margin: 8px 0 0;
  font-size: 13px;
}
.wac-text {
  margin-top: 6px;
}
.wac-text summary {
  display: flex;
  align-items: center;
  gap: 8px;
  list-style: none;
  cursor: pointer;
  font-size: 13px;
  color: var(--muted);
  padding: 6px 0;
}
/* display:flex drops the browser's own marker, so the open/close cue is drawn here: a chevron that turns when open. */
.wac-text summary::-webkit-details-marker {
  display: none;
}
.wac-text summary::before {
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
.wac-text[open] > summary::before {
  transform: rotate(45deg);
}
.wac-text summary:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
  border-radius: 4px;
}
.wac-text textarea {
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
}
.wac-close {
  margin-top: 6px;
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
  .wac-acts .btn {
    flex: 1 1 100%;
    min-height: 48px;
  }
  .wac-text summary {
    min-height: 44px;
  }
  .wac-close {
    min-height: 44px;
  }
  .wac-done {
    flex-direction: column;
    align-items: stretch;
  }
  .wac-done .btn {
    min-height: 44px;
  }
  /* The global 16px rule for fields is a type selector; this class would beat it. */
  .wac-text textarea {
    font-size: 16px;
  }
}
</style>
