import { randomBytes } from 'crypto';
import { env } from '../../lib/env';
import { campaignNameKey, type CampaignReport, type CampaignStatus, type DigestSender, type DraftInput, type SegmentInput } from './sender';
import type { TagClient } from './newsletterTag';

/**
 * LOCAL-ONLY in-memory DigestSender. Wired by `src/index.ts` only when
 * `E2E_MOCK_SENDER=true` (the same switch that replaces web-push with a fake
 * for local and end-to-end runs), and by `scripts/seed-digest-sample.ts`.
 * It makes no network call and contacts nobody: drafts get a fake id,
 * "schedule" marks it accepted, status reports SENT with the counts below.
 * Never set E2E_MOCK_SENDER in production.
 */
export function createMockDigestSender(): DigestSender {
  const campaigns = new Map<string, { name: string; scheduled: boolean }>();
  // "Send to other lists": two sample lists; a segment reads "pending" once, then ready.
  const lists = [
    { id: 'mock-list-ca', name: 'CA', contactCount: 24_500 },
    { id: 'mock-list-icai', name: 'ICAI Directory', contactCount: 18_200 },
  ];
  const segments = new Map<string, { input: SegmentInput; reads: number }>();
  return {
    async health() {},
    async createDraft(_input: DraftInput) {
      const campaignId = `mock-${randomBytes(6).toString('hex')}`;
      campaigns.set(campaignId, { name: _input.name, scheduled: false });
      return { campaignId };
    },
    async updateSubject() {},
    async schedule(campaignId: string) {
      campaigns.set(campaignId, { name: campaigns.get(campaignId)?.name ?? '', scheduled: true });
    },
    async status(campaignId: string): Promise<CampaignStatus> {
      const c = campaigns.get(campaignId);
      return c?.scheduled ? { state: 'SENT', targeted: 120, reached: 118 } : { state: 'DRAFT', targeted: null, reached: null };
    },
    async report(): Promise<CampaignReport> {
      return { opens: null, clicks: null };
    },
    async testSend() {},
    async findCampaignByName(name: string) {
      const hit = [...campaigns].find(([, c]) => campaignNameKey(c.name) === campaignNameKey(name));
      return hit ? { campaignId: hit[0] } : null;
    },
    async searchLists() {
      return lists;
    },
    async findSegmentByName(name: string) {
      const hit = [...segments].find(([, s]) => s.input.name === name);
      return hit ? { segmentId: hit[0] } : null;
    },
    async createSegment(input: SegmentInput) {
      const segmentId = `mock-seg-${randomBytes(4).toString('hex')}`;
      segments.set(segmentId, { input, reads: 0 });
      return { segmentId };
    },
    async updateSegment(segmentId: string, input: SegmentInput) {
      segments.set(segmentId, { input, reads: 0 });
    },
    async getSegment(segmentId: string) {
      const s = segments.get(segmentId) ?? { input: { name: '', lists: [], rules: [] }, reads: 0 };
      s.reads += 1;
      const ready = s.reads > 2;
      const count = lists.filter((l) => s.input.lists.includes(l.name)).reduce((n, l) => n + l.contactCount, 0);
      return {
        match: 'all',
        lists: s.input.lists,
        rules: s.input.rules.map((r) => ({ filterType: r.filter_type, operator: r.operator })),
        countStatus: ready ? ('ready' as const) : ('pending' as const),
        activeCount: ready ? count : 0,
      };
    },
    async listReport() {
      return { sent: 118, bounces: 1, unsubscribes: 0, complaints: 0 };
    },
  };
}

/** LOCAL-ONLY stand-in for the contact client's newsletter reads and tag writes (same switch as above). */
export function createMockTagClient(newsletterListId: string = env.digest.newsletterListId, tagId: string = env.audience.mailercloud.tagNewsletter): TagClient {
  return {
    async listTags() {
      return [{ id: tagId, name: 'Newsletter (mock)' }];
    },
    async searchListContacts() {
      return [{ email: 'reader@example.org', tags: [], listIds: [newsletterListId] }];
    },
    async putTags() {},
  };
}
