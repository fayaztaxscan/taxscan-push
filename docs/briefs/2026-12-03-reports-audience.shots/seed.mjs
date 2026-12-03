/* eslint-disable no-console */
/**
 * Seeds the LOCAL build database for the Reports → Audience browser check (brief 2026-12-03-reports-audience).
 *
 *   node docs/briefs/2026-12-03-reports-audience.shots/seed.mjs full|quiet|empty|delete|users|summary
 *
 * Everything is placed RELATIVE TO THE REAL TODAY (the report uses the real `now`), in IST, and every row it creates has an id that
 * starts with `seed` so `delete` can remove exactly its own rows. REFUSES to run unless DATABASE_URL points at localhost.
 *
 *   full    ~16 weeks of subscribers (recapture dominant, a few soft-prompt / rotation / other), UNSUBSCRIBED events, a mass-expiry day
 *           of 237 rows ~6 weeks back (a red spike), PROMPT_ACCEPTED by day (low before v2, higher after, a few before 15 Oct), campaigns
 *           with SENT / CLICKED / FAILED events (the last 8 weeks only: older weeks have no click rate), and SubscriberDailySnapshot
 *           rows for the last 5 days with the newest one LATE (active null).
 *   quiet   the same history, but almost nothing in the last 3 weeks (no prompt grants, no campaigns, ~1 sign-up a day).
 *   empty   no Subscriber at all: the report answers "not ready".
 *   delete  removes every seeded row (and the throwaway users when possible).
 *   users   creates ui-admin@localhost.test (ADMIN) and ui-publisher@localhost.test (PUBLISHER), password printed below.
 *   summary prints what is in the database now.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const require = createRequire(path.join(root, 'package.json'));

// ---- DATABASE_URL: from the environment, else the worktree's own .env — and only ever a local database ----
let url = process.env.DATABASE_URL;
if (!url) {
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  url = env.match(/^DATABASE_URL=(.*)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '');
}
if (!url) throw new Error('DATABASE_URL is not set.');
const host = new URL(url).hostname;
if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
  console.error(`REFUSING: DATABASE_URL points at "${host}", not localhost. This script only seeds a local database.`);
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient({ datasourceUrl: url });
const PORTAL = 'taxscan';
export const PASSWORD = 'Seed-check-2026!';

// ---- time helpers (IST day keys; DB times are UTC) ----
const IST_MS = (5 * 60 + 30) * 60_000;
const istKey = (d) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
const addDays = (key, n) => new Date(Date.parse(`${key}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** An instant on IST day `key` at hh:mm IST → a UTC Date. */
const at = (key, hh = 12, mm = 0) => new Date(Date.parse(`${key}T00:00:00Z`) + (hh * 60 + mm) * 60_000 - IST_MS);
const TODAY = istKey(new Date());

// ---- a small deterministic PRNG so every run builds the same history ----
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const R = rng(20261203);
const rint = (lo, hi) => lo + Math.floor(R() * (hi - lo + 1));
const pick = (arr) => arr[Math.floor(R() * arr.length)];

async function chunked(rows, size, fn) {
  for (let i = 0; i < rows.length; i += size) await fn(rows.slice(i, i + size));
}

async function wipe() {
  const ev = await prisma.event.deleteMany({ where: { OR: [{ id: { startsWith: 'seed' } }, { campaignId: { startsWith: 'seed' } }] } });
  const sn = await prisma.subscriberDailySnapshot.deleteMany({ where: { id: { startsWith: 'seed' } } });
  const ca = await prisma.campaign.deleteMany({ where: { id: { startsWith: 'seed' } } });
  const su = await prisma.subscriber.deleteMany({ where: { id: { startsWith: 'seed' } } });
  console.log(`deleted: ${su.count} subscribers, ${ev.count} events, ${ca.count} campaigns, ${sn.count} snapshots`);
}

