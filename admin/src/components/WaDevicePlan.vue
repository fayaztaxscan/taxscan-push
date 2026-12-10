<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { LIST_REQUEST, useApi } from '../composables/useApi';
import { useAuth } from '../composables/useAuth';
import ConfirmPush from './ConfirmPush.vue';
import {
  canCancelRequest,
  deviceErrorMessage,
  istDayOffset,
  longStamp,
  plural,
  promoKindLabel,
  targetWord,
  type PlanOverview,
  type RepostRequestView,
} from '../composables/deviceView';

/**
 * The Plan tab (seniors): one card per active device for today or tomorrow. Each says how many articles and ads the device has posted,
 * how many ads are waiting on it (course, product and page pushes scheduled in Compose), and carries the two things a senior steers with: the rhythm (an ad after every 1 to 4
 * articles) and the day's plan note, which the device manager reads at the top of their list. Below the cards: the repost requests
 * seniors have made (an older article, or a course / product / page from Campaigns → Schedule again), with who has posted each list
 * (a device, or the WhatsApp Premium Group) and a Cancel for the ones still open.
 */
const props = defineProps<{ reloadKey: number; isAdmin: boolean }>();
const emit = defineEmits<{ ask: [] }>();

const api = useApi();
const { user } = useAuth();
const base = '/api/whatsapp-devices';
const NOTE_MAX = 300;

const which = ref<'today' | 'tomorrow'>('today');
const dayKey = computed(() => istDayOffset(Date.now(), which.value === 'today' ? 0 : 1));
const plan = ref<PlanOverview | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);

// What is typed in each note box, and the "copy to all" tick. Reset from the server on every load.
const drafts = reactive<Record<string, { note: string; copyAll: boolean }>>({});
const savingId = ref<string | null>(null);
const cardNotice = reactive<Record<string, string>>({});
const cardError = reactive<Record<string, string>>({});
const rhythmBusy = ref<string | null>(null);

async function loadPlan(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const data = await api.get<PlanOverview>(`${base}/plan?day=${dayKey.value}`, LIST_REQUEST);
    plan.value = data;
    for (const d of data.devices) drafts[d.device.id] = { note: d.note ?? '', copyAll: false };
    for (const k of Object.keys(cardNotice)) delete cardNotice[k];
    for (const k of Object.keys(cardError)) delete cardError[k];
  } catch (e) {
    error.value = deviceErrorMessage(e, 'Could not load the plan.');
  } finally {
    loading.value = false;
  }
}
function setDay(w: 'today' | 'tomorrow'): void {
  if (which.value === w) return;
  which.value = w;
  void loadPlan();
}

/** "after every article" / "after every 3 articles": the one sentence for a device's rhythm (1 to 4). */
const rhythmWords = (n: number): string => (n === 1 ? 'after every article' : `after every ${n} articles`);
const dirty = (id: string, saved: string | null): boolean => (drafts[id]?.note ?? '') !== (saved ?? '');

async function saveNote(id: string): Promise<void> {
  const d = drafts[id];
  if (!d || savingId.value) return;
  savingId.value = id;
  delete cardNotice[id];
  delete cardError[id];
  try {
    await api.put(`${base}/${encodeURIComponent(id)}/plan`, { day: dayKey.value, note: d.note.trim(), copyToAll: d.copyAll });
    if (d.copyAll) {
      await loadPlan();
      notice.value = d.note.trim() ? 'The note is saved on every active device.' : 'The note is cleared on every active device.';
    } else {
      const row = plan.value?.devices.find((x) => x.device.id === id);
      if (row) row.note = d.note.trim() || null;
      d.note = d.note.trim();
      cardNotice[id] = d.note ? 'Saved.' : 'Cleared.';
    }
  } catch (e) {
    cardError[id] = deviceErrorMessage(e, 'The note was not saved.');
  } finally {
    savingId.value = null;
  }
}

