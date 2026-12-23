<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { useApi } from '../composables/useApi';
import { useAuth } from '../composables/useAuth';
import type { ApiError } from '../composables/useApi';
import { canCancelPush, openableHref } from '../composables/pushLink';
import ConfirmPush from './ConfirmPush.vue';

type CampaignCreator = {
  id: string;
  email: string;
  role: 'ADMIN' | 'PUBLISHER';
} | null;

type Campaign = {
  id: string;
  title: string;
  status: string;
  sent: number;
  clicked: number;
  failed: number;
  ctr: number | null;
  deliveryRate: number | null;
  createdAt: string;
  sentAt: string | null;
  scheduledAt: string | null;
  createdByUserId: string | null;
  createdBy: CampaignCreator;
  /** The stored link, without our UTMs. */
  url?: string;
  /** 'dead_link' = a scheduled push that was not sent because its page was gone. */
  notSentReason?: string;
};

type AuditItem = {
  id: string;
  userId: string | null;
  user: { id: string; email: string; role: 'ADMIN' | 'PUBLISHER' } | null;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
};

const props = defineProps<{ campaignId: string }>();
// 'changed': a push was cancelled (or had already started), so the list behind is out of date.
const emit = defineEmits<{ (e: 'close'): void; (e: 'changed'): void }>();

const api = useApi();
// The audit log is ADMIN-only (owner, 29 Oct): a publisher's detail shows the campaign without it.
const { user } = useAuth();
const canSeeAudit = computed(() => user.value?.role === 'ADMIN');

const loading = ref(false);
const error = ref<string | null>(null);
const campaign = ref<Campaign | null>(null);
const audit = ref<AuditItem[]>([]);

function apiErrorMessage(e: unknown): string {
  const err = e as ApiError | undefined;
  const body = err?.body as { message?: string; error?: string } | undefined;
  return body?.message ?? body?.error ?? err?.message ?? 'Request failed';
}

function fmtDate(s: string | null): string {
  return s ? new Date(s).toLocaleString() : '—';
}

function fmtPct(n: number | null): string {
  if (n === null || Number.isNaN(n)) return '—';
  return (n * 100).toFixed(1) + '%';
}

/** `quiet` re-reads behind what is on screen (after a cancel), without the Loading… flash. */
async function load(quiet = false): Promise<void> {
  loading.value = !quiet;
  error.value = null;
  try {
    // /api/campaigns?limit=200 is the simplest way to look up a single
    // campaign by id without a dedicated /api/campaigns/:id route.
    // The backend already supports filtering by createdByUserId; for
    // single-id lookup we just paginate and filter client-side.
    const [campaignsRes, auditRes] = await Promise.all([
      api.get<{ campaigns: Campaign[] }>('/api/campaigns?limit=200'),
      canSeeAudit.value
        ? api.get<{ items: AuditItem[]; total: number }>(`/api/audit?limit=50&offset=0`)
        : Promise.resolve({ items: [] as AuditItem[], total: 0 }),
    ]);
    const match = campaignsRes.campaigns.find((c) => c.id === props.campaignId);
    if (!match) {
      error.value = 'Campaign not found in the most recent 200.';
      return;
    }
    campaign.value = match;
    audit.value = auditRes.items.filter(
      (a) => a.resourceType === 'campaign' && a.resourceId === props.campaignId,
    );
  } catch (e) {
    error.value = apiErrorMessage(e);
  } finally {
    loading.value = false;
  }
}

const summary = computed(() => {
  if (!campaign.value) return null;
  const c = campaign.value;
  return [
    { label: 'Status', value: c.status },
    { label: 'Pushed', value: fmtDate(c.sentAt) },
    { label: 'Sent', value: c.sent.toLocaleString() },
    { label: 'Clicked', value: c.clicked.toLocaleString() },
    { label: 'Failed', value: c.failed.toLocaleString() },
    { label: 'CTR', value: fmtPct(c.ctr) },
    { label: 'Delivery rate', value: fmtPct(c.deliveryRate) },
  ];
});

const href = computed(() => openableHref(campaign.value?.url));
const copyNote = ref('');
async function copyLink(): Promise<void> {
  try {
    await navigator.clipboard.writeText(campaign.value?.url ?? '');
    copyNote.value = 'Link copied.';
  } catch {
    copyNote.value = "Couldn't copy. Press and hold the link to copy it.";
  }
}

// Cancel a scheduled push. Asked first, with the safe button focused (ConfirmPush).
const confirmingCancel = ref(false);
const cancelling = ref(false);
const cancelNote = ref<{ ok: boolean; text: string } | null>(null);
const noteEl = ref<HTMLElement | null>(null);
const cancellable = computed(() => !!campaign.value && canCancelPush(campaign.value));

async function cancelPush(): Promise<void> {
  cancelling.value = true;
  cancelNote.value = null;
  try {
    await api.post(`/api/campaigns/${encodeURIComponent(props.campaignId)}/cancel`, {});
    cancelNote.value = { ok: true, text: 'Cancelled. It will not be sent.' };
  } catch (e) {
    cancelNote.value = { ok: false, text: apiErrorMessage(e) };
  }
  // Either way, show what the server now holds: cancelled, already sent, or still waiting.
  await load(true);
  cancelling.value = false;
  confirmingCancel.value = false;
  emit('changed');
  // The button is at the foot of a long card, the answer near its top.
  await nextTick();
  noteEl.value?.scrollIntoView({ block: 'nearest' });
}

