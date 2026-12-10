// Test-only program for gracefulShutdown.test.ts: the REAL lifecycle + shutdown modules around a tiny express app, run as a child process so
// the test can send it a REAL signal. Routes: /healthz (the real one), /slow (headers + half the body now, the rest after 2 s),
// /forever (never answers). A scheduled interval logs `tick` so the test can see ticks stop at the signal.
import http from 'http';
import express from 'express';
import { healthRouter } from '../../routes/health';
import { requestTracker, scheduleInterval } from '../../lib/lifecycle';
import { installShutdown, parseShutdownGraceMs } from '../../lib/shutdown';

const app = express();
app.use(requestTracker());
app.use(healthRouter);
app.get('/slow', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.write('A'.repeat(100_000));
  setTimeout(() => res.end('B'.repeat(100_000)), 2000);
});
app.get('/forever', () => undefined);

const server = http.createServer(app);
server.listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening'));

let n = 0;
scheduleInterval(() => {
  n += 1;
  console.log(`tick ${n}`);
}, 100);

installShutdown({
  server,
  graceMs: parseShutdownGraceMs(process.env.SHUTDOWN_GRACE_MS),
  disconnect: async () => {
    console.log('disconnected');
  },
  exit: (code) => process.exit(code),
});
