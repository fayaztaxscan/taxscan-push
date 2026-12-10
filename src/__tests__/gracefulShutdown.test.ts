import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import cron from 'node-cron';
import express from 'express';
import request from 'supertest';
import { prisma } from '../lib/prisma';
import {
  __resetLifecycle,
  beginShutdown,
  isShuttingDown,
  openRequests,
  refuseWhileShuttingDown,
  requestTracker,
  runningTicks,
  scheduleCron,
  scheduleInterval,
  scheduleTimeout,
} from '../lib/lifecycle';
import { createShutdown, parseShutdownGraceMs } from '../lib/shutdown';
import { healthRouter } from '../routes/health';
import { runPacerTick } from '../services/pacer';
import { sweepScheduledCampaigns } from '../services/sweeper';

/**
 * Brief 2026-12-10-graceful-shutdown. Real signals (a child process), the registry, the send path, the start script, and a source scan
 * that makes sure no scheduler can bypass the lifecycle.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

afterEach(() => {
  __resetLifecycle();
  jest.restoreAllMocks();
});

/* ------------------------------------------------------------------ */
/* 1. Real signals                                                     */
/* ------------------------------------------------------------------ */

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

type Child = { proc: ChildProcess; port: number; out: string[]; exited: Promise<{ code: number | null; at: number }> };

async function startChild(graceMs: number, script = path.join(__dirname, 'fixtures', 'shutdownChild.ts'), ready = 'listening'): Promise<Child> {
  const port = await freePort();
  const out: string[] = [];
  const proc = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', script], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), SHUTDOWN_GRACE_MS: String(graceMs), TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json') },
  });
  let buf = '';
  proc.stdout!.on('data', (d: Buffer) => {
    buf += d.toString();
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    out.push(...lines.filter(Boolean));
  });
  proc.stderr!.on('data', (d: Buffer) => out.push(`STDERR ${d.toString().trim()}`));
  const exited = new Promise<{ code: number | null; at: number }>((resolve) => proc.once('exit', (code) => resolve({ code, at: Date.now() })));
  const t0 = Date.now();
  while (!out.some((l) => l.includes(ready))) {
    if (Date.now() - t0 > 60_000) {
      proc.kill('SIGKILL');
      throw new Error(`child did not start: ${out.join(' | ')}`);
    }
    await sleep(50);
  }
  return { proc, port, out, exited };
}

