import { Router } from 'express';
import { isShuttingDown } from '../lib/lifecycle';

export const healthRouter = Router();

healthRouter.get('/healthz', (_req, res) => {
  // no-store so an external uptime pinger always reaches the live worker.
  // The whole point of the pinger is to keep Railway warm; a cached 200
  // would defeat that.
  res.setHeader('Cache-Control', 'no-store');
  // Draining (SIGTERM received, brief 2026-12-10-graceful-shutdown): 503 so nothing sends this container new traffic.
  if (isShuttingDown()) {
    res.setHeader('Connection', 'close');
    return res.status(503).json({ status: 'shutting_down' });
  }
  return res.json({ status: 'ok' });
});
