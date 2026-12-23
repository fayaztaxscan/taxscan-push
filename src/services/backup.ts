/**
 * Off-platform disaster copy: gzipped NDJSON of the irreplaceable tables,
 * uploaded to S3-compatible object storage (Cloudflare R2).
 *
 * WHAT THIS PROTECTS THAT RAILWAY'S VOLUME BACKUPS DO NOT
 * Railway's snapshots are copy-on-write — they share blocks with the live
 * volume, "wiping a volume deletes all backups", and they restore only back
 * into the same Railway project. They are a rollback. This is the copy that
 * survives losing Railway, which on 2026-09-01 stopped every project on the
 * workspace for 2.5 days over an unpaid invoice, with the data healthy and
 * completely unreachable (it could not even be dumped).
 *
 * ⚠️ A RESTORE ALSO NEEDS THE VAPID KEYPAIR, WHICH IS NOT IN HERE AND MUST
 * NEVER BE. Push subscriptions are cryptographically bound to it, so these
 * rows are inert without it — see docs/BACKUPS.md. Keys belong in a password
 * manager, not in an object store next to the data they protect.
 *
 * Format is deliberately boring: one JSON object per line, preceded by a
 * header line. It restores with scripts/restore-backup.ts, with `psql`, or by
 * hand — a backup you can only read with the software that failed is not a
 * backup.
 */

import { gzipSync } from 'node:zlib';
import cron from 'node-cron';
import type { BackupRun } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { deleteObject, isR2Configured, listObjects, putObject, type R2Config } from '../lib/r2';
import { safeErrorLog } from '../lib/httpErrors';
import { scheduleCron } from '../lib/lifecycle';

/**
 * The tables that go in, and the reasoning for each. Order matters on restore:
 * the push tables have no foreign key onto each other (Campaign is referenced
 * by Event, which is NOT exported, so campaigns come first anyway); the digest
 * tables do, see the end of the list. DigestItem.campaignId points at Campaign,
 * which is restored earlier.
 *
 * DELIBERATELY EXCLUDED:
 * - `Event` (1.2 GB, 86% of the database) — delivery history. Losing it costs
 *   reporting depth, nothing operational, and including it would turn a 3 MB
 *   export into a gigabyte.
 * - `ArticleReadStat` / `ArticleSurfaceStat` (170 MB) — mirrors of GA and
 *   Search Console. Re-fetchable from the source; both syncs backfill.
 * - `CmsArticleView` — a mirror of the CMS's Feed 2 (article views by IST day).
 *   Re-fetchable: the CMS keeps history from 2026-09-28 and `npm run cms-views:backfill` reloads it.
 * - `GaReadsReport` / `ReportEmailRun` / `BackupRun` — derived caches and run
 *   logs; they rebuild themselves.
 * - `UserSession` / `UserInvite` — short-lived by design. Restoring sessions
 *   would resurrect logins that should have died with the incident.
 * - `StaffPushSubscription` (digest task 14) — staff members' own notification
 *   devices. A few rows, and worthless without the VAPID private key; after a
 *   restore each approver taps "Notify me on this device" once. Keeping push
 *   endpoints out of the R2 copy is also one less credential-like value off-site.
 * - `LinkedInToken` (brief 2026-11-02-linkedin-token-refresh) — the renewed LinkedIn access token, ENCRYPTED. A credential,
 *   and useless without LINKEDIN_TOKEN_KEY; after a restore the env token is used and the next daily renewal re-creates the row.
 * - `AuditLog` — append-only compliance record with its own retention sweeper
 *   and an immutability trigger. Re-inserting it elsewhere would misrepresent
 *   when those rows were written.
 *
 * Restore order = this list's order: DigestAdImage before DigestAd, DigestRun →
 * DigestSend → DigestItem / DigestAdPlacement (FKs onto send and ad).
 */