/** GET a path on a FRESH connection; resolves with status + body, rejects with the socket error. */
function get(port: number, p: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

describe('1. real signals (a child process running the real lifecycle + shutdown)', () => {
  let child: Child | null = null;
  afterEach(() => {
    if (child && child.proc.exitCode === null) child.proc.kill('SIGKILL');
    child = null;
  });

  it('SIGTERM: the slow request completes with its whole body, a new connection is refused, ticks stop, the database is closed, exit 0', async () => {
    child = await startChild(10_000);
    expect((await get(child.port, '/healthz')).status).toBe(200);
    const slow = get(child.port, '/slow');
    await sleep(300);
    const ticksBefore = child.out.filter((l) => l.startsWith('tick')).length;
    expect(ticksBefore).toBeGreaterThan(0);
    child.proc.kill('SIGTERM');
    await sleep(300);
    await expect(get(child.port, '/healthz')).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    const res = await slow;
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(200_000);
    expect(res.body.startsWith('A')).toBe(true);
    expect(res.body.endsWith('B')).toBe(true);

    const { code } = await child.exited;
    expect(code).toBe(0);
    const lines = child.out;
    const sig = lines.findIndex((l) => l.startsWith('[shutdown] signal=SIGTERM in_flight=1 ticks=0'));
    expect(sig).toBeGreaterThanOrEqual(0);
    // No scheduled tick after the signal line (the interval was cleared in the same step).
    expect(lines.slice(sig).some((l) => l.startsWith('tick'))).toBe(false);
    const done = lines.findIndex((l) => /^\[shutdown\] done ms=\d+ cut=0 ticks=0$/.test(l));
    expect(done).toBeGreaterThan(sig);
    expect(lines.indexOf('disconnected')).toBeGreaterThan(sig);
    expect(lines.indexOf('disconnected')).toBeLessThan(done);
    // Logs carry counts only.
    expect(lines.filter((l) => l.startsWith('[shutdown]')).join('\n')).not.toMatch(/\/slow|127\.0\.0\.1|http/);
  }, 40_000);

  it('a request still open at the grace is cut, cut=1 is logged, and the exit still happens (code 0)', async () => {
    child = await startChild(400);
    const hung = get(child.port, '/forever');
    hung.catch(() => undefined);
    await sleep(300);
    const t = Date.now();
    child.proc.kill('SIGTERM');
    await expect(hung).rejects.toBeDefined(); // the socket was closed under the client
    const { code, at } = await child.exited;
    expect(code).toBe(0);
    expect(at - t).toBeLessThan(5_000);
    expect(child.out.some((l) => /^\[shutdown\] done ms=\d+ cut=1 ticks=0$/.test(l))).toBe(true);
  }, 40_000);

  it('the REAL boot (src/index.ts): armed at boot, answers /healthz, SIGTERM → drained, schedulers stopped, database closed, exit 0', async () => {
    child = await startChild(5_000, path.join(ROOT, 'src', 'index.ts'), 'listening on');
    expect(child.out.some((l) => /^\[shutdown\] armed grace_ms=5000 /.test(l))).toBe(true);
    expect((await get(child.port, '/healthz')).status).toBe(200);
    child.proc.kill('SIGTERM');
    const { code } = await child.exited;
    expect(code).toBe(0);
    expect(child.out.some((l) => /^\[shutdown\] signal=SIGTERM in_flight=0 ticks=\d+$/.test(l))).toBe(true);
    expect(child.out.some((l) => /^\[shutdown\] done ms=\d+ cut=0 ticks=\d+$/.test(l))).toBe(true);
    await expect(get(child.port, '/healthz')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  }, 90_000);

  it('a second SIGTERM exits at once (code 1) instead of waiting out the grace', async () => {
    child = await startChild(20_000);
    const hung = get(child.port, '/forever');
    hung.catch(() => undefined);
    await sleep(300);
    child.proc.kill('SIGTERM');
    await sleep(300);
    const t = Date.now();
    child.proc.kill('SIGTERM');
    const { code, at } = await child.exited;
    expect(code).toBe(1);
    expect(at - t).toBeLessThan(3_000);
    expect(child.out.some((l) => l.startsWith('[shutdown] second signal=SIGTERM'))).toBe(true);
    expect(child.out.some((l) => l.startsWith('[shutdown] done'))).toBe(false);
  }, 40_000);
});

/* ------------------------------------------------------------------ */
/* 2. The registry                                                     */
/* ------------------------------------------------------------------ */

describe('2. lifecycle registry: no new tick after the signal, running ticks are tracked', () => {
  function captureSchedule() {
    const stop = jest.fn();
    const calls: Array<{ expression: string; fn: (ctx: unknown) => unknown; options: unknown; extra: number }> = [];
    jest.spyOn(cron, 'schedule').mockImplementation(((expression: string, fn: (ctx: unknown) => unknown, ...rest: unknown[]) => {
      calls.push({ expression, fn, options: rest[0], extra: rest.length });
      return { stop } as never;
    }) as never);
    return { stop, calls };
  }

  it('scheduleCron passes the expression and options through untouched and runs the job as before', async () => {
    const { calls } = captureSchedule();
    const job = jest.fn(async () => 'done');
    scheduleCron('* * * * *', job, { timezone: 'Asia/Kolkata' });
    scheduleCron('*/5 * * * *', job);
    expect(calls[0]).toMatchObject({ expression: '* * * * *', options: { timezone: 'Asia/Kolkata' }, extra: 1 });
    expect(calls[1]).toMatchObject({ expression: '*/5 * * * *', extra: 0 }); // no options → exactly two arguments, as before
    await expect(calls[0].fn({})).resolves.toBe('done');
    expect(job).toHaveBeenCalledTimes(1);
  });

  it('a running tick is tracked until it settles (rejection included, and the caller still sees the rejection)', async () => {
    const { calls } = captureSchedule();
    let release!: () => void;
    scheduleCron('* * * * *', () => new Promise<void>((r) => (release = r)));
    const p = calls[0].fn({}) as Promise<void>;
    expect(runningTicks()).toBe(1);
    release();
    await p;
    await sleep(0);
    expect(runningTicks()).toBe(0);

    scheduleCron('* * * * *', () => Promise.reject(new Error('boom')));
    const bad = calls[1].fn({}) as Promise<void>;
    expect(runningTicks()).toBe(1);
    await expect(bad).rejects.toThrow('boom'); // node-cron's own error path still sees it
    await sleep(0);
    expect(runningTicks()).toBe(0);
  });

  it('after beginShutdown: every cron task is stopped once, and a callback that fires anyway does nothing', async () => {
    const { stop, calls } = captureSchedule();
    const jobs = [jest.fn(), jest.fn(), jest.fn()];
    jobs.forEach((j) => scheduleCron('* * * * *', j));
    expect(beginShutdown().stopped).toBe(3);
    expect(stop).toHaveBeenCalledTimes(3);
    expect(isShuttingDown()).toBe(true);
    for (const c of calls) await c.fn({});
    jobs.forEach((j) => expect(j).not.toHaveBeenCalled());
    // Idempotent.
    expect(beginShutdown().stopped).toBe(0);
    expect(stop).toHaveBeenCalledTimes(3);
  });

  it('a scheduler registered AFTER the signal (a boot that raced it) is stopped at once and never runs', async () => {
    const { stop, calls } = captureSchedule();
    beginShutdown();
    const job = jest.fn();
    scheduleCron('* * * * *', job);
    expect(stop).toHaveBeenCalledTimes(1);
    await calls[0].fn({});
    expect(job).not.toHaveBeenCalled();
    const fired = jest.fn();
    scheduleTimeout(fired, 10);
    scheduleInterval(fired, 10);
    await sleep(80);
    expect(fired).not.toHaveBeenCalled();
  });

  it('scheduleInterval and scheduleTimeout: run before the signal, never after', async () => {
    const every = jest.fn();
    const once = jest.fn();
    const late = jest.fn();
    scheduleInterval(every, 20);
    scheduleTimeout(once, 20);
    scheduleTimeout(late, 5_000);
    await sleep(110);
    expect(every.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(once).toHaveBeenCalledTimes(1);
    beginShutdown();
    const n = every.mock.calls.length;
    await sleep(120);
    expect(every.mock.calls.length).toBe(n);
    expect(late).not.toHaveBeenCalled();
  });

  it('requestTracker counts the requests in flight; once shutting down it adds Connection: close', async () => {
    const app = express();
    app.use(requestTracker());
    let release!: () => void;
    app.get('/hold', (_req, res) => {
      release = () => res.json({ ok: true });
    });
    app.get('/fast', (_req, res) => res.json({ ok: true }));
    const server = http.createServer(app).listen(0);
    const port = (server.address() as net.AddressInfo).port;
    try {
      const held = get(port, '/hold');
      while (openRequests() < 1) await sleep(10);
      expect(openRequests()).toBe(1);
      release();
      await held;
      await sleep(20);
      expect(openRequests()).toBe(0);
      beginShutdown();
      const r = await request(app).get('/fast');
      expect(r.headers.connection).toBe('close');
    } finally {
      server.close();
    }
  });

  it('/healthz is 200 until the shutdown begins, then 503 with Connection: close', async () => {
    const app = express();
    app.use(healthRouter);
    expect((await request(app).get('/healthz')).status).toBe(200);
    beginShutdown();
    const r = await request(app).get('/healthz');
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ status: 'shutting_down' });
    expect(r.headers.connection).toBe('close');
  });

  it('refuseWhileShuttingDown (the send doors): passes through, then 503 shutting_down without running the handler', async () => {
    const app = express();
    const handler = jest.fn((_req: express.Request, res: express.Response) => res.json({ sent: true }));
    app.post('/door', refuseWhileShuttingDown, handler);
    expect((await request(app).post('/door')).status).toBe(200);
    beginShutdown();
    const r = await request(app).post('/door');
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: 'shutting_down' });
    expect(r.headers['retry-after']).toBe('5');
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------ */
/* 3. The shutdown sequence (in process, fake exit)                    */
/* ------------------------------------------------------------------ */

describe('3. shutdown sequence: running ticks are awaited, up to the grace', () => {
  function harness(graceMs: number) {
    const events: string[] = [];
    const exit = jest.fn((code: number) => void events.push(`exit ${code}`));
    const shutdown = createShutdown({
      server: http.createServer(),
      graceMs,
      pollMs: 10,
      disconnect: async () => void events.push('disconnect'),
      exit,
      log: (l) => void events.push(l),
    });
    return { events, exit, shutdown };
  }

  it('a tick running at the signal is awaited; the exit comes after it, not before', async () => {
    let release!: () => void;
    const calls: Array<(ctx: unknown) => unknown> = [];
    jest.spyOn(cron, 'schedule').mockImplementation(((_e: string, fn: (ctx: unknown) => unknown) => {
      calls.push(fn);
      return { stop: () => undefined } as never;
    }) as never);
    scheduleCron('* * * * *', () => new Promise<void>((r) => (release = () => r())));
    const tick = calls[0]({}) as Promise<void>;
    expect(runningTicks()).toBe(1);

    const { events, exit, shutdown } = harness(5_000);
    const done = shutdown('SIGTERM');
    await sleep(150);
    expect(exit).not.toHaveBeenCalled(); // still waiting for the tick
    expect(events[0]).toBe('[shutdown] signal=SIGTERM in_flight=0 ticks=1');
    release();
    await tick;
    await done;
    expect(exit).toHaveBeenCalledWith(0);
    expect(events.indexOf('disconnect')).toBeGreaterThan(-1);
    expect(events.find((l) => l.startsWith('[shutdown] done'))).toMatch(/^\[shutdown\] done ms=\d+ cut=0 ticks=0$/);
  });

  it('a tick still running at the grace is reported (ticks=1) and the exit still happens', async () => {
    const calls: Array<(ctx: unknown) => unknown> = [];
    jest.spyOn(cron, 'schedule').mockImplementation(((_e: string, fn: (ctx: unknown) => unknown) => {
      calls.push(fn);
      return { stop: () => undefined } as never;
    }) as never);
    scheduleCron('* * * * *', () => new Promise<void>(() => undefined));
    void calls[0]({});
    const { events, exit, shutdown } = harness(100);
    await shutdown('SIGINT');
    expect(exit).toHaveBeenCalledWith(0);
    expect(events.find((l) => l.startsWith('[shutdown] done'))).toMatch(/cut=0 ticks=1$/);
  });

  it('the second signal exits with code 1 without running the sequence again', async () => {
    const { events, exit, shutdown } = harness(5_000);
    const first = shutdown('SIGTERM');
    await shutdown('SIGTERM');
    expect(exit).toHaveBeenCalledWith(1);
    expect(events.some((l) => l.startsWith('[shutdown] second signal=SIGTERM'))).toBe(true);
    await first;
    expect(events.filter((l) => l.startsWith('[shutdown] signal=')).length).toBe(1);
  });

  it('SHUTDOWN_GRACE_MS: a whole number 0–120000, anything else is the default 25000', () => {
    expect(parseShutdownGraceMs(undefined)).toBe(25_000);
    expect(parseShutdownGraceMs('')).toBe(25_000);
    expect(parseShutdownGraceMs('abc')).toBe(25_000);
    expect(parseShutdownGraceMs('-5')).toBe(25_000);
    expect(parseShutdownGraceMs('1.5')).toBe(25_000);
    expect(parseShutdownGraceMs('120001')).toBe(25_000);
    expect(parseShutdownGraceMs('0')).toBe(0);
    expect(parseShutdownGraceMs(' 8000 ')).toBe(8_000);
  });
});

/* ------------------------------------------------------------------ */
/* 4. The send path starts no new claim after the signal               */
/* ------------------------------------------------------------------ */

const IST_OFFSET_MIN = 5 * 60 + 30;
const ist = (y: number, m: number, d: number, h: number, min = 0) => new Date(Date.UTC(y, m - 1, d, h, min) - IST_OFFSET_MIN * 60 * 1000);
const campaignIds: string[] = [];
const BASE = { spacingMinutes: 45, dailyCeiling: 20, quietStart: '23:00', quietEnd: '07:00' };

afterAll(async () => {
  if (campaignIds.length) {
    await prisma.event.deleteMany({ where: { campaignId: { in: campaignIds } } });
    await prisma.campaign.deleteMany({ where: { id: { in: campaignIds } } });
  }
  await prisma.$disconnect();
});

describe('4. the send path: no new claim after the signal', () => {
  const portal = () => `test-shutdown-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;

  it('the pacer: before the signal it claims; after it, it makes no claim (claimedAt stays null, the row stays DRAFT)', async () => {
    const now = ist(2026, 12, 10, 12);
    const mk = async (p: string) => {
      const c = await prisma.campaign.create({
        data: { portal: p, title: 'Supreme Court ruling [Read Judgment]', body: '.', url: 'https://taxscan.in', target: { type: 'all' }, status: 'DRAFT', sendQueue: 'QUALIFIED', authority: 'Supreme Court', createdAt: ist(2026, 12, 10, 11) },
      });
      campaignIds.push(c.id);
      return c;
    };
    const sender = async () => ({ ok: true as const, statusCode: 201 });

    // Control: the same setup claims and sends (so the assertion below can fail).
    const p1 = portal();
    const c1 = await mk(p1);
    const r1 = await runPacerTick({ ...BASE, now, portal: p1, sender });
    expect(r1.reason).toBe('sent');
    expect((await prisma.campaign.findUnique({ where: { id: c1.id } }))?.claimedAt).not.toBeNull();

    beginShutdown();
    const p2 = portal();
    const c2 = await mk(p2);
    const r2 = await runPacerTick({ ...BASE, now, portal: p2, sender });
    expect(r2.reason).toBe('shutting_down');
    expect(r2.campaignId).toBeNull();
    const after = await prisma.campaign.findUnique({ where: { id: c2.id } });
    expect(after?.status).toBe('DRAFT');
    expect(after?.claimedAt).toBeNull();
    expect(await prisma.event.count({ where: { campaignId: c2.id } })).toBe(0);
  });

  it('the pacer tick that is running at the signal finishes its own send (the claim it already holds is not abandoned)', async () => {
    const p = portal();
    const c = await prisma.campaign.create({
      data: { portal: p, title: 'Supreme Court ruling [Read Judgment]', body: '.', url: 'https://taxscan.in', target: { type: 'all' }, status: 'DRAFT', sendQueue: 'QUALIFIED', authority: 'Supreme Court', createdAt: ist(2026, 12, 10, 11) },
    });
    campaignIds.push(c.id);
    // The signal arrives while the send is in progress: the sender itself raises it.
    let signalled = false;
    const sender = async () => {
      if (!signalled) {
        signalled = true;
        beginShutdown();
      }
      return { ok: true as const, statusCode: 201 };
    };
    const sub = await prisma.subscriber.create({
      data: { endpoint: `https://test-shutdown.example.com/${Date.now()}-${Math.floor(Math.random() * 1e9)}`, p256dh: 'p', auth: 'a', portal: p, topics: ['all'] },
    });
    try {
      const r = await runPacerTick({ ...BASE, now: ist(2026, 12, 10, 12), portal: p, sender });
      expect(signalled).toBe(true);
      expect(r.reason).toBe('sent');
      expect((await prisma.campaign.findUnique({ where: { id: c.id } }))?.status).toBe('SENT');
    } finally {
      await prisma.event.deleteMany({ where: { subscriberId: sub.id } });
      await prisma.subscriber.delete({ where: { id: sub.id } });
    }
  });

  it('the sweeper: a due SCHEDULED campaign is not claimed after the signal (stays SCHEDULED, nothing sent)', async () => {
    const p = portal();
    const c = await prisma.campaign.create({
      data: { portal: p, title: 'Due', body: 'b', url: 'https://taxscan.in', target: { type: 'all' }, status: 'SCHEDULED', scheduledAt: ist(2026, 12, 10, 7, 0) },
    });
    campaignIds.push(c.id);
    beginShutdown();
    let sends = 0;
    const r = await sweepScheduledCampaigns({ sender: async () => (sends++, { ok: true as const, statusCode: 201 }), now: ist(2026, 12, 10, 12), cap: 100 });
    expect(r.swept).toBe(0);
    expect(sends).toBe(0);
    const after = await prisma.campaign.findUnique({ where: { id: c.id } });
    expect(after?.status).toBe('SCHEDULED');
    expect(after?.scheduledAt?.toISOString()).toBe(ist(2026, 12, 10, 7, 0).toISOString());
  });
});

