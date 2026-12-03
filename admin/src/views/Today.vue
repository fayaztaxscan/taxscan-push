<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useApi, apiErrorMessage } from '../composables/useApi';

/**
 * Today (brief 2026-12-03-today-screen; design docs/design/2026-12-03-audience-and-today.md §1): the landing screen. "Does anything
 * need me right now, and is today going normally?" One request, GET /api/today; the server decides every row, its colour and its
 * button, and which checks a role gets. This screen only lays them out.
 *
 * Colour edge (the social-page banner language): red = a person must act, amber = clears by itself, navy = work waiting, grey = a
 * note (a paused page). The calm line shows only when every check answered and nothing but notes is left.
 * Refreshes on load, on Refresh and when the tab comes back into view. No polling.
 */
type Tone = 'red' | 'amber' | 'navy' | 'muted';
type Row = { key: string; tone: Tone; text: string; action: { label: string; to: string } | null };
type SocialCount = { channel: 'linkedin' | 'facebook' | 'telegram'; page: string; label: string; posted: number };
type TodayPayload = {
  checkedAt: string;
  attention: Row[];
  today: {
    pushes: { count: number; sent: number; clicked: number; latestReach: number | null; note: string | null } | null;
    digest: string | null;
    social: SocialCount[] | null;
    whatsapp: { marked: number; all: number } | null;
  };
  checks: Record<string, 'ok' | 'failed'>;
};

const api = useApi();
const data = ref<TodayPayload | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
let loadedAt = 0;

async function load() {
  if (loading.value) return;
  loading.value = true;
  error.value = null;
  try {
    data.value = await api.get<TodayPayload>('/api/today');
    loadedAt = Date.now();
  } catch (e) {
    error.value = `Couldn't load Today: ${apiErrorMessage(e)}`;
  } finally {
    loading.value = false;
  }
}

// Back in view (another tab, the phone unlocked, iOS back-forward cache): read again, but not twice for one return.
const RETURN_GAP_MS = 10_000;
function reloadOnReturn() {
  if (Date.now() - loadedAt < RETURN_GAP_MS) return;
  void load();
}
function onVisibility() {
  if (document.visibilityState === 'visible') reloadOnReturn();
}
function onPageShow(e: PageTransitionEvent) {
  if (e.persisted) reloadOnReturn();
}
onMounted(() => {
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', reloadOnReturn);
  window.addEventListener('pageshow', onPageShow);
  void load();
});
onUnmounted(() => {
  document.removeEventListener('visibilitychange', onVisibility);
  window.removeEventListener('focus', reloadOnReturn);
  window.removeEventListener('pageshow', onPageShow);
});

