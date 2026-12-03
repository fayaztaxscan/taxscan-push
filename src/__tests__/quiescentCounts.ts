import { prisma } from '../lib/prisma';

/**
 * Site-wide SUBSCRIBED-by-source counts, read at a moment when nobody else was changing them.
 *
 * Why: `subscribersBySource` (/api/metrics, `buildMetrics`) counts EVERY SUBSCRIBED event in the database, and the
 * other suites in parallel jest workers create and delete their own SUBSCRIBED events at any moment. "before + 1" on
 * that number is therefore a race: on CI run 47092202843 subscriberSnapshot.test's afterAll removed its 6 soft-prompt
 * events, and api.test's its 2 recapture events, between admin.test's two /api/metrics reads (after < before).
 *
 * How: count directly (Prisma's JSON filter, independent of the raw SQL under test), call `read`, count again. Only a
 * window in which the direct count did not move is accepted, and then `read`'s answer must EQUAL that count exactly —
 * so a missed, extra, swapped or stale count still fails. Throws if no quiet window is found in `tries` attempts.
 */
export async function quiescentSourceCounts<K extends string>(
  sources: readonly K[],
  read: () => Promise<Record<string, number>>,
  tries = 40,
): Promise<{ direct: Record<K, number>; reported: Record<K, number> }> {
  const direct = async () => {
    const out = {} as Record<K, number>;
    for (const s of sources) {
      out[s] = await prisma.event.count({ where: { type: 'SUBSCRIBED', meta: { path: ['source'], equals: s } } });
    }
    return out;
  };
  for (let i = 0; i < tries; i++) {
    const a = await direct();
    const got = await read();
    const b = await direct();
    if (sources.every((s) => a[s] === b[s])) {
      const reported = {} as Record<K, number>;
      for (const s of sources) reported[s] = got[s];
      return { direct: a, reported };
    }
    await new Promise((resolve) => setTimeout(resolve, 25 + Math.floor(Math.random() * 50)));
  }
  throw new Error(`quiescentSourceCounts: SUBSCRIBED counts kept moving for ${tries} attempts`);
}
