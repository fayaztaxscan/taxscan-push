<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useApi, type RequestOptions } from '../composables/useApi';
import { deviceErrorMessage, istLocalToIso, longStamp, postFromBounds, type AgainOptions, type RepostRequestView } from '../composables/deviceView';
import {
  AGAIN_NOTE_MAX,
  NOT_PROMO_LINE,
  againDoneLine,
  againQuickPicks,
  againRequestBody,
  allListKeys,
  chosenLists,
  composeQuery,
  QUIET_HOURS_LINE,
  customTimeProblem,
  inQuietHours,
  listsChoice,
  listsProblem,
  toggleList,
  type AgainMode,
  type AgainPick,
} from '../composables/scheduleAgain';
import { writePref } from '../composables/waBrowser';

/**
 * "Schedule again" (Campaigns): repeat one push. Two ways, one time choice.
 *  - Everywhere: opens Compose pre-filled from this push, set to go out at the chosen time. Nothing is created until the sender presses
 *    Schedule there, so every Compose check (night rule, duplicate send, picture rules) still applies.
 *  - WhatsApp lists only (seniors; courses, products and pages): the chosen lists (every device and the Premium Group) show the same ad
 *    again from the chosen time, until they mark it. Nothing goes to subscribers.
 * The choice of lists is read from the server when the dialog opens (`GET …/promos/:id/again-options`); when that is refused (not a senior)
 * or the Devices screen is off, only "Everywhere" is offered. The pure logic is admin/src/composables/scheduleAgain.ts (unit-tested).
 */
const props = defineProps<{ campaign: { id: string; title: string } }>();
const emit = defineEmits<{ close: [] }>();

const api = useApi();
const router = useRouter();
const base = '/api/whatsapp-devices';

// A request that gets no reply may still have been made: say so, never invite a blind second press.
const WRITE_REQUEST: RequestOptions = {
  unknownMessage: 'No reply from the server in time — the request may still have been made. Check the repost requests on the Plan tab before sending it again.',
};

// ---- What the server offers ---------------------------------------------------------------------------------------------
const options = ref<AgainOptions | null>(null);
const optionsDone = ref(false); // the answer (or the refusal) has come
const optionsNote = ref<string | null>(null); // a failure that is neither 403 nor 404
const choice = computed(() => listsChoice(options.value));

const mode = ref<AgainMode>('everywhere');
const selected = ref<string[]>([]);
const note = ref('');

// ---- When ---------------------------------------------------------------------------------------------------------------
const nowAtOpen = Date.now();
const picks = ref<AgainPick[]>(againQuickPicks(nowAtOpen));
const pickKey = ref<AgainPick['key'] | 'custom' | null>(picks.value[0]?.key ?? null);
const custom = ref('');
const bounds = postFromBounds(nowAtOpen);
const customProblem = computed(() => (pickKey.value === 'custom' && custom.value ? customTimeProblem(custom.value, Date.now()) : null));
/** The chosen time as an ISO instant with the IST offset, or null while nothing valid is chosen. */
const at = computed<string | null>(() => {
  if (pickKey.value === 'custom') return custom.value && !customProblem.value ? istLocalToIso(custom.value) : null;
  return picks.value.find((p) => p.key === pickKey.value)?.at ?? null;
});

const firstRadio = ref<HTMLInputElement | null>(null);

/** The lists this person may repeat to; nothing for a plain publisher or while the Devices screen is off (they see "Everywhere" only). */
async function loadOptions(): Promise<void> {
  // Ask who this is first: a plain publisher gets "Everywhere" only and should not trigger a refused request (a red line in the console).
  let senior: boolean | null = null;
  try {
    senior = (await api.get<{ senior?: boolean }>(`${base}/me`)).senior === true;
  } catch (e) {
    if ((e as { status?: number })?.status === 404) return; // Devices off
  }
  if (senior === false) return;
  options.value = await api.get<AgainOptions>(`${base}/promos/${encodeURIComponent(props.campaign.id)}/again-options`);
  selected.value = allListKeys(options.value.lists);
}

