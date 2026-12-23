<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useApi } from '../composables/useApi';
import { useAuth } from '../composables/useAuth';
import type { ApiError } from '../composables/useApi';
import CampaignDetail from '../components/CampaignDetail.vue';
import { socialPageName, type SocialChannel } from '../composables/socialPages';
import { longStamp } from '../composables/deviceView';
import { emailSignInSummary } from '../composables/auditSummary';

type AuditUser = { id: string; email: string; role: 'ADMIN' | 'PUBLISHER' };

type AuditItem = {
  id: string;
  userId: string | null;
  user: AuditUser | null;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  metadata: Record<string, unknown> | null;
  ipAddress: string | null;
  createdAt: string;
};

// Must stay in step with the AuditAction enum in prisma/schema.prisma — the
// SPA can't import it, so it's listed in the same order. The API derives its
// filter from Prisma directly, so anything here is guaranteed accepted.
const ACTIONS = [
  'LOGIN_SUCCESS',
  'LOGIN_FAILED',
  'LOGOUT',
  'PASSWORD_CHANGED',
  'USER_CREATED',
  'USER_DEACTIVATED',
  'USER_REACTIVATED',
  'USER_ROLE_CHANGED',
  'USER_PASSWORD_RESET',
  'USER_INVITED',
  'USER_INVITE_ACCEPTED',
  'CAMPAIGN_DISPATCHED',
  'CAMPAIGN_DISPATCH_FAILED',
  'CAMPAIGN_CANCELLED',
  'REVIEW_APPROVED',
  'REVIEW_REJECTED',
  'REVIEW_PUSHED',
  // Email digest (written by later digest tasks; listed now so the filter covers the enum)
  'DIGEST_APPROVED',
  'DIGEST_HELD',
  'DIGEST_SEND_NOW',
  'DIGEST_RETRY',
  'DIGEST_TEST_SENT',
  'DIGEST_SUBJECT_EDITED',
  'DIGEST_SCHEDULED',
  'DIGEST_FREE_PRESSED',
  'DIGEST_SKIPPED',
  'DIGEST_LIST_ALLOWED',
  'DIGEST_LIST_OFF',
  'DIGEST_LIST_ON',
  'DIGEST_LIST_SEND_PRESSED',
  'DIGEST_TEMPLATE_SAVED',
  'DIGEST_TEMPLATE_ACTIVATED',
  'DIGEST_TEMPLATE_ARCHIVED',
  'DIGEST_TEMPLATE_REVERTED',
  'DIGEST_AD_SAVED',
  'DIGEST_AD_ARCHIVED',
  'STAFF_PUSH_SUBSCRIBED',
  'STAFF_PUSH_UNSUBSCRIBED',
  'STAFF_PUSH_REMOVED',
  // CMS audience sync (written from audience tasks 5–8; the default summary shows their counts)
  'AUDIENCE_SYNC_RESUMED',
  'AUDIENCE_REFUSED_RETRIED',
  'AUDIENCE_STATUSES_IMPORTED',
  'AUDIENCE_FULL_LOAD',
  'AUDIENCE_ERASURE',
  'AUDIENCE_RESUBSCRIBED',
  'CMS_VIEWS_BACKFILL_STARTED',
  'FACEBOOK_POSTING_RESUMED',
  'TELEGRAM_POSTING_RESUMED',
  'SOCIAL_PAGE_PAUSED',
  'SOCIAL_PAGE_RESUMED',
  'SURFACES_BACKFILL_STARTED',
  // Sign in with Taxscan CMS (brief 2026-12-03-cms-sso)
  'SSO_LOGIN',
  'SSO_LOGIN_REFUSED',
  'SSO_LINKED',
  'SSO_UNLINKED',
  'SSO_STATUS_DEACTIVATED',
  // WhatsApp Devices (brief 2026-12-10-whatsapp-devices)
  'WHATSAPP_DEVICE_CREATED',
  'WHATSAPP_DEVICE_UPDATED',
  'WHATSAPP_DEVICE_MEMBERS_SET',
  'WHATSAPP_SENIOR_SET',
  'WHATSAPP_AD_CREATED',
  'WHATSAPP_AD_UPDATED',
  'WHATSAPP_AD_STATUS_CHANGED',
  'WHATSAPP_PLAN_SET',
  'WHATSAPP_REPOST_REQUESTED',
  'WHATSAPP_REPOST_CANCELLED',
  // Forgot password + Email me a code (brief 2026-12-10-forgot-password-email-code)
  'PASSWORD_RESET_REQUESTED',
  'PASSWORD_RESET_COMPLETED',
  'LOGIN_CODE_SENT',
  'LOGIN_CODE_FAILED',
] as const;

