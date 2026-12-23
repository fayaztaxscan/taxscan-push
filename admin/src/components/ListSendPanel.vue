<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref } from 'vue';
import ConfirmPush from './ConfirmPush.vue';
import ListSendResults from './ListSendResults.vue';
import { DISPATCH_TIMEOUT_MS, apiErrorMessage, useApi, type ApiError } from '../composables/useApi';
import { timeIst } from '../composables/digestView';
import {
  contactsLabel,
  pollDelayMs,
  selectionLabel,
  type ListCheck,
  type ListOption,
  type ListSendPanelData,
} from '../composables/listSendView';

/**
 * "Send to other lists" on a run: tick lists, Check (Mailercloud counts the real readers), then confirm. The parent keys
 * this by run, so another run starts clean. `changed` asks the parent to re-read the run.
 */
const props = defineProps<{ runId: string; panel: ListSendPanelData }>();
const emit = defineEmits<{ changed: [] }>();

const api = useApi();
const open = ref(false);
const options = ref<ListOption[] | null>(null);
const ticked = ref<string[]>([]);
const check = ref<ListCheck | null>(null);
const confirming = ref(false);
const busy = ref<'options' | 'check' | 'send' | null>(null);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const errorEl = ref<HTMLElement | null>(null);

const polling = computed(() => !!check.value && pollDelayMs(check.value.status) !== null);
/** A check that stopped without a count: back to the lists, with its reason. */
const stopped = computed(() => check.value?.status === 'refused' || check.value?.status === 'timed_out');

async function showError(message: string) {
  error.value = message;
  await nextTick();
  errorEl.value?.scrollIntoView({ block: 'nearest' });
  errorEl.value?.focus({ preventScroll: true });
}

async function openPicker() {
  if (busy.value) return;
  busy.value = 'options';
  error.value = null;
  notice.value = null;
  try {
    const res = await api.get<{ lists: ListOption[] }>(`/api/digest/list-sends/options?runId=${encodeURIComponent(props.runId)}`);
    options.value = res.lists;
    // A list already sent today cannot stay ticked.
    ticked.value = ticked.value.filter((id) => res.lists.some((l) => l.mcListId === id && !l.sentTodayAt));
    open.value = true;
  } catch (e) {
    void showError(apiErrorMessage(e));
  } finally {
    busy.value = null;
  }
}

/* The poll. `run` changes whenever it is stopped, so a late answer is ignored. */
let timer: ReturnType<typeof setTimeout> | null = null;
let run = 0;

function stopPolling() {
  run += 1;
  if (timer) clearTimeout(timer);
  timer = null;
}
onUnmounted(stopPolling);

function schedulePoll() {
  if (!check.value) return;
  const wait = pollDelayMs(check.value.status);
  if (wait === null) return;
  const mine = run;
  const id = check.value.checkId;
  timer = setTimeout(async () => {
    try {
      const res = await api.get<{ check: ListCheck }>(`/api/digest/list-sends/check/${encodeURIComponent(id)}`);
      if (mine !== run) return;
      check.value = res.check;
      error.value = null;
    } catch (e) {
      if (mine !== run) return;
      const status = (e as ApiError).status ?? 0;
      // The check is gone (expired, or the server restarted): stop. Anything else is asked again.
      if (status === 404 || status === 403 || status === 401) {
        check.value = null;
        void showError(apiErrorMessage(e));
        return;
      }
      error.value = `${apiErrorMessage(e)} Still trying.`;
    }
    schedulePoll();
  }, wait);
}

async function startCheck() {
  if (busy.value || ticked.value.length === 0) return;
  stopPolling();
  busy.value = 'check';
  error.value = null;
  notice.value = null;
  check.value = null;
  try {
    const res = await api.post<{ check: ListCheck }>(
      '/api/digest/list-sends/check',
      { runId: props.runId, listIds: ticked.value },
      { timeoutMs: 45_000, unknownMessage: 'The check did not get an answer. Nothing was sent. Press Check again.' },
    );
    check.value = res.check;
    schedulePoll();
  } catch (e) {
    void showError(apiErrorMessage(e));
  } finally {
    busy.value = null;
  }
}

/** Back to the lists (also how a wait is left; the server's check is picked up again by the same ticks). */
function changeLists() {
  stopPolling();
  check.value = null;
  error.value = null;
}

async function send() {
  if (busy.value || !check.value) return;
  busy.value = 'send';
  error.value = null;
  notice.value = null;
  let failed: string | null = null;
  try {
    const res = await api.post<{ message: string }>(
      '/api/digest/list-sends/confirm',
      { checkId: check.value.checkId, confirm: true },
      {
        timeoutMs: DISPATCH_TIMEOUT_MS,
        unknownMessage: 'No reply from the server in time — it may still be sending. Check the results here before pressing anything again.',
      },
    );
    notice.value = res.message;
    check.value = null;
    ticked.value = [];
    open.value = false;
  } catch (e) {
    const err = e as ApiError;
    failed = apiErrorMessage(e);
    const code = (err.body as { error?: string } | undefined)?.error;
    if (code === 'check_not_ready' && check.value) {
      // Mailercloud is counting again: wait for it as before.
      check.value = { ...check.value, status: 'counting', count: null, message: failed };
      schedulePoll();
      failed = null;
    } else {
      // Every other refusal needs a fresh look (and an unsure outcome must not leave a Send button behind).
      check.value = null;
      open.value = false;
    }
  } finally {
    busy.value = null;
    confirming.value = false;
    emit('changed');
  }
  if (failed) void showError(failed);
}
</script>