onMounted(() => load());
</script>

<template>
  <Teleport to="body">
    <div class="modal-overlay" @click.self="emit('close')">
      <div class="modal-card modal-wide" role="dialog" aria-labelledby="campaign-detail-title">
        <button
          type="button"
          class="modal-close"
          aria-label="Close"
          @click="emit('close')"
        >
          ×
        </button>

        <template v-if="loading">
          <p class="muted">Loading…</p>
        </template>

        <template v-else-if="error">
          <div class="banner err">{{ error }}</div>
          <div class="modal-actions">
            <button class="btn" @click="emit('close')">Close</button>
          </div>
        </template>

        <template v-else-if="campaign">
          <h2 id="campaign-detail-title">{{ campaign.title }}</h2>
          <p class="muted" style="font-size: 12px; margin: 0 0 12px">
            Campaign id <code>{{ campaign.id }}</code> · captured
            {{ fmtDate(campaign.createdAt) }}
            <template v-if="campaign.sentAt"> · pushed {{ fmtDate(campaign.sentAt) }}</template>
            <template v-else-if="campaign.scheduledAt"> · scheduled for {{ fmtDate(campaign.scheduledAt) }}</template>
          </p>

          <div v-if="campaign.notSentReason === 'dead_link'" class="banner warn" data-testid="not-sent">
            Not sent: the page was not found
          </div>
          <div v-if="cancelNote" ref="noteEl" class="banner" :class="cancelNote.ok ? 'ok' : 'err'" role="status" data-testid="cancel-note">
            {{ cancelNote.text }}
          </div>

          <div v-if="campaign.url" class="link-block" data-testid="push-link">
            <span class="muted link-label">Link</span>
            <p class="link-url">{{ campaign.url }}</p>
            <div class="link-actions">
              <a v-if="href" class="btn btn-mini" :href="href" target="_blank" rel="noopener">Open</a>
              <button type="button" class="btn btn-mini" @click="copyLink">Copy</button>
              <span class="muted link-note" role="status">{{ copyNote }}</span>
            </div>
          </div>

          <div class="metrics-grid">
            <div v-for="s in summary" :key="s.label" class="metric-tile">
              <div class="metric-label">{{ s.label }}</div>
              <div class="metric-value" :class="{ 'status-word': s.label === 'Status' }">{{ s.value }}</div>
            </div>
          </div>

          <div class="form-row" style="margin-top: 16px">
            <span class="muted" style="font-size: 12px">Source</span>
            <div>
              <template v-if="campaign.createdBy">
                <strong>Manual</strong> — {{ campaign.createdBy.email }}
                <span class="role-badge" :class="campaign.createdBy.role.toLowerCase()">
                  {{ campaign.createdBy.role }}
                </span>
              </template>
              <span v-else><strong>Automatic</strong> <span class="muted">(pacer / system)</span></span>
            </div>
          </div>

          <h3 v-if="canSeeAudit" style="margin: 16px 0 8px; font-size: 14px">Audit log for this campaign</h3>
          <div v-if="canSeeAudit" class="audit-list">
            <div v-if="audit.length === 0" class="muted" style="font-size: 12px">
              No audit rows yet for this campaign.
            </div>
            <div v-for="a in audit" :key="a.id" class="audit-row">
              <div class="audit-row-head">
                <code style="font-size: 11px">{{ a.action }}</code>
                <span class="muted" style="font-size: 11px">{{ fmtDate(a.createdAt) }}</span>
              </div>
              <div class="audit-row-actor muted" style="font-size: 12px">
                {{ a.user ? a.user.email : 'system / bearer' }}
              </div>
              <pre class="audit-meta">{{ JSON.stringify(a.metadata, null, 2) }}</pre>
            </div>
          </div>

          <div class="modal-actions">
            <button v-if="cancellable" type="button" class="btn btn-danger cancel-push" @click="confirmingCancel = true">
              Cancel scheduled push
            </button>
            <button class="btn" @click="emit('close')">Close</button>
          </div>
        </template>
      </div>
    </div>
  </Teleport>

  <ConfirmPush
    v-if="confirmingCancel && campaign"
    :title="campaign.title"
    :busy="cancelling"
    heading="Cancel this scheduled push?"
    :detail="`It is set for ${fmtDate(campaign.scheduledAt)}. Once cancelled it will not be sent, and this cannot be undone.`"
    cancel-label="Keep it scheduled"
    confirm-label="Don't send it"
    busy-label="Cancelling…"
    @confirm="cancelPush"
    @cancel="confirmingCancel = false"
  />
</template>

<style scoped>
/* A word, not a figure: SCHEDULED and CANCELLED must fit the same tile as a number. */
.metric-value.status-word {
  font-size: 15px;
}
.link-block {
  margin: 0 0 16px;
}
.link-label {
  font-size: 12px;
}
/* The whole address, wrapping anywhere: the doubled and wrong-host links this is here to show must be readable end to end. */
.link-url {
  margin: 2px 0 8px;
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.link-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.link-actions a.btn {
  text-decoration: none;
}
.link-note {
  font-size: 12px;
}
.cancel-push {
  margin-right: auto;
}
@media (max-width: 720px) {
  .link-actions .btn {
    min-height: 44px;
    min-width: 88px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
}
</style>
