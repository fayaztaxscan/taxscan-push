<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';
import { canTouchShare, shareText, writeClipboard } from '../composables/waBrowser';

/**
 * "Copy next 2": the articles card of WhatsApp Premium Group, as one component for the screens that post two articles at a time (a
 * WhatsApp device's Post tab, and the WhatsApp Channel). Copy (or Share, on a phone) the next two, see exactly what was copied, paste it
 * into the group, then press "Mark both posted"; Undo takes the marks back.
 *
 * The text is the server's and goes out verbatim; this card never builds or edits a link. What a press marks is a SNAPSHOT of what was
 * copied: a refresh in between never changes which articles "Mark both posted" marks, and if someone else has marked one since, the card
 * says so plainly instead of posting it twice. The parent owns the calls (`markBoth`, `undoBoth`) and reloads its list; this card only
 * reads the list back through `statusOf`.
 */
export type PairItem = { id: string; time: string; headline: string; /** "Post again" on a repost a senior asked for. */ tag?: string };
export type PairRowState = { status: 'TODO' | 'POSTED' | 'SKIPPED'; by: string | null } | null; // null = no longer on the list
/** What a mark or an undo answers: nothing = it worked; `error` = a sentence for the person; `remaining` = the ids that were NOT done. */
export type PairOutcome = { error?: string; remaining?: string[] };

const props = defineProps<{
  items: PairItem[];
  /** The ready text of `items`, joined by one blank line (the server's). */
  text: string;
  loaded: boolean;
  /** The list failed to load and nothing is on screen yet. */
  problem: boolean;
  /** Said under the button while the next two are listed ("The first two still to do, in push order:"). */
  listHint: string;
  /** Said when there is nothing left ("Nothing left to post for this day."). */
  emptyHint: string;
  statusOf: (id: string) => PairRowState;
  markBoth: (ids: string[]) => Promise<PairOutcome>;
  undoBoth: (ids: string[]) => Promise<PairOutcome>;
}>();

const canShare = canTouchShare();
const clip = (s: string, n = 48): string => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
const quote = (heads: string[]): string => heads.map((h) => `“${clip(h)}”`).join(' and ');

type Snap = { ids: string[]; heads: string[]; text: string; how: 'copied' | 'shared'; copyOk: boolean };
const snap = ref<Snap | null>(null);
type Done = { ids: string[]; heads: string[] };
const done = ref<Done | null>(null); // marked Posted a moment ago: Undo is offered
const message = ref<{ kind: 'err' | 'ok'; text: string } | null>(null);
const busy = ref(false);
const justCopied = ref(false);
const live = ref('');
let justTimer: ReturnType<typeof setTimeout> | null = null;

const copyBtn = ref<HTMLButtonElement | null>(null);
const box = ref<HTMLTextAreaElement | null>(null);

const count = computed(() => snap.value?.ids.length ?? props.items.length);
const copyLabel = computed(() => {
  if (snap.value) return justCopied.value ? 'Copied' : 'Copy again';
  return props.items.length === 1 ? 'Copy next 1' : 'Copy next 2';
});
const markLabel = computed(() => (busy.value ? 'Marking…' : count.value > 1 ? 'Mark both posted' : 'Mark posted'));
const hint = computed(() => {
  const s = snap.value;
  if (s) {
    if (s.how === 'copied' && !s.copyOk) return '';
    const many = s.ids.length > 1;
    if (s.how === 'shared') return many ? 'Shared. Once they are posted, mark them below.' : 'Shared. Once it is posted, mark it below.';
    return many ? 'Copied. Paste them into the group, then mark them posted.' : 'Copied. Paste it into the group, then mark it posted.';
  }
  if (!props.loaded) return props.problem ? 'The list has not loaded.' : 'Loading the list…';
  if (props.items.length === 0) return props.emptyHint;
  return props.items.length === 1 ? 'Only one is left to do.' : props.listHint;
});

/** The copied items someone has since marked (or that left the list): said plainly, so nothing is posted twice. */
const changed = computed(() => {
  const s = snap.value;
  if (!s || busy.value) return [] as string[];
  const out: string[] = [];
  s.ids.forEach((id, i) => {
    const st = props.statusOf(id);
    if (!st) out.push(`“${clip(s.heads[i], 60)}” has left the list.`);
    else if (st.status !== 'TODO') out.push(`“${clip(s.heads[i], 60)}” is now marked ${st.status === 'POSTED' ? 'Posted' : 'Skipped'}${st.by ? ' by ' + st.by : ''}.`);
  });
  return out;
});

