import type http from 'http';
import { beginShutdown, openRequests, runningTicks } from './lifecycle';

/**
 * Graceful shutdown (brief 2026-12-10-graceful-shutdown). On SIGTERM (Railway, at the end of a release) or SIGINT:
 *
 *   1. log `[shutdown] signal=<s> in_flight=<requests> ticks=<job runs>`;
 *   2. stop every scheduler (no tick starts after this) and the listening socket (new connections are refused; `/healthz`
 *      answers 503; the send doors answer 503 `shutting_down`);
 *   3. wait for the requests in flight and the job runs already going, closing keep-alive sockets as they go idle, up to the
 *      grace (`SHUTDOWN_GRACE_MS`, default 25 s: Railway waits 30 s between SIGTERM and SIGKILL);
 *   4. at the grace, cut whatever is still open (`cut` = requests, `ticks` = job runs still going), close Prisma, log
 *      `[shutdown] done ms=<n> cut=<n> ticks=<n>`, exit 0.
 *
 * A second signal exits at once (code 1). If SIGKILL comes sooner than the grace nothing is lost that was not already
 * recoverable: delivery events are written in batches while a send runs and `recoverStrandedClaims` closes a claim a dying
 * process left behind (never re-sent).
 *
 * Logs carry counts only.
 */
export type ShutdownDeps = {
  server: http.Server;
  /** How long to wait for requests and job runs before cutting them. */
  graceMs: number;
  /** Closes the database connection (Prisma). */
  disconnect: () => Promise<unknown>;
  /** `process.exit` (tests hand in a recorder). */
  exit: (code: number) => void;
  log?: (line: string) => void;
  /** How often the wait loop looks (default 50 ms). */
  pollMs?: number;
  /** The longest Prisma may take to disconnect (default 3 s). */
  disconnectTimeoutMs?: number;
};

export const DEFAULT_SHUTDOWN_GRACE_MS = 25_000;

/** `SHUTDOWN_GRACE_MS`: a whole number of milliseconds, 0 to 120 000; anything else falls back to the default. */
export function parseShutdownGraceMs(raw: string | undefined): number {
  const t = (raw ?? '').trim();
  if (!/^\d+$/.test(t)) return DEFAULT_SHUTDOWN_GRACE_MS;
  const n = Number(t);
  return n <= 120_000 ? n : DEFAULT_SHUTDOWN_GRACE_MS;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Returns the function the signal handlers call. The first call shuts down; a second call exits now. */
export function createShutdown(deps: ShutdownDeps): (signal: string) => Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line)); // eslint-disable-line no-console
  const pollMs = deps.pollMs ?? 50;
  let started = false;

  return async (signal: string): Promise<void> => {
    if (started) {
      log(`[shutdown] second signal=${signal} — exiting now`);
      deps.exit(1);
      return;
    }
    started = true;
    const t0 = Date.now();
    log(`[shutdown] signal=${signal} in_flight=${openRequests()} ticks=${runningTicks()}`);

    beginShutdown();
    try {
      deps.server.close();
    } catch {
      // not listening (a failed boot): nothing to close
    }
    deps.server.closeIdleConnections();

    // Wait for the requests and job runs that were already going. Idle keep-alive sockets are closed on every look, so a socket
    // that finishes its last response is released at once.
    while (Date.now() - t0 < deps.graceMs && (openRequests() > 0 || runningTicks() > 0)) {
      await sleep(pollMs);
      deps.server.closeIdleConnections();
    }

    const cut = openRequests();
    const ticks = runningTicks();
    if (cut > 0) deps.server.closeAllConnections();

    await Promise.race([
      deps.disconnect().catch(() => undefined),
      sleep(deps.disconnectTimeoutMs ?? 3_000),
    ]);
    log(`[shutdown] done ms=${Date.now() - t0} cut=${cut} ticks=${ticks}`);
    deps.exit(0);
  };
}

/** Wire the handler to SIGTERM and SIGINT. */
export function installShutdown(deps: ShutdownDeps, proc: NodeJS.Process = process): (signal: string) => Promise<void> {
  const shutdown = createShutdown(deps);
  proc.on('SIGTERM', () => void shutdown('SIGTERM'));
  proc.on('SIGINT', () => void shutdown('SIGINT'));
  return shutdown;
}
