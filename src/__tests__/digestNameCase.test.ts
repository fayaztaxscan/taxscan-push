import { prisma } from '../lib/prisma';
import { parseDigestEnv, type DigestEnv } from '../lib/env';
import { advanceRun, ensureRun } from '../services/digest/runner';
import { createMailercloudSender } from '../services/digest/mailercloud';
import { FakeMailercloud, titleCaseName } from './digestMailercloudFake';
import { placeholderContent } from './digestPlaceholderContent';

/**
 * Brief 2026-12-23-mailercloud-name-case: Mailercloud saves `TS-DIGEST-…` as `Ts-Digest-…`, so the lookup before a create
 * must find our campaign whatever the capitals. The fake title-cases names as the real account does.
 */

jest.spyOn(console, 'log').mockImplementation(() => undefined);
jest.spyOn(console, 'warn').mockImplementation(() => undefined);

const PORTAL_PREFIX = 'test-digest-case-';
const QUIET = { start: '23:00', end: '07:00' };
const ist = (h: number, min = 0) => new Date(Date.UTC(2026, 9, 23, h, min) - (5 * 60 + 30) * 60 * 1000);

const cfg: DigestEnv = parseDigestEnv({
  DIGEST_ENABLED: 'true',
  DIGEST_SEND_LIVE: 'true',
  DIGEST_APPROVAL_REQUIRED: 'false',
  DIGEST_FREE_LIST_IDS: 'list-free',
  DIGEST_FREE_EXCLUDE_LIST_IDS: 'list-premium',
  DIGEST_PREMIUM_LIST_IDS: 'list-premium',
  DIGEST_POSTAL_ADDRESS: 'Test address, Kochi',
  MAILERCLOUD_API_KEY: 'mc-test-key-0123456789abcdef',
  MAILERCLOUD_SENDER_NAME: 'Taxscan Digest',
  MAILERCLOUD_SENDER_EMAIL: 'digest@news.example.com',
});

let fake: FakeMailercloud;
let n = 0;

beforeEach(async () => {
  fake = await new FakeMailercloud().start();
  // Campaign ids are unique in the database: keep this file's apart from other files' and earlier tests'.
  (fake as unknown as { seq: number }).seq = Math.floor(Math.random() * 1e9);
});

afterEach(async () => {
  await fake.stop();
});

afterAll(async () => {
  await prisma.digestRun.deleteMany({ where: { portal: { startsWith: PORTAL_PREFIX } } });
  await prisma.$disconnect();
});

async function setup() {
  const sender = createMailercloudSender(cfg, { baseV1: fake.base.v1, baseV2: fake.base.v2, timeoutMs: 2000, maxRetries: 0, sleep: async () => undefined });
  const run = await ensureRun({ portal: `${PORTAL_PREFIX}${Date.now()}-${++n}`, now: ist(6, 0), cfg });
  const step = (now: Date) => advanceRun(run.id, 'cron', { sender, now, cfg, quiet: QUIET, buildContent: placeholderContent, alerts: false });
  const sends = () => prisma.digestSend.findMany({ where: { runId: run.id }, orderBy: { audience: 'asc' } });
  return { run, step, sends };
}

const saves = () => fake.to('POST /v2/campaign/save');

describe('campaign names are found whatever the capitals', () => {
  it('the fake title-cases as observed', () => {
    expect(titleCaseName('TS-DIGEST-2026-12-23-PREMIUM')).toBe('Ts-Digest-2026-12-23-Premium');
    expect(titleCaseName('TS-DIGEST-LISTS-2026-12-23-6528ba9a0e')).toBe('Ts-Digest-Lists-2026-12-23-6528Ba9a0e');
  });

  it('a lost create reply: the next tick adopts the same campaign, Free and Premium, one each', async () => {
    const t = await setup();
    fake.script('POST /v2/campaign/save', 'applyThenReset', 'applyThenReset');
    await t.step(ist(6, 30));
    await t.step(ist(6, 45));
    await t.step(ist(7, 30));

    expect(saves()).toHaveLength(2);
    expect(fake.campaigns.size).toBe(2);
    for (const s of await t.sends()) {
      expect(fake.campaigns.get(s.mcCampaignId as string)?.name).toBe(titleCaseName(s.mcCampaignName));
    }
    expect(fake.to('POST /v1/campaign/schedule')).toHaveLength(2);
  });

  it('a campaign already sent under the title-cased name (restore) is adopted and never sent again', async () => {
    const t = await setup();
    await t.step(ist(6, 30));
    for (const c of fake.campaigns.values()) {
      c.status = 'Finished';
      c.summary = { queued_total: 50, sent: 50, opens: 0, clicks: 0 };
    }
    // The restored database knows nothing of them.
    await prisma.digestSend.updateMany({
      where: { runId: t.run.id },
      data: { state: 'PENDING', mcCampaignId: null, createAttemptedAt: null, createSentAt: null, stepClaimedAt: null, nextAttemptAt: null },
    });
    fake.requests.length = 0;
    await t.step(ist(7, 30));
    await t.step(ist(7, 45));

    expect(saves()).toHaveLength(0);
    expect(fake.to('POST /v1/campaign/schedule')).toHaveLength(0);
    for (const s of await t.sends()) {
      expect(s.state).toBe('SENT');
      expect(fake.campaigns.get(s.mcCampaignId as string)?.status).toBe('Finished');
    }
  });

  it('two campaigns differing only in capitals are duplicates', async () => {
    const t = await setup();
    const day = 'TS-DIGEST-';
    await t.step(ist(6, 30));
    const [first] = await t.sends();
    expect(first.mcCampaignName.startsWith(day)).toBe(true);
    fake.addCampaign('x').name = first.mcCampaignName.toUpperCase();
    await prisma.digestSend.update({
      where: { id: first.id },
      data: { state: 'PENDING', mcCampaignId: null, createAttemptedAt: null, createSentAt: null, stepClaimedAt: null, nextAttemptAt: null },
    });
    fake.requests.length = 0;
    await t.step(ist(7, 0));

    const after = (await t.sends()).find((s) => s.id === first.id)!;
    expect(after.lastError).toContain('duplicate_name');
    expect(saves()).toHaveLength(0);
  });
});
