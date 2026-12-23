import cron from 'node-cron';
import Parser from 'rss-parser';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { safeErrorLog } from '../lib/httpErrors';
import { dispatchCampaign, type CampaignInput, type DispatchResult } from './send';
import { classify, isJobPost, topicFromCategories } from './classify';
import { scheduleCron } from '../lib/lifecycle';

type FeedItem = Parser.Item & { categories?: string[] };
type FeedOutput = { items: FeedItem[] };

export type Fetcher = (url: string) => Promise<FeedOutput>;
export type Dispatcher = (input: CampaignInput) => Promise<DispatchResult>;

export type FeedConfig = { topic: string; url: string };

export type SendMode = 'capture_only' | 'live';

export type PollDeps = {
  feedUrl?: string;
  topic?: string;
  fetcher?: Fetcher;
  dispatcher?: Dispatcher;
  portal?: string;
  mode?: SendMode;
  /** Override env.rss.editorialFilter (Stage 1). Defaults to the env value. */
  editorialFilter?: boolean;
  /** Override env.pacer.enabled (Stage 2). Defaults to the env value. */
  pacerEnabled?: boolean;
  /** Override env.duplicateTitleGuard.enabled. Defaults to the env value. */
  duplicateGuard?: boolean;
  /** Override env.duplicateTitleGuard.windowHours. Defaults to the env value. */
  duplicateWindowHours?: number;
};

export type PollResult = {
  topic: string;
  feedUrl: string;
  itemsFound: number;
  alreadySeen: number;
  newItems: number;
  sent: number;
  captured: number;
  /** Classified non-QUALIFIED and held as DRAFT (editorial filter, live mode). */
  held: number;
  /** Re-routed to REVIEW because the same headline was captured recently. */
  duplicates: number;
  errors: number;
  durationMs: number;
  mode: SendMode;
};

export type PollAllResult = {
  feeds: PollResult[];
  totals: Omit<PollResult, 'topic' | 'feedUrl' | 'mode'>;
};

const defaultParser = new Parser();
const defaultFetcher: Fetcher = (url) => defaultParser.parseURL(url) as Promise<FeedOutput>;

/**
 * Normalise a headline for duplicate detection: drop the `[Read Order]`-style
 * trailing tags the desk appends inconsistently between two copies of the same
 * story, fold punctuation/case/whitespace. Two posts of the same article
 * normalise identically even when their slugs and ids differ.
 */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function trimDescription(item: FeedItem, max = 140): string {
  const raw =
    item.contentSnippet ||
    (item.content ?? (item as { description?: string }).description ?? '').replace(/<[^>]+>/g, '');
  const s = raw.replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return s.slice(0, max - 1).trimEnd() + '…';
}