async function setRhythm(id: string, n: 1 | 2 | 3 | 4): Promise<void> {
  const row = plan.value?.devices.find((x) => x.device.id === id);
  if (!row || row.device.articlesPerAd === n || rhythmBusy.value) return;
  rhythmBusy.value = id;
  delete cardError[id];
  try {
    await api.patch(`${base}/${encodeURIComponent(id)}`, { articlesPerAd: n });
    row.device.articlesPerAd = n;
    cardNotice[id] = `An ad now goes ${rhythmWords(n)}.`;
  } catch (e) {
    cardError[id] = deviceErrorMessage(e, 'The rhythm was not saved.');
  } finally {
    rhythmBusy.value = null;
  }
}

// ---- Repost requests --------------------------------------------------------------------------------------------------
const requests = ref<RepostRequestView[]>([]);
const reqLoaded = ref(false);
const reqError = ref<string | null>(null);
const cancelling = ref<RepostRequestView | null>(null);
const cancelBusy = ref(false);

async function loadRequests(): Promise<void> {
  reqError.value = null;
  try {
    requests.value = (await api.get<{ requests: RepostRequestView[] }>(`${base}/reposts`)).requests;
    reqLoaded.value = true;
  } catch (e) {
    reqError.value = deviceErrorMessage(e, 'Could not load the repost requests.');
  }
}
async function confirmCancel(): Promise<void> {
  const r = cancelling.value;
  if (!r || cancelBusy.value) return;
  cancelBusy.value = true;
  reqError.value = null;
  try {
    const res = await api.post<{ ok: boolean; removed: number }>(`${base}/reposts/${encodeURIComponent(r.id)}/cancel`, {});
    notice.value = `Cancelled. ${r.promo ? plural(res.removed, 'list', 'lists') : plural(res.removed, 'device', 'devices')} will no longer see it.`;
  } catch (e) {
    reqError.value = deviceErrorMessage(e, 'The request was not cancelled.');
  } finally {
    cancelBusy.value = false;
    cancelling.value = null;
    await loadRequests();
  }
}
const mayCancel = (r: RepostRequestView): boolean => canCancelRequest(r, user.value?.id, props.isAdmin);

function refreshAll(): void {
  notice.value = null;
  void loadPlan();
  void loadRequests();
}
watch(
  () => props.reloadKey,
  () => void loadRequests(),
);
onMounted(refreshAll);
</script>

