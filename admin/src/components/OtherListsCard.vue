<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { apiErrorMessage, useApi, type ApiError } from '../composables/useApi';
import { dateLabel } from '../composables/digestView';
import { CONSENT_LABEL, contactsLabel, foundListState, type AllowedList, type FoundList } from '../composables/listSendView';

/**
 * ADMIN only: which Mailercloud lists the digest may also be sent to. It shows nothing until the server answers, so with
 * the feature off (404) there is no card at all.
 */
const emit = defineEmits<{ changed: [] }>();
const api = useApi();

const lists = ref<AllowedList[] | null>(null);
const busy = ref<string | null>(null);
const error = ref<string | null>(null);

const query = ref('');
const found = ref<FoundList[] | null>(null);
const searching = ref(false);
const searchError = ref<string | null>(null);
/** The search result whose Add was pressed: it now asks for the tick. */
const adding = ref<string | null>(null);
const consent = ref(false);

const SHOWN = 20;
/** What the results on screen were searched for (the box may have been edited since). */
const searched = ref('');
const shown = computed(() => found.value?.slice(0, SHOWN) ?? []);

async function load() {
  try {
    lists.value = (await api.get<{ lists: AllowedList[] }>('/api/digest/allowed-lists')).lists;
  } catch (e) {
    if ((e as ApiError).status === 404) lists.value = null;
    else error.value = apiErrorMessage(e);
  }
}
onMounted(load);

async function search() {
  if (searching.value) return;
  searching.value = true;
  searchError.value = null;
  adding.value = null;
  try {
    const q = query.value.trim();
    const res = await api.get<{ lists: FoundList[] }>(`/api/digest/allowed-lists/search?q=${encodeURIComponent(q)}`, {
      timeoutMs: 30_000,
    });
    searched.value = q;
    found.value = res.lists;
  } catch (e) {
    found.value = null;
    searchError.value = apiErrorMessage(e);
  } finally {
    searching.value = false;
  }
}

function pick(l: FoundList) {
  adding.value = l.mcListId;
  consent.value = false;
  searchError.value = null;
}

async function add(l: FoundList) {
  if (busy.value || !consent.value) return;
  busy.value = `add:${l.mcListId}`;
  searchError.value = null;
  try {
    await api.post('/api/digest/allowed-lists', { mcListId: l.mcListId, consent: true }, {
      unknownMessage: 'No reply from the server — check the lists above before adding it again.',
    });
    l.added = true;
    l.active = true;
    adding.value = null;
    emit('changed');
  } catch (e) {
    searchError.value = apiErrorMessage(e);
  } finally {
    await load();
    busy.value = null;
  }
}

async function toggle(l: AllowedList) {
  if (busy.value) return;
  busy.value = l.id;
  error.value = null;
  try {
    await api.post(`/api/digest/allowed-lists/${l.id}/${l.active ? 'off' : 'on'}`, {});
    const hit = found.value?.find((f) => f.mcListId === l.mcListId);
    if (hit) hit.active = !l.active;
    emit('changed');
  } catch (e) {
    error.value = apiErrorMessage(e);
  } finally {
    await load();
    busy.value = null;
  }
}
</script>

