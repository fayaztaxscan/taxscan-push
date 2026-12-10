<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { LIST_REQUEST, useApi } from '../composables/useApi';
import {
  deviceErrorMessage,
  errorCode,
  istLocalToIso,
  isoToIstLocal,
  longStamp,
  postFromBounds,
  validatePostFrom,
  type ArticleHit,
  type DeviceSummary,
  type PlanOverview,
  type QuickPicks,
  type RepostInput,
  type RepostRequestView,
} from '../composables/deviceView';

/**
 * "Ask to post again" (seniors): choose an article (search the headline, or paste its taxscan.in link), the devices, an optional note
 * and when it should appear at the top of those devices' lists. The server finds the article, checks the link and the time, and
 * answers with the request; this dialog only collects the choice.
 */
const emit = defineEmits<{ close: []; created: [req: RepostRequestView] }>();

const api = useApi();
const base = '/api/whatsapp-devices';
const NOTE_MAX = 140;
const MIN_QUERY = 3;
const DEBOUNCE_MS = 350;

// ---- What the form offers (devices, quick picks) ------------------------------------------------------------------------
const devices = ref<DeviceSummary[]>([]);
const picks = ref<QuickPicks | null>(null);
const prepError = ref<string | null>(null);
const prepared = ref(false);

onMounted(async () => {
  await Promise.all([
    api.get<PlanOverview>(`${base}/plan`, LIST_REQUEST).then(
      (p) => (devices.value = p.devices.map((d) => d.device)),
      (e) => (prepError.value = deviceErrorMessage(e, 'Could not load the devices.')),
    ),
    api.get<{ picks: QuickPicks }>(`${base}/reposts/quick-picks`).then(
      (r) => (picks.value = r.picks),
      (e) => (prepError.value = deviceErrorMessage(e, 'Could not load the quick times.')),
    ),
  ]);
  prepared.value = true;
  await nextTick();
  firstField.value?.focus();
});

// ---- The article --------------------------------------------------------------------------------------------------------
const mode = ref<'search' | 'link'>('search');
const q = ref('');
const hits = ref<ArticleHit[]>([]);
const searching = ref(false);
const searched = ref(false); // a search has finished for the text now in the box
const searchError = ref<string | null>(null);
const selected = ref<ArticleHit | null>(null);
const url = ref('');
const headline = ref('');
const headlineNeeded = ref(false);
const firstField = ref<HTMLInputElement | null>(null);

let timer: ReturnType<typeof setTimeout> | null = null;
let searchSeq = 0;
watch(q, (text) => {
  if (timer) clearTimeout(timer);
  const t = text.trim();
  searched.value = false;
  searchError.value = null;
  if (t.length < MIN_QUERY) {
    hits.value = [];
    searching.value = false;
    searchSeq++;
    return;
  }
  searching.value = true;
  timer = setTimeout(async () => {
    const seq = ++searchSeq;
    try {
      const res = await api.get<{ results: ArticleHit[] }>(`${base}/reposts/search?q=${encodeURIComponent(t)}`);
      if (seq !== searchSeq) return;
      hits.value = res.results;
      searched.value = true;
    } catch (e) {
      if (seq !== searchSeq) return;
      hits.value = [];
      searchError.value = deviceErrorMessage(e, 'The search did not work. Try again.');
    } finally {
      if (seq === searchSeq) searching.value = false;
    }
  }, DEBOUNCE_MS);
});
function choose(h: ArticleHit): void {
  selected.value = h;
}
function changeArticle(): void {
  selected.value = null;
  void nextTick(() => firstField.value?.focus());
}
function setMode(m: 'search' | 'link'): void {
  mode.value = m;
  error.value = null;
  void nextTick(() => firstField.value?.focus());
}

// ---- Devices and note -----------------------------------------------------------------------------------------------------
const allDevices = ref(false);
const pickedDevices = ref<string[]>([]);
const note = ref('');
function toggleDevice(id: string): void {
  pickedDevices.value = pickedDevices.value.includes(id) ? pickedDevices.value.filter((x) => x !== id) : [...pickedDevices.value, id];
}
const chosenNames = computed(() => (allDevices.value ? devices.value : devices.value.filter((d) => pickedDevices.value.includes(d.id))).map((d) => d.name));

