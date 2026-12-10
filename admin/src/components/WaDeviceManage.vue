<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useApi } from '../composables/useApi';
import ConfirmPush from './ConfirmPush.vue';
import { SLUG_MAX, deviceErrorMessage, slugFromName, slugProblem, type DeviceSummary, type ManageResult } from '../composables/deviceView';

/**
 * The Devices tab (ADMIN): add, rename, switch off and assign the WhatsApp phones, and tick who is a Senior. A device's code is fixed
 * when it is created: every link its posts carry is tagged `whatsapp-<code>`, and changing it would split that device's reads history.
 */
const emit = defineEmits<{ changed: [] }>();

const api = useApi();
const base = '/api/whatsapp-devices';

type Device = ManageResult['devices'][number];
const data = ref<ManageResult | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);

const devices = computed(() => data.value?.devices ?? []);
const users = computed(() => data.value?.users ?? []);

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    data.value = await api.get<ManageResult>(`${base}/manage`);
  } catch (e) {
    error.value = deviceErrorMessage(e, 'Could not load the devices.');
  } finally {
    loading.value = false;
  }
}
/** After any change: re-read this tab, and tell the shell so the device buttons on the Post tab follow. */
async function reload(): Promise<void> {
  await load();
  emit('changed');
}

// ---- Add -----------------------------------------------------------------------------------------------------------------
const newName = ref('');
const newSlug = ref('');
const slugTouched = ref(false);
const adding = ref(false);
const addError = ref<string | null>(null);
// The code follows the name until the person types in the code field themselves.
watch(newName, (n) => {
  if (!slugTouched.value) newSlug.value = slugFromName(n);
});
const slugHint = computed(() => (newSlug.value && slugProblem(newSlug.value) ? slugProblem(newSlug.value) : null));

async function addDevice(): Promise<void> {
  if (adding.value) return;
  addError.value = null;
  const name = newName.value.trim();
  if (!name) {
    addError.value = 'Enter the device’s name.';
    return;
  }
  const problem = slugProblem(newSlug.value);
  if (problem) {
    addError.value = problem;
    return;
  }
  adding.value = true;
  try {
    await api.post<{ device: DeviceSummary }>(base, { name, slug: newSlug.value });
    notice.value = `Added ${name}. Now choose who posts on it.`;
    newName.value = '';
    newSlug.value = '';
    slugTouched.value = false;
    await reload();
  } catch (e) {
    addError.value = deviceErrorMessage(e, 'The device was not added.');
  } finally {
    adding.value = false;
  }
}

// ---- Rename / switch on or off ----------------------------------------------------------------------------------------
const renameId = ref<string | null>(null);
const renameValue = ref('');
const rowBusy = ref<string | null>(null);
const rowError = ref<Record<string, string>>({});

function startRename(d: Device): void {
  renameId.value = d.id;
  renameValue.value = d.name;
  void nextTick(() => document.getElementById('wad-rename-' + d.id)?.focus());
}
async function saveRename(d: Device): Promise<void> {
  const name = renameValue.value.trim();
  if (!name || rowBusy.value) return;
  if (name === d.name) {
    renameId.value = null;
    return;
  }
  rowBusy.value = d.id;
  delete rowError.value[d.id];
  try {
    await api.patch(`${base}/${encodeURIComponent(d.id)}`, { name });
    notice.value = `Renamed to ${name}. Its code, ${d.slug}, stays the same.`;
    renameId.value = null;
    await reload();
  } catch (e) {
    rowError.value[d.id] = deviceErrorMessage(e, 'The name was not saved.');
  } finally {
    rowBusy.value = null;
  }
}

const toggling = ref<Device | null>(null);
const toggleBusy = ref(false);
async function confirmToggle(): Promise<void> {
  const d = toggling.value;
  if (!d || toggleBusy.value) return;
  toggleBusy.value = true;
  try {
    await api.patch(`${base}/${encodeURIComponent(d.id)}`, { active: !d.active });
    notice.value = d.active ? `${d.name} is switched off. Its history is kept.` : `${d.name} is switched on again.`;
    await reload();
  } catch (e) {
    rowError.value[d.id] = deviceErrorMessage(e, 'The change was not saved.');
  } finally {
    toggleBusy.value = false;
    toggling.value = null;
  }
}

// ---- Who posts on a device ----------------------------------------------------------------------------------------------
const membersId = ref<string | null>(null);
const picked = ref<string[]>([]);
function startMembers(d: Device): void {
  membersId.value = d.id;
  picked.value = d.members.map((m) => m.id);
}
function togglePick(id: string): void {
  picked.value = picked.value.includes(id) ? picked.value.filter((x) => x !== id) : [...picked.value, id];
}
async function saveMembers(d: Device): Promise<void> {
  if (rowBusy.value) return;
  rowBusy.value = d.id;
  delete rowError.value[d.id];
  try {
    await api.put(`${base}/${encodeURIComponent(d.id)}/members`, { userIds: picked.value });
    notice.value = `Saved who posts on ${d.name}.`;
    membersId.value = null;
    await reload();
  } catch (e) {
    rowError.value[d.id] = deviceErrorMessage(e, 'The people were not saved.');
  } finally {
    rowBusy.value = null;
  }
}