async function announce(msg: string): Promise<void> {
  live.value = '';
  await nextTick();
  live.value = msg;
}
function liveSnapshot(how: Snap['how'], copyOk: boolean): Snap | null {
  const base = snap.value;
  if (base) return { ...base, how, copyOk };
  if (!props.items.length) return null;
  return { ids: props.items.map((i) => i.id), heads: props.items.map((i) => i.headline), text: props.text, how, copyOk };
}
function resetMessages(): void {
  message.value = null;
  done.value = null;
}

async function copy(): Promise<void> {
  const base = snap.value ?? liveSnapshot('copied', true);
  if (!base) return;
  resetMessages();
  // Copy the text exactly as the server gave it, no refresh first (iOS drops the tap's permission across a wait).
  const ok = await writeClipboard(base.text);
  snap.value = { ...base, how: 'copied', copyOk: ok };
  justCopied.value = ok;
  if (justTimer) clearTimeout(justTimer);
  if (ok) justTimer = setTimeout(() => (justCopied.value = false), 2000);
  if (ok) void announce(base.ids.length > 1 ? 'Copied both posts. The text is shown below.' : 'Copied the post. The text is shown below.');
  await nextTick();
  if (box.value) {
    box.value.style.height = 'auto';
    box.value.style.height = box.value.scrollHeight + 2 + 'px';
  }
  if (!ok) {
    box.value?.focus();
    box.value?.select();
    // select() scrolls a long text to its end on the next frame: put it back at the first headline.
    requestAnimationFrame(() => {
      if (box.value) box.value.scrollTop = 0;
    });
  }
}
async function shareNext(): Promise<void> {
  const base = snap.value ?? liveSnapshot('shared', true);
  if (!base) return;
  resetMessages();
  const r = await shareText(base.text); // the first await is the share itself, so the phone's sheet opens at the tap
  if (r === 'failed') {
    message.value = { kind: 'err', text: 'Sharing did not work — use Copy instead.' };
    return;
  }
  if (r === 'shared') snap.value = { ...base, how: 'shared', copyOk: true };
}
function close(): void {
  snap.value = null;
  justCopied.value = false;
  void nextTick(() => copyBtn.value?.focus());
}

async function mark(): Promise<void> {
  const s = snap.value;
  if (!s || busy.value) return;
  busy.value = true;
  message.value = null;
  try {
    const out = await props.markBoth(s.ids);
    if (!out.error) {
      done.value = { ids: s.ids, heads: s.heads };
      snap.value = null;
      justCopied.value = false;
      void announce(s.ids.length > 1 ? 'Both articles are marked Posted.' : 'The article is marked Posted.');
      await nextTick();
      copyBtn.value?.focus({ preventScroll: true });
      return;
    }
    message.value = { kind: 'err', text: out.error };
    // Only the ones that did not go through stay in this card's "Mark" action.
    if (out.remaining) {
      const keep = out.remaining;
      const idx = s.ids.map((id, i) => (keep.includes(id) ? i : -1)).filter((i) => i >= 0);
      const finished = s.ids.filter((id) => !keep.includes(id));
      if (finished.length) done.value = { ids: finished, heads: s.heads.filter((_, i) => !idx.includes(i)) };
      snap.value = idx.length ? { ...s, ids: idx.map((i) => s.ids[i]), heads: idx.map((i) => s.heads[i]) } : null;
    }
  } finally {
    busy.value = false;
  }
}
async function undo(): Promise<void> {
  const d = done.value;
  if (!d || busy.value) return;
  busy.value = true;
  message.value = null;
  try {
    const out = await props.undoBoth(d.ids);
    if (out.error) {
      message.value = { kind: 'err', text: out.error };
      if (out.remaining) done.value = { ids: out.remaining, heads: d.heads.filter((_, i) => out.remaining?.includes(d.ids[i])) };
      return;
    }
    done.value = null;
    message.value = { kind: 'ok', text: d.ids.length > 1 ? 'Undone. Both articles are back on the To do list.' : 'Undone. The article is back on the To do list.' };
    void announce(message.value.text);
  } finally {
    busy.value = false;
  }
}

onBeforeUnmount(() => {
  if (justTimer) clearTimeout(justTimer);
});
</script>