// ---- When ---------------------------------------------------------------------------------------------------------------------
type PickKey = 'evening' | 'tomorrow' | 'monday' | 'custom';
const pick = ref<PickKey | null>(null);
const custom = ref('');
const bounds = postFromBounds(Date.now());
const quick = computed(() => [
  { key: 'evening' as const, name: 'This evening', at: picks.value?.evening?.at ?? null, why: 'It is already past 18:00 today.' },
  { key: 'tomorrow' as const, name: 'Tomorrow morning', at: picks.value?.tomorrowMorning.at ?? null, why: '' },
  { key: 'monday' as const, name: 'Monday morning', at: picks.value?.mondayMorning.at ?? null, why: '' },
]);
/** The chosen time as the ISO the server wants: `…+05:30` for a typed time, and the quick pick's own instant written in IST. */
const postFrom = computed<string | null>(() => {
  if (pick.value === 'custom') return istLocalToIso(custom.value);
  const at = quick.value.find((p) => p.key === pick.value)?.at;
  return at ? istLocalToIso(isoToIstLocal(at)) : null;
});
const customProblem = computed(() => (pick.value === 'custom' && custom.value ? validatePostFrom(custom.value, Date.now()) : null));

// ---- Sending ---------------------------------------------------------------------------------------------------------------------
const busy = ref(false);
const error = ref<string | null>(null);

const missing = computed<string | null>(() => {
  if (mode.value === 'search' ? !selected.value : !url.value.trim()) return mode.value === 'search' ? 'Choose the article.' : 'Paste the article’s link.';
  if (mode.value === 'link' && headlineNeeded.value && !headline.value.trim()) return 'Type the article’s headline.';
  if (!allDevices.value && pickedDevices.value.length === 0) return 'Choose at least one device.';
  if (!pick.value) return 'Choose when it should appear.';
  if (pick.value === 'custom') {
    const p = validatePostFrom(custom.value, Date.now());
    if (p) return p;
  }
  return null;
});
const summary = computed(() => {
  if (missing.value || !postFrom.value) return '';
  const names = chosenNames.value;
  const who = names.length > 2 ? `${names.length} devices` : names.join(' and ');
  return `${who} will see it at the top of the list from ${longStamp(postFrom.value)} IST, until they mark it.`;
});

async function submit(): Promise<void> {
  if (busy.value || missing.value || !postFrom.value) return;
  const input: RepostInput = { deviceIds: allDevices.value ? 'all' : pickedDevices.value, postFrom: postFrom.value };
  if (note.value.trim()) input.note = note.value.trim();
  if (mode.value === 'search' && selected.value) input.campaignId = selected.value.campaignId;
  else {
    input.url = url.value.trim();
    if (headlineNeeded.value && headline.value.trim()) input.headline = headline.value.trim();
  }
  busy.value = true;
  error.value = null;
  try {
    const res = await api.post<{ request: RepostRequestView }>(`${base}/reposts`, input);
    emit('created', res.request);
  } catch (e) {
    if (errorCode(e) === 'headline_required') {
      headlineNeeded.value = true;
      error.value = deviceErrorMessage(e);
      await nextTick();
      document.getElementById('rp-headline')?.focus();
    } else {
      error.value = deviceErrorMessage(e, 'The request was not sent.');
    }
  } finally {
    busy.value = false;
  }
}

onBeforeUnmount(() => {
  if (timer) clearTimeout(timer);
});
</script>