<template>
  <section>
    <div class="toolbar">
      <div class="wad-seg" role="group" aria-label="Day">
        <button type="button" :class="{ on: which === 'today' }" :aria-pressed="which === 'today'" @click="setDay('today')">Today</button>
        <button type="button" :class="{ on: which === 'tomorrow' }" :aria-pressed="which === 'tomorrow'" @click="setDay('tomorrow')">Tomorrow</button>
      </div>
      <div class="toolbar-group">
        <button type="button" class="btn" @click="emit('ask')">Ask to post again</button>
        <button type="button" class="btn" :disabled="loading" @click="refreshAll">{{ loading ? 'Loading…' : 'Refresh' }}</button>
      </div>
    </div>
    <p class="muted wad-rule">
      The rhythm decides how many articles go out before each ad. The note is shown at the top of that device’s list for the day
      {{ which === 'today' ? '(today, IST)' : `(${dayKey}, IST)` }}.
    </p>

    <div v-if="error" class="banner err" role="alert">{{ error }}</div>
    <div v-if="notice" class="banner ok" role="status">{{ notice }}</div>
    <p v-if="!plan && !error" class="muted" style="font-size: 14px">Loading…</p>
    <div v-else-if="plan && plan.devices.length === 0" class="card">
      <p style="margin: 0; font-size: 15px">No device is active yet.{{ isAdmin ? ' Add one on the Devices tab.' : ' Ask an admin to add one.' }}</p>
    </div>

    <div v-if="plan" class="wad-cards">
      <article v-for="d in plan.devices" :key="d.device.id" class="card wad-dev">
        <header class="wad-dev-head">
          <h3>{{ d.device.name }}</h3>
          <span v-if="which === 'today'" class="wad-live" :class="{ none: d.adsWaiting === 0 }">{{ plural(d.adsWaiting, 'ad', 'ads') }} waiting</span>
        </header>

        <template v-if="which === 'today'">
          <p class="wad-counts">
            Posted today: <strong>{{ plural(d.today.articlesPosted, 'article', 'articles') }}</strong> · <strong>{{ plural(d.today.adsPosted, 'ad', 'ads') }}</strong>
          </p>
          <div v-if="d.redMark" class="banner err" role="status" style="margin: 0 0 8px">
            <p class="banner-lead">{{ d.redMark.message }}</p>
          </div>
          <div v-if="d.warning" class="banner warn" role="status" style="margin: 0 0 8px">{{ d.warning }}</div>
        </template>

        <div class="wad-rhythm" role="group" :aria-label="`Articles per ad for ${d.device.name}`">
          <span class="wad-lbl">Articles per ad</span>
          <div class="wad-seg">
            <button
              v-for="n in [1, 2, 3, 4] as const"
              :key="n"
              type="button"
              :class="{ on: d.device.articlesPerAd === n }"
              :aria-pressed="d.device.articlesPerAd === n"
              :disabled="rhythmBusy === d.device.id"
              @click="setRhythm(d.device.id, n)"
            >
              {{ n }}
            </button>
          </div>
          <span class="muted">An ad {{ rhythmWords(d.device.articlesPerAd) }}.</span>
        </div>

        <div v-if="drafts[d.device.id]" class="wad-note">
          <label :for="'wad-note-' + d.device.id">{{ which === 'today' ? 'Today’s plan' : 'Tomorrow’s plan' }} for {{ d.device.name }}</label>
          <textarea
            :id="'wad-note-' + d.device.id"
            v-model="drafts[d.device.id].note"
            rows="3"
            :maxlength="NOTE_MAX"
            placeholder="Tell this device what to do — for example, when its ads should go out."
          ></textarea>
          <div class="wad-note-foot">
            <span class="muted wad-counter" :class="{ full: drafts[d.device.id].note.length >= NOTE_MAX }">{{ drafts[d.device.id].note.length }}/{{ NOTE_MAX }}</span>
            <div class="checkbox-row">
              <label :for="'wad-all-' + d.device.id"><input :id="'wad-all-' + d.device.id" v-model="drafts[d.device.id].copyAll" type="checkbox" /> Copy this note to all devices</label>
            </div>
            <button
              type="button"
              class="btn btn-primary"
              :disabled="savingId === d.device.id || (!dirty(d.device.id, d.note) && !drafts[d.device.id].copyAll)"
              @click="saveNote(d.device.id)"
            >
              {{ savingId === d.device.id ? 'Saving…' : 'Save note' }}
            </button>
          </div>
        </div>
        <p v-if="cardNotice[d.device.id]" class="wad-ok" role="status">{{ cardNotice[d.device.id] }}</p>
        <p v-if="cardError[d.device.id]" class="wad-err" role="alert">{{ cardError[d.device.id] }}</p>
      </article>
    </div>

    <!-- Repost requests: who asked for what, and which device has done it. -->
    <div class="card wad-requests">
      <h3 class="wad-h3">Repost requests</h3>
      <div v-if="reqError" class="banner err" role="alert">{{ reqError }}</div>
      <p v-if="reqLoaded && requests.length === 0" class="muted" style="font-size: 14px">
        No requests yet. Press Ask to post again to ask a device to post an older article again, at a time you choose. A course, product or page can be repeated from Campaigns with Schedule again.
      </p>
      <ul v-if="requests.length" class="wad-req-list">
        <li v-for="r in requests" :key="r.id" class="wad-req" :class="{ 'wad-req-off': r.cancelled }">
          <p class="wad-req-head">
            {{ r.headline }}
            <span v-if="r.promo" class="wad-req-chip" title="A course, product or page push, repeated on the WhatsApp lists">Ad<template v-if="r.promo.kind"> · {{ promoKindLabel(r.promo.kind) }}</template></span>
          </p>
          <p class="muted">
            From {{ longStamp(r.postFrom) }} IST · asked by {{ r.requestedBy?.email ?? 'someone' }}<span v-if="r.note"> · “{{ r.note }}”</span>
          </p>
          <p v-if="r.cancelled" class="muted"><strong>Cancelled</strong></p>
          <ul v-else class="wad-targets">
            <li v-for="t in r.targets" :key="t.deviceId ?? 'premium'" :class="'t-' + t.status">
              <strong>{{ t.deviceName }}</strong> {{ targetWord(t.status) }}<span v-if="t.status !== 'TODO' && t.actedBy"> · {{ t.actedBy.email }}</span>
            </li>
          </ul>
          <button v-if="mayCancel(r)" type="button" class="btn btn-mini" @click="cancelling = r">Cancel request</button>
        </li>
      </ul>
    </div>

    <ConfirmPush
      v-if="cancelling"
      :title="cancelling.headline"
      heading="Cancel this request?"
      detail="Lists that have not posted it yet will stop seeing it. Anything already posted stays in the history."
      confirm-label="Cancel request"
      cancel-label="Keep it"
      busy-label="Cancelling…"
      :busy="cancelBusy"
      @cancel="cancelling = null"
      @confirm="confirmCancel"
    />
  </section>