<template>
  <div class="card wnc" aria-label="Copy the next articles">
    <div class="sr-only" role="status" aria-live="polite">{{ live }}</div>

    <div class="wnc-head">
      <div class="wnc-btns">
        <button
          ref="copyBtn"
          type="button"
          class="btn btn-primary wnc-btn"
          :class="{ 'wnc-copied': justCopied }"
          :disabled="!snap && items.length === 0"
          aria-describedby="wnc-hint"
          @click="copy"
        >
          {{ copyLabel }}
        </button>
        <button v-if="canShare && !snap && items.length" type="button" class="btn wnc-btn" @click="shareNext">Share</button>
      </div>
      <p id="wnc-hint" class="wnc-hint">{{ hint }}</p>
    </div>

    <div v-if="done" class="wnc-done" role="status">
      <span>Marked posted: {{ quote(done.heads) }}.</span>
      <button type="button" class="btn btn-mini" :disabled="busy" @click="undo">{{ busy ? 'Undoing…' : 'Undo' }}</button>
    </div>
    <div v-if="message" class="banner wnc-msg" :class="message.kind" :role="message.kind === 'err' ? 'alert' : 'status'">{{ message.text }}</div>

    <ul v-if="!snap && items.length" class="wnc-list">
      <li v-for="it in items" :key="it.id">
        <strong>{{ it.time }}</strong>
        <span>
          <span v-if="it.tag" class="wnc-tag">{{ it.tag }}</span>
          {{ it.headline }}
        </span>
      </li>
    </ul>

    <div v-if="snap" class="wnc-out">
      <!-- The next step sits ABOVE the text: on a phone the text is long and the button would be a scroll away when the person comes back from WhatsApp. -->
      <div class="wnc-actions">
        <button type="button" class="btn btn-primary" :disabled="busy" @click="mark">{{ markLabel }}</button>
        <button type="button" class="btn" :disabled="busy" @click="close">Close</button>
      </div>
      <div v-if="changed.length" class="banner warn" style="margin: 8px 0 0">
        <p v-for="m in changed" :key="m" class="banner-lead" style="font-weight: 400">{{ m }}</p>
      </div>
      <p v-if="!snap.copyOk && snap.how === 'copied'" class="banner warn" role="alert" style="margin: 8px 0 0">
        Could not copy automatically. Select the text below and copy it, then paste it into the group.
      </p>
      <textarea
        ref="box"
        class="wnc-box"
        readonly
        rows="8"
        :value="snap.text"
        aria-label="The text of the next articles"
        @focus="($event.target as HTMLTextAreaElement).select()"
      ></textarea>
    </div>
  </div>
</template>

<style scoped>
.wnc {
  margin-bottom: 12px;
}
.wnc-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
}
.wnc-btns {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.wnc-btn {
  font-size: 15px;
  padding: 11px 22px;
  min-height: 44px;
  min-width: 150px;
}
.wnc-hint {
  margin: 0;
  font-size: 13px;
  color: var(--muted);
}
.btn.wnc-copied {
  border-color: #16a34a;
  color: #166534;
}
.btn-primary.wnc-copied {
  background: #f0fdf4;
}
.wnc-done {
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
.wnc-msg {
  margin: 12px 0 0;
}
/* The two articles that go out together are bracketed by a rule on their left edge, the same navy as the primary button (Premium's pair). */
.wnc-list {
  list-style: none;
  margin: 12px 0 0;
  padding: 2px 0 2px 14px;
  border-left: 3px solid var(--primary);
  display: grid;
  gap: 8px;
}
.wnc-list li {
  display: grid;
  grid-template-columns: 3.4rem minmax(0, 1fr);
  gap: 8px;
  font-size: 14px;
  line-height: 1.4;
}
.wnc-list strong {
  font-variant-numeric: tabular-nums;
}
.wnc-list li > span {
  overflow-wrap: anywhere;
}
.wnc-tag {
  display: inline-block;
  margin-right: 6px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: #f1f5f9;
  color: var(--primary);
  font-size: 11px;
  font-weight: 700;
  vertical-align: 1px;
}
.wnc-out {
  margin-top: 12px;
  padding-left: 14px;
  border-left: 3px solid var(--primary);
}
.wnc-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.wnc-box {
  display: block;
  width: 100%;
  margin-top: 10px;
  min-height: 120px;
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
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
@media (max-width: 720px) {
  .wnc-head {
    flex-direction: column;
    align-items: stretch;
  }
  .wnc-btns .wnc-btn {
    flex: 1 1 auto;
    min-height: 48px;
  }
  .wnc-actions .btn {
    flex: 1 1 auto;
    min-height: 48px;
  }
  .wnc-done {
    flex-direction: column;
    align-items: stretch;
  }
  .wnc-done .btn {
    min-height: 44px;
  }
  /* The global 16px rule for fields is a type selector; this class would beat it. */
  .wnc-box {
    font-size: 16px;
    /* Two long tracked links make a tall box on a phone; it scrolls inside itself (the full text is on the clipboard). */
    max-height: 15rem;
  }
}
</style>