function pickGuid(item: FeedItem): string | null {
  const g = (item.guid ?? item.link ?? '').toString().trim();
  return g || null;
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

function resolveFeedConfig(deps: PollDeps): FeedConfig {
  if (deps.feedUrl && deps.topic) return { topic: deps.topic, url: deps.feedUrl };
  if (deps.feedUrl) {
    const match = env.rss.feeds.find((f) => f.url === deps.feedUrl);
    if (!match) {
      throw new Error(
        `pollOnce: no topic provided and feedUrl ${deps.feedUrl} is not in env.rss.feeds`,
      );
    }
    return match;
  }
  if (env.rss.feeds.length === 0) {
    throw new Error('pollOnce: no feedUrl provided and env.rss.feeds is empty');
  }
  return env.rss.feeds[0];
}

export async function pollOnce(deps: PollDeps = {}): Promise<PollResult> {
  const { topic, url: feedUrl } = resolveFeedConfig(deps);
  const fetcher = deps.fetcher ?? defaultFetcher;
  const dispatcher = deps.dispatcher ?? dispatchCampaign;
  const portal = deps.portal ?? env.rss.portal;
  const mode = deps.mode ?? env.send.mode;
  const editorialFilter = deps.editorialFilter ?? env.rss.editorialFilter;
  const pacerEnabled = deps.pacerEnabled ?? env.pacer.enabled;
  const duplicateGuard = deps.duplicateGuard ?? env.duplicateTitleGuard.enabled;
  const duplicateWindowHours =
    deps.duplicateWindowHours ?? env.duplicateTitleGuard.windowHours;
  const startedAt = Date.now();

  let itemsFound = 0;
  let alreadySeen = 0;
  let newItems = 0;
  let sent = 0;
  let captured = 0;
  let held = 0;
  let duplicates = 0;
  let errors = 0;

  try {
    const feed = await fetcher(feedUrl);
    const items = (feed.items ?? []).filter((it) => it.title && it.link && pickGuid(it));
    itemsFound = items.length;
    const guids = items.map((it) => pickGuid(it)!);

    // GUID-only dedupe: an article that ANY feed has already claimed is
    // already in the DB regardless of which feed first saw it. Skip those.
    const seen = await prisma.feedItem.findMany({
      where: { guid: { in: guids } },
      select: { guid: true },
    });
    const seenSet = new Set(seen.map((s) => s.guid));
    alreadySeen = seenSet.size;
    const fresh = items.filter((it) => !seenSet.has(pickGuid(it)!));

    // Duplicate-title guard: the set of headlines already captured inside the
    // window, normalised. Loaded once per tick (only when there is something
    // fresh to check) and topped up as this tick captures, so two copies
    // arriving in the SAME tick are caught too.
    const recentTitles = new Set<string>();
    if (duplicateGuard && fresh.length > 0) {
      const since = new Date(Date.now() - duplicateWindowHours * 60 * 60 * 1000);
      const rows = await prisma.campaign.findMany({
        where: { portal, createdAt: { gte: since }, status: { not: 'CANCELLED' } }, // a cancelled push never went out
        select: { title: true },
      });
      for (const r of rows) recentTitles.add(normalizeTitle(r.title));
    }

    for (const item of fresh) {
      const guid = pickGuid(item)!;
      let claim;
      try {
        claim = await prisma.feedItem.create({ data: { feedUrl, guid } });
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          // Another feed (or this feed mid-tick) just claimed the same guid.
          alreadySeen++;
          continue;
        }
        errors++;
        // eslint-disable-next-line no-console
        console.error('[rss] failed to claim feed item', { topic, guid, err: safeErrorLog(err, { stack: true }) });
        continue;
      }
      newItems++;

      // Editorial classification by title (SEND_PACING_PLAN.md Stage 1).
      // Stamped on every item for ranking/analytics, regardless of the filter.
      const title = item.title!.trim();
      const categories = (item.categories ?? []).map((x) => String(x).trim()).filter(Boolean);
      const c = classify(title);

      // Derive the topic from the article's own RSS <category> tags, so an item
      // pulled from the master /feed gets the same topic a section feed would
      // (e.g. "Income Tax" → income-tax); fall back to this feed's configured topic.
      const articleTopic = topicFromCategories(categories) ?? topic;

      // Job/recruitment posts target ALL subscribers — there is no "jobs" topic
      // to opt into, and they're broadly relevant. They're REVIEW-gated either
      // way, so an editor still decides before anything sends.
      const jobPost = articleTopic === 'jobs' || isJobPost(title);

      // A headline we already captured inside the window is a republished copy,
      // not new news. Hold it for an editor rather than auto-pushing the same
      // story twice — and never silently drop it, since some headlines (the
      // weekly Round-Up) legitimately recur.
      const normalized = normalizeTitle(title);
      const isDuplicate = duplicateGuard && recentTitles.has(normalized);
      if (duplicateGuard) recentTitles.add(normalized);
      if (isDuplicate) {
        duplicates++;
        // eslint-disable-next-line no-console
        console.log(
          `[rss] duplicate headline within ${duplicateWindowHours}h → REVIEW: "${title}"`,
        );
      }
      const sendQueue = isDuplicate ? 'REVIEW' : c.queue;

      const input: CampaignInput = {
        portal,
        title,
        body: trimDescription(item),
        url: item.link!.trim(),
        target: jobPost ? { type: 'all' } : { type: 'topics', topics: [articleTopic] },
        breaking: false,
        sendQueue,
        authority: c.authority,
        categories,
      };

      // Dispatch only in `live` mode. With the editorial filter off, live mode
      // dispatches everything (legacy). With it on:
      //   - QUALIFIED sends immediately ONLY when the pacer is off (Stage-1
      //     interim); when the pacer is on, QUALIFIED is captured as DRAFT and
      //     released later by the pacer on its slot schedule (Stage 2).
      //   - FALLBACK / REVIEW are always captured as DRAFT and held.
      // capture_only never dispatches.
      const shouldSend =
        mode === 'live' &&
        (!editorialFilter ? true : sendQueue === 'QUALIFIED' && !pacerEnabled);

      if (!shouldSend) {
        // Write the Campaign as DRAFT and link the FeedItem, but skip dispatch.
        // (capture_only mode, or the editorial filter holding a non-qualified
        // item.) The classifier decision is persisted for the pacer/review queue.
        try {
          const campaign = await prisma.campaign.create({
            data: {
              portal: input.portal,
              title: input.title,
              body: input.body,
              url: input.url,
              icon: input.icon ?? null,
              target: input.target as object,
              status: 'DRAFT',
              sendQueue: input.sendQueue ?? null,
              authority: input.authority ?? null,
              categories: input.categories ?? [],
            },
          });
          await prisma.feedItem.update({
            where: { id: claim.id },
            data: { campaignId: campaign.id },
          });
          if (mode === 'capture_only') captured++;
          else held++;
        } catch (err) {
          errors++;
          // eslint-disable-next-line no-console
          console.error('[rss] capture failed; feed item kept to prevent re-capture', {
            topic,
            guid,
            feedItemId: claim.id,
            err: safeErrorLog(err, { stack: true }),
          });
        }
        continue;
      }

      try {
        const result = await dispatcher(input);
        await prisma.feedItem.update({
          where: { id: claim.id },
          data: { campaignId: result.campaignId },
        });
        sent++;
      } catch (err) {
        errors++;
        // eslint-disable-next-line no-console
        console.error('[rss] dispatch failed; feed item kept to prevent re-send', {
          topic,
          guid,
          feedItemId: claim.id,
          err: safeErrorLog(err, { stack: true }),
        });
      }
    }
  } catch (err) {
    errors++;
    // eslint-disable-next-line no-console
    console.error('[rss] poll failed', { topic, feedUrl, err: safeErrorLog(err, { stack: true }) });
  }

  const durationMs = Date.now() - startedAt;
  // eslint-disable-next-line no-console
  console.log(
    `[rss] poll topic=${topic} feed=${feedUrl} mode=${mode} filter=${editorialFilter} items=${itemsFound} alreadySeen=${alreadySeen} new=${newItems} sent=${sent} captured=${captured} held=${held} duplicates=${duplicates} errors=${errors} ms=${durationMs}`,
  );
  return { topic, feedUrl, itemsFound, alreadySeen, newItems, sent, captured, held, duplicates, errors, durationMs, mode };
}