const IST = 'Asia/Kolkata';
const dayLabel = computed(() =>
  new Intl.DateTimeFormat('en-GB', { timeZone: IST, weekday: 'short', day: 'numeric', month: 'short' }).format(data.value ? new Date(data.value.checkedAt) : new Date()),
);
const checkedTime = computed(() =>
  data.value ? new Intl.DateTimeFormat('en-GB', { timeZone: IST, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(data.value.checkedAt)) : '',
);

const rows = computed(() => data.value?.attention ?? []);
const needsCount = computed(() => rows.value.filter((r) => r.tone !== 'muted').length);
const anyFailed = computed(() => Object.values(data.value?.checks ?? {}).some((v) => v === 'failed'));
/** Never while a check failed: "nothing needs you" must not stand in for "we could not look". */
const calm = computed(() => !!data.value && needsCount.value === 0 && !anyFailed.value);

const n = (v: number) => v.toLocaleString('en-IN');

const CHANNEL_LABEL: Record<SocialCount['channel'], string> = { linkedin: 'LinkedIn', facebook: 'Facebook', telegram: 'Telegram' };
/** Per channel: the total, and the pages behind it when there is more than one. */
const socialByChannel = computed(() => {
  const out: { channel: string; total: number; pages: string | null }[] = [];
  const list = data.value?.today.social ?? [];
  for (const ch of ['linkedin', 'facebook', 'telegram'] as const) {
    const pages = list.filter((s) => s.channel === ch);
    if (pages.length === 0) continue;
    out.push({
      channel: CHANNEL_LABEL[ch],
      total: pages.reduce((s, p) => s + p.posted, 0),
      pages: pages.length > 1 ? pages.map((p) => `${p.label.split(' · ')[1]} ${n(p.posted)}`).join(', ') : null,
    });
  }
  return out;
});
const socialFailed = computed(() => data.value?.checks.socialPosts === 'failed');
const showSocial = computed(() => socialByChannel.value.length > 0 || !!data.value?.today.whatsapp || socialFailed.value);
</script>

<template>
  <main class="page today">
    <div class="toolbar">
      <h1 class="section-title today-title">Today · {{ dayLabel }}</h1>
      <div class="today-refresh">
        <span v-if="data" class="muted tnum">Checked {{ checkedTime }} IST</span>
        <button class="btn" :disabled="loading" @click="load">{{ loading ? 'Checking…' : 'Refresh' }}</button>
      </div>
    </div>

    <div v-if="error" class="banner err" role="alert">{{ error }}</div>
    <p v-if="!data && loading" class="muted">Checking…</p>

    <template v-if="data">
      <p v-if="calm" class="today-calm" role="status">
        <span class="today-calm-mark" aria-hidden="true">✓</span>
        <span>Nothing needs you right now. <span class="muted tnum">Checked {{ checkedTime }} IST.</span></span>
      </p>

      <section v-if="rows.length" aria-labelledby="needs-h">
        <div v-if="needsCount > 0" class="today-head">
          <h2 id="needs-h" class="today-h">Needs you</h2>
          <span class="muted tnum">{{ needsCount }} {{ needsCount === 1 ? 'item' : 'items' }}</span>
        </div>
        <h2 v-else id="needs-h" class="visually-hidden">Notes</h2>
        <ul class="needs">
          <li v-for="r in rows" :key="r.key" class="needs-row" :class="`tone-${r.tone}`" :data-tone="r.tone">
            <p class="needs-text">{{ r.text }}</p>
            <RouterLink v-if="r.action" :to="r.action.to" class="btn needs-btn">{{ r.action.label }}</RouterLink>
          </li>
        </ul>
      </section>

      <section aria-labelledby="sofar-h">
        <h2 id="sofar-h" class="today-h today-h-sofar">So far today</h2>
        <dl class="sofar">
          <div class="sofar-line">
            <dt>Pushes</dt>
            <dd class="tnum">
              <template v-if="!data.today.pushes"><span class="muted">Couldn't check.</span></template>
              <template v-else-if="data.today.pushes.note">{{ data.today.pushes.note }}</template>
              <template v-else>
                {{ n(data.today.pushes.count) }} sent · {{ n(data.today.pushes.clicked) }}
                {{ data.today.pushes.clicked === 1 ? 'click' : 'clicks' }}
                <span v-if="data.today.pushes.latestReach !== null" class="muted sofar-aside">latest reached {{ n(data.today.pushes.latestReach) }}</span>
              </template>
            </dd>
          </div>
          <div v-if="data.today.digest || data.checks.digest === 'failed'" class="sofar-line">
            <dt>Digest</dt>
            <dd class="tnum">
              <template v-if="data.today.digest">{{ data.today.digest }}</template>
              <span v-else class="muted">Couldn't check.</span>
            </dd>
          </div>
          <div v-if="showSocial" class="sofar-line">
            <dt>Social posts</dt>
            <dd class="tnum">
              <ul class="sofar-social">
                <li v-for="s in socialByChannel" :key="s.channel">
                  {{ s.channel }} {{ n(s.total) }}<span v-if="s.pages" class="muted"> ({{ s.pages }})</span>
                </li>
                <li v-if="data.today.whatsapp">WhatsApp {{ n(data.today.whatsapp.marked) }} of {{ n(data.today.whatsapp.all) }} marked</li>
                <li v-if="socialFailed" class="muted">Couldn't count the pages.</li>
              </ul>
            </dd>
          </div>
        </dl>
      </section>
    </template>
  </main>
</template>

<style scoped>
.today {
  max-width: 880px;
}
.today-title {
  margin: 0;
}
.today-refresh {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  font-size: 13px;
}
.tnum {
  font-variant-numeric: tabular-nums;
}
.today-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  margin: 20px 0 8px;
  font-size: 13px;
}
.today-h {
  font-size: 14px;
  font-weight: 600;
  margin: 0;
}
.today-h-sofar {
  margin: 28px 0 8px;
}

/* The one new element: a row is a sentence and a button, and its left edge says who has to act. */
.needs {
  list-style: none;
  margin: 0;
  padding: 0;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
}
.needs-row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 16px 12px 14px;
  border-left: 4px solid var(--primary);
  /* A page's note can hold a long unbroken word. */
  overflow-wrap: anywhere;
}
.needs-row + .needs-row {
  border-top: 1px solid var(--border);
}
.needs-row.tone-red {
  border-left-color: #dc2626;
}
.needs-row.tone-amber {
  border-left-color: var(--warn);
}
.needs-row.tone-navy {
  border-left-color: var(--primary);
}
.needs-row.tone-muted {
  border-left-color: var(--border);
  background: #f8fafc;
  color: var(--muted);
}
.needs-text {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: 14px;
  line-height: 1.45;
}
.needs-btn {
  flex: none;
  text-decoration: none;
  white-space: nowrap;
}

.today-calm {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin: 20px 0 4px;
  padding: 14px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-left: 4px solid #16a34a;
  border-radius: var(--radius);
  font-size: 15px;
}
.today-calm-mark {
  color: #16a34a;
  font-weight: 700;
}
.today-calm + section {
  margin-top: 12px;
}

.sofar {
  margin: 0;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 4px 16px;
}
.sofar-line {
  display: grid;
  grid-template-columns: 120px 1fr;
  gap: 12px;
  padding: 10px 0;
  font-size: 14px;
}
.sofar-line + .sofar-line {
  border-top: 1px solid var(--border);
}
.sofar dt {
  color: var(--muted);
}
.sofar dd {
  margin: 0;
  min-width: 0;
}
.sofar-aside {
  margin-left: 8px;
}
.sofar-social {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 2px 18px;
}
.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}

@media (max-width: 720px) {
  .needs-row {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
  }
  .needs-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    font-size: 15px;
  }
  .sofar-line {
    grid-template-columns: 1fr;
    gap: 2px;
  }
  .sofar-aside {
    display: block;
    margin-left: 0;
  }
  .sofar-social {
    flex-direction: column;
  }
}
</style>
