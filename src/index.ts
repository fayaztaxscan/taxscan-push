// IMPORTANT: env import runs dotenv.config() as a side effect — must happen
// before the startup check so .env values are loaded into process.env first.
import { env, ssoBootLine } from './lib/env';
import { authBootLines } from './lib/emailAuth';
import { isEmailConfigured } from './lib/email';
import { assertRequiredEnv } from './lib/startupCheck';

// Fail-fast if any required deploy var is unset. Exits non-zero so Railway
// (or any orchestrator) marks the deploy as failed instead of routing traffic.
assertRequiredEnv();

import { createApp } from './app';
import { startPoller } from './services/poller';
import { startSweeper } from './services/sweeper';
import { startPacer } from './services/pacer';
import { startReportScheduler } from './services/reportScheduler';
import { startReconciler, startRetention } from './services/reconciler';
import { startGaReadsSync } from './services/gaReads';
import { startCmsViewsSync } from './services/cmsViews/sync';
import { startReadsReportCron } from './services/readsReport';
import { startSearchSurfacesSync } from './services/searchSurfaces';
import { startAuditRetentionSweeper } from './sweepers/auditRetention';
import { startEventRetentionSweeper } from './sweepers/eventRetention';
import { startDigestRetentionSweeper } from './sweepers/digestRetention';
import { startBackupCron } from './services/backup';
import { startSubscriberSnapshot } from './services/subscriberSnapshot';
import { startMetricsWarmer } from './services/metrics';
import { startSsoStatusJob } from './services/sso/statusJob';
import { startDigestScheduler } from './services/digest/scheduler';
import { startLinkedInWorker } from './services/linkedin/worker';
import { startFacebookWorker } from './services/facebook/worker';
import { startTelegramWorker } from './services/telegram/worker';
import { startLinkedInTokenRenewal } from './services/linkedin/token';
import { startWhatsAppNudge } from './services/whatsapp/nudge';
import { logWhatsAppAllPushes } from './services/whatsapp/queue';
import { logWhatsAppDevices } from './services/whatsapp/devices';
import { socialAnyLinkBootLine } from './services/social/allPushes';
import { startAudienceSync } from './services/audience/boot';
import { noticesBootLine } from './services/audience/notices';
import { createMockDigestSender, createMockTagClient } from './services/digest/mockSender';
import { mockSendersEnabled } from './lib/mockSenderGuard';
import { setStaffPushTransport } from './services/staffPush';
import { safeErrorLog } from './lib/httpErrors';
import { prisma } from './lib/prisma';
import { installShutdown } from './lib/shutdown';
import type { Sender } from './services/send';

// When E2E_MOCK_SENDER=true, swap web-push for an in-memory success sender so
// the Playwright spec can exercise the real dispatch path without touching FCM.
// Refused in production (push and digest would both be faked): log and exit.
let useMocks = false;
try {
  useMocks = mockSendersEnabled(process.env);
} catch (err) {
  // Through the shared redactor, like every other error log (no raw message on this path either).
  // eslint-disable-next-line no-console
  console.error('FATAL: mock sender guard refused to start', safeErrorLog(err));
  process.exit(1);
}
const mockSender: Sender | undefined = useMocks ? async () => ({ ok: true, statusCode: 201 }) : undefined;
// Staff devices (digest task 14) are faked by the same switch: nothing leaves the machine.
if (useMocks) setStaffPushTransport(async () => ({ ok: true, statusCode: 201 }));

// The same switch gives the digest routes AND the digest scheduler tick one
// shared in-memory Mailercloud stand-in (no network, nobody mailed), so the
// morning run, Send now / Retry now / Test send can be exercised locally.
// Never set in production.
const mockDigestSender = mockSender ? createMockDigestSender() : undefined;
const mockTagClient = mockSender ? createMockTagClient() : undefined;
const app = createApp({
  sender: mockSender,
  ...(mockDigestSender ? { digest: { sender: mockDigestSender, tagClient: mockTagClient } } : {}),
});

const server = app.listen(env.port, () => {
  // eslint-disable-next-line no-console
  console.log(
    `taxscan-push listening on http://localhost:${env.port}${mockSender ? ' [MOCK SENDER]' : ''}`,
  );
  // eslint-disable-next-line no-console
  console.log(`[shutdown] armed grace_ms=${env.shutdownGraceMs} (SIGTERM / SIGINT: drain, stop the schedulers, close the database, exit 0)`);
  startPoller();
  startSweeper();
  startPacer();
  startReportScheduler();
  startReconciler();
  startRetention();
  startGaReadsSync();
  startCmsViewsSync();
  startReadsReportCron();
  startSearchSurfacesSync();
  startAuditRetentionSweeper();
  startEventRetentionSweeper();
  startDigestRetentionSweeper();
  startBackupCron();
  startSubscriberSnapshot();
  startMetricsWarmer();
  startDigestScheduler(undefined, undefined, mockDigestSender ? { sender: mockDigestSender, tagClient: mockTagClient } : {});
  startAudienceSync();
  // "Sign in with Taxscan CMS": one boot line (off / both / sso_only, or off with the variable that is missing), and the 10-minute
  // status check only when it is on.
  // eslint-disable-next-line no-console
  console.log(ssoBootLine(env.sso));
  // "Forgot password?" / "Email me a code": on or off, and why a door that is on cannot send (no e-mail sender, or no APP_BASE_URL for the link).
  for (const line of authBootLines(env.auth, { configured: isEmailConfigured(), linkBaseKnown: env.appBaseUrl !== '' || env.nodeEnv !== 'production' })) {
    // eslint-disable-next-line no-console
    console.log(line);
  }
  startSsoStatusJob();
  // eslint-disable-next-line no-console
  console.log(noticesBootLine(env.notices, env.audience.cms.allowedIps));
  startLinkedInWorker();
  startFacebookWorker();
  startTelegramWorker();
  startLinkedInTokenRenewal();
  startWhatsAppNudge();
  logWhatsAppAllPushes();
  logWhatsAppDevices();
  // eslint-disable-next-line no-console
  console.log(socialAnyLinkBootLine());
});

// Graceful shutdown (brief 2026-12-10-graceful-shutdown): registered the moment the socket is bound, before the schedulers start, so a
// SIGTERM during boot is handled too. Railway sends SIGTERM at the end of a release and SIGKILL after RAILWAY_DEPLOYMENT_DRAINING_SECONDS
// (30), so the 25 s grace fits inside it.
installShutdown({ server, graceMs: env.shutdownGraceMs, disconnect: () => prisma.$disconnect(), exit: (code) => process.exit(code) });