<template>
  <Teleport to="body">
    <div class="modal-overlay rp-overlay">
      <div class="modal-card rp-card" role="dialog" aria-modal="true" aria-labelledby="rp-title" @keydown.esc="emit('close')">
        <h2 id="rp-title">Ask to post again</h2>
        <p class="muted rp-lead">Pick an article, the devices and a time. From then it shows at the top of each device’s list until they mark it.</p>

        <div v-if="prepError" class="banner err" role="alert">{{ prepError }}</div>

        <!-- 1. The article -->
        <fieldset class="rp-fs">
          <legend>Article</legend>
          <div class="rp-seg" role="group" aria-label="How to find the article">
            <button type="button" :class="{ on: mode === 'search' }" :aria-pressed="mode === 'search'" @click="setMode('search')">Search headline</button>
            <button type="button" :class="{ on: mode === 'link' }" :aria-pressed="mode === 'link'" @click="setMode('link')">Paste link</button>
          </div>

          <template v-if="mode === 'search'">
            <div v-if="selected" class="rp-chosen">
              <p class="rp-chosen-head">{{ selected.headline }}</p>
              <p class="muted">Captured {{ longStamp(selected.capturedAt) }} IST</p>
              <button type="button" class="btn btn-mini" @click="changeArticle">Change article</button>
            </div>
            <template v-else>
              <label for="rp-q" class="sr-only">Headline</label>
              <input id="rp-q" ref="firstField" v-model="q" type="search" autocomplete="off" placeholder="Type part of the headline" />
              <p v-if="q.trim().length > 0 && q.trim().length < MIN_QUERY" class="muted">Type at least {{ MIN_QUERY }} characters.</p>
              <p v-if="searching" class="muted" role="status">Searching…</p>
              <p v-if="searchError" class="rp-err" role="alert">{{ searchError }}</p>
              <ul v-if="hits.length" class="rp-hits">
                <li v-for="h in hits" :key="h.campaignId">
                  <button type="button" class="rp-hit" @click="choose(h)">
                    <span class="rp-hit-head">{{ h.headline }}</span>
                    <span class="muted">{{ longStamp(h.capturedAt) }} IST</span>
                  </button>
                </li>
              </ul>
              <p v-else-if="searched && !searching" class="muted">No article matches. Try other words from the headline, or paste its link.</p>
            </template>
          </template>

          <template v-else>
            <label for="rp-url" class="sr-only">taxscan.in link</label>
            <input id="rp-url" ref="firstField" v-model="url" type="url" inputmode="url" autocapitalize="none" autocomplete="off" placeholder="https://www.taxscan.in/…" />
            <p class="muted">A taxscan.in article link. We find its headline; if we do not know the article yet, you will be asked to type it.</p>
            <template v-if="headlineNeeded">
              <label for="rp-headline">Headline</label>
              <input id="rp-headline" v-model="headline" maxlength="300" autocomplete="off" />
            </template>
          </template>
        </fieldset>

        <!-- 2. The devices -->
        <fieldset class="rp-fs">
          <legend>Devices</legend>
          <div class="checkbox-row">
            <label for="rp-all"><input id="rp-all" v-model="allDevices" type="checkbox" /> All active devices</label>
          </div>
          <div v-if="!allDevices" class="checkbox-row">
            <label v-for="d in devices" :key="d.id" :for="'rp-d-' + d.id">
              <input :id="'rp-d-' + d.id" type="checkbox" :checked="pickedDevices.includes(d.id)" @change="toggleDevice(d.id)" />
              {{ d.name }}
            </label>
            <p v-if="prepared && !devices.length" class="muted">There is no active device.</p>
          </div>
        </fieldset>

        <!-- 3. A note -->
        <div class="rp-field">
          <label for="rp-note">Note for the device managers (optional)</label>
          <textarea id="rp-note" v-model="note" rows="2" :maxlength="NOTE_MAX" placeholder="For example: evening readers missed this one."></textarea>
          <p class="muted rp-counter" :class="{ full: note.length >= NOTE_MAX }">{{ note.length }}/{{ NOTE_MAX }}</p>
        </div>

        <!-- 4. When -->
        <fieldset class="rp-fs">
          <legend>Post from (IST)</legend>
          <div class="rp-times" role="group" aria-label="Post from">
            <button
              v-for="p in quick"
              :key="p.key"
              type="button"
              class="rp-time"
              :class="{ on: pick === p.key }"
              :aria-pressed="pick === p.key"
              :disabled="!p.at"
              @click="pick = p.key"
            >
              <span class="rp-time-name">{{ p.name }}</span>
              <span class="rp-time-at">{{ p.at ? longStamp(p.at) : p.why }}</span>
            </button>
            <button type="button" class="rp-time" :class="{ on: pick === 'custom' }" :aria-pressed="pick === 'custom'" @click="pick = 'custom'">
              <span class="rp-time-name">Another time</span>
              <span class="rp-time-at">Choose a date and time</span>
            </button>
          </div>
          <div v-if="pick === 'custom'" class="rp-custom">
            <label for="rp-custom">Date and time (IST)</label>
            <input id="rp-custom" v-model="custom" type="datetime-local" :min="bounds.min" :max="bounds.max" :aria-invalid="!!customProblem" />
            <p v-if="customProblem" class="rp-err" role="alert">{{ customProblem }}</p>
            <p v-else class="muted">From now up to 14 days ahead.</p>
          </div>
        </fieldset>

        <p v-if="summary" class="rp-summary">{{ summary }}</p>
        <div v-if="error" class="banner err" role="alert" style="margin: 8px 0 0">{{ error }}</div>

        <div class="rp-foot">
          <p v-if="missing && !customProblem" class="muted rp-missing">{{ missing }}</p>
          <div class="rp-btns">
            <button type="button" class="btn" @click="emit('close')">Cancel</button>
            <button type="button" class="btn btn-primary" :disabled="busy || !!missing" @click="submit">{{ busy ? 'Sending…' : 'Send request' }}</button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* A long form: the card scrolls inside the overlay, and its buttons stay at the bottom of the screen. */