export const BACKUP_TABLES = [
  // The entire reason this exists. endpoint + p256dh + auth is exactly what
  // web-push needs, so these rows resume sending on any host — given the keys.
  'Subscriber',
  // Logins, so a restored deployment is usable instead of just populated.
  'User',
  // The report-only email list; tiny and not reconstructible from anywhere.
  'ReportRecipient',
  // Push history — and what the Campaigns screen and coverage reports read.
  'Campaign',
  // The GUID dedupe ledger. WITHOUT THIS a restored system treats every
  // article in the feeds as new and re-pushes articles subscribers already
  // received. It is small and it prevents a very loud failure.
  'FeedItem',
  // Lifetime counts of Event rows the retention sweeper has deleted. A few
  // rows, and they cannot be re-derived once the rows are gone.
  'EventRollup',
  // The exact daily audience history (active, gains by source, expiries; brief 2026-12-03-subscriber-daily-snapshot).
  // One row per day, ~365 a year. Cannot be rebuilt afterwards: a Subscriber row only knows the present and EXPIRED rows
  // are not in this export. No foreign key. Added without a format bump: the restore reads rows by `_table` and a file
  // without these lines (any v1 or v2 file from before) simply restores nothing for it.
  'SubscriberDailySnapshot',

  // ---- Email digest (design §3 "Backup", task 11). Order = restore order (FKs). ----
  // Who must NOT be mailed. An opt-out cannot be re-derived after a disaster, and
  // re-mailing someone who unsubscribed is the one failure this table exists to
  // prevent. Holds addresses: this file is personal data (as Subscriber already is).
  'EmailSuppression',
  // Creative work: templates and house ads cannot be re-derived either.
  'DigestTemplate',
  // Ad creatives WITH their bytes (base64 in the NDJSON). Each is ≤ 150 KB by
  // validation, so ~200 KB base64; a pool of a few dozen adds a few MB, which is
  // the price of a restore that can still draw every ad. Must precede DigestAd.
  'DigestAdImage',
  // Single-value digest settings (the default story picture's image id). After DigestAdImage; no FK.
  'DigestSetting',
  'DigestAd',
  // The run ledger: history, each past variant's provider campaign id and the
  // frozen html (≤ 30 days × 2 × ~50 KB, gzips ~10×). DigestItem is the 90-day
  // articleKey dedupe and the roll-forward source: without it yesterday's
  // stories come back. NOTE: the ledger does NOT prevent a same-day second
  // digest — this 02:20 export never holds today's run (built 06:30). What does
  // is the provider: campaign names are fixed per portal + date + audience and
  // the runner looks the name up in Mailercloud before every first create,
  // adopting what it finds (`lookupThenCreate` in digest/runner.ts). After a
  // restore keep DIGEST_ENABLED/DIGEST_SEND_LIVE off until someone has checked
  // Mailercloud for today's campaign (docs/BACKUPS.md).
  'DigestRun',
  // "Send to other lists": the allowed lists and the once-a-day ledger (after DigestRun, which a send points at).
  'DigestAllowedList',
  'DigestListSend',
  'DigestListSendList',
  'DigestSend',
  'DigestItem',
  // Ad rotation (least recently placed) and the per-ad report. Small.
  'DigestAdPlacement',
  // The live half of every digest statistic (rolled + live) and the webhook
  // proof. Hashes only, no addresses; ≤ 90 days by the retention fold.
  'EmailEvent',
] as const;

export type BackupTable = (typeof BACKUP_TABLES)[number];

export type BackupResult = {
  objectKey: string | null;
  rows: number;
  bytes: number;
  tables: Record<string, number>;
};