<template>
  <section v-if="lists" class="card">
    <h2>Other lists</h2>
    <p class="muted intro">Mailercloud lists the Free digest may also be sent to. Only the lists here can be ticked on a send.</p>
    <p v-if="error" class="banner err" role="alert">{{ error }}</p>

    <p v-if="lists.length === 0" class="muted">No list yet. Search below to add one.</p>
    <table v-else class="stack">
      <thead>
        <tr>
          <th>List</th>
          <th>State</th>
          <th>Added</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="l in lists" :key="l.id">
          <td class="cell-lead">
            {{ l.name }}
            <div v-if="!l.active && l.offReason" class="muted off-why">Off: {{ l.offReason }}</div>
          </td>
          <td data-label="State">
            <span class="badge" :class="l.active ? 'SENT' : 'DRAFT'">{{ l.active ? 'On' : 'Off' }}</span>
          </td>
          <td class="cell-wide" data-label="Added">
            {{ dateLabel(l.addedAt.slice(0, 10)) }}<span v-if="l.addedBy" class="muted"> by {{ l.addedBy }}</span>
          </td>
          <td class="cell-actions cell-actions-end">
            <button type="button" class="btn btn-mini" :disabled="!!busy" @click="toggle(l)">
              {{ l.active ? 'Switch off' : 'Switch on' }}
            </button>
          </td>
        </tr>
      </tbody>
    </table>

    <form class="search" role="search" @submit.prevent="search">
      <label for="list-search">Add a list from Mailercloud</label>
      <p id="list-search-how" class="muted search-help">
        Mailercloud has more than 100 lists. Type part of the list's name and press Search. Capital letters don't matter. For example,
        <em>academy</em> finds every list with "academy" in its name. Leave the box empty to see the first 20 in A–Z order.
      </p>
      <p id="list-search-which" class="muted search-help">
        Choose only lists where people signed up with us or bought from us. The number beside each list is everyone on it, including
        people who can't be mailed.
      </p>
      <div class="search-row">
        <input
          id="list-search"
          v-model="query"
          type="search"
          autocomplete="off"
          placeholder="Part of the name, e.g. academy"
          aria-describedby="list-search-how list-search-which"
        />
        <button type="submit" class="btn" :disabled="searching">{{ searching ? 'Searching…' : 'Search' }}</button>
      </div>
    </form>
    <p v-if="searchError" class="banner err" role="alert">{{ searchError }}</p>

    <template v-if="found">
      <p v-if="found.length === 0" class="muted" role="status">
        <template v-if="searched">No Mailercloud list has "{{ searched }}" in its name. Try one word, or a shorter part of it.</template>
        <template v-else>Mailercloud has no lists.</template>
      </p>
      <ul v-else class="found">
        <li v-for="l in shown" :key="l.mcListId">
          <div class="found-row">
            <span class="found-name">{{ l.name }} <span class="muted found-size">{{ contactsLabel(l.contactCount) }}</span></span>
            <button
              v-if="foundListState(l).canAdd && adding !== l.mcListId"
              type="button"
              class="btn btn-mini"
              :disabled="!!busy"
              @click="pick(l)"
            >
              Add
            </button>
            <span v-else-if="foundListState(l).note" class="muted found-note">{{ foundListState(l).note }}</span>
          </div>
          <div v-if="adding === l.mcListId && foundListState(l).canAdd" class="consent">
            <label class="consent-tick">
              <input v-model="consent" type="checkbox" />
              <span>{{ CONSENT_LABEL }}</span>
            </label>
            <div class="consent-actions">
              <button type="button" class="btn btn-primary" :disabled="!consent || !!busy" @click="add(l)">
                {{ busy === `add:${l.mcListId}` ? 'Adding…' : 'Add list' }}
              </button>
              <button type="button" class="btn" :disabled="!!busy" @click="adding = null">Cancel</button>
            </div>
          </div>
        </li>
      </ul>
      <p v-if="found.length > SHOWN" class="muted">Showing {{ SHOWN }} of {{ found.length }}. Type more of the name to narrow it.</p>
    </template>
  </section>
</template>

<style scoped>
.intro {
  margin: 0 0 10px;
}
.off-why {
  font-size: 12px;
}
.search {
  margin-top: 16px;
  max-width: 560px;
  font-size: 13px;
}
.search-row {
  display: flex;
  gap: 8px;
}
.search-row input {
  flex: 1;
  min-width: 0;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  font: inherit;
}
.found {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  max-width: 560px;
  font-size: 13px;
}
.found li {
  border-bottom: 1px solid var(--border);
  padding: 6px 0;
}
.found-row {
  display: flex;
  /* A long setting name drops to its own line on a phone rather than breaking mid-word. */
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.search-help {
  margin: 0 0 8px;
  font-size: 13px;
  max-width: 70ch;
}
.found-name {
  min-width: 0;
  overflow-wrap: anywhere;
}
.found-size {
  margin-left: 6px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.found-note {
  margin-left: auto;
  font-size: 12px;
  text-align: right;
  overflow-wrap: anywhere;
}
.consent {
  margin: 6px 0 4px;
}
.consent-tick {
  /* A choice to read, not a field heading: undo the app's uppercase label. */
  margin: 0;
  color: var(--text);
  font-size: 13px;
  font-weight: 400;
  text-transform: none;
  letter-spacing: 0;
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 6px 0;
}
.consent-tick input {
  width: 18px;
  height: 18px;
  flex: 0 0 auto;
  margin: 0;
}
.consent-actions {
  display: flex;
  gap: 8px;
}
@media (max-width: 720px) {
  .search-row {
    flex-wrap: wrap; /* the box takes the whole line, so its example is not cut off */
  }
  .search-row input {
    flex: 1 1 100%;
    font-size: 16px; /* no iOS zoom */
    min-height: 44px;
  }
  .search-row .btn {
    flex: 1;
    min-height: 44px;
  }
  .consent-tick {
    font-size: 14px;
  }
  .consent-actions .btn {
    flex: 1;
  }
}
</style>
