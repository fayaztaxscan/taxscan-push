/**
 * A time limit for the WhatsApp list screens (brief 2026-12-10-whatsapp-lists-speed). Right after the Stage B release `GET /api/whatsapp/premium` once sat for
 * 30-45 s with no answer; a list must instead answer within `LIST_DEADLINE_MS` or say so (`503 { error: 'list_slow' }`, the screen offers Refresh), and a slow
 * load leaves ONE line in the log so a pattern can be watched: `[whatsapp] slow list=<premium|channel|device|plan|me> ms=<n> rows=<n>` (no id, no title).
 *
 * The limit is a RACE, plus a flag the work reads: `runList` answers with `ListSlowError` the moment the time is up, and the list's own code calls
 * `deadline.check()` between its database rounds, so work that is already late stops at the next round instead of carrying on for nobody (and never starts
 * another write). A round already in flight finishes by itself; everything a list writes (the tracked-link batch) is idempotent.
 */
export const LIST_DEADLINE_MS = 15_000;
/** A list that takes longer than this is logged. */
export const SLOW_LIST_LOG_MS = 2_000;

export type ListLabel = 'premium' | 'channel' | 'device' | 'plan' | 'me';

export class ListSlowError extends Error {
  constructor() {
    super('list_slow');
    this.name = 'ListSlowError';
  }
}

/** Handed down to the code that builds a list; `check()` throws `ListSlowError` once the time is up. */
export type Deadline = { readonly expired: boolean; check(): void };

export type RunListOptions<T> = {
  /** Default `LIST_DEADLINE_MS`. */
  deadlineMs?: number;
  /** Default `SLOW_LIST_LOG_MS`. */
  slowMs?: number;
  /** How many rows the answer carries, for the log line. */
  rowsOf?: (result: T) => number;
  /** The clock in milliseconds (default `Date.now`); tests hand in their own to prove the deadline and the rejection agree. */
  now?: () => number;
};

export async function runList<T>(label: ListLabel, fn: (deadline: Deadline) => Promise<T>, o: RunListOptions<T> = {}): Promise<T> {
  const ms = o.deadlineMs ?? LIST_DEADLINE_MS;
  const slowMs = o.slowMs ?? SLOW_LIST_LOG_MS;
  const now = o.now ?? Date.now;
  const t0 = now();
  // The timer and the clock are two clocks: a timer can fire a millisecond before `Date.now() - t0` reaches `ms` (timer granularity, a
  // busy machine). So the step that rejects ALSO marks the deadline expired, and `expired` / `check()` read that mark or the clock:
  // the answer "list_slow" and "stop starting new work" can never disagree (release check 48551120789 caught them disagreeing).
  let timedOut = false;
  const deadline: Deadline = {
    get expired() {
      return timedOut || now() - t0 >= ms;
    },
    check() {
      if (timedOut || now() - t0 >= ms) throw new ListSlowError();
    },
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new ListSlowError());
    }, ms);
  });
  try {
    const result = await Promise.race([fn(deadline), timeout]);
    const took = now() - t0;
    // eslint-disable-next-line no-console
    if (took > slowMs) console.log(`[whatsapp] slow list=${label} ms=${took} rows=${o.rowsOf ? o.rowsOf(result) : 0}`);
    return result;
  } catch (err) {
    // eslint-disable-next-line no-console
    if (err instanceof ListSlowError) console.log(`[whatsapp] slow list=${label} ms=${now() - t0} rows=n/a timed_out=1`);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The answer of a list that ran out of time: the same body for every list. */
export const LIST_SLOW_BODY = { error: 'list_slow', message: 'Taking too long — tap Refresh' } as const;
