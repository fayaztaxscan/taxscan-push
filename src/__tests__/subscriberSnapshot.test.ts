import cron from 'node-cron';
import { prisma } from '../lib/prisma';
import { parseSubscriberSnapshotEnv } from '../lib/env';
import {
  BOOT_CATCH_UP_DELAY_MS,
  SNAPSHOT_CRON,
  addDays,
  catchUp,
  catchUpDays,
  listSnapshots,
  runNightly,
  runSingleFlight,
  startSubscriberSnapshot,
  takeSnapshot,
} from '../services/subscriberSnapshot';

/**
 * Brief 2026-12-03-subscriber-daily-snapshot. One fixture day (D = 2026-12-02 IST) with every boundary in it. IST = UTC+5:30, so
 * D runs from 2026-12-01T18:30:00Z (00:00 IST) up to, not including, 2026-12-02T18:30:00Z (00:00 IST on D+1).
 */
const RUN = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const P = `test-snap-${RUN}`; // the portal under test
const Q = `test-snap-other-${RUN}`; // another portal, which must never leak into P's counts
const D = '2026-12-02';
const D_PREV = '2026-12-01';
const D_NEXT = '2026-12-03';
const ist = (day: string, hhmm: string, extra = '00.000') => new Date(Date.parse(`${day}T${hhmm}:${extra}Z`) - (5 * 60 + 30) * 60_000);
/** 00:05 IST on D+1: when the nightly job runs. */
const NIGHTLY = ist(D_NEXT, '00:05');

const subscriberIds: string[] = [];
const strayEventIds: string[] = [];
let n = 0;

async function subscriber(portal: string, status: 'ACTIVE' | 'EXPIRED', updatedAt?: Date): Promise<string> {
  n += 1;
  const s = await prisma.subscriber.create({
    data: { portal, endpoint: `https://push.example/${RUN}/${n}`, p256dh: 'p', auth: 'a', topics: ['all'], status, ...(updatedAt ? { updatedAt } : {}) },
  });
  subscriberIds.push(s.id);
  return s.id;
}
async function subscribed(portal: string, createdAt: Date, source?: string): Promise<string> {
  const subscriberId = await subscriber(portal, 'ACTIVE');
  await prisma.event.create({ data: { type: 'SUBSCRIBED', subscriberId, createdAt, ...(source ? { meta: { source } } : {}) } });
  return subscriberId;
}

/** The fixture described in the brief's acceptance test 1, plus rows just outside the day and a second portal. */
async function seedFixture(): Promise<void> {
  // --- SUBSCRIBED inside D. Every bucket has a DIFFERENT size (soft 2, recapture 3, rotation 1, other 4), so a swapped column fails ---
  await subscribed(P, ist(D, '12:00'), 'soft-prompt');
  await subscribed(P, ist(D, '23:59'), 'soft-prompt'); // last minute of D
  await subscribed(P, ist(D, '00:00'), 'recapture'); // exactly 00:00 IST: belongs to D
  await subscribed(P, ist(D, '06:00'), 'recapture');
  await subscribed(P, ist(D, '18:00'), 'recapture');
  await subscribed(P, ist(D, '09:00'), 'pushsubscriptionchange');
  await subscribed(P, ist(D, '10:00'), 'import'); // "other": a source we do not bucket ...
  await subscribed(P, ist(D, '10:30'), 'import');
  await subscribed(P, ist(D, '11:30'), 'some-future-source');
  await subscribed(P, ist(D, '11:00')); // ... and no source at all
  // --- the neighbours ---
  await subscribed(P, ist(D_NEXT, '00:00'), 'soft-prompt'); // exactly 00:00 IST on D+1: belongs to D+1
  await subscribed(P, new Date(ist(D, '00:00').getTime() - 1), 'soft-prompt'); // 23:59:59.999 IST on D-1
  // --- EXPIRED: two the push service retired, plus one reader who unsubscribed (the route expires the row AND logs UNSUBSCRIBED) ---
  await subscriber(P, 'EXPIRED', ist(D, '14:00'));
  await subscriber(P, 'EXPIRED', ist(D, '20:00'));
  const unsubscriber = await subscriber(P, 'EXPIRED', ist(D, '21:00'));
  await prisma.event.create({ data: { type: 'UNSUBSCRIBED', subscriberId: unsubscriber, createdAt: ist(D, '21:00') } });
  await subscriber(P, 'EXPIRED', ist(D_NEXT, '00:00')); // expired exactly at 00:00 IST on D+1: not D
  await subscriber(P, 'EXPIRED', new Date(ist(D, '00:00').getTime() - 1)); // 23:59:59.999 IST on D-1: not D
  // --- an event whose subscriber row is gone cannot be attributed to a portal, so it is not counted anywhere ---
  const stray = await prisma.event.create({ data: { type: 'SUBSCRIBED', subscriberId: null, createdAt: ist(D, '13:00'), meta: { source: 'soft-prompt' } } });
  strayEventIds.push(stray.id);
  // --- another portal, same day ---
  await subscribed(Q, ist(D, '12:30'), 'soft-prompt');
  const qGone = await subscriber(Q, 'EXPIRED', ist(D, '15:00'));
  await prisma.event.create({ data: { type: 'UNSUBSCRIBED', subscriberId: qGone, createdAt: ist(D, '15:00') } });
}

