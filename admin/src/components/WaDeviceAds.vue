<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref } from 'vue';
import { DISPATCH_TIMEOUT_MS, apiErrorMessage, useApi, type RequestOptions } from '../composables/useApi';
import ConfirmPush from './ConfirmPush.vue';
import {
  AD_STATUS_LABEL,
  adActions,
  adFormToInput,
  adToForm,
  deviceErrorMessage,
  emptyAdForm,
  longStamp,
  plural,
  type AdForm,
  type AdsResult,
  type AdView,
} from '../composables/deviceView';
import { sameOriginPath } from '../composables/waBrowser';

/**
 * The Ads tab (seniors): the WhatsApp ads the bundles are built from. An ad runs between its start and end (IST), on the devices it
 * names, inside its time windows and under its daily cap; ads that are live on a device together take turns, so each advertiser gets a
 * fair share. The server picks the ad for every bundle and builds the tracked link: this screen only keeps the list.
 */
type Picture = { id: string; url: string; width: number; height: number; size: number; deduped: boolean };

const api = useApi();
const base = '/api/whatsapp-devices';

const data = ref<AdsResult | null>(null);
const loading = ref(false);
const error = ref<string | null>(null); // the list or an action did not work
const notice = ref<string | null>(null);
const busyId = ref<string | null>(null);
const ending = ref<AdView | null>(null);

const formOpen = ref(false);
const editing = ref<AdView | null>(null);
const form = reactive<AdForm>(emptyAdForm());
const formError = ref<string | null>(null);
const saving = ref(false);
const picturePreview = ref<string | null>(null);
const pictureInfo = ref('');
const pictureUploading = ref(false);
const pictureError = ref<string | null>(null);
const formEl = ref<HTMLElement | null>(null);

const ads = computed(() => data.value?.ads ?? []);
const devices = computed(() => data.value?.devices ?? []);
const pictureOn = computed(() => data.value?.pictureEnabled === true);
const anyPicture = computed(() => ads.value.some((a) => !!a.imageUrl));
const deviceNames = (a: AdView): string => {
  if (a.allDevices) return 'All active devices';
  const names = a.deviceIds.map((id) => devices.value.find((d) => d.id === id)?.name).filter((n): n is string => !!n);
  return names.length ? names.join(', ') : '—';
};
const windowsText = (a: AdView): string => (a.windows.length ? a.windows.map((w) => `${w.from}–${w.to}`).join(', ') : 'All day');
const capText = (a: AdView): string => (a.dailyCap === null ? 'No cap' : `${a.dailyCap} a day per device`);

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    data.value = await api.get<AdsResult>(`${base}/ads`);
  } catch (e) {
    error.value = deviceErrorMessage(e, 'Could not load the ads.');
  } finally {
    loading.value = false;
  }
}

