<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { LIST_REQUEST, useApi } from '../composables/useApi';
import { deviceErrorMessage, longStamp, type MeResult, type RepostRequestView } from '../composables/deviceView';
import { readPref, writePref } from '../composables/waBrowser';
import WaDevicePost from '../components/WaDevicePost.vue';
import WaDevicePlan from '../components/WaDevicePlan.vue';
import WaDeviceReport from '../components/WaDeviceReport.vue';
import WaDeviceManage from '../components/WaDeviceManage.vue';
import WaRepostDialog from '../components/WaRepostDialog.vue';

/**
 * WhatsApp Devices (brief 2026-12-10-whatsapp-devices): each of Taxscan's WhatsApp phones gets its own list of pushed items, copied
 * as ready posts (the next two articles, and separately the next ad) and marked per device; seniors write the day's plan and ask a
 * device to post an older article again, then read each ad's report (posts and clicks per list and day); an admin manages the devices
 * and who is Senior. There is no Ads screen: an ad is a course, product or page push scheduled in Compose, and its "Post to" ticks
 * choose the lists that carry it.
 *
 * This file is the shell: who the person is (GET /me), which tab, and the repost dialog both Post and Plan can open. Every post text,
 * link and ad choice is built on the server and used as it comes.
 */
type Tab = 'post' | 'plan' | 'report' | 'devices';

const api = useApi();

const me = ref<MeResult | null>(null);
const loadError = ref<string | null>(null);
const loading = ref(false);

const tab = ref<Tab>('post');
const deviceId = ref<string | null>(null);
const repostOpen = ref(false);
const repostVersion = ref(0); // bumps when a request is made, so the Plan tab's list reloads
const notice = ref<string | null>(null);

const tabs = computed<{ key: Tab; label: string }[]>(() => {
  if (!me.value) return [];
  const out: { key: Tab; label: string }[] = [{ key: 'post', label: 'Post' }];
  if (me.value.senior) out.push({ key: 'plan', label: 'Plan' }, { key: 'report', label: 'Ad report' });
  if (me.value.isAdmin) out.push({ key: 'devices', label: 'Devices' });
  return out;
});
/** A person with no device and no senior rights has nothing here but the one sentence. */
const nothingForYou = computed(() => !!me.value && !me.value.senior && !me.value.isAdmin && me.value.devices.length === 0);

async function load(): Promise<void> {
  loading.value = true;
  loadError.value = null;
  try {
    const data = await api.get<MeResult>('/api/whatsapp-devices/me', LIST_REQUEST);
    me.value = data;
    const savedTab = readPref('tab') as Tab | null;
    tab.value = tabs.value.some((t) => t.key === savedTab) ? (savedTab as Tab) : 'post';
    const savedDevice = readPref('device');
    deviceId.value = data.devices.find((d) => d.id === savedDevice)?.id ?? data.devices[0]?.id ?? null;
  } catch (e) {
    loadError.value = (e as { status?: number })?.status === 404 ? 'WhatsApp Devices is switched off.' : deviceErrorMessage(e, 'Could not load this screen.');
  } finally {
    loading.value = false;
  }
}

function pickTab(t: Tab): void {
  tab.value = t;
  notice.value = null;
  writePref('tab', t);
}
function pickDevice(id: string): void {
  deviceId.value = id;
  writePref('device', id);
}

/** Devices were added, renamed or switched off on the Devices tab: re-read who can open what. */
async function refreshMe(): Promise<void> {
  try {
    const data = await api.get<MeResult>('/api/whatsapp-devices/me', LIST_REQUEST);
    me.value = data;
    if (!data.devices.some((d) => d.id === deviceId.value)) deviceId.value = data.devices[0]?.id ?? null;
  } catch {
    // The tab that changed things shows its own result; the next visit reads /me again.
  }
}

function onCreated(req: RepostRequestView): void {
  repostOpen.value = false;
  repostVersion.value++;
  const names = req.targets.map((t) => t.deviceName);
  const who = names.length > 2 ? `${names.length} devices` : names.join(' and ');
  notice.value = `Asked ${who} to post “${req.headline}” again from ${longStamp(req.postFrom)} IST.`;
}

onMounted(load);
</script>

<template>
  <main class="page page-wide">
    <div class="toolbar">
      <h1 class="section-title" style="margin: 0">WhatsApp Devices</h1>
    </div>

    <div v-if="loadError" class="banner err" role="alert">
      {{ loadError }}
      <button type="button" class="btn btn-mini wad-retry" style="margin-left: 8px" :disabled="loading" @click="load">Refresh</button>
    </div>
    <p v-else-if="!me" class="muted" style="font-size: 14px">Loading…</p>

    <template v-else>
      <div v-if="nothingForYou" class="card wad-none">
        <p>No WhatsApp device is linked to your account — ask an admin.</p>
      </div>

      <template v-else>
        <div v-if="tabs.length > 1" class="wad-tabs" role="group" aria-label="WhatsApp Devices sections">
          <button v-for="t in tabs" :key="t.key" type="button" :class="{ on: tab === t.key }" :aria-pressed="tab === t.key" @click="pickTab(t.key)">
            {{ t.label }}
          </button>
        </div>

        <div v-if="notice" class="banner ok" role="status">
          {{ notice }}
          <button type="button" class="link-button" style="margin-left: 8px" @click="notice = null">Dismiss</button>
        </div>

        <WaDevicePost
          v-if="tab === 'post'"
          :devices="me.devices"
          :device-id="deviceId"
          :senior="me.senior"
          :is-admin="me.isAdmin"
          @update:device-id="pickDevice"
          @ask="repostOpen = true"
        />
        <WaDevicePlan v-else-if="tab === 'plan'" :reload-key="repostVersion" :is-admin="me.isAdmin" @ask="repostOpen = true" />
        <WaDeviceReport v-else-if="tab === 'report'" />
        <WaDeviceManage v-else-if="tab === 'devices'" @changed="refreshMe" />
      </template>
    </template>

    <WaRepostDialog v-if="repostOpen" @close="repostOpen = false" @created="onCreated" />
  </main>
</template>

<style scoped>
.wad-none p {
  margin: 0;
  font-size: 15px;
}
/* The screen's own tabs: the joined-box look of Reports' Weekly / Monthly switch. On a phone they share the full width. */
.wad-tabs {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  margin: 0 0 14px;
}
.wad-tabs button {
  border: 0;
  background: var(--surface);
  color: var(--text);
  padding: 8px 18px;
  font-size: 14px;
  cursor: pointer;
}
.wad-tabs button + button {
  border-left: 1px solid var(--border);
}
.wad-tabs button.on {
  background: var(--primary);
  color: #fff;
  font-weight: 600;
}
.wad-tabs button:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -3px;
}
.wad-tabs button.on:focus-visible {
  outline-color: #fff;
}
@media (max-width: 720px) {
  .wad-retry {
    min-height: 44px; /* the button "Taking too long — tap Refresh" points at */
    padding: 0 16px;
  }
  .wad-tabs {
    display: flex;
    width: 100%;
  }
  .wad-tabs button {
    flex: 1 1 0;
    min-height: 44px;
    padding: 0 6px;
  }
}
</style>
