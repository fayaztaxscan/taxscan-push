/**
 * The background check (brief 2026-12-03-cms-sso §8; contract §4 "POST /status", §7). Every ~10 minutes, only while SSO is on: ask the CMS
 * who is still active among the linked people who have a LIVE Push session (one request per ≤100, at most 20 a minute). A deactivation
 * ends that person's sessions — password ones too — and, while the CMS says "not active", the password door is closed for them as well
 * (an ADMIN unlink, or a fresh CMS sign-in that the CMS accepts, restores it).
 *
 * "A failure to read is never an answer about a person": a 503, a 429, a timeout, a network error or a body that is not the array we
 * asked for changes NOTHING; one log line, and the next tick asks again. Single-flight. No request at all when nobody qualifies.
 */

import { prisma } from '../../lib/prisma';
import { env } from '../../lib/env';
import { recordAudit } from '../../lib/audit';
import { revokeAllSessionsForUser } from '../../lib/sessions';
import { safeErrorLog } from '../../lib/httpErrors';
import { fetchStatus } from './provider';
import { sweepSsoAttempts } from './flow';
import { scheduleCron } from '../../lib/lifecycle';

export const STATUS_BATCH = 100;
/** 20 requests a minute is the CMS's limit per client; one call every 3.1 s stays under it. */
export const STATUS_MIN_GAP_MS = 3_100;
export const STATUS_CRON = '*/10 * * * *';

export type StatusRun = {
  skipped: 'off' | 'busy' | null;
  /** Linked people with a live session that were asked about. */
  asked: number;
  calls: number;
  deactivated: number;
  /** The first failure's short code, or null. */
  failed: string | null;
};

let running = false;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function runSsoStatusCheck(
  deps: { now?: Date; minGapMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<StatusRun> {
  const run: StatusRun = { skipped: null, asked: 0, calls: 0, deactivated: 0, failed: null };
  if (env.sso.mode === 'off') return { ...run, skipped: 'off' };
  if (running) return { ...run, skipped: 'busy' };
  running = true;
  try {
    const now = deps.now ?? new Date();
    const sleep = deps.sleep ?? defaultSleep;
    const gap = deps.minGapMs ?? STATUS_MIN_GAP_MS;
    const iss = env.sso.issuer;
    const people = await prisma.user.findMany({
      where: { cmsIss: iss, cmsSub: { not: null }, isActive: true, sessions: { some: { expiresAt: { gt: now } } } },
      select: { id: true, cmsSub: true },
      orderBy: { id: 'asc' },
    });
    run.asked = people.length;
    for (let i = 0; i < people.length; i += STATUS_BATCH) {
      const batch = people.slice(i, i + STATUS_BATCH);
      if (i > 0) await sleep(gap);
      const out = await fetchStatus(batch.map((p) => p.cmsSub as string));
      run.calls += 1;
      if (!out.ok) {
        run.failed = out.why;
        // eslint-disable-next-line no-console
        console.warn(`[sso] status check could not be read (${out.why}); sessions left as they are, asking again next tick`);
        break;
      }
      for (const p of batch) {
        const active = out.active.get(p.cmsSub as string);
        if (active === undefined) continue;
        // Guarded by the link itself: an unlink or relink while the call was in flight must not be overwritten.
        const where = { id: p.id, cmsIss: iss, cmsSub: p.cmsSub as string };
        if (active) {
          await prisma.user.updateMany({ where, data: { cmsActive: true, cmsCheckedAt: now } });
          continue;
        }
        const changed = await prisma.user.updateMany({ where, data: { cmsActive: false, cmsCheckedAt: now } });
        if (changed.count !== 1) continue;
        await revokeAllSessionsForUser(p.id);
        run.deactivated += 1;
        await recordAudit({
          userId: p.id,
          action: 'SSO_STATUS_DEACTIVATED',
          resourceType: 'user',
          resourceId: p.id,
          metadata: { source: 'status_check' },
        });
      }
    }
    if (run.deactivated > 0) {
      // eslint-disable-next-line no-console
      console.log(`[sso] status check: ${run.deactivated} of ${run.asked} signed-in linked user(s) no longer active at the CMS; their sessions ended`);
    }
    return run;
  } finally {
    running = false;
  }
}

/** Starts the 10-minute check (and the sweep of expired sign-in attempts) when SSO is on; nothing is scheduled while it is off. */
export function startSsoStatusJob(): void {
  if (env.sso.mode === 'off') return;
  scheduleCron(
    STATUS_CRON,
    async () => {
      try {
        await runSsoStatusCheck();
        await sweepSsoAttempts();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[sso] status tick failed', safeErrorLog(err, { stack: true }));
      }
    },
    { timezone: env.rss.tz },
  );
}