onMounted(async () => {
  try {
    await loadOptions();
  } catch (e) {
    const status = (e as { status?: number })?.status;
    // 403 = not a senior; 404 = WhatsApp Devices is off: the person just sees "Everywhere". Anything else is worth a line.
    if (status !== 403 && status !== 404) optionsNote.value = 'The WhatsApp lists could not be checked right now, so only “Everywhere” is offered.';
  } finally {
    optionsDone.value = true;
  }
  await nextTick();
  firstRadio.value?.focus();
});

function setMode(m: AgainMode): void {
  if (m === 'lists' && choice.value !== 'available') return;
  mode.value = m;
  error.value = null;
}

// ---- Sending -------------------------------------------------------------------------------------------------------------
const busy = ref(false);
const error = ref<string | null>(null);
const done = ref<{ line: string } | null>(null);

const missing = computed<string | null>(() => {
  if (!at.value) return pickKey.value === 'custom' ? customProblem.value ?? 'Choose a date and time.' : 'Choose when.';
  if (mode.value === 'lists' && options.value) return listsProblem(options.value.lists, selected.value);
  return null;
});
const quiet = computed(() => mode.value === 'everywhere' && !!at.value && inQuietHours(at.value));
const tickedNames = computed(() => (options.value ? chosenLists(options.value.lists, selected.value).map((l) => l.name) : []));
const summary = computed(() => {
  if (missing.value || !at.value) return '';
  if (mode.value === 'everywhere') return `Compose opens with this push filled in, set for ${longStamp(at.value)} IST. Nothing is sent until you press Schedule there.`;
  return againDoneLine(tickedNames.value, at.value);
});
const submitLabel = computed(() => {
  if (busy.value) return 'Sending…';
  if (mode.value === 'everywhere') return 'Open in Compose';
  const n = tickedNames.value.length;
  return n === 1 ? 'Schedule on 1 list' : `Schedule on ${n} lists`;
});

async function submit(): Promise<void> {
  if (busy.value || missing.value || !at.value) return;
  error.value = null;
  if (mode.value === 'everywhere') {
    emit('close');
    await router.push({ path: '/compose', query: composeQuery(props.campaign.id, at.value) });
    return;
  }
  if (!options.value) return;
  busy.value = true;
  try {
    const body = againRequestBody(options.value.lists, selected.value, at.value, note.value);
    const res = await api.post<{ request: RepostRequestView }>(`${base}/promos/${encodeURIComponent(props.campaign.id)}/again`, body, WRITE_REQUEST);
    const names = res.request.targets.map((t) => t.deviceName);
    done.value = { line: againDoneLine(names.length ? names : tickedNames.value, at.value) };
  } catch (e) {
    // The server's own sentence for a refusal (a time that has passed, a list switched off): shown as it came.
    error.value = deviceErrorMessage(e, 'The request was not made.');
  } finally {
    busy.value = false;
  }
}

/** The Plan tab lists the repost requests: open it on that tab. */
async function seeRequests(): Promise<void> {
  writePref('tab', 'plan');
  emit('close');
  await router.push('/whatsapp-devices');
}
</script>