// ---- Senior ticks (saved the moment they are ticked) ------------------------------------------------------------------------
const seniorBusy = ref<string | null>(null);
const seniorError = ref<string | null>(null);
async function setSenior(u: ManageResult['users'][number], on: boolean): Promise<void> {
  if (seniorBusy.value) return;
  seniorBusy.value = u.id;
  seniorError.value = null;
  try {
    await api.put(`${base}/seniors/${encodeURIComponent(u.id)}`, { senior: on });
    u.senior = on;
    emit('changed');
  } catch (e) {
    seniorError.value = deviceErrorMessage(e, 'The tick was not saved.');
    await load(); // put the box back to what the server holds
  } finally {
    seniorBusy.value = null;
  }
}

onMounted(load);
</script>

<template>
  <section>
    <div class="toolbar">
      <h2 class="wad-h2">Devices</h2>
      <button type="button" class="btn" :disabled="loading" @click="load">{{ loading ? 'Loading…' : 'Refresh' }}</button>
    </div>
    <div v-if="error" class="banner err" role="alert">{{ error }}</div>
    <div v-if="notice" class="banner ok" role="status">{{ notice }}</div>

    <div class="card">
      <ul v-if="devices.length" class="wad-devs">
        <li v-for="d in devices" :key="d.id" class="wad-dev" :class="{ off: !d.active }">
          <div class="wad-dev-top">
            <template v-if="renameId === d.id">
              <form class="wad-rename" @submit.prevent="saveRename(d)">
                <label :for="'wad-rename-' + d.id" class="sr-only">New name for {{ d.name }}</label>
                <input :id="'wad-rename-' + d.id" v-model="renameValue" maxlength="40" autocomplete="off" @keydown.esc="renameId = null" />
                <button type="submit" class="btn btn-primary" :disabled="rowBusy === d.id || !renameValue.trim()">Save name</button>
                <button type="button" class="btn" @click="renameId = null">Cancel</button>
              </form>
            </template>
            <template v-else>
              <h3>{{ d.name }}</h3>
              <span class="status-pill" :class="d.active ? 'active' : 'inactive'">{{ d.active ? 'Active' : 'Switched off' }}</span>
            </template>
          </div>
          <p class="muted wad-code">Code <code>{{ d.slug }}</code> · links are tagged <code>whatsapp-{{ d.slug }}</code> · fixed</p>
          <p class="wad-people">
            <span class="muted">Posts on it:</span>
            {{ d.members.length ? d.members.map((m) => m.email).join(', ') : 'nobody yet' }}
          </p>

          <div v-if="membersId === d.id" class="wad-pick">
            <p class="muted">Tick everyone who posts on {{ d.name }}. They see only the devices they are ticked on.</p>
            <div class="checkbox-row">
              <label v-for="u in users" :key="u.id" :for="`wad-m-${d.id}-${u.id}`">
                <input :id="`wad-m-${d.id}-${u.id}`" type="checkbox" :checked="picked.includes(u.id)" @change="togglePick(u.id)" />
                {{ u.email }}
              </label>
            </div>
            <div class="wad-row-acts">
              <button type="button" class="btn btn-primary" :disabled="rowBusy === d.id" @click="saveMembers(d)">{{ rowBusy === d.id ? 'Saving…' : 'Save people' }}</button>
              <button type="button" class="btn" @click="membersId = null">Cancel</button>
            </div>
          </div>

          <div v-if="renameId !== d.id && membersId !== d.id" class="wad-row-acts">
            <button type="button" class="btn" @click="startRename(d)">Rename</button>
            <button type="button" class="btn" @click="startMembers(d)">Choose people</button>
            <button type="button" class="btn" :class="{ 'btn-danger': d.active }" @click="toggling = d">{{ d.active ? 'Switch off' : 'Switch on' }}</button>
          </div>
          <p v-if="rowError[d.id]" class="wad-err" role="alert">{{ rowError[d.id] }}</p>
        </li>
      </ul>
      <p v-else-if="data" class="muted" style="font-size: 14px">No device yet. Add the first one below.</p>
      <p v-else-if="!error" class="muted" style="font-size: 14px">Loading…</p>
    </div>

    <div class="card">
      <h3 class="wad-h3">Add a device</h3>
      <form class="wad-add" @submit.prevent="addDevice">
        <div class="f">
          <label for="wad-new-name">Name</label>
          <input id="wad-new-name" v-model="newName" maxlength="40" autocomplete="off" placeholder="ABD" />
        </div>
        <div class="f">
          <label for="wad-new-slug">Code</label>
          <input
            id="wad-new-slug"
            v-model="newSlug"
            :maxlength="SLUG_MAX"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            placeholder="abd"
            :aria-invalid="!!slugHint"
            @input="slugTouched = true"
          />
          <p v-if="slugHint" class="wad-err">{{ slugHint }}</p>
          <p v-else class="muted">
            The code is used in the links (<code>whatsapp-{{ newSlug || 'code' }}</code>) and can’t be changed later. Lowercase letters, digits and “-”, up to 30.
          </p>
        </div>
        <div v-if="addError" class="banner err wad-add-err" role="alert">{{ addError }}</div>
        <div class="wad-add-btn">
          <button type="submit" class="btn btn-primary" :disabled="adding">{{ adding ? 'Adding…' : 'Add device' }}</button>
        </div>
      </form>
    </div>

    <div class="card">
      <h3 class="wad-h3">Seniors</h3>
      <p class="muted wad-rule">
        A Senior can schedule ads, write each day’s plan and ask devices to post an article again. Device managers only copy, share and mark. Administrators are always seniors.
      </p>
      <div v-if="seniorError" class="banner err" role="alert">{{ seniorError }}</div>
      <table class="stack">
        <thead>
          <tr>
            <th>Person</th>
            <th>Role</th>
            <th>Senior</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="u in users" :key="u.id">
            <td class="cell-lead">{{ u.email }}</td>
            <td data-label="Role">{{ u.role === 'ADMIN' ? 'Admin' : 'Publisher' }}</td>
            <td data-label="Senior">
              <span v-if="u.role === 'ADMIN'" class="muted">Always</span>
              <label v-else class="wad-tick" :for="'wad-sr-' + u.id">
                <input :id="'wad-sr-' + u.id" type="checkbox" :checked="u.senior" :disabled="seniorBusy === u.id" @change="setSenior(u, ($event.target as HTMLInputElement).checked)" />
                {{ u.senior ? 'Senior' : 'Not senior' }}
              </label>
            </td>
          </tr>
          <tr v-if="data && users.length === 0">
            <td colspan="3" class="muted" style="text-align: center; padding: 20px">No active staff.</td>
          </tr>
        </tbody>
      </table>
    </div>

    <ConfirmPush
      v-if="toggling"
      :heading="toggling.active ? `Switch off ${toggling.name}?` : `Switch on ${toggling.name}?`"
      :detail="
        toggling.active
          ? 'It disappears from the lists, the ad targets and the repost requests. Its history is kept, and you can switch it on again.'
          : 'It comes back on the lists, as an ad target and as a choice for repost requests.'
      "
      :confirm-label="toggling.active ? 'Switch off' : 'Switch on'"
      busy-label="Saving…"
      :busy="toggleBusy"
      @cancel="toggling = null"
      @confirm="confirmToggle"
    />
  </section>