let logSpy: jest.SpyInstance;
let errSpy: jest.SpyInstance;

beforeEach(() => {
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await prisma.subscriberDailySnapshot.deleteMany({ where: { portal: { in: [P, Q] } } });
});
afterAll(async () => {
  await prisma.event.deleteMany({ where: { OR: [{ subscriberId: { in: subscriberIds } }, { id: { in: strayEventIds } }] } });
  await prisma.subscriber.deleteMany({ where: { id: { in: subscriberIds } } });
  await prisma.subscriberDailySnapshot.deleteMany({ where: { portal: { in: [P, Q] } } });
  await prisma.$disconnect();
});

const logged = () => logSpy.mock.calls.map((c) => String(c[0]));

describe('takeSnapshot', () => {
  beforeAll(seedFixture);

  it('counts the fixture day exactly, with IST boundaries (acceptance 1)', async () => {
    const row = await takeSnapshot(P, D, NIGHTLY);
    expect(row).toMatchObject({
      portal: P,
      day: D,
      active: 12, // the twelve ACTIVE subscribers of P: 10 inside D, 2 just outside it
      gainedSoftPrompt: 2, // 12:00 and 23:59 IST on D; the 00:00-IST-on-D+1 and 23:59:59.999-on-D-1 ones are not D's
      gainedRecapture: 3, // including exactly 00:00 IST on D: D's first instant
      gainedRotation: 1,
      gainedOther: 4, // `import` ×2, an unknown source, and no source
      lost: 3, // two retired endpoints + the unsubscriber (the unsubscribe route expires the row too)
      unsubscribed: 1,
    });
    expect(row.takenAt).toEqual(NIGHTLY);
  });

  it('puts the instant 00:00 IST on D+1 in D+1, and 23:59:59.999 IST on D-1 in D-1', async () => {
    const next = await takeSnapshot(P, D_NEXT, ist('2026-12-04', '00:05'));
    expect(next).toMatchObject({ gainedSoftPrompt: 1, gainedRecapture: 0, gainedRotation: 0, gainedOther: 0, lost: 1, unsubscribed: 0 });
    const prev = await takeSnapshot(P, D_PREV, NIGHTLY);
    expect(prev).toMatchObject({ gainedSoftPrompt: 1, lost: 1, unsubscribed: 0, active: null }); // taken 24 h late: active is null
  });

  it('never counts another portal, nor an event whose subscriber is gone (acceptance 7)', async () => {
    const q = await takeSnapshot(Q, D, NIGHTLY);
    expect(q).toMatchObject({ portal: Q, active: 1, gainedSoftPrompt: 1, gainedRecapture: 0, gainedRotation: 0, gainedOther: 0, lost: 1, unsubscribed: 1 });
    const p = await takeSnapshot(P, D, NIGHTLY);
    expect(p.gainedSoftPrompt).toBe(2); // not 3: neither Q's subscriber nor the stray event
    expect(p.unsubscribed).toBe(1);
    expect(await prisma.subscriberDailySnapshot.count({ where: { portal: { in: [P, Q] }, day: new Date(`${D}T00:00:00.000Z`) } })).toBe(2);
  });

  it('is idempotent: running the same day twice leaves one row with the latest values (acceptance 2)', async () => {
    const first = await takeSnapshot(P, D, NIGHTLY);
    await subscribed(P, ist(D, '16:00'), 'recapture'); // a late-arriving event for D
    const again = await takeSnapshot(P, D, new Date(NIGHTLY.getTime() + 60_000));
    const rows = await prisma.subscriberDailySnapshot.findMany({ where: { portal: P, day: new Date(`${D}T00:00:00.000Z`) } });
    expect(rows).toHaveLength(1);
    expect(rows[0].gainedRecapture).toBe(first.gainedRecapture + 1);
    expect(rows[0].gainedRecapture).toBe(4);
    expect(rows[0].active).toBe(first.active! + 1);
    expect(rows[0].takenAt).toEqual(new Date(NIGHTLY.getTime() + 60_000));
    expect(again.gainedRecapture).toBe(4);
    // the extra fixture row must not disturb the other tests of this file
    await prisma.event.deleteMany({ where: { subscriberId: subscriberIds[subscriberIds.length - 1] } });
    await prisma.subscriber.delete({ where: { id: subscriberIds[subscriberIds.length - 1] } });
    subscriberIds.pop();
  });

  it('stores active = null when taken more than 2 h after the day ended, and still fills the other counts (acceptance 3)', async () => {
    const end = ist(D_NEXT, '00:00');
    const late = await takeSnapshot(P, D, new Date(end.getTime() + 2 * 3600_000 + 1000));
    expect(late.active).toBeNull();
    expect(late).toMatchObject({ gainedSoftPrompt: 2, gainedRecapture: 3, gainedRotation: 1, gainedOther: 4, lost: 3, unsubscribed: 1 });
    expect(logged().some((l) => l.startsWith('[snapshot] active_late') && l.includes(`day=${D}`))).toBe(true);
    // the replaced row really is null in the table, and the log line says so
    expect((await prisma.subscriberDailySnapshot.findFirst({ where: { portal: P } }))!.active).toBeNull();
    expect(logged().some((l) => l.includes(`day=${D} active=null`))).toBe(true);
  });

  it('keeps active exact up to and including 2 h after the day ended', async () => {
    const end = ist(D_NEXT, '00:00');
    expect((await takeSnapshot(P, D, new Date(end.getTime() + 2 * 3600_000))).active).toBe(12);
    expect(logged().some((l) => l.startsWith('[snapshot] active_late'))).toBe(false);
  });

  it('logs one line per day in the documented format', async () => {
    await takeSnapshot(P, D, NIGHTLY);
    const line = logged().find((l) => l.startsWith('[snapshot] day='))!;
    expect(line).toMatch(new RegExp(`^\\[snapshot\\] day=${D} active=12 gained=3/2/1/4 lost=3 unsub=1 ms=\\d+$`));
  });

  it('refuses a day that has not ended and a day that is not a real date', async () => {
    await expect(takeSnapshot(P, D, ist(D, '12:00'))).rejects.toThrow('has not ended yet');
    await expect(takeSnapshot(P, '2026-02-30', NIGHTLY)).rejects.toThrow('real YYYY-MM-DD');
    await expect(takeSnapshot(P, 'yesterday', NIGHTLY)).rejects.toThrow('real YYYY-MM-DD');
    expect(await prisma.subscriberDailySnapshot.count({ where: { portal: P } })).toBe(0);
  });

  it('writes no partial row when a count fails, and a retry then succeeds', async () => {
    jest.spyOn(prisma.event, 'count').mockRejectedValueOnce(new Error('db down'));
    await expect(takeSnapshot(P, D, NIGHTLY)).rejects.toThrow('db down');
    expect(await prisma.subscriberDailySnapshot.count({ where: { portal: P } })).toBe(0);
    jest.restoreAllMocks();
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    expect((await takeSnapshot(P, D, NIGHTLY)).lost).toBe(3);
  });
});

