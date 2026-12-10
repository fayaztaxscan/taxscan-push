import cron from 'node-cron';
import type { RequestHandler } from 'express';
import type { ScheduledTask, TaskFn, TaskOptions } from 'node-cron';

/**
 * The process lifecycle registry (brief 2026-12-10-graceful-shutdown).
 *
 * Every recurring or delayed job the app starts goes through ONE of the three `schedule*` functions here, so that on SIGTERM the
 * app can (1) stop them all, (2) make sure no tick starts after the signal, and (3) wait for the ticks that are already running.
 * A source-scan test (`gracefulShutdown.test.ts`) fails on a bare `cron.schedule(`, `setInterval(` or a delayed `setTimeout(` anywhere
 * else in `src/`, so a new scheduler cannot forget this.
 *
 * Nothing here changes what a job does while the app runs normally: the wrappers call the job exactly as before and hand back the same
 * task / timer. They only add a "stopping?" check in front of each run and remember the promise a run returns.
 */

let stopping = false;
const stoppers = new Set<() => void>();
const running = new Set<Promise<unknown>>();
let inFlightRequests = 0;

/** True from the moment the shutdown starts; every job and every send door asks this before starting anything new. */
export function isShuttingDown(): boolean {
  return stopping;
}

/** Requests the server has taken and not yet finished answering (the number the shutdown log line carries). */
export function openRequests(): number {
  return inFlightRequests;
}

/** Job runs (cron ticks, interval and delayed runs) that were started and have not settled yet. */
export function runningTicks(): number {
  return running.size;
}

/**
 * Remember a job's in-flight work so the shutdown can wait for it. `work` is whatever the job callback returned: a promise is
 * tracked until it settles (rejection or not, the caller still gets the original promise and its original failure behaviour),
 * anything else is ignored.
 */
function remember<T>(work: T): T {
  if (work && typeof (work as unknown as { then?: unknown }).then === 'function') {
    const p = work as unknown as Promise<unknown>;
    running.add(p);
    const done = (): void => {
      running.delete(p);
    };
    p.then(done, done);
  }
  return work;
}

/**
 * `cron.schedule` with the lifecycle added: same arguments, same returned task. A run that would START after the shutdown began
 * does nothing; a run already going is tracked. Job callbacks must RETURN their promise (not `void` it) for the shutdown to wait
 * for them.
 */
export function scheduleCron(expression: string, fn: TaskFn, options?: TaskOptions): ScheduledTask {
  const guarded: TaskFn = (ctx) => {
    if (stopping) return undefined;
    return remember(fn(ctx));
  };
  const task = options === undefined ? cron.schedule(expression, guarded) : cron.schedule(expression, guarded, options);
  if (task && typeof task.stop === 'function') {
    const stop = (): void => {
      void Promise.resolve(task.stop()).catch(() => undefined);
    };
    if (stopping) stop();
    else stoppers.add(stop);
  }
  return task;
}

/** `setInterval` with the lifecycle added (the metrics warmer). The returned timer is the real one, so callers can still clear/unref it. */
export function scheduleInterval(fn: () => unknown, everyMs: number): NodeJS.Timeout {
  const timer = setInterval(() => {
    if (stopping) return;
    remember(fn());
  }, everyMs);
  const stop = (): void => clearInterval(timer);
  if (stopping) stop();
  else stoppers.add(stop);
  return timer;
}

/** `setTimeout` for a delayed boot pass, with the lifecycle added. It forgets itself once it has fired. */
export function scheduleTimeout(fn: () => unknown, delayMs: number): NodeJS.Timeout {
  const stop = (): void => clearTimeout(timer);
  const timer: NodeJS.Timeout = setTimeout(() => {
    stoppers.delete(stop);
    if (stopping) return;
    remember(fn());
  }, delayMs);
  if (stopping) stop();
  else stoppers.add(stop);
  return timer;
}

/**
 * The first step of a shutdown: flip the flag, stop every cron task and clear every interval / delayed run. Returns how many it
 * stopped (counts only, for the log). Idempotent.
 */
export function beginShutdown(): { stopped: number } {
  stopping = true;
  let stopped = 0;
  for (const stop of [...stoppers]) {
    try {
      stop();
      stopped += 1;
    } catch {
      // a task that cannot be stopped must not stop the shutdown
    }
  }
  stoppers.clear();
  return { stopped };
}

/**
 * Express middleware: counts the requests in flight (for the shutdown log and for waiting), and once the shutdown has begun
 * adds `Connection: close` so a kept-alive socket is not reused for the next request.
 */
export function requestTracker(): RequestHandler {
  return (_req, res, next) => {
    inFlightRequests += 1;
    let counted = true;
    const end = (): void => {
      if (!counted) return;
      counted = false;
      inFlightRequests -= 1;
    };
    res.once('finish', end);
    res.once('close', end);
    if (stopping) res.setHeader('Connection', 'close');
    next();
  };
}

/**
 * The send doors (Compose Send, Queue Push now, Review Push now) answer 503 once the shutdown has begun, BEFORE they claim
 * anything: nothing is changed, the editor presses again on the new release. Mounted after authentication.
 */
export const refuseWhileShuttingDown: RequestHandler = (_req, res, next) => {
  if (!stopping) return next();
  res.setHeader('Connection', 'close');
  res.setHeader('Retry-After', '5');
  return res.status(503).json({ error: 'shutting_down' });
};

/** Test hook: forget everything (the process-wide registry would otherwise leak between tests). */
export function __resetLifecycle(): void {
  stopping = false;
  stoppers.clear();
  running.clear();
  inFlightRequests = 0;
}