// ---- The form -----------------------------------------------------------------------------------------------------------
function openForm(ad: AdView | null): void {
  Object.assign(form, ad ? adToForm(ad) : emptyAdForm());
  picturePreview.value = ad ? sameOriginPath(ad.imageUrl) : null;
  pictureInfo.value = '';
  pictureError.value = null;
  formError.value = null;
  notice.value = null;
  editing.value = ad;
  formOpen.value = true;
  void nextTick(() => formEl.value?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function closeForm(): void {
  formOpen.value = false;
  editing.value = null;
}
function toggleDevice(id: string): void {
  form.deviceIds = form.deviceIds.includes(id) ? form.deviceIds.filter((x) => x !== id) : [...form.deviceIds, id];
}
function addWindow(): void {
  form.windows.push({ from: '', to: '' });
}
function removeWindow(i: number): void {
  form.windows.splice(i, 1);
}

// The picture: the same upload as Compose's. A 2 MB picture on a phone connection can outlast the shared 15 s, so it gets the push
// budget; a POST is never retried, and the same file always gives the same stored picture, so choosing it again is safe.
const PICTURE_MAYBE_UPLOADING = 'The picture may still be uploading. In a moment, choose the same file again to see its preview.';
const PICTURE_UPLOAD: RequestOptions = { timeoutMs: DISPATCH_TIMEOUT_MS, unknownMessage: PICTURE_MAYBE_UPLOADING };
async function onPictureFile(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  pictureUploading.value = true;
  pictureError.value = null;
  try {
    const p = await api.upload<Picture>('/api/social-picture', file, PICTURE_UPLOAD);
    form.imageId = p.id;
    picturePreview.value = sameOriginPath(p.url);
    pictureInfo.value = `${p.width} × ${p.height} px, ${Math.ceil(p.size / 1024)} KB`;
  } catch (e) {
    pictureError.value = (e as { outcomeUnknown?: boolean })?.outcomeUnknown ? PICTURE_MAYBE_UPLOADING : apiErrorMessage(e);
  } finally {
    pictureUploading.value = false;
  }
}
function removePicture(): void {
  form.imageId = null;
  picturePreview.value = null;
  pictureInfo.value = '';
  pictureError.value = null;
}

/**
 * Save, and with `schedule` also move a draft to Scheduled. Create / edit and the status change are two requests: if the second one
 * is refused the ad is still saved, and the message says exactly that.
 */
async function save(schedule: boolean): Promise<void> {
  if (saving.value) return;
  formError.value = null;
  const built = adFormToInput(form);
  if (built.problem) {
    formError.value = built.problem;
    return;
  }
  saving.value = true;
  let saved: AdView | null = null;
  try {
    const res = editing.value
      ? await api.patch<{ ad: AdView }>(`${base}/ads/${encodeURIComponent(editing.value.id)}`, built.input)
      : await api.post<{ ad: AdView }>(`${base}/ads`, built.input);
    saved = res.ad;
    if (schedule && saved.status !== 'SCHEDULED') {
      await api.post<{ ad: AdView }>(`${base}/ads/${encodeURIComponent(saved.id)}/status`, { status: 'SCHEDULED' });
    }
    notice.value = schedule ? `“${saved.title}” is saved and scheduled.` : `“${saved.title}” is saved${editing.value ? '' : ' as a draft'}.`;
    closeForm();
    await load();
  } catch (e) {
    const msg = deviceErrorMessage(e, 'The ad was not saved.');
    formError.value = saved ? `The ad was saved as a draft, but it could not be scheduled: ${msg}` : msg;
    if (saved) await load();
  } finally {
    saving.value = false;
  }
}

// ---- Status changes ---------------------------------------------------------------------------------------------------
async function setStatus(a: AdView, status: 'SCHEDULED' | 'PAUSED' | 'ENDED', done: string): Promise<void> {
  if (busyId.value) return;
  busyId.value = a.id;
  error.value = null;
  notice.value = null;
  try {
    await api.post<{ ad: AdView }>(`${base}/ads/${encodeURIComponent(a.id)}/status`, { status });
    notice.value = `“${a.title}” ${done}.`;
    await load();
  } catch (e) {
    error.value = deviceErrorMessage(e, 'The change was not saved.');
  } finally {
    busyId.value = null;
  }
}
async function confirmEnd(): Promise<void> {
  const a = ending.value;
  if (!a) return;
  await setStatus(a, 'ENDED', 'has ended');
  ending.value = null;
}

const activateDone = { Schedule: 'is scheduled', Resume: 'is scheduled again', Activate: 'is scheduled again' } as const;

onMounted(load);
</script>

<template>
  <section>
    <div class="toolbar">
      <h2 class="wad-h2">Ads</h2>
      <div class="toolbar-group">
        <button type="button" class="btn btn-primary" :disabled="formOpen && !editing" @click="openForm(null)">New ad</button>
        <button type="button" class="btn" :disabled="loading" @click="load">{{ loading ? 'Loading…' : 'Refresh' }}</button>
      </div>
    </div>
    <p class="muted wad-rule">
      An ad goes out with an article, never alone. It is live from its start to its end (IST) on the devices you choose, inside its time windows and
      until its daily cap. Ads that are live on a device together take turns, so each advertiser gets a fair share. The link can be any https address.
    </p>

    <div v-if="error" class="banner err" role="alert">{{ error }}</div>
    <div v-if="notice" class="banner ok" role="status">{{ notice }}</div>

    <!-- Editor -->
    <section v-if="formOpen" id="wad-ad-form" ref="formEl" class="card">
      <div class="toolbar">
        <h3 class="wad-h3">{{ editing ? 'Edit ad' : 'New ad' }}</h3>
        <button type="button" class="btn btn-mini" @click="closeForm">Cancel</button>
      </div>
      <form class="wad-form" @submit.prevent>
        <div class="f">
          <label for="wad-title">Title (only your team sees it)</label>
          <input id="wad-title" v-model="form.title" maxlength="120" autocomplete="off" />
        </div>
        <div class="f">
          <label for="wad-adv">Advertiser</label>
          <input id="wad-adv" v-model="form.advertiser" maxlength="120" autocomplete="off" />
        </div>
        <div class="f f-wide">
          <label for="wad-text">Post text</label>
          <textarea id="wad-text" v-model="form.text" rows="5"></textarea>
          <p class="muted">Goes after the articles, then the ad’s link is added for you.</p>
        </div>
        <div class="f f-wide">
          <label for="wad-url">Link people tap (optional)</label>
          <input id="wad-url" v-model="form.url" inputmode="url" autocapitalize="none" autocomplete="off" placeholder="https://…" />
          <p class="muted">https only. Taps are counted by Taxscan’s own short link; Taxscan, Academy and Shop pages also get the device’s tracking.</p>
        </div>

        <div v-if="pictureOn" class="f f-wide">
          <label for="wad-pic">Picture (optional)</label>
          <div class="pic-row">
            <div class="pic-box" :class="{ has: picturePreview }">
              <img v-if="picturePreview" :src="picturePreview" alt="The ad’s picture" />
              <span v-else class="muted">No picture</span>
            </div>
            <div class="pic-side">
              <p class="pic-rule">
                JPEG or PNG, at most 2&nbsp;MB, at least 1080&nbsp;px wide. Square (1:1) to wide (1.91:1); portrait no taller than 4:5. Best:
                1080&nbsp;×&nbsp;1080 (square) or 1200&nbsp;×&nbsp;627 (wide).
              </p>
              <p class="muted">Phones share it together with the text.</p>
              <input v-if="!picturePreview" id="wad-pic" type="file" accept="image/jpeg,image/png" :disabled="pictureUploading || saving" @change="onPictureFile" />
              <p v-if="pictureUploading" class="muted">Uploading…</p>
              <template v-if="picturePreview">
                <p v-if="pictureInfo" class="pic-info">{{ pictureInfo }}</p>
                <button type="button" class="btn btn-mini" :disabled="saving" @click="removePicture">Remove</button>
              </template>
              <p v-if="pictureError" class="f-err" role="alert">{{ pictureError }}</p>
            </div>
          </div>
        </div>

        <div class="f">
          <label for="wad-start">Starts (IST)</label>
          <input id="wad-start" v-model="form.startsAt" type="datetime-local" />
        </div>
        <div class="f">
          <label for="wad-end">Ends (IST)</label>
          <input id="wad-end" v-model="form.endsAt" type="datetime-local" />
        </div>

        <fieldset class="f f-wide wad-fs">
          <legend>Devices</legend>
          <div class="checkbox-row">
            <label for="wad-all"><input id="wad-all" v-model="form.allDevices" type="checkbox" /> All active devices</label>
          </div>
          <div v-if="!form.allDevices" class="checkbox-row">
            <label v-for="d in devices" :key="d.id" :for="'wad-dev-' + d.id">
              <input :id="'wad-dev-' + d.id" type="checkbox" :checked="form.deviceIds.includes(d.id)" @change="toggleDevice(d.id)" />
              {{ d.name }}
            </label>
            <p v-if="!devices.length" class="muted">There is no active device yet.</p>
          </div>
          <p v-else class="muted">Devices added later are included automatically.</p>
        </fieldset>

        <div class="f">
          <label for="wad-cap">Daily cap per device (optional)</label>
          <input id="wad-cap" v-model="form.dailyCap" inputmode="numeric" pattern="[0-9]*" autocomplete="off" placeholder="No cap" />
          <p class="muted">The most times one device posts this ad in an IST day.</p>
        </div>

        <fieldset class="f f-wide wad-fs">
          <legend>Time windows (IST, optional)</legend>
          <div v-for="(w, i) in form.windows" :key="i" class="wad-win">
            <input v-model="w.from" type="time" :aria-label="`Window ${i + 1} from`" />
            <span class="muted">to</span>
            <input v-model="w.to" type="time" :aria-label="`Window ${i + 1} to`" />
            <button type="button" class="btn btn-mini" :aria-label="`Remove window ${i + 1}`" @click="removeWindow(i)">Remove</button>
          </div>
          <button type="button" class="btn btn-mini" @click="addWindow">Add a time window</button>
          <p class="muted">For example 17:00 to 21:00. No window = the ad can go out at any hour of its days.</p>
        </fieldset>

        <div v-if="formError" class="banner err f-wide" role="alert" style="margin: 0">{{ formError }}</div>
        <div class="f f-wide form-actions">
          <button type="button" class="btn" @click="closeForm">Cancel</button>
          <template v-if="!editing || editing.status === 'DRAFT'">
            <button type="button" class="btn" :disabled="saving || pictureUploading" @click="save(false)">{{ saving ? 'Saving…' : 'Save draft' }}</button>
            <button type="button" class="btn btn-primary" :disabled="saving || pictureUploading" @click="save(true)">{{ saving ? 'Saving…' : 'Save and schedule' }}</button>
          </template>
          <button v-else type="button" class="btn btn-primary" :disabled="saving || pictureUploading" @click="save(false)">{{ saving ? 'Saving…' : 'Save changes' }}</button>
        </div>
      </form>
    </section>

    <!-- List -->
    <div class="card">
      <table class="stack">
        <thead>
          <tr>
            <th>Ad</th>
            <th>Status</th>
            <th>Runs (IST)</th>
            <th>Devices</th>
            <th>Limits</th>
            <th>Posts</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="a in ads" :key="a.id">
            <td class="cell-lead">
              <div class="wad-ad">
                <img v-if="sameOriginPath(a.imageUrl)" class="wad-thumb" :src="sameOriginPath(a.imageUrl) ?? ''" alt="" />
                <!-- Keeps the titles lined up when only some ads have a picture. -->
                <span v-else-if="anyPicture" class="wad-thumb wad-thumb-none" aria-hidden="true"></span>
                <div>
                  <div>{{ a.title }}</div>
                  <div class="muted">{{ a.advertiser }}</div>
                </div>
              </div>
            </td>
            <td data-label="Status">
              <span class="wad-st" :class="'st-' + a.displayStatus">{{ AD_STATUS_LABEL[a.displayStatus] }}</span>
            </td>
            <td class="cell-wide" data-label="Runs (IST)">{{ longStamp(a.startsAt) }}<br />to {{ longStamp(a.endsAt) }}</td>
            <td class="cell-wide" data-label="Devices">{{ deviceNames(a) }}</td>
            <td class="cell-wide" data-label="Limits">{{ capText(a) }}<br />{{ windowsText(a) }}</td>
            <td data-label="Posts" class="wad-posts">{{ a.postsToday }} today<br /><span class="muted">{{ plural(a.postsTotal, 'post', 'posts') }} in all</span></td>
            <td class="cell-actions">
              <div class="row-actions">
                <button type="button" class="btn btn-mini" @click="openForm(a)">Edit</button>
                <button
                  v-if="adActions(a).activate"
                  type="button"
                  class="btn btn-mini"
                  :disabled="busyId === a.id"
                  @click="setStatus(a, 'SCHEDULED', activateDone[adActions(a).activate!])"
                >
                  {{ adActions(a).activate }}
                </button>
                <button v-if="adActions(a).pause" type="button" class="btn btn-mini" :disabled="busyId === a.id" @click="setStatus(a, 'PAUSED', 'is paused')">Pause</button>
                <button v-if="adActions(a).end" type="button" class="btn btn-mini btn-danger" :disabled="busyId === a.id" @click="ending = a">End</button>
              </div>
            </td>
          </tr>
          <tr v-if="ads.length === 0 && data && !loading">
            <td colspan="7" class="muted" style="text-align: center; padding: 24px; font-size: 14px">
              No ads yet. Press New ad to add the first one. Until an ad is live, bundles carry the article alone and the device sees “No ad scheduled”.
            </td>
          </tr>
          <tr v-if="!data && !error">
            <td colspan="7" class="muted" style="text-align: center; padding: 24px">Loading…</td>
          </tr>
        </tbody>
      </table>
    </div>

    <ConfirmPush
      v-if="ending"
      :title="ending.title"
      heading="End this ad?"
      detail="It stops going out with articles straight away. The posts already made stay in the history."
      confirm-label="End ad"
      busy-label="Ending…"
      :busy="busyId === ending.id"
      @cancel="ending = null"
      @confirm="confirmEnd"
    />
  </section>
</template>

<style scoped>
.wad-h2,
.wad-h3 {
  margin: 0;
  font-size: 16px;
}
.wad-rule {
  margin: 0 0 12px;
  font-size: 13px;
}
.wad-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 18px;
}
.f {
  min-width: 0;
}
.f-wide {
  grid-column: 1 / -1;
}
.f .muted,
.f-err {
  margin: 4px 0 0;
  font-size: 12px;
}
.f-err {
  color: var(--danger);
  font-weight: 600;
}
.wad-fs {
  border: 0;
  padding: 0;
  margin: 0;
}
.wad-fs legend {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  margin-bottom: 4px;
  padding: 0;
}
.checkbox-row label {
  font-size: 14px;
  font-weight: 500;
  min-height: 44px;
}
.wad-win {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.wad-win input {
  width: auto;
  flex: 0 1 140px;
}
.form-actions {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}
.pic-row {
  display: flex;
  gap: 14px;
  align-items: flex-start;
}
.pic-box {
  flex: 0 0 140px;
  height: 140px;
  border: 1px dashed var(--border);
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #f8fafc;
  overflow: hidden;
}
.pic-box.has {
  border-style: solid;
  background: #fff;
}
.pic-box img {
  max-width: 100%;
  max-height: 100%;
  display: block;
}
.pic-side {
  flex: 1;
  min-width: 0;
}
.pic-rule {
  margin: 0 0 4px;
  font-size: 13px;
}
.pic-info {
  margin: 4px 0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.wad-ad {
  display: flex;
  gap: 10px;
  align-items: center;
}
.wad-thumb {
  width: 44px;
  height: 44px;
  object-fit: cover;
  border-radius: 6px;
  border: 1px solid var(--border);
  flex: none;
}
.wad-thumb-none {
  border-style: dashed;
  background: #f8fafc;
}
.wad-st {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: #e2e8f0;
  color: var(--muted);
}
.wad-st.st-LIVE {
  background: #dcfce7;
  color: var(--ok);
}
.wad-st.st-SCHEDULED {
  background: #fef3c7;
  color: var(--warn);
}
.wad-st.st-PAUSED {
  background: #fff;
  border: 1px solid #fcd34d;
  color: var(--warn);
}
.wad-posts {
  font-variant-numeric: tabular-nums;
}
@media (max-width: 720px) {
  .wad-form {
    grid-template-columns: 1fr;
  }
  .pic-row {
    flex-direction: column;
  }
  .pic-box {
    flex-basis: auto;
    width: 100%;
    height: 140px;
  }
  .form-actions .btn {
    flex: 1 1 auto;
    min-height: 44px;
  }
  .toolbar-group .btn,
  .btn-mini {
    min-height: 44px;
  }
  .wad-win {
    flex-wrap: wrap;
  }
  .wad-win input {
    flex: 1 1 120px;
  }
  .wad-win .btn {
    min-height: 44px;
  }
}
</style>