const api = useApi();
const { user: meUser } = useAuth();

// Filters
const filterAction = ref<string>('');
const filterUserId = ref<string>('');
const filterSince = ref<string>('');
const filterUntil = ref<string>('');
const filterResourceId = ref<string>('');

// Phones: the filter form folds away behind a "Filters" button so the log is
// what you see first. Desktop always shows it (the class only bites ≤720px).
const filtersOpen = ref(false);
const activeFilterCount = computed(
  () =>
    [filterAction, filterUserId, filterSince, filterUntil, filterResourceId].filter(
      (f) => f.value !== '',
    ).length,
);

// Data
const items = ref<AuditItem[]>([]);
const total = ref(0);
const limit = ref(50);
const offset = ref(0);
const loading = ref(false);
const listError = ref<string | null>(null);

// User picker for the dropdown
const users = ref<AuditUser[]>([]);

// Campaign detail modal
const detailCampaignId = ref<string | null>(null);

function apiErrorMessage(e: unknown): string {
  const err = e as ApiError | undefined;
  const body = err?.body as { message?: string; error?: string } | undefined;
  return body?.message ?? body?.error ?? err?.message ?? 'Request failed';
}

function fmtTimestamp(s: string): string {
  return new Date(s).toLocaleString();
}

function localToIso(local: string): string | null {
  // datetime-local inputs return values like "2026-06-06T12:34" (no TZ).
  // Treat them as local time and convert to ISO for the API.
  if (!local) return null;
  return new Date(local).toISOString();
}