/**
 * Per-table row filter. Only `Subscriber` has one.
 *
 * EXPIRED subscribers are excluded, and this is safe rather than merely small:
 * a row expires when the push service answers 404/410, which means that
 * endpoint has been PERMANENTLY retired and can never be presented again — so
 * the row can never be revived. (The other path, /api/unsubscribe, has fired
 * exactly once in the platform's history.) And even in that case nothing is
 * lost: /api/subscribe upserts on endpoint, so a returning endpoint with no
 * row simply creates a fresh ACTIVE one — the same outcome.
 *
 * What it buys: ~72% of the rows and ~70% of the file, and we stop carrying
 * thousands of dead push endpoints, which are personal data with no remaining
 * purpose.
 *
 * `not: 'EXPIRED'` rather than `equals: 'ACTIVE'` deliberately — a status added
 * later should be backed up by default, not silently dropped.
 */
function whereFor(table: BackupTable): Record<string, unknown> | undefined {
  return table === 'Subscriber' ? { status: { not: 'EXPIRED' } } : undefined;
}

/** Prisma delegates keyed by the table name, so the list above drives the export. */
function delegateFor(table: BackupTable) {
  switch (table) {
    case 'Subscriber':
      return prisma.subscriber;
    case 'User':
      return prisma.user;
    case 'ReportRecipient':
      return prisma.reportRecipient;
    case 'Campaign':
      return prisma.campaign;
    case 'FeedItem':
      return prisma.feedItem;
    case 'EventRollup':
      return prisma.eventRollup;
    case 'SubscriberDailySnapshot':
      return prisma.subscriberDailySnapshot;
    case 'EmailSuppression':
      return prisma.emailSuppression;
    case 'DigestTemplate':
      return prisma.digestTemplate;
    case 'DigestAdImage':
      return prisma.digestAdImage;
    case 'DigestSetting':
      return prisma.digestSetting;
    case 'DigestAd':
      return prisma.digestAd;
    case 'DigestRun':
      return prisma.digestRun;
    case 'DigestAllowedList':
      return prisma.digestAllowedList;
    case 'DigestListSend':
      return prisma.digestListSend;
    case 'DigestListSendList':
      return prisma.digestListSendList;
    case 'DigestSend':
      return prisma.digestSend;
    case 'DigestItem':
      return prisma.digestItem;
    case 'DigestAdPlacement':
      return prisma.digestAdPlacement;
    case 'EmailEvent':
      return prisma.emailEvent;
  }
}

/**
 * JSON for one row. Binary columns (DigestAdImage.bytes) become `{"$base64": "…"}`;
 * `JSON.stringify` of a Uint8Array would otherwise write one key per byte. The
 * restore script turns them back into bytes.
 */
export function rowJson(table: BackupTable, row: Record<string, unknown>): string {
  return JSON.stringify({ _table: table, ...row }, (_k, v: unknown) =>
    v instanceof Uint8Array ? { $base64: Buffer.from(v).toString('base64') } : v,
  );
}

export function r2ConfigFromEnv(): R2Config {
  return {
    accountId: env.backup.accountId,
    bucket: env.backup.bucket,
    accessKeyId: env.backup.accessKeyId,
    secretAccessKey: env.backup.secretAccessKey,
    endpoint: env.backup.endpoint || undefined,
  };
}

/**
 * Builds the export as an uncompressed NDJSON buffer.
 *
 * Rows are paged rather than loaded whole: Campaign and FeedItem are only a
 * few thousand today, but an export that quietly starts OOMing years from now
 * is the worst possible time to discover the shortcut.
 */