.rp-card {
  max-width: 560px;
  max-height: calc(100vh - 32px);
  max-height: calc(100dvh - 32px);
  overflow-y: auto;
  padding-bottom: 0;
}
.rp-lead {
  margin: -4px 0 12px;
  font-size: 13px;
}
.rp-fs {
  border: 0;
  padding: 0;
  margin: 0 0 14px;
  min-width: 0;
}
.rp-fs legend,
.rp-field label,
.rp-custom label {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  margin-bottom: 4px;
  padding: 0;
}
.rp-fs legend {
  margin-bottom: 6px;
}
.rp-fs .muted,
.rp-field .muted {
  margin: 4px 0 0;
}
.rp-field {
  margin: 0 0 14px;
}
.rp-counter {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.rp-counter.full {
  color: var(--warn);
  font-weight: 600;
}
.rp-seg {
  display: flex;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  margin-bottom: 8px;
}
.rp-seg button {
  flex: 1 1 0;
  border: 0;
  background: var(--surface);
  color: var(--text);
  padding: 8px 10px;
  font-size: 14px;
  cursor: pointer;
}
.rp-seg button + button {
  border-left: 1px solid var(--border);
}
.rp-seg button.on {
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}
.rp-hits {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  max-height: 260px;
  overflow-y: auto;
}
.rp-hits li + li {
  border-top: 1px solid var(--border);
}
.rp-hit {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  text-align: left;
  border: 0;
  background: var(--surface);
  color: var(--text);
  padding: 10px 12px;
  cursor: pointer;
  min-height: 44px;
}
.rp-hit:hover {
  background: #f1f5f9;
}
.rp-hit:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -2px;
}
.rp-hit-head {
  font-size: 14px;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.rp-chosen {
  border-left: 3px solid var(--primary);
  padding: 2px 0 2px 12px;
}
.rp-chosen p {
  margin: 0 0 4px;
}
.rp-chosen-head {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.rp-times {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.rp-time {
  display: flex;
  flex-direction: column;
  gap: 2px;
  align-items: flex-start;
  text-align: left;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  border-radius: 8px;
  padding: 9px 12px;
  min-height: 52px;
  cursor: pointer;
}
.rp-time.on {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}
.rp-time:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.rp-time:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}
.rp-time-name {
  font-size: 14px;
  font-weight: 600;
}
.rp-time-at {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}
.rp-custom {
  margin-top: 10px;
}
.rp-err {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--danger);
  font-weight: 600;
}
input[aria-invalid='true'] {
  border-color: var(--danger);
}
.rp-summary {
  margin: 0 0 6px;
  padding: 8px 12px;
  background: #eef2f7;
  border-left: 3px solid var(--primary);
  border-radius: 0 8px 8px 0;
  font-size: 13px;
}
.rp-foot {
  position: sticky;
  bottom: 0;
  background: var(--surface);
  padding: 10px 0 16px;
  margin-top: 8px;
  border-top: 1px solid var(--border);
}
.rp-missing {
  margin: 0 0 8px;
}
.rp-btns {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
.checkbox-row label {
  font-size: 14px;
  font-weight: 500;
  min-height: 44px;
}
@media (max-width: 720px) {
  .rp-card {
    padding: 16px 14px 0;
  }
  .rp-times {
    grid-template-columns: 1fr;
  }
  .rp-seg button,
  .rp-btns .btn,
  .rp-card .btn-mini {
    min-height: 44px;
  }
  .rp-btns .btn {
    flex: 1 1 0;
  }
}
</style>