</template>

<style scoped>
.wad-h2 {
  margin: 0;
  font-size: 16px;
}
.wad-h3 {
  margin: 0 0 10px;
  font-size: 15px;
}
.wad-rule {
  margin: 0 0 10px;
  font-size: 13px;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
.wad-devs {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 18px;
}
.wad-dev {
  border-left: 3px solid var(--primary);
  padding: 2px 0 2px 12px;
}
.wad-dev.off {
  border-left-color: var(--border);
}
.wad-dev.off h3 {
  color: var(--muted);
}
.wad-dev-top {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.wad-dev-top h3 {
  margin: 0;
  font-size: 18px;
}
.wad-rename {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  width: 100%;
  max-width: 460px;
}
.wad-rename input {
  flex: 1 1 200px;
}
.wad-code,
.wad-people {
  margin: 4px 0 0;
  overflow-wrap: anywhere;
}
.wad-people {
  font-size: 13px;
}
code {
  font-size: 12px;
  overflow-wrap: anywhere;
}
.wad-row-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.wad-pick {
  margin-top: 10px;
}
.wad-pick .muted {
  margin: 0 0 6px;
}
.checkbox-row label {
  font-size: 14px;
  font-weight: 500;
  min-height: 44px;
  overflow-wrap: anywhere;
}
.wad-err {
  margin: 8px 0 0;
  font-size: 13px;
  color: var(--danger);
  font-weight: 600;
}
.wad-add {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 18px;
}
.f {
  min-width: 0;
}
.f .muted {
  margin: 4px 0 0;
  font-size: 12px;
}
.f .wad-err {
  margin: 4px 0 0;
  font-size: 12px;
}
input[aria-invalid='true'] {
  border-color: var(--danger);
}
.wad-add-err {
  grid-column: 1 / -1;
  margin: 0;
}
.wad-add-btn {
  grid-column: 1 / -1;
}
.wad-tick {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  min-height: 32px;
  text-transform: none;
  letter-spacing: 0;
  font-size: 14px;
  font-weight: 500;
  color: var(--text);
  cursor: pointer;
}
.wad-tick input {
  width: auto;
  min-width: 20px;
  min-height: 20px;
}
@media (max-width: 720px) {
  .wad-add {
    grid-template-columns: 1fr;
  }
  .wad-row-acts .btn,
  .wad-rename .btn,
  .wad-add-btn .btn {
    min-height: 44px;
    flex: 1 1 auto;
  }
  .wad-tick {
    min-height: 44px;
  }
  .toolbar .btn {
    min-height: 44px;
  }
}
</style>