/** `prefix` + “Name” in curly quotes, or `fallback` (a plain noun) when the entry carries no name. */
function waName(v: unknown, fallback: string, prefix = ''): string {
  return typeof v === 'string' && v.trim() ? `${prefix}“${v.trim()}”` : fallback;
}
function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function summarize(item: AuditItem): string {
  const m = (item.metadata ?? {}) as Record<string, unknown>;
  // The e-mail sign-in rows (reset link, emailed code, and a LOGIN_SUCCESS that says how it got in) name no address: the Who column does.
  const emailSignIn = emailSignInSummary(item.action, item.metadata);
  if (emailSignIn) return emailSignIn;
  switch (item.action) {
    case 'LOGIN_SUCCESS':
      return item.user ? `${item.user.email} signed in` : `${m.email ?? 'unknown'} signed in`;
    case 'LOGIN_FAILED':
      return `Failed login attempt for ${m.email ?? 'unknown'} (${m.reason ?? '—'})`;
    case 'LOGOUT':
      return item.user ? `${item.user.email} signed out` : 'Signed out';
    case 'PASSWORD_CHANGED':
      return item.user ? `${item.user.email} changed their password` : 'Password changed';
    case 'USER_CREATED':
      return `Created ${m.email ?? '—'} as ${m.role ?? '—'}`;
    case 'USER_DEACTIVATED':
      return `Deactivated ${m.email ?? '—'}`;
    case 'USER_REACTIVATED':
      return `Reactivated ${m.email ?? '—'}`;
    case 'USER_ROLE_CHANGED': {
      const before = m.before as { role?: string } | undefined;
      const after = m.after as { role?: string } | undefined;
      return `Changed ${m.email ?? '—'} from ${before?.role ?? '?'} to ${after?.role ?? '?'}`;
    }
    case 'USER_PASSWORD_RESET':
      return `Reset password for ${m.email ?? '—'}`;
    case 'USER_INVITED':
      return `Invited ${m.email ?? '—'} as ${m.role ?? '—'}${
        m.emailSent === false ? ' (email not sent — link shared manually)' : ''
      }`;
    case 'USER_INVITE_ACCEPTED':
      return `${m.email ?? 'Invitee'} accepted their invite as ${m.role ?? '—'}`;
    case 'CAMPAIGN_DISPATCHED':
      return `Dispatched: sent ${m.sent ?? '?'}, failed ${m.failed ?? '?'}, capped ${m.capped ?? '?'}`;
    case 'CAMPAIGN_CANCELLED':
      return 'Cancelled a scheduled push. It was not sent';
    case 'CAMPAIGN_DISPATCH_FAILED':
      if (m.reason === 'dead_link') return 'Scheduled push not sent: the page was not found';
      return `Dispatch failed — ${m.error ?? 'unknown error'}`;
    case 'REVIEW_APPROVED':
      return 'Approved from Review — queued for the pacer';
    case 'REVIEW_REJECTED':
      return 'Rejected from Review — not sent';
    case 'REVIEW_PUSHED':
      return `Pushed from Review: sent ${m.sent ?? '?'}, failed ${m.failed ?? '?'}`;
    case 'DIGEST_AD_SAVED': {
      const changed = Array.isArray(m.changed) ? (m.changed as string[]) : null;
      return m.created
        ? `Added digest ad “${m.name ?? '—'}” (links to ${m.linkHost ?? '—'})`
        : `Edited digest ad “${m.name ?? '—'}”${changed?.length ? `: ${changed.join(', ')}` : ''}`;
    }
    case 'STAFF_PUSH_SUBSCRIBED':
      return `Turned on digest notifications on a device (${m.label ?? 'unknown device'})`;
    case 'STAFF_PUSH_UNSUBSCRIBED':
      return `Turned off digest notifications on a device (${m.label ?? 'unknown device'})`;
    case 'STAFF_PUSH_REMOVED':
      if (m.reason === 'device_limit') {
        return `Oldest notification device turned off at the ${m.limit ?? 10}-device limit (${m.label ?? 'unknown device'})`;
      }
      return `Removed ${m.email ?? '—'}'s notification devices (${m.removed ?? '?'})`;
    case 'DIGEST_SUBJECT_EDITED':
      return `Changed the ${m.audience === 'PREMIUM' ? 'Premium' : 'Free'} digest subject line (${m.oldLength ?? '?'} → ${m.newLength ?? '?'} characters)`;
    case 'FACEBOOK_POSTING_RESUMED':
      return `${item.user ? item.user.email : 'An administrator'} resumed Facebook posting after a policy stop`;
    case 'TELEGRAM_POSTING_RESUMED':
      return `${item.user ? item.user.email : 'An administrator'} resumed Telegram posting after the channel was refused`;
    case 'SOCIAL_PAGE_PAUSED':
    case 'SOCIAL_PAGE_RESUMED': {
      // metadata: { channel, page, note? }. Read defensively: an entry from a later build may carry less.
      // The Who column already names the person, so the sentence starts with the action.
      const channel = ['linkedin', 'facebook', 'telegram'].includes(String(m.channel)) ? (m.channel as SocialChannel) : null;
      const where = channel && typeof m.page === 'string' && m.page ? socialPageName(channel, m.page) : 'a social page';
      if (item.action === 'SOCIAL_PAGE_RESUMED') return `Resumed posting to ${where}`;
      const why = typeof m.note === 'string' && m.note ? ` — “${m.note}”` : '';
      return `Paused posting to ${where}${why}`;
    }
    case 'SURFACES_BACKFILL_STARTED': {
      // metadata: { surface (the Search Console type), from, to, chunks }
      const names: Record<string, string> = { discover: 'Google Discover', news: 'Google Search · News', googleNews: 'Google News' };
      const what = names[String(m.surface)] ?? 'a surface';
      const months = typeof m.chunks === 'number' ? ` (${m.chunks} monthly part${m.chunks === 1 ? '' : 's'})` : '';
      return `Started collecting ${what} history, ${m.from ?? '?'} to ${m.to ?? '?'}${months}`;
    }
    // Sign in with Taxscan CMS. Metadata carries codes and ids only (never an address, token or code), so the sentences name the
    // person from the row's user, which the API joins in; the Who column names the administrator on an unlink.
    case 'SSO_LOGIN':
      return m.purpose === 'invite'
        ? `${item.user ? item.user.email : 'Someone'} accepted their invite and signed in with the Taxscan CMS`
        : `${item.user ? item.user.email : 'Someone'} signed in with the Taxscan CMS`;
    case 'SSO_LOGIN_REFUSED': {
      // metadata: { reason (a short code), purpose: 'login' | 'link' | 'invite' | null }. No person is named: often nobody is signed in.
      const doing = m.purpose === 'link' ? 'linking a CMS account' : m.purpose === 'invite' ? 'accepting an invite with the CMS' : 'signing in with the CMS';
      return `Refused while ${doing} (${m.reason ?? '—'})`;
    }
    case 'SSO_LINKED':
      return m.via === 'invite'
        ? `${item.user ? item.user.email : 'Someone'} linked their CMS account by accepting an invite`
        : `${item.user ? item.user.email : 'Someone'} linked their CMS account from Account`;
    case 'SSO_UNLINKED':
      return `Unlinked a user's CMS account (they sign in with their password again, or link it anew)`;
    case 'SSO_STATUS_DEACTIVATED':
      return `The CMS says ${item.user ? item.user.email : 'a linked user'} is no longer active: their sessions were ended and password sign-in is closed until an administrator unlinks them`;
    case 'DIGEST_AD_ARCHIVED':
      return `Archived digest ad “${m.name ?? '—'}”`;
    // WhatsApp Devices. Metadata is ids, names and counts only (never an address or a post text), and an entry may carry less than
    // these keys (a device change names no device), so every sentence reads it defensively and falls back to a plain noun. The Who
    // column names the person.
    case 'WHATSAPP_DEVICE_CREATED': {
      const nm = waName(m.name, '');
      return `Added WhatsApp device${nm ? ' ' + nm : ''}${typeof m.slug === 'string' && m.slug ? ` (code ${m.slug})` : ''}`;
    }
    case 'WHATSAPP_DEVICE_UPDATED': {
      const changed = Array.isArray(m.changed) ? (m.changed as unknown[]).map(String) : [];
      const dev = waName(m.name, 'a WhatsApp device', 'WhatsApp device ');
      if (m.active === false) return `Switched off ${dev}`;
      if (m.active === true) return `Switched on ${dev}`;
      return `Updated ${dev}${changed.length ? `: ${changed.join(', ')}` : ''}`;
    }
    case 'WHATSAPP_DEVICE_MEMBERS_SET': {
      const counts = typeof m.added === 'number' && typeof m.removed === 'number' ? `, ${m.added} added, ${m.removed} removed` : '';
      return `Set who posts on ${waName(m.name, 'a WhatsApp device', 'WhatsApp device ')}${typeof m.count === 'number' ? ` (${plural(m.count, 'person', 'people')} now${counts})` : ''}`;
    }
    case 'WHATSAPP_SENIOR_SET':
      return m.senior === true ? 'Ticked Senior for a user (WhatsApp Devices)' : m.senior === false ? 'Removed the Senior tick from a user (WhatsApp Devices)' : 'Changed a user’s Senior tick (WhatsApp Devices)';
    case 'WHATSAPP_AD_CREATED':
      return `Added ${waName(m.title ?? m.name, 'a WhatsApp ad', 'WhatsApp ad ')}${typeof m.advertiser === 'string' && m.advertiser ? ` for ${m.advertiser}` : ''}`;
    case 'WHATSAPP_AD_UPDATED': {
      const changed = Array.isArray(m.changed) ? (m.changed as unknown[]).map(String) : [];
      return `Edited ${waName(m.title ?? m.name, 'a WhatsApp ad', 'WhatsApp ad ')}${changed.length ? `: ${changed.join(', ')}` : ''}`;
    }
    case 'WHATSAPP_AD_STATUS_CHANGED': {
      const from = typeof m.from === 'string' ? m.from.toLowerCase() : null;
      const to = typeof (m.to ?? m.status) === 'string' ? String(m.to ?? m.status).toLowerCase() : null;
      return `Changed ${waName(m.title ?? m.name, 'a WhatsApp ad', 'WhatsApp ad ')}${from && to ? ` from ${from} to ${to}` : to ? ` to ${to}` : ''}`;
    }
    case 'WHATSAPP_PLAN_SET': {
      const n = [m.devices, m.deviceCount, m.count].find((v) => typeof v === 'number') as number | undefined;
      const day = typeof m.day === 'string' && m.day ? ` for ${m.day}` : '';
      return `${m.cleared === true ? 'Cleared' : 'Set'} the plan note${day}${n !== undefined ? ` on ${plural(n, 'device', 'devices')}` : ''}`;
    }
    case 'WHATSAPP_REPOST_REQUESTED': {
      const n = [m.deviceCount, m.devices, m.count].find((v) => typeof v === 'number') as number | undefined;
      const from = typeof m.postFrom === 'string' && longStamp(m.postFrom) !== '—' ? `, from ${longStamp(m.postFrom)} IST` : '';
      return `Asked ${n !== undefined ? plural(n, 'device', 'devices') : 'devices'} to post an article again${from}`;
    }
    case 'WHATSAPP_REPOST_CANCELLED':
      return `Cancelled a repost request${typeof m.removed === 'number' ? ` (${plural(m.removed, 'device', 'devices')} had not posted yet)` : ''}`;
    // Send to other lists: ids, list names and counts only. A switch-off with no user is the complaint brake.
    case 'DIGEST_LIST_ALLOWED':
      return `Allowed the Mailercloud list “${m.name ?? '—'}” for digest sends`;
    case 'DIGEST_LIST_OFF':
      return m.reason === 'complaint_rate'
        ? `Switched off the list “${m.name ?? '—'}”: spam complaints were over the limit`
        : `Switched off the list “${m.name ?? '—'}” for digest sends`;
    case 'DIGEST_LIST_ON':
      return `Switched the list “${m.name ?? '—'}” back on for digest sends`;
    case 'DIGEST_LIST_SEND_PRESSED': {
      const names = Array.isArray(m.lists) ? (m.lists as string[]).join(', ') : '—';
      const n = typeof m.counted === 'number' ? ` (${m.counted.toLocaleString('en-IN')} people)` : '';
      return `Sent the Free digest to other lists: ${names}${n}`;
    }
    case 'DIGEST_TEMPLATE_SAVED': {
      const who = m.audience === 'PREMIUM' ? 'Premium' : 'Free';
      const changed = Array.isArray(m.changed) ? (m.changed as string[]) : null;
      const checks = m.validationOk ? 'all checks pass' : `failing: ${Array.isArray(m.failed) ? (m.failed as string[]).join(', ') : '?'}`;
      return m.created
        ? `Added ${who} digest template “${m.name ?? '—'}” (${checks})`
        : `Edited ${who} digest template “${m.name ?? '—'}”${changed?.length ? `: ${changed.join(', ')}` : ''} (${checks})`;
    }
    case 'DIGEST_TEMPLATE_ACTIVATED': {
      const who = m.audience === 'PREMIUM' ? 'Premium' : 'Free';
      return m.mode === 'scheduled'
        ? `Scheduled ${who} digest template “${m.name ?? '—'}” for ${m.startsAt ?? '?'} – ${m.endsAt ?? '?'}`
        : `Activated ${who} digest template “${m.name ?? '—'}” (replaced ${m.replacedName ?? '—'})`;
    }
    case 'DIGEST_TEMPLATE_ARCHIVED':
      return `Archived digest template “${m.name ?? '—'}”`;
    case 'DIGEST_TEMPLATE_REVERTED':
      return `Reverted the ${m.audience === 'PREMIUM' ? 'Premium' : 'Free'} digest from “${m.revertedFromName ?? '—'}” to ${m.restoredName ?? '—'}`;
    default: {
      // Anything without its own case (a newly added action) still reads as
      // something rather than an empty "{}".
      const json = JSON.stringify(item.metadata ?? {});
      return json === '{}' ? '—' : json;
    }
  }
}