describe('catch-up and the nightly run', () => {
  const NOW = new Date('2026-12-04T05:00:00Z'); // 10:30 IST on 2026-12-04, so the last 7 completed days are 11-27 .. 12-03

  it('lists the last 7 completed days, none before FROM (FROM itself is allowed)', () => {
    expect(catchUpDays(NOW, '2026-11-01')).toEqual(['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']);
    expect(catchUpDays(NOW, '2026-12-02')).toEqual(['2026-12-02', '2026-12-03']);
    expect(catchUpDays(NOW, '2026-12-04')).toEqual([]); // FROM is today: no completed day yet
    expect(catchUpDays(NOW, '2027-01-01')).toEqual([]);
    expect(addDays('2026-12-01', -1)).toBe('2026-11-30');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('fills only the missing days of the last 7, never overwrites a row, never writes before FROM (acceptance 4)', async () => {
    await prisma.subscriberDailySnapshot.create({
      data: { portal: P, day: new Date('2026-12-01T00:00:00.000Z'), active: 42, takenAt: new Date('2026-12-02T00:05:00Z') },
    });
    const written = await catchUp(P, '2026-11-30', NOW);
    expect(written).toEqual(['2026-11-30', '2026-12-02', '2026-12-03']); // 12-01 already has a row
    const rows = await listSnapshots(P, '2026-11-01', '2026-12-31');
    expect(rows.map((r) => r.day)).toEqual(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']);
    expect(rows.find((r) => r.day === '2026-12-01')!.active).toBe(42); // untouched
    expect(rows.filter((r) => r.day !== '2026-12-01').every((r) => r.active === null)).toBe(true); // filled days are late, so no active
    expect(rows.some((r) => r.day < '2026-11-30')).toBe(false);
    // a second catch-up finds nothing missing
    expect(await catchUp(P, '2026-11-30', NOW)).toEqual([]);
  });

  it('writes nothing when FROM is after every completed day', async () => {
    expect(await catchUp(P, '2026-12-04', NOW)).toEqual([]);
    expect(await prisma.subscriberDailySnapshot.count({ where: { portal: P } })).toBe(0);
  });

  it('the nightly run takes yesterday with an exact active, then fills the older gaps', async () => {
    const at = ist('2026-12-04', '00:05'); // 00:05 IST on 12-04
    const written = await runNightly(P, '2026-12-01', at);
    expect(written).toEqual(['2026-12-03', '2026-12-01', '2026-12-02']);
    const rows = await listSnapshots(P, '2026-12-01', '2026-12-03');
    expect(rows.find((r) => r.day === '2026-12-03')!.active).not.toBeNull(); // taken 5 minutes after the day ended
    expect(rows.find((r) => r.day === '2026-12-01')!.active).toBeNull(); // 2 days late
    // running it again replaces yesterday only; the older days already exist and stay as they are
    const again = await runNightly(P, '2026-12-01', new Date(at.getTime() + 60_000));
    expect(again).toEqual(['2026-12-03']);
  });

  it('the nightly run does nothing for a yesterday that is before FROM', async () => {
    expect(await runNightly(P, '2026-12-04', ist('2026-12-04', '00:05'))).toEqual([]);
  });
});

describe('listSnapshots', () => {
  it('returns one portal, inclusive of both ends, oldest first, with the day as YYYY-MM-DD', async () => {
    for (const [portal, day] of [[P, '2026-12-01'], [P, '2026-12-02'], [P, '2026-12-03'], [Q, '2026-12-02']] as const) {
      await prisma.subscriberDailySnapshot.create({ data: { portal, day: new Date(`${day}T00:00:00.000Z`), active: 1, takenAt: NIGHTLY } });
    }
    const rows = await listSnapshots(P, '2026-12-01', '2026-12-02');
    expect(rows.map((r) => [r.portal, r.day])).toEqual([[P, '2026-12-01'], [P, '2026-12-02']]);
    await expect(listSnapshots(P, 'nope', '2026-12-02')).rejects.toThrow('real YYYY-MM-DD');
  });
});

describe('the switch (acceptance 5)', () => {
  it('parses the two variables: both are needed, and FROM must be a real date', () => {
    expect(parseSubscriberSnapshotEnv({})).toMatchObject({ enabled: false, off: 'SUBSCRIBER_SNAPSHOT_ENABLED is not true' });
    expect(parseSubscriberSnapshotEnv({ SUBSCRIBER_SNAPSHOT_ENABLED: 'false', SUBSCRIBER_SNAPSHOT_FROM: '2026-12-04' }).enabled).toBe(false);
    expect(parseSubscriberSnapshotEnv({ SUBSCRIBER_SNAPSHOT_ENABLED: 'true' })).toEqual({ enabled: false, from: null, off: 'SUBSCRIBER_SNAPSHOT_FROM is not set' });
    for (const bad of ['04/12/2026', '2026-13-45', '2026-02-30', '2026-12-04T00:00:00Z', 'tomorrow']) {
      expect(parseSubscriberSnapshotEnv({ SUBSCRIBER_SNAPSHOT_ENABLED: 'true', SUBSCRIBER_SNAPSHOT_FROM: bad })).toEqual({
        enabled: false,
        from: null,
        off: 'SUBSCRIBER_SNAPSHOT_FROM is not a valid YYYY-MM-DD date',
      });
    }
    expect(parseSubscriberSnapshotEnv({ SUBSCRIBER_SNAPSHOT_ENABLED: 'true', SUBSCRIBER_SNAPSHOT_FROM: ' 2026-12-04 ' })).toEqual({ enabled: true, from: '2026-12-04', off: null });
  });

  it('flag off (the default): no cron, no timer, no rows, and one boot line that says off', async () => {
    const schedule = jest.spyOn(cron, 'schedule');
    expect(startSubscriberSnapshot()).toBeNull(); // the real env in tests has neither variable
    expect(startSubscriberSnapshot({ config: { enabled: false, from: null, off: 'SUBSCRIBER_SNAPSHOT_FROM is not set' }, bootDelayMs: 0 })).toBeNull();
    expect(schedule).not.toHaveBeenCalled();
    expect(logged().filter((l) => l.startsWith('[snapshot]'))).toEqual([
      '[snapshot] off: SUBSCRIBER_SNAPSHOT_ENABLED is not true',
      '[snapshot] off: SUBSCRIBER_SNAPSHOT_FROM is not set',
    ]);
    await new Promise((r) => setTimeout(r, 50));
    expect(await prisma.subscriberDailySnapshot.count({ where: { portal: P } })).toBe(0);
  });

  it('flag on: registers the 00:05 IST cron and the boot catch-up fills the missing days', async () => {
    const schedule = jest.spyOn(cron, 'schedule');
    const handle = startSubscriberSnapshot({
      config: { enabled: true, from: '2026-12-02', off: null },
      portal: P,
      now: () => new Date('2026-12-04T05:00:00Z'),
      bootDelayMs: 10,
    });
    try {
      expect(handle).not.toBeNull();
      expect(schedule).toHaveBeenCalledTimes(1);
      expect(schedule.mock.calls[0][0]).toBe(SNAPSHOT_CRON);
      expect(SNAPSHOT_CRON).toBe('5 0 * * *');
      expect(schedule.mock.calls[0][2]).toMatchObject({ timezone: 'Asia/Kolkata' });
      expect(logged()).toContain('[snapshot] on (from 2026-12-02, portal ' + P + ', nightly 00:05 IST, catch-up of the last 7 days)');
      for (let i = 0; i < 100 && (await prisma.subscriberDailySnapshot.count({ where: { portal: P } })) < 2; i++) await new Promise((r) => setTimeout(r, 50));
      expect((await listSnapshots(P, '2026-11-01', '2026-12-31')).map((r) => r.day)).toEqual(['2026-12-02', '2026-12-03']);
    } finally {
      handle?.stop();
    }
    expect(BOOT_CATCH_UP_DELAY_MS).toBe(60_000);
  });
});

describe('single flight and failures', () => {
  it('runs one job at a time: a second call while one is going is skipped, then the next runs', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = jest.fn(async () => {
      await gate;
      return [] as string[];
    });
    const second = jest.fn(async () => [] as string[]);
    const first = runSingleFlight('nightly', slow);
    await runSingleFlight('boot catch-up', second);
    expect(second).not.toHaveBeenCalled();
    expect(logged()).toContain('[snapshot] boot catch-up skipped: a previous run is still going');
    release();
    await first;
    await runSingleFlight('nightly', second);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('a failure writes one error line (redacted, no stack of values) and frees the lock', async () => {
    await runSingleFlight('nightly', async () => {
      throw new Error('boom');
    });
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0][0])).toBe('[snapshot] nightly failed');
    const after = jest.fn(async () => [] as string[]);
    await runSingleFlight('nightly', after);
    expect(after).toHaveBeenCalledTimes(1);
  });
});