export async function pollAllFeeds(
  deps: Omit<PollDeps, 'feedUrl' | 'topic'> = {},
  feeds: FeedConfig[] = env.rss.feeds,
): Promise<PollAllResult> {
  const startedAt = Date.now();
  const results: PollResult[] = [];
  // Sequential — gentler on the source, the DB, and easier to read in logs.
  // Six feeds × ~1 s each is well under the 5-minute cron window.
  for (const feed of feeds) {
    const r = await pollOnce({ ...deps, feedUrl: feed.url, topic: feed.topic });
    results.push(r);
  }
  const totals = {
    itemsFound: results.reduce((s, r) => s + r.itemsFound, 0),
    alreadySeen: results.reduce((s, r) => s + r.alreadySeen, 0),
    newItems: results.reduce((s, r) => s + r.newItems, 0),
    sent: results.reduce((s, r) => s + r.sent, 0),
    captured: results.reduce((s, r) => s + r.captured, 0),
    held: results.reduce((s, r) => s + r.held, 0),
    duplicates: results.reduce((s, r) => s + r.duplicates, 0),
    errors: results.reduce((s, r) => s + r.errors, 0),
    durationMs: Date.now() - startedAt,
  };
  // eslint-disable-next-line no-console
  console.log(
    `[rss] tick complete feeds=${results.length} items=${totals.itemsFound} alreadySeen=${totals.alreadySeen} new=${totals.newItems} sent=${totals.sent} captured=${totals.captured} held=${totals.held} duplicates=${totals.duplicates} errors=${totals.errors} ms=${totals.durationMs}`,
  );
  return { feeds: results, totals };
}

let isPolling = false;

export function startPoller(): void {
  if (!env.rss.enabled) {
    // eslint-disable-next-line no-console
    console.log('[rss] disabled (set RSS_ENABLED=true to start)');
    return;
  }
  if (!cron.validate(env.rss.cron)) {
    throw new Error(`Invalid RSS_POLL_CRON: ${env.rss.cron}`);
  }
  if (env.rss.feeds.length === 0) {
    // eslint-disable-next-line no-console
    console.warn('[rss] no feeds configured — set RSS_FEED_<TOPIC>=<url> vars');
    return;
  }
  scheduleCron(
    env.rss.cron,
    async () => {
      if (isPolling) {
        // eslint-disable-next-line no-console
        console.log('[rss] previous tick still running, skipping');
        return;
      }
      isPolling = true;
      try {
        await pollAllFeeds();
      } finally {
        isPolling = false;
      }
    },
    { timezone: env.rss.tz },
  );
  const summary = env.rss.feeds.map((f) => `${f.topic} → ${f.url}`).join('\n  ');
  // eslint-disable-next-line no-console
  console.log(
    `[rss] poller scheduled cron="${env.rss.cron}" tz=${env.rss.tz}\n  ${summary}`,
  );
}