async function seed(state) {
  await wipe();
  if (state === 'empty') {
    console.log('state=empty: no Subscriber at all (the report answers "not ready").');
    return;
  }
  const quiet = state === 'quiet';
  const DAYS = 16 * 7; // history length
  const D0 = addDays(TODAY, -DAYS);
  const quietFrom = addDays(TODAY, -21); // `quiet`: almost nothing from here on
  const massDay = addDays(TODAY, -43); // the 21 Oct-style mass expiry
  const v2Day = '2026-10-22'; // the prompt versions are fixed dates in the server
  const scrollDay = '2026-11-03';

  /** @type {{id:string, day:string, createdAt:Date, status:'ACTIVE'|'EXPIRED', updatedAt:Date, source:string|null}[]} */
  const subs = [];
  let seq = 0;
  const newSub = (day, hh, source) => {
    const s = { id: `seed_sub_${String(++seq).padStart(5, '0')}`, day, createdAt: at(day, hh, rint(0, 59)), status: 'ACTIVE', updatedAt: at(day, hh, 0), source };
    subs.push(s);
    return s;
  };
  const pool = []; // alive rows, for picking who expires
  const events = [];
  let evSeq = 0;
  const addEvent = (e) => events.push({ id: `seed_ev_${String(++evSeq).padStart(7, '0')}`, ...e });
  const gainSource = (day) => {
    const x = R();
    const promptShare = day >= v2Day ? 0.1 : 0.04;
    if (x < promptShare) return 'soft-prompt';
    if (x < promptShare + 0.62) return 'recapture';
    if (x < promptShare + 0.62 + 0.18) return 'pushsubscriptionchange';
    return 'other'; // no `source` → the "Other" bucket
  };

  // The opening base (rows that existed on the first day), then one pass per day.
  for (let i = 0; i < 2300; i++) {
    const s = newSub(D0, rint(0, 23), i % 4 === 0 ? 'recapture' : null);
    pool.push(s);
    addEvent({ type: 'SUBSCRIBED', subscriberId: s.id, meta: s.source ? { source: s.source } : {}, createdAt: s.createdAt });
  }
  const unsubOn = {}; // day → count, for the snapshot rows
  for (let d = 1; d < DAYS; d++) {
    const day = addDays(D0, d);
    if (day >= TODAY) break;
    const calm = quiet && day >= quietFrom;
    const born = calm ? rint(0, 2) : rint(16, 40);
    for (let i = 0; i < born; i++) {
      const source = gainSource(day);
      const s = newSub(day, rint(6, 22), source === 'other' ? null : source);
      pool.push(s);
      addEvent({ type: 'SUBSCRIBED', subscriberId: s.id, meta: s.source ? { source: s.source } : {}, createdAt: s.createdAt });
    }
    let dying = calm ? rint(0, 1) : day === massDay ? 237 : rint(8, 26);
    dying = Math.min(dying, pool.length - 50);
    const unsubs = calm ? 0 : rint(0, 3);
    for (let i = 0; i < dying; i++) {
      const k = rint(0, pool.length - 1);
      const s = pool[k];
      pool[k] = pool[pool.length - 1];
      pool.pop();
      s.status = 'EXPIRED';
      s.updatedAt = at(day, rint(0, 23), rint(0, 59));
      if (i < unsubs) {
        // an unsubscribe also expires the row: UNSUBSCRIBED is a subset of lost
        addEvent({ type: 'UNSUBSCRIBED', subscriberId: s.id, meta: {}, createdAt: s.updatedAt });
        unsubOn[day] = (unsubOn[day] ?? 0) + 1;
      }
    }
  }
  const alive = pool.length;

  await chunked(subs, 1000, (rows) =>
    prisma.subscriber.createMany({
      data: rows.map((s, i) => ({
        id: s.id,
        portal: PORTAL,
        endpoint: `https://seed.invalid/push/${s.id}`,
        p256dh: `seed-p256dh-${i}`,
        auth: `seed-auth-${i}`,
        topics: [],
        status: s.status,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      })),
    }),
  );

  // Prompt grants: a few before the funnel existed (the server calls those days "not measured"), then v1, v2, real scroll.
  for (let d = 0; d < DAYS; d++) {
    const day = addDays(D0, d);
    if (day >= TODAY) break;
    const calm = quiet && day >= quietFrom;
    if (calm) continue;
    let n;
    if (day < '2026-10-15') n = d % 9 === 0 ? 1 : 0;
    else if (day < v2Day) n = rint(0, 1);
    else if (day < scrollDay) n = rint(4, 9);
    else n = rint(2, 6);
    for (let i = 0; i < n; i++) addEvent({ type: 'PROMPT_ACCEPTED', subscriberId: null, meta: { variant: day < v2Day ? 'v1' : 'v2' }, createdAt: at(day, rint(7, 22), rint(0, 59)) });
  }

  // Campaigns: the last 8 weeks only. The 12 newest keep live SENT / CLICKED / FAILED events, older ones carry rolled counts.
  const camps = [];
  const liveIds = alive ? pool.slice(0, 60).map((s) => s.id) : [];
  if (!quiet) {
    for (let d = 8 * 7; d >= 1; d--) {
      const day = addDays(TODAY, -d);
      const per = rint(1, 4);
      for (let i = 0; i < per; i++) {
        const idx = camps.length + 1;
        const id = `seedcamp_${String(idx).padStart(4, '0')}`;
        const when = at(day, 8 + i * 4, rint(0, 40));
        const live = d <= 4;
        camps.push({
          id,
          live,
          row: {
            id,
            portal: PORTAL,
            title: `Seed push ${idx}`,
            body: 'Seeded for the Audience report check.',
            url: `https://www.taxscan.in/seed-article-${idx}`,
            target: { type: 'all' },
            status: 'SENT',
            createdAt: when,
            lastSentAt: when,
            rolledSent: live ? 0 : 2800 + rint(0, 120),
            rolledClicked: live ? 0 : 150 + rint(0, 120),
            rolledFailed: live ? 0 : rint(5, 40),
          },
        });
      }
    }
    for (const c of camps.filter((x) => x.live)) {
      for (const sid of liveIds) {
        addEvent({ type: 'SENT', campaignId: c.id, subscriberId: sid, meta: {}, createdAt: c.row.lastSentAt });
        if (R() < 0.09) addEvent({ type: 'CLICKED', campaignId: c.id, subscriberId: sid, meta: {}, createdAt: new Date(c.row.lastSentAt.getTime() + 600_000) });
      }
      for (let i = 0; i < 2; i++) addEvent({ type: 'FAILED', campaignId: c.id, subscriberId: pick(liveIds), meta: {}, createdAt: c.row.lastSentAt });
    }
    await prisma.campaign.createMany({ data: camps.map((c) => c.row) });
  }

  await chunked(events, 2000, (rows) => prisma.event.createMany({ data: rows }));

  // Snapshot rows: the last 5 complete days, taken at 00:05 IST the next day, exact. The NEWEST (yesterday) is a LATE row: active null.
  const SNAP_DAYS = 5;
  const byId = new Map(subs.map((s) => [s.id, s]));
  const bySrc = (day, f) => events.filter((e) => e.type === 'SUBSCRIBED' && istKey(e.createdAt) === day && f(byId.get(e.subscriberId)?.source ?? null)).length;
  for (let k = SNAP_DAYS; k >= 1; k--) {
    const day = addDays(TODAY, -k);
    const endOfDay = at(addDays(day, 1), 0, 0);
    const activeAtEnd = subs.filter((s) => s.createdAt < endOfDay && !(s.status === 'EXPIRED' && s.updatedAt < endOfDay)).length;
    const lost = subs.filter((s) => s.status === 'EXPIRED' && istKey(s.updatedAt) === day).length;
    const late = k === 1;
    await prisma.subscriberDailySnapshot.create({
      data: {
        id: `seed_snap_${day}`,
        portal: PORTAL,
        day: new Date(`${day}T00:00:00Z`),
        active: late ? null : activeAtEnd,
        gainedRecapture: bySrc(day, (s) => s === 'recapture'),
        gainedSoftPrompt: bySrc(day, (s) => s === 'soft-prompt'),
        gainedRotation: bySrc(day, (s) => s === 'pushsubscriptionchange'),
        gainedOther: bySrc(day, (s) => s === null),
        lost,
        unsubscribed: unsubOn[day] ?? 0,
        takenAt: late ? at(addDays(day, 1), 9, 30) : at(addDays(day, 1), 0, 5),
      },
    });
  }
  console.log(`state=${state}: today(IST)=${TODAY}, history from ${D0}; ${subs.length} subscribers (${alive} active), ${events.length} events, ${camps.length} campaigns, ${SNAP_DAYS} snapshot rows (newest is late: active null); mass expiry on ${massDay}`);
}