async function loadUsers(): Promise<void> {
  try {
    const data = await api.get<{ items: AuditUser[] }>('/api/users/picker');
    users.value = data.items;
  } catch {
    // Picker is best-effort — if it fails the user filter just stays empty
    // and the rest of the page works.
    users.value = [];
  }
}

async function load(): Promise<void> {
  loading.value = true;
  listError.value = null;
  try {
    const qs = new URLSearchParams();
    qs.set('limit', String(limit.value));
    qs.set('offset', String(offset.value));
    if (filterAction.value) qs.set('action', filterAction.value);
    if (filterUserId.value) qs.set('userId', filterUserId.value);
    const since = localToIso(filterSince.value);
    const until = localToIso(filterUntil.value);
    if (since) qs.set('since', since);
    if (until) qs.set('until', until);
    const data = await api.get<{ items: AuditItem[]; total: number }>(
      `/api/audit?${qs.toString()}`,
    );
    // resourceId is client-side filtered because /api/audit doesn't expose
    // it as a server-side filter yet — small list (≤200/page) makes this
    // cheap, and the search-by-id usage is rare enough not to warrant
    // backend work right now.
    const rid = filterResourceId.value.trim();
    items.value = rid
      ? data.items.filter((i) => (i.resourceId ?? '').includes(rid))
      : data.items;
    total.value = data.total;
  } catch (e) {
    listError.value = apiErrorMessage(e);
  } finally {
    loading.value = false;
  }
}