export async function buildBackup(opts?: { now?: Date }): Promise<{ body: Buffer; result: Omit<BackupResult, 'objectKey'> }> {
  const now = opts?.now ?? new Date();
  const lines: string[] = [];
  const tables: Record<string, number> = {};
  let rows = 0;

  // Header first: enough for a stranger to understand the file without us.
  lines.push(
    JSON.stringify({
      _format: 'taxscan-push-backup',
      // v2 (2026-10-23): the email-digest tables; binary columns as {"$base64": …}.
      version: 2,
      generatedAt: now.toISOString(),
      tables: BACKUP_TABLES,
      // Say so in the file itself: someone restoring years from now should not
      // have to infer why the subscriber count is lower than they expected.
      excludes: 'Subscriber rows with status=EXPIRED (permanently dead endpoints)',
      note:
        'One JSON object per line: {"_table":"<name>", ...row}. Restore with ' +
        'scripts/restore-backup.ts. Push subscriptions are useless without the ' +
        'VAPID keypair, which is deliberately NOT in this file.',
    }),
  );

  for (const table of BACKUP_TABLES) {
    const delegate = delegateFor(table);
    let count = 0;
    let cursor: string | undefined;
    for (;;) {
      const where = whereFor(table);
      const batch: Array<{ id: string }> = await (delegate as { findMany: (a: unknown) => Promise<Array<{ id: string }>> }).findMany({
        take: 1000,
        ...(where ? { where } : {}),
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        orderBy: { id: 'asc' },
      });
      if (batch.length === 0) break;
      for (const row of batch) lines.push(rowJson(table, row as Record<string, unknown>));
      count += batch.length;
      cursor = batch[batch.length - 1].id;
      if (batch.length < 1000) break;
    }
    tables[table] = count;
    rows += count;
  }

  const body = Buffer.from(lines.join('\n') + '\n', 'utf8');
  return { body, result: { rows, bytes: body.length, tables } };
}

/** `taxscan-push/2026/2026-09-08T06-55-00Z.ndjson.gz` — sorts chronologically. */
export function objectKeyFor(now: Date, prefix: string): string {
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-');
  return `${prefix}/${now.getUTCFullYear()}/${stamp}.ndjson.gz`;
}

/**
 * Deletes exports older than `keepDays`. Runs only AFTER a successful upload,
 * so a broken export can never prune the good copies that precede it.
 */
export async function pruneOldBackups(cfg: R2Config, prefix: string, keepDays: number, now: Date): Promise<number> {
  if (keepDays <= 0) return 0;
  const cutoff = now.getTime() - keepDays * 24 * 60 * 60 * 1000;
  const keys = await listObjects(cfg, `${prefix}/`);
  let deleted = 0;
  for (const key of keys) {
    const m = key.match(/(\d{4}-\d{2}-\d{2})T/);
    if (!m) continue; // Not ours, or hand-uploaded — leave it alone.
    if (Date.parse(`${m[1]}T00:00:00Z`) < cutoff) {
      await deleteObject(cfg, key);
      deleted += 1;
    }
  }
  return deleted;
}

/** The newest run, or null before the first one. */
export async function lastBackupRun(): Promise<BackupRun | null> {
  return prisma.backupRun.findFirst({ orderBy: { ranAt: 'desc' } });
}

/** A daily job: two missed runs in a row (no run for 50 hours) is the signal. */
export const BACKUP_STALE_AFTER_MS = 50 * 60 * 60 * 1000;

export type BackupStatus = { enabled: false; overdue: false; lastRun: null } | { enabled: true; overdue: boolean; lastRun: BackupRun | null };

/**
 * THE one "is the off-site copy healthy?" read: `GET /api/backup-status` and the Today screen (brief 2026-12-03-today-screen)
 * both answer from it. `overdue` = no run at all, or the newest is older than 50 hours. A failed newest run is `lastRun.ok === false`.
 */
export async function backupStatus(now: Date = new Date(), enabled: boolean = env.backup.enabled): Promise<BackupStatus> {
  if (!enabled) return { enabled: false, overdue: false, lastRun: null };
  const run = await lastBackupRun();
  return { enabled: true, overdue: !run || now.getTime() - run.ranAt.getTime() > BACKUP_STALE_AFTER_MS, lastRun: run };
}

/**
 * Builds, uploads and records one backup. Records the run whether it succeeded
 * or not — a failed backup that leaves no trace is exactly the hole this whole
 * change set exists to close.
 */