async function users() {
  const bcrypt = require('bcrypt');
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  for (const [email, role] of [['ui-admin@localhost.test', 'ADMIN'], ['ui-publisher@localhost.test', 'PUBLISHER']]) {
    await prisma.user.upsert({ where: { email }, create: { email, passwordHash, role, isActive: true }, update: { passwordHash, role, isActive: true, passwordResetRequired: false } });
    console.log(`user ${email} (${role}) password ${PASSWORD}`);
  }
}

async function deleteAll() {
  await wipe();
  try {
    const u = await prisma.user.deleteMany({ where: { email: { in: ['ui-admin@localhost.test', 'ui-publisher@localhost.test'] } } });
    console.log(`deleted ${u.count} throwaway users`);
  } catch {
    // AuditLog rows reference users and are append-only at the database level: deactivate instead.
    const u = await prisma.user.updateMany({ where: { email: { in: ['ui-admin@localhost.test', 'ui-publisher@localhost.test'] } }, data: { isActive: false } });
    console.log(`users cannot be deleted (append-only audit log); deactivated ${u.count}`);
  }
}

async function summary() {
  const [s, e, c, n, u] = await Promise.all([prisma.subscriber.count(), prisma.event.count(), prisma.campaign.count(), prisma.subscriberDailySnapshot.count(), prisma.user.count()]);
  console.log(`subscribers=${s} events=${e} campaigns=${c} snapshots=${n} users=${u}`);
}

const cmd = process.argv[2];
try {
  if (cmd === 'full' || cmd === 'quiet' || cmd === 'empty') await seed(cmd);
  else if (cmd === 'delete') await deleteAll();
  else if (cmd === 'users') await users();
  else if (cmd === 'summary') await summary();
  else console.log('usage: node seed.mjs full|quiet|empty|delete|users|summary');
} finally {
  await prisma.$disconnect();
}