</template>

<style scoped>
.wad-rule {
  margin: 0 0 12px;
  font-size: 13px;
}
.wad-h3 {
  margin: 0 0 10px;
  font-size: 15px;
}
.wad-seg {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}
.wad-seg button {
  border: 0;
  background: var(--surface);
  color: var(--text);
  padding: 7px 16px;
  font-size: 14px;
  cursor: pointer;
  min-width: 44px;
}
.wad-seg button + button {
  border-left: 1px solid var(--border);
}
.wad-seg button.on {
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}
.wad-seg button:disabled {
  cursor: wait;
}
.wad-seg button:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -3px;
}
.wad-seg button.on:focus-visible {
  outline-color: #fff;
}
.wad-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
  gap: 14px;
  align-items: start;
}
.wad-cards .card + .card {
  margin-top: 0;
}
.wad-dev-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 6px;
}
.wad-dev-head h3 {
  margin: 0;
  font-size: 18px;
}
.wad-live {
  font-size: 12px;
  font-weight: 600;
  color: var(--ok);
  background: #dcfce7;
  border-radius: 999px;
  padding: 2px 10px;
  font-variant-numeric: tabular-nums;
}
.wad-live.none {
  color: var(--warn);
  background: #fef3c7;
}
.wad-counts {
  margin: 0 0 8px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.wad-rhythm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin: 8px 0 12px;
}
.wad-lbl {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.wad-note label {
  text-transform: none;
  letter-spacing: 0;
  font-size: 13px;
}
.wad-note-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-top: 6px;
}
.wad-note-foot .checkbox-row {
  margin: 0;
  flex: 1 1 auto;
}
.wad-note-foot .checkbox-row label {
  min-height: 40px;
}
.wad-counter {
  font-variant-numeric: tabular-nums;
}
.wad-counter.full {
  color: var(--warn);
  font-weight: 600;
}
.wad-ok,
.wad-err {
  margin: 8px 0 0;
  font-size: 13px;
}
.wad-ok {
  color: var(--ok);
}
.wad-err {
  color: var(--danger);
  font-weight: 600;
}

.wad-requests {
  margin-top: 16px;
}
.wad-req-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 14px;
}
.wad-req {
  border-left: 3px solid var(--primary);
  padding: 2px 0 2px 12px;
}
.wad-req p {
  margin: 0 0 4px;
}
.wad-req-off {
  border-left-color: var(--border);
  opacity: 0.6;
}
.wad-req-head {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.wad-req-chip {
  display: inline-block;
  vertical-align: 1px;
  margin-left: 6px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
}
.wad-targets {
  list-style: none;
  margin: 4px 0 8px;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.wad-targets li {
  font-size: 12px;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 3px 10px;
  background: #f8fafc;
  overflow-wrap: anywhere;
}
.wad-targets li.t-POSTED {
  color: #166534;
  border-color: #bbf7d0;
  background: #f0fdf4;
}
.wad-targets li.t-SKIPPED {
  color: var(--warn);
}
@media (max-width: 720px) {
  .wad-seg button {
    min-height: 44px;
  }
  .wad-cards {
    grid-template-columns: 1fr;
  }
  .toolbar-group .btn,
  .wad-note-foot .btn,
  .wad-req .btn {
    min-height: 44px;
  }
  .wad-note-foot .btn {
    flex: 1 1 100%;
  }
}
</style>