<template>
  <div class="list-sends">
    <h3>Other lists</h3>

    <p v-if="error" ref="errorEl" class="banner err" role="alert" tabindex="-1">{{ error }}</p>
    <p v-if="notice" class="banner ok" role="status">{{ notice }}</p>

    <template v-if="panel.button.show">
      <template v-if="!open">
        <button type="button" class="btn open-btn" :disabled="!panel.button.enabled || !!busy" @click="openPicker">
          {{ busy === 'options' ? 'Reading the lists…' : 'Send to other lists' }}
        </button>
        <p v-if="!panel.button.enabled && panel.button.reason" class="muted reason" data-test="list-send-reason">
          {{ panel.button.reason }}
        </p>
      </template>

      <div v-else class="step">
        <!-- Step 1: tick the lists. -->
        <template v-if="!check || stopped">
          <p v-if="check?.message" class="banner warn" role="alert">{{ check.message }}</p>
          <fieldset class="picker" :disabled="!!busy">
            <legend>Who gets today's Free digest</legend>
            <p v-if="!options || options.length === 0" class="muted">No list is switched on. An administrator adds them under “Other lists” below.</p>
            <label v-for="l in options" :key="l.mcListId" class="pick" :class="{ used: l.sentTodayAt }">
              <input v-model="ticked" type="checkbox" :value="l.mcListId" :disabled="!!l.sentTodayAt" />
              <span class="pick-name">{{ l.name }}</span>
              <span class="pick-size">{{ l.sentTodayAt ? `sent today at ${timeIst(l.sentTodayAt)}` : contactsLabel(l.contactCount) }}</span>
            </label>
          </fieldset>
          <p class="muted hint">
            Sizes are Mailercloud's and include people who are never mailed. Check gives the real number. {{ selectionLabel(ticked.length) }}.
          </p>
          <div class="step-actions">
            <button type="button" class="btn btn-primary" :disabled="!!busy || ticked.length === 0 || !panel.button.enabled" @click="startCheck">
              {{ busy === 'check' ? 'Checking…' : 'Check' }}
            </button>
            <button type="button" class="btn" :disabled="!!busy" @click="(open = false), changeLists()">Close</button>
          </div>
          <p v-if="!panel.button.enabled && panel.button.reason" class="muted reason">{{ panel.button.reason }}</p>
        </template>

        <!-- Waiting for Mailercloud. -->
        <div v-else-if="polling" class="counting" role="status">
          <span class="spinner" aria-hidden="true" />
          <div>
            <p class="counting-line">{{ check.message ?? 'Mailercloud is counting the readers.' }}</p>
            <p class="muted">{{ check.lists.map((l) => l.name).join(', ') }}. Nothing is sent yet.</p>
            <button type="button" class="btn btn-mini" @click="changeLists">Change lists</button>
          </div>
        </div>

        <!-- Step 2: the real number. -->
        <div v-else class="ready">
          <p class="ready-count" role="status"><strong>{{ check.count?.toLocaleString('en-IN') }}</strong> people</p>
          <p class="ready-lists">{{ check.lists.map((l) => l.name).join(', ') }}</p>
          <p class="muted">{{ check.note }}</p>
          <p v-if="check.warning" class="banner warn">{{ check.warning }}</p>
          <div class="step-actions">
            <button type="button" class="btn btn-primary" :disabled="!!busy" @click="confirming = true">Send…</button>
            <button type="button" class="btn" :disabled="!!busy" @click="changeLists">Change lists</button>
          </div>
        </div>
      </div>
    </template>

    <ListSendResults v-if="panel.sends.length" :sends="panel.sends" class="results" />

    <ConfirmPush
      v-if="confirming && check && check.question"
      :heading="check.question"
      :title="check.subject ?? ''"
      :detail="check.note ?? ''"
      :note="check.warning ?? ''"
      confirm-label="Send"
      :busy="busy === 'send'"
      @confirm="send"
      @cancel="confirming = false"
    />
  </div>
</template>

<style scoped>
.list-sends {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  font-size: 13px;
}
h3 {
  margin: 0 0 8px;
  font-size: 14px;
}
.reason,
.hint {
  margin: 6px 0;
}
.picker {
  margin: 0;
  padding: 0;
  border: 0;
  min-width: 0;
  max-width: 560px;
}
.picker legend {
  padding: 0;
  margin-bottom: 4px;
  font-weight: 600;
}
.pick {
  /* A choice to read, not a field heading: undo the app's uppercase label. */
  margin: 0;
  color: var(--text);
  font-size: 13px;
  font-weight: 400;
  text-transform: none;
  letter-spacing: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 40px;
  padding: 6px 2px;
  border-bottom: 1px solid var(--border);
  cursor: pointer;
}
.pick input {
  width: 18px;
  height: 18px;
  flex: 0 0 auto;
  margin: 0;
}
.pick.used {
  color: var(--muted);
  cursor: default;
}
.pick-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
}
.pick-size {
  flex: 0 0 auto;
  color: var(--muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.step-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.counting {
  display: flex;
  gap: 12px;
  align-items: flex-start;
}
.counting p {
  margin: 0 0 6px;
}
.counting-line {
  font-weight: 600;
}
.spinner {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  margin-top: 1px;
  border: 2px solid var(--border);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: spin 0.9s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .spinner {
    animation: none;
  }
}
/* The one figure that matters before a send: how many people will actually get it. */
.ready p {
  margin: 0 0 6px;
}
.ready-count {
  font-size: 16px;
}
.ready-count strong {
  font-size: 32px;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}
.ready-lists {
  font-weight: 600;
  overflow-wrap: anywhere;
}
.results {
  margin-top: 12px;
}
@media (max-width: 720px) {
  .open-btn {
    width: 100%;
    min-height: 44px;
  }
  .pick {
    min-height: 44px;
    font-size: 14px;
  }
  .step-actions .btn {
    flex: 1;
    min-height: 44px;
  }
}
</style>