/* ------------------------------------------------------------------ */
/* 5. The container reaches node with the signal                       */
/* ------------------------------------------------------------------ */

describe('5. container start: node receives the signal (exec form, no npm / sh in between)', () => {
  it('the Dockerfile CMD is exec form and does not go through npm', () => {
    const cmd = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8').split('\n').filter((l) => /^CMD\b/.test(l));
    expect(cmd).toEqual(['CMD ["sh", "scripts/docker-start.sh"]']);
  });

  it('docker-start.sh runs the migration, then EXECs node: node is the process that was started, and SIGTERM reaches it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-start-'));
    let group: number | undefined;
    try {
      fs.mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'dist'));
      fs.writeFileSync(path.join(dir, 'node_modules', '.bin', 'prisma'), '#!/bin/sh\necho "prisma $*" >> order.log\n', { mode: 0o755 });
      fs.writeFileSync(
        path.join(dir, 'dist', 'index.js'),
        "require('fs').appendFileSync('order.log','node started\\n');console.log('pid='+process.pid);process.on('SIGTERM',()=>{console.log('got SIGTERM');process.exit(0)});setInterval(()=>{},1000);",
      );
      // detached = its own process group, so the cleanup below can kill a child the script left behind if the test fails.
      const proc = spawn('sh', [path.join(ROOT, 'scripts', 'docker-start.sh')], { cwd: dir, detached: true });
      group = proc.pid;
      let out = '';
      proc.stdout.on('data', (d: Buffer) => (out += d.toString()));
      const exited = new Promise<number | null>((r) => proc.once('exit', (c) => r(c)));
      const t0 = Date.now();
      while (!out.includes('pid=')) {
        if (Date.now() - t0 > 10_000) throw new Error(`no node output: ${out}`);
        await sleep(25);
      }
      expect(out).toContain(`pid=${proc.pid}`); // the shell was REPLACED by node (exec), not left as its parent
      proc.kill('SIGTERM');
      expect(await exited).toBe(0);
      expect(out).toContain('got SIGTERM');
      expect(fs.readFileSync(path.join(dir, 'order.log'), 'utf8')).toBe('prisma migrate deploy\nnode started\n');
    } finally {
      if (group) {
        try {
          process.kill(-group, 'SIGKILL');
        } catch {
          // already gone
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------ */
/* 6. Every scheduler goes through the lifecycle (source scan)         */
/* ------------------------------------------------------------------ */

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === '__tests__') continue;
      sourceFiles(p, out);
    } else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('6. no scheduler can bypass the lifecycle', () => {
  const files = sourceFiles(path.join(ROOT, 'src')).map((p) => ({ rel: path.relative(ROOT, p), text: fs.readFileSync(p, 'utf8') }));
  const code = (text: string) => text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));

  it('no bare cron.schedule( or setInterval( outside src/lib/lifecycle.ts', () => {
    const bad: string[] = [];
    for (const f of files) {
      if (f.rel === path.join('src', 'lib', 'lifecycle.ts')) continue;
      code(f.text).forEach((l, i) => {
        if (/\bcron\.schedule\(|\bsetInterval\(/.test(l)) bad.push(`${f.rel}:${i + 1}: ${l.trim()}`);
      });
    }
    expect(bad).toEqual([]);
  });

  it('every setTimeout( is an abort timer, a promise sleep, or the request-scoped list deadline — never a delayed job (those use scheduleTimeout)', () => {
    const bad: string[] = [];
    for (const f of files) {
      if (f.rel === path.join('src', 'lib', 'lifecycle.ts') || f.rel === path.join('src', 'services', 'whatsapp', 'deadline.ts')) continue;
      code(f.text).forEach((l, i) => {
        if (!/\bsetTimeout\(/.test(l)) return;
        if (/abort\(\)/.test(l)) return; // AbortController timeouts on outbound calls
        if (/setTimeout\((r|res|resolve|done)\b/.test(l)) return; // `await new Promise((r) => setTimeout(r, ms))` sleeps inside a running job
        bad.push(`${f.rel}:${i + 1}: ${l.trim()}`);
      });
    }
    expect(bad).toEqual([]);
  });

  it('the node-cron import is used only for validate() outside lifecycle.ts (the three schedule* helpers are the way in)', () => {
    const bad: string[] = [];
    for (const f of files) {
      if (f.rel === path.join('src', 'lib', 'lifecycle.ts')) continue;
      code(f.text).forEach((l, i) => {
        if (/\bcron\.(?!validate\b)\w+\(/.test(l)) bad.push(`${f.rel}:${i + 1}: ${l.trim()}`);
      });
    }
    expect(bad).toEqual([]);
  });
});