<template>
  <Teleport to="body">
    <div class="modal-overlay sa-overlay">
      <div class="modal-card sa-card" role="dialog" aria-modal="true" aria-labelledby="sa-title" @keydown.esc="emit('close')">
        <h2 id="sa-title">Schedule again</h2>
        <p class="sa-push">“{{ campaign.title }}”</p>

        <!-- Done: the request exists. -->
        <template v-if="done">
          <div class="banner ok" role="status">
            <p class="banner-lead">Scheduled on the WhatsApp lists.</p>
            <p class="banner-detail">{{ done.line }}</p>
          </div>
          <div class="sa-foot">
            <div class="sa-btns">
              <button type="button" class="btn" @click="emit('close')">Close</button>
              <button type="button" class="btn btn-primary" @click="seeRequests">See the repost requests</button>
            </div>
          </div>
        </template>

        <template v-else>
          <p v-if="!optionsDone" class="muted" role="status">Loading…</p>

          <!-- 1. Where -->
          <fieldset v-if="optionsDone" class="sa-fs">
            <legend>Where</legend>
            <div class="sa-choices" role="radiogroup" aria-label="Where">
              <label class="sa-choice" :class="{ on: mode === 'everywhere' }">
                <input ref="firstRadio" type="radio" name="sa-mode" :checked="mode === 'everywhere'" @change="setMode('everywhere')" />
                <span class="sa-choice-name">Everywhere</span>
                <span class="sa-choice-note">Opens Compose filled in: notification, social pages and WhatsApp lists, as you choose there.</span>
              </label>
              <label v-if="choice !== 'hidden'" class="sa-choice" :class="{ on: mode === 'lists', off: choice !== 'available' }">
                <input type="radio" name="sa-mode" :checked="mode === 'lists'" :disabled="choice !== 'available'" @change="setMode('lists')" />
                <span class="sa-choice-name">WhatsApp lists only</span>
                <span class="sa-choice-note">{{ choice === 'available' ? 'No notification: the chosen lists post it again, from the time you set.' : NOT_PROMO_LINE }}</span>
              </label>
            </div>
            <p v-if="optionsNote" class="muted sa-small">{{ optionsNote }}</p>
          </fieldset>

          <!-- 2. When -->
          <fieldset v-if="optionsDone" class="sa-fs">
            <legend>When (IST)</legend>
            <div class="sa-times" role="group" aria-label="When">
              <button
                v-for="p in picks"
                :key="p.key"
                type="button"
                class="sa-time"
                :class="{ on: pickKey === p.key }"
                :aria-pressed="pickKey === p.key"
                @click="pickKey = p.key"
              >
                <span class="sa-time-name">{{ p.name }}</span>
                <span class="sa-time-at">{{ p.when }}</span>
              </button>
              <button type="button" class="sa-time" :class="{ on: pickKey === 'custom' }" :aria-pressed="pickKey === 'custom'" @click="pickKey = 'custom'">
                <span class="sa-time-name">Another time</span>
                <span class="sa-time-at">Choose a date and time</span>
              </button>
            </div>
            <div v-if="pickKey === 'custom'" class="sa-custom">
              <label for="sa-custom">Date and time (IST)</label>
              <input id="sa-custom" v-model="custom" type="datetime-local" :min="bounds.min" :max="bounds.max" :aria-invalid="!!customProblem" />
              <p v-if="customProblem" class="sa-err" role="alert">{{ customProblem }}</p>
              <p v-else class="muted sa-small">From now up to 14 days ahead.</p>
            </div>
          </fieldset>

          <!-- 3. Which lists (lists only) -->
          <template v-if="optionsDone && mode === 'lists' && options">
            <fieldset class="sa-fs">
              <legend>Lists</legend>
              <div class="checkbox-row">
                <label v-for="l in options.lists" :key="l.listKey" :for="'sa-l-' + l.listKey">
                  <input :id="'sa-l-' + l.listKey" type="checkbox" :checked="selected.includes(l.listKey)" @change="selected = toggleList(selected, l.listKey, ($event.target as HTMLInputElement).checked)" />
                  {{ l.name }}
                </label>
              </div>
              <p v-if="listsProblem(options.lists, selected)" class="sa-err" role="alert">{{ listsProblem(options.lists, selected) }}</p>
            </fieldset>
            <div class="sa-field">
              <label for="sa-note">Note for the list managers (optional)</label>
              <textarea id="sa-note" v-model="note" rows="2" :maxlength="AGAIN_NOTE_MAX" placeholder="For example: the offer ends tonight."></textarea>
              <p class="muted sa-counter" :class="{ full: note.length >= AGAIN_NOTE_MAX }">{{ note.length }}/{{ AGAIN_NOTE_MAX }}</p>
            </div>
          </template>

          <p v-if="summary" class="sa-summary">{{ summary }}</p>
          <div v-if="quiet" class="banner warn" role="status" style="margin: 8px 0 0">{{ QUIET_HOURS_LINE }}</div>
          <div v-if="error" class="banner err" role="alert" style="margin: 8px 0 0">{{ error }}</div>

          <div class="sa-foot">
            <p v-if="optionsDone && missing && !customProblem" class="muted sa-missing">{{ missing }}</p>
            <div class="sa-btns">
              <button type="button" class="btn" @click="emit('close')">Cancel</button>
              <button type="button" class="btn btn-primary" :disabled="!optionsDone || busy || !!missing" @click="submit">{{ submitLabel }}</button>
            </div>
          </div>
        </template>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.sa-card {
  max-width: 560px;
  max-height: calc(100vh - 32px);
  max-height: calc(100dvh - 32px);
  overflow-y: auto;
  padding-bottom: 0;
}
.sa-push {
  margin: -4px 0 14px;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.sa-fs {
  border: 0;
  padding: 0;
  margin: 0 0 14px;
  min-width: 0;
}
.sa-fs legend,
.sa-field label,
.sa-custom label {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  margin-bottom: 4px;
  padding: 0;
}
.sa-fs legend {
  margin-bottom: 6px;
}
.sa-small {
  margin: 6px 0 0;
  font-size: 12px;
}
.sa-choices {
  display: grid;
  gap: 8px;
}
.sa-choice {
  display: grid;
  grid-template-columns: auto 1fr;
  column-gap: 10px;
  row-gap: 2px;
  align-items: start;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  padding: 10px 12px;
  min-height: 52px;
  cursor: pointer;
  text-transform: none;
  letter-spacing: 0;
  color: var(--text);
  font-size: 14px;
  font-weight: 400;
  margin: 0;
}
.sa-choice input {
  grid-row: 1 / span 2;
  width: 20px;
  height: 20px;
  margin: 2px 0 0;
}
.sa-choice.on {
  border-color: var(--primary);
  box-shadow: inset 3px 0 0 var(--primary);
}
.sa-choice.off {
  opacity: 0.6;
  cursor: not-allowed;
}
.sa-choice-name {
  font-weight: 600;
}
.sa-choice-note {
  grid-column: 2;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.4;
}
.sa-times {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.sa-time {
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
.sa-time.on {
  background: var(--primary);
  border-color: var(--primary);
  color: #fff;
}
.sa-time:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}
.sa-time-name {
  font-size: 14px;
  font-weight: 600;
}
.sa-time-at {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}
.sa-custom {
  margin-top: 10px;
}
.sa-err {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--danger);
  font-weight: 600;
}
input[aria-invalid='true'] {
  border-color: var(--danger);
}
.sa-field {
  margin: 0 0 14px;
}
.sa-counter {
  margin: 4px 0 0;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.sa-counter.full {
  color: var(--warn);
  font-weight: 600;
}
.sa-summary {
  margin: 0 0 6px;
  padding: 8px 12px;
  background: #eef2f7;
  border-left: 3px solid var(--primary);
  border-radius: 0 8px 8px 0;
  font-size: 13px;
}
.sa-foot {
  position: sticky;
  bottom: 0;
  background: var(--surface);
  padding: 10px 0 16px;
  margin-top: 8px;
  border-top: 1px solid var(--border);
}
.sa-missing {
  margin: 0 0 8px;
}
.sa-btns {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.checkbox-row label {
  font-size: 14px;
  font-weight: 500;
  min-height: 44px;
}
@media (max-width: 720px) {
  .sa-card {
    padding: 16px 14px 0;
  }
  .sa-times {
    grid-template-columns: 1fr;
  }
  .sa-btns .btn {
    flex: 1 1 0;
    min-height: 44px;
  }
}
</style>