export async function runBackup(opts?: {
  now?: Date;
  cfg?: R2Config;
  upload?: (key: string, body: Buffer) => Promise<void>;
  record?: boolean;
}): Promise<BackupResult> {
  const now = opts?.now ?? new Date();
  const cfg = opts?.cfg ?? r2ConfigFromEnv();
  const upload = opts?.upload ?? ((key: string, body: Buffer) => putObject(cfg, key, body));

  let objectKey: string | null = null;
  let built: Awaited<ReturnType<typeof buildBackup>> | null = null;
  try {
    built = await buildBackup({ now });
    const gz = gzipSync(built.body, { level: 9 });
    objectKey = objectKeyFor(now, env.backup.prefix);
    await upload(objectKey, gz);

    if (opts?.record !== false) {
      await recordRun({ ranAt: now, objectKey, rows: built.result.rows, bytes: gz.length, tables: built.result.tables, ok: true, error: null });
    }
    return { objectKey, rows: built.result.rows, bytes: gz.length, tables: built.result.tables };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (opts?.record !== false) {
      await recordRun({
        ranAt: now,
        objectKey: null,
        rows: built?.result.rows ?? 0,
        bytes: 0,
        tables: built?.result.tables ?? {},
        ok: false,
        error: message,
      });
    }
    throw e;
  }
}

async function recordRun(input: {
  ranAt: Date;
  objectKey: string | null;
  rows: number;
  bytes: number;
  tables: Record<string, number>;
  ok: boolean;
  error: string | null;
}): Promise<void> {
  try {
    await prisma.backupRun.create({ data: { ...input, error: input.error ? input.error.slice(0, 500) : null } });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[backup] could not record the run', safeErrorLog(e, { stack: true }));
  }
}

let started = false;

export function startBackupCron(): void {
  if (!env.backup.enabled) {
    // eslint-disable-next-line no-console
    console.log('[backup] disabled (set BACKUP_ENABLED=true to start)');
    return;
  }
  const cfg = r2ConfigFromEnv();
  if (!isR2Configured(cfg)) {
    // eslint-disable-next-line no-console
    console.warn('[backup] R2 not configured (R2_BUCKET / R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY) — not started');
    return;
  }
  if (!cron.validate(env.backup.cron)) throw new Error(`Invalid BACKUP_CRON: ${env.backup.cron}`);
  if (started) return;
  started = true;

  const run = async () => {
    try {
      const r = await runBackup();
      // eslint-disable-next-line no-console
      console.log(
        `[backup] uploaded key=${r.objectKey} rows=${r.rows} bytes=${r.bytes} subscribers=${r.tables.Subscriber ?? 0}`,
      );
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[backup] FAILED — the off-platform copy is now stale', safeErrorLog(e, { stack: true }));
      return; // Nothing was written, so there is nothing to prune.
    }

    // Pruning is housekeeping, NOT protection, and is deliberately outside the
    // block above: on 2026-09-08 a failing prune made a perfectly good backup
    // log "FAILED — the off-platform copy is now stale", which is the opposite
    // of what had happened. A tidying error must never read as data loss.
    try {
      const pruned = await pruneOldBackups(r2ConfigFromEnv(), env.backup.prefix, env.backup.keepDays, new Date());
      if (pruned) {
        // eslint-disable-next-line no-console
        console.log(`[backup] pruned ${pruned} object(s) older than ${env.backup.keepDays}d`);
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(
        `[backup] copy uploaded fine, but pruning failed — retention (${env.backup.keepDays}d) was not enforced this run`,
        safeErrorLog(e, { stack: true }),
      );
    }
  };

  scheduleCron(env.backup.cron, () => run(), { timezone: env.rss.tz });
  // eslint-disable-next-line no-console
  console.log(`[backup] scheduled cron="${env.backup.cron}" bucket=${env.backup.bucket} keep=${env.backup.keepDays}d`);
}
