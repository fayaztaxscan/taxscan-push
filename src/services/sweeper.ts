import cron from 'node-cron';
import type { Campaign } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { safeErrorLog } from '../lib/httpErrors';
import { isQuietHours, nextAllowedAt } from '../lib/quietHours';
import { executeCampaign, type Sender } from './send';
import { isShuttingDown, scheduleCron } from '../lib/lifecycle';
import { defaultEmailSender, type EmailSender } from '../lib/email';
import { recordAudit } from '../lib/audit';
import { isPageGone, type LinkCheckDeps } from './linkCheck';

export type SweepDeps = LinkCheckDeps & {
  sender?: Sender;
  emailSender?: EmailSender;
  now?: Date;
  cap?: number;
  concurrency?: number;
  quietStart?: string;
  quietEnd?: string;
};

export type SweepResult = {
  found: number;
  swept: number;
  deferred: number;
  /** Not sent because the page was gone (404 / 410). */
  deadLinks: number;
  errors: number;
};

export async function sweepScheduledCampaigns(deps: SweepDeps = {}): Promise<SweepResult> {
  const now = deps.now ?? new Date();
  const quietStart = deps.quietStart ?? env.send.quietStart;
  const quietEnd = deps.quietEnd ?? env.send.quietEnd;
  const startedAt = Date.now();

  let swept = 0;
  let deferred = 0;
  let errors = 0;
  const gone: Campaign[] = [];

  const due = await prisma.campaign.findMany({
    where: { status: 'SCHEDULED', scheduledAt: { lte: now } },
    orderBy: { scheduledAt: 'asc' },
  });

  for (const campaign of due) {
    // Graceful shutdown: no new claim after the signal. The rest stay SCHEDULED and are due again for the next release's first tick.
    if (isShuttingDown()) break;
    if (isQuietHours(now, quietStart, quietEnd)) {
      const nextAt = nextAllowedAt(now, quietStart, quietEnd);
      // only while still SCHEDULED: a push cancelled since the read is left exactly as it was
      await prisma.campaign.updateMany({
        where: { id: campaign.id, status: 'SCHEDULED' },
        data: { scheduledAt: nextAt },
      });
      deferred++;
      continue;
    }

    // Atomic claim: only proceed if status is still SCHEDULED. Guards against
    // concurrent ticks racing on the same row.
    const claim = await prisma.campaign.updateMany({
      where: { id: campaign.id, status: 'SCHEDULED' },
      data: { status: 'DRAFT' },
    });
    if (claim.count === 0) continue;

    try {
      // The page is checked AFTER the claim (no other tick or cancel can take the row while we wait on the network) and before
      // anything is sent. Gone: EXPIRED, so no push and no social / WhatsApp rows (those follow SENT only).
      if (await isPageGone(campaign.url, deps)) {
        await prisma.campaign.update({ where: { id: campaign.id }, data: { status: 'EXPIRED', notSentReason: 'dead_link' } });
        gone.push(campaign);
        await recordAudit({
          userId: campaign.createdByUserId,
          action: 'CAMPAIGN_DISPATCH_FAILED',
          resourceType: 'campaign',
          resourceId: campaign.id,
          metadata: { campaignId: campaign.id, portal: campaign.portal, reason: 'dead_link' },
        });
        continue;
      }
      await executeCampaign(campaign, {
        sender: deps.sender,
        now,
        cap: deps.cap,
        concurrency: deps.concurrency,
      });
      swept++;
    } catch (err) {
      errors++;
      // eslint-disable-next-line no-console
      console.error('[sweeper] executeCampaign threw', { campaignId: campaign.id, err: safeErrorLog(err, { stack: true }) });
    }
  }

  // after the other due pushes, so a slow mail provider never delays one
  for (const c of gone) await emailNotSent(c, deps.emailSender ?? defaultEmailSender);

  const ms = Date.now() - startedAt;
  // eslint-disable-next-line no-console
  console.log(
    `[sweeper] tick found=${due.length} swept=${swept} deferred=${deferred} dead_link=${gone.length} errors=${errors} ms=${ms}`,
  );

  return { found: due.length, swept, deferred, deadLinks: gone.length, errors };
}

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Tells the person who scheduled it (the internal ElasticEmail channel). Never throws: a failed email changes nothing. */
async function emailNotSent(c: Campaign, send: EmailSender): Promise<void> {
  try {
    const user = c.createdByUserId ? await prisma.user.findUnique({ where: { id: c.createdByUserId }, select: { email: true } }) : null;
    if (!user) {
      // eslint-disable-next-line no-console
      console.warn('[sweeper] scheduled push not sent (page not found), no sender to tell', { campaignId: c.id });
      return;
    }
    const planned = c.scheduledAt ? `${c.scheduledAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })} IST` : 'not recorded';
    const lines = ['It was not sent because the page was not found.', `Title: ${c.title}`, `Link: ${c.url}`, `Planned time: ${planned}`];
    const r = await send({
      to: user.email,
      subject: `Scheduled push not sent: ${c.title.replace(/\s+/g, ' ')}`,
      text: lines.join('\n'),
      html: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(''),
    });
    // eslint-disable-next-line no-console
    if (!r.ok) console.warn('[sweeper] not-sent email failed', { campaignId: c.id });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[sweeper] not-sent email failed', { campaignId: c.id, err: safeErrorLog(err) });
  }
}

let isSweeping = false;

export function startSweeper(): void {
  if (!env.sweeper.enabled) {
    // eslint-disable-next-line no-console
    console.log('[sweeper] disabled (set SWEEPER_ENABLED=true to start)');
    return;
  }
  if (!cron.validate(env.sweeper.cron)) {
    throw new Error(`Invalid SWEEPER_CRON: ${env.sweeper.cron}`);
  }
  scheduleCron(
    env.sweeper.cron,
    async () => {
      if (isSweeping) {
        // eslint-disable-next-line no-console
        console.log('[sweeper] previous tick still running, skipping');
        return;
      }
      isSweeping = true;
      try {
        await sweepScheduledCampaigns();
      } finally {
        isSweeping = false;
      }
    },
    { timezone: env.rss.tz },
  );
  // eslint-disable-next-line no-console
  console.log(`[sweeper] scheduled cron="${env.sweeper.cron}" tz=${env.rss.tz}`);
}