const pageStart = computed(() => (total.value === 0 ? 0 : offset.value + 1));
const pageEnd = computed(() => Math.min(offset.value + limit.value, total.value));
const canPrev = computed(() => offset.value > 0);
const canNext = computed(() => offset.value + limit.value < total.value);

function nextPage(): void {
  offset.value += limit.value;
  load();
}
function prevPage(): void {
  offset.value = Math.max(0, offset.value - limit.value);
  load();
}

function applyFilters(): void {
  offset.value = 0;
  filtersOpen.value = false;
  load();
}
function resetFilters(): void {
  filterAction.value = '';
  filterUserId.value = '';
  filterSince.value = '';
  filterUntil.value = '';
  filterResourceId.value = '';
  offset.value = 0;
  filtersOpen.value = false;
  load();
}
function filterMine(): void {
  if (!meUser.value) return;
  filterUserId.value = meUser.value.id;
  offset.value = 0;
  filtersOpen.value = false;
  load();
}

function openCampaign(id: string): void {
  detailCampaignId.value = id;
}
function closeCampaign(): void {
  detailCampaignId.value = null;
}

watch(filterAction, applyFilters);
watch(filterUserId, applyFilters);

onMounted(async () => {
  await loadUsers();
  await load();
});
</script>

<template>
  <main class="page">
    <div class="toolbar">
      <h1 class="section-title" style="margin: 0">Activity</h1>
      <span class="toolbar-group">
        <button
          type="button"
          class="btn only-sm"
          :aria-expanded="filtersOpen"
          aria-controls="activity-filters"
          @click="filtersOpen = !filtersOpen"
        >
          Filters{{ activeFilterCount ? ` (${activeFilterCount})` : '' }}
        </button>
        <button class="btn" :disabled="loading" @click="load">
          {{ loading ? 'Loading…' : 'Refresh' }}
        </button>
      </span>
    </div>

    <div id="activity-filters" class="card filters-card" :class="{ 'collapsed-sm': !filtersOpen }">
      <div class="filter-row">
        <div class="filter-col">
          <label>Action</label>
          <select v-model="filterAction">
            <option value="">All actions</option>
            <option v-for="a in ACTIONS" :key="a" :value="a">{{ a }}</option>
          </select>
        </div>

        <div class="filter-col">
          <label>User</label>
          <select v-model="filterUserId">
            <option value="">Anyone</option>
            <option v-for="u in users" :key="u.id" :value="u.id">
              {{ u.email }} ({{ u.role }})
            </option>
          </select>
        </div>

        <div class="filter-col">
          <label>Since</label>
          <input v-model="filterSince" type="datetime-local" />
        </div>

        <div class="filter-col">
          <label>Until</label>
          <input v-model="filterUntil" type="datetime-local" />
        </div>

        <div class="filter-col grow">
          <label>Resource id contains</label>
          <input
            v-model="filterResourceId"
            type="text"
            placeholder="e.g. cmpu… (campaign / user id)"
            @keyup.enter="applyFilters"
          />
        </div>

        <div class="filter-col filter-actions">
          <button class="btn btn-mini" @click="filterMine">Only mine</button>
          <button class="btn btn-mini" @click="applyFilters">Apply</button>
          <button class="btn btn-mini" @click="resetFilters">Reset</button>
        </div>
      </div>
    </div>

    <div v-if="listError" class="banner err">{{ listError }}</div>

    <div class="card">
      <table class="stack">
        <thead>
          <tr>
            <th>When</th>
            <th>Who</th>
            <th>Action</th>
            <th>Resource</th>
            <th>Summary</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="it in items" :key="it.id">
            <td class="muted" data-label="When" style="white-space: nowrap">{{ fmtTimestamp(it.createdAt) }}</td>
            <td class="cell-full cell-late" data-label="Who">
              <template v-if="it.user">
                <span>{{ it.user.email }}</span>
                <span class="role-badge" :class="it.user.role.toLowerCase()" style="margin-left: 4px">
                  {{ it.user.role }}
                </span>
              </template>
              <span v-else class="muted" style="font-size: 12px">system / bearer</span>
            </td>
            <td class="cell-wide" data-label="Action"><code style="font-size: 12px">{{ it.action }}</code></td>
            <td class="cell-full cell-late" data-label="Resource">
              <template v-if="it.resourceType === 'campaign' && it.resourceId">
                <button
                  type="button"
                  class="link-button"
                  :title="it.resourceId"
                  @click="openCampaign(it.resourceId)"
                >
                  campaign · {{ it.resourceId.slice(0, 10) }}…
                </button>
              </template>
              <template v-else-if="it.resourceType === 'social_page' && it.resourceId">
                <!-- "linkedin:shopscan": short, and cut at 10 characters it would read "linkedin:s…". -->
                {{ it.resourceType }} · {{ it.resourceId }}
              </template>
              <template v-else-if="it.resourceType && it.resourceId">
                {{ it.resourceType }} · {{ it.resourceId.slice(0, 10) }}…
              </template>
              <span v-else class="muted">—</span>
            </td>
            <td class="cell-lead">{{ summarize(it) }}</td>
          </tr>
          <tr v-if="items.length === 0 && !loading">
            <td colspan="5" class="muted" style="text-align: center; padding: 24px">
              No matching activity.
            </td>
          </tr>
        </tbody>
      </table>

      <div class="pagination">
        <span class="muted" style="font-size: 12px"
          >Showing {{ pageStart }}–{{ pageEnd }} of {{ total }}</span
        >
        <span class="spacer" />
        <button class="btn btn-mini" :disabled="!canPrev" @click="prevPage">Prev</button>
        <button class="btn btn-mini" :disabled="!canNext" @click="nextPage">Next</button>
      </div>
    </div>

    <CampaignDetail
      v-if="detailCampaignId"
      :campaign-id="detailCampaignId"
      @close="closeCampaign"
    />
  </main>
</template>
