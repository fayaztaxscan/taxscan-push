import cron from 'node-cron';
import type { ReportEmailRun } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { defaultEmailSender, isEmailConfigured, type EmailSender } from '../lib/email';
import { buildReport, renderReportEmail, reportWindow } from './reports';
import { readsSummaryForWindow, type ReadsEmailSummary } from './readsReport';
import { readsEnabled } from './reads';
import { safeErrorLog } from '../lib/httpErrors';
import { redactText } from '../lib/redact';
import { scheduleCron } from '../lib/lifecycle';

/**
 * Weekly/monthly coverage-report emails (SEND_PACING_PLAN.md / reports).
 * Recipients = active app users (User.email) + active report-only emails
 * (ReportRecipient), deduped. Internal — never sent to push subscribers.
 */

export type ReportRunResult = {
  period: 'weekly' | 'monthly';
  recipients: number;
  sent: number;
  failed: number;
  total: number;
};

/** Active app-user emails + active report-only emails, deduped (lowercased). */
export async function reportRecipientEmails(): Promise<string[]> {
  const [users, extra] = await Promise.all([
    prisma.user.findMany({ where: { isActive: true }, select: { email: true } }),
    prisma.reportRecipient.findMany({ where: { active: true }, select: { email: true } }),
  ]);
  const set = new Set<string>();
  for (const u of users) set.add(u.email.trim().toLowerCase());
  for (const r of extra) set.add(r.email.trim().toLowerCase());
  return [...set];
}

/** The newest scheduled run for a portal, or null before the first one. */
export async function lastReportEmailRun(portal: string): Promise<ReportEmailRun | null> {
  return prisma.reportEmailRun.findFirst({
    where: { portal },
    orderBy: { ranAt: 'desc' },
  });
}

/**
 * Persists the outcome of a scheduled run so the Reports screen can warn
 * about a failed send. Never throws: the email has already gone out (or
 * not) by the time this runs, and a bookkeeping failure must not turn a
 * successful send into a crashed cron.
 */
async function recordReportEmailRun(input: {
  portal: string;
  period: 'weekly' | 'monthly';
  ranAt: Date;
  recipients: number;
  sent: number;
  failed: number;
  error: string | null;
}): Promise<void> {
  try {
    await prisma.reportEmailRun.create({
      data: { ...input, error: input.error ? input.error.slice(0, 500) : null },
    });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[report] could not record the run', safeErrorLog(e, { stack: true }));
  }
}

type PreparedReportEmail = { report: Awaited<ReturnType<typeof buildReport>>; subject: string; html: string; text: string; emails: string[] };

/** Builds the report, its rendered email and the recipient list — everything before the first send. */
async function prepareReportEmail(args: {
  portal: string;
  period: 'weekly' | 'monthly';
  start: Date;
  end: Date;
  recipients?: string[];
}): Promise<PreparedReportEmail> {
  const { portal, start, end } = args;
  const report = await buildReport({ portal, period: args.period, start, end });

  // "How it was read" section — only when read tracking is on, and never a
  // reason for the coverage email to fail: any error just drops the section.
  let reads: ReadsEmailSummary | undefined;
  if (readsEnabled()) {
    try {
      reads = (await readsSummaryForWindow({ start, end, portal })) ?? undefined;
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[report] reads summary failed — sending without the reads section', safeErrorLog(e, { stack: true }));
    }
  }
  const { subject, html, text } = renderReportEmail(report, reads);

  const emails = args.recipients ?? (await reportRecipientEmails());
  return { report, subject, html, text, emails };
}

export async function sendScheduledReport(opts: {
  period: 'weekly' | 'monthly';
  now?: Date;
  sender?: EmailSender;
  portal?: string;
  recipients?: string[];
  /**
   * Whether this run becomes the state the Reports banner reads. False for
   * the "Email me a test" preview: a personal test must neither raise the
   * warning nor clear one a real failed send has raised.
   */
  record?: boolean;
}): Promise<ReportRunResult> {
  const now = opts.now ?? new Date();
  const sender = opts.sender ?? defaultEmailSender;
  const portal = opts.portal ?? env.rss.portal;

  const { start, end } = reportWindow(opts.period, now);
  // Anything that fails before the first email (building the report, loading
  // the recipient list) is still recorded as a run, so the Reports banner
  // shows it — otherwise the cron only logged it and the banner stayed clear
  // while nobody got the email.
  let prepared: PreparedReportEmail;
  try {
    prepared = await prepareReportEmail({ portal, period: opts.period, start, end, recipients: opts.recipients });
  } catch (e) {
    if (opts.record !== false) {
      await recordReportEmailRun({
        portal,
        period: opts.period,
        ranAt: now,
        recipients: 0,
        sent: 0,
        failed: 0,
        error: `Not sent — failed before sending: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
    throw e;
  }
  const { report, subject, html, text, emails } = prepared;

  let sent = 0;
  let failed = 0;
  // The provider usually fails the same way for every recipient (an expired
  // plan, a bad key), so the first error is the one worth surfacing.
  let firstError: string | null = null;
  for (const to of emails) {
    const r = await sender({ to, subject, html, text });
    if (r.ok) sent += 1;
    else {
      failed += 1;
      if (firstError === null) firstError = r.error;
      // eslint-disable-next-line no-console
      console.error('[report] email failed', { recipientNo: sent + failed, of: emails.length, error: redactText(String(r.error ?? '')) });
    }
  }
  // eslint-disable-next-line no-console
  console.log(
    `[report] ${opts.period} sent=${sent} failed=${failed} recipients=${emails.length} articles=${report.total}`,
  );
  if (opts.record !== false) {
    await recordReportEmailRun({
      portal,
      period: opts.period,
      ranAt: now,
      recipients: emails.length,
      sent,
      failed,
      error: firstError,
    });
  }
  return { period: opts.period, recipients: emails.length, sent, failed, total: report.total };
}

let started = false;

export function startReportScheduler(): void {
  if (!env.reports.enabled) {
    // eslint-disable-next-line no-console
    console.log('[report] disabled (set REPORTS_ENABLED=true to start)');
    return;
  }
  if (!isEmailConfigured()) {
    // eslint-disable-next-line no-console
    console.warn('[report] email not configured (ELASTICEMAIL_API_KEY/EMAIL_FROM) — scheduler not started');
    return;
  }
  for (const c of [env.reports.weeklyCron, env.reports.monthlyCron]) {
    if (!cron.validate(c)) throw new Error(`Invalid report cron: ${c}`);
  }
  if (started) return;
  started = true;

  scheduleCron(
    env.reports.weeklyCron,
    () =>
      sendScheduledReport({ period: 'weekly' }).catch((e) =>
        // eslint-disable-next-line no-console
        console.error('[report] weekly run failed', safeErrorLog(e, { stack: true })),
      ),
    { timezone: env.rss.tz },
  );
  scheduleCron(
    env.reports.monthlyCron,
    () =>
      sendScheduledReport({ period: 'monthly' }).catch((e) =>
        // eslint-disable-next-line no-console
        console.error('[report] monthly run failed', safeErrorLog(e, { stack: true })),
      ),
    { timezone: env.rss.tz },
  );
  // eslint-disable-next-line no-console
  console.log(
    `[report] scheduled weekly="${env.reports.weeklyCron}" monthly="${env.reports.monthlyCron}" tz=${env.rss.tz}`,
  );
}
