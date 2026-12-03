/* eslint-disable no-console */
/**
 * A LOCAL demo of "Sign in with Taxscan CMS" for the browser check (brief 2026-12-03-cms-sso, acceptance 9). Runs the real Express app
 * (with the built admin SPA at /admin) against the fake CMS provider of the tests — no real provider, no real keys, nothing outside this
 * machine. REFUSES to run unless DATABASE_URL points at localhost.
 *
 *   (cd admin && npm run build)                                   # the SPA the app serves at /admin
 *   npx ts-node-dev --transpile-only --respawn=false docs/briefs/2026-12-03-cms-sso.shots/demo-server.ts
 *   npx ts-node-dev --transpile-only --respawn=false docs/briefs/2026-12-03-cms-sso.shots/demo-server.ts --cleanup
 *
 * App + admin:  http://127.0.0.1:3000/admin/            Control (GET, change anything without a restart):  http://127.0.0.1:3001/…
 *   /mode/off | /mode/both | /mode/sso_only              the SSO switch
 *   /person?sub=4821&email=linked.person@taxscan.test&verified=1     who the fake CMS signs in as next
 *   /cms-unavailable/on | /cms-unavailable/off           the fake CMS stops / starts answering discovery
 *   /status?sub=4821&active=0                            what the fake CMS' /status says about a person
 *   /run-status                                          run the 10-minute check now
 * Seeded (password `DemoPassw0rd!Demo`): ui-admin@localhost.test (ADMIN), ui-publisher@localhost.test (PUBLISHER, not linked),
 * ui-linked@localhost.test (PUBLISHER, linked to sub 4821), ui-inactive@localhost.test (PUBLISHER, linked, the CMS says not active),
 * and an open invite for ui-invitee@localhost.test (its link is printed).
 */
import http from 'node:http';
import bcrypt from 'bcrypt';
import { env } from '../../../src/lib/env';
import { prisma } from '../../../src/lib/prisma';
import { createApp } from '../../../src/app';
import { createInviteToken } from '../../../src/lib/invites';
import { resetSsoProviderCache } from '../../../src/services/sso/provider';
import { runSsoStatusCheck } from '../../../src/services/sso/statusJob';
import { FakeCms } from '../../../src/__tests__/ssoFakeCms';

const PASSWORD = 'DemoPassw0rd!Demo';
const EMAILS = ['ui-admin', 'ui-publisher', 'ui-linked', 'ui-inactive', 'ui-invitee'].map((n) => `${n}@localhost.test`);

async function cleanup(): Promise<void> {
  const users = await prisma.user.findMany({ where: { email: { in: EMAILS } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL audit_log.allow_purge = 'true'`);
    if (ids.length) await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "userId" = ANY(${ids}::text[])`;
    await tx.$executeRaw`DELETE FROM "AuditLog" WHERE "resourceType" = 'sso'`;
  });
  await prisma.userInvite.deleteMany({ where: { email: { in: EMAILS } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.ssoLoginAttempt.deleteMany({});
}

async function main(): Promise<void> {
  const dbHost = new URL(process.env.DATABASE_URL ?? 'postgresql://nowhere').hostname;
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(dbHost)) {
    console.error(`REFUSING: DATABASE_URL points at "${dbHost}", not localhost.`);
    process.exit(1);
  }
  if (process.argv.includes('--cleanup')) {
    await cleanup();
    console.log('demo rows removed');
    await prisma.$disconnect();
    return;
  }

  const cms = await FakeCms.start({ appOrigin: 'http://127.0.0.1:3000' });
  Object.assign(env.sso, {
    mode: 'both',
    requested: 'both',
    off: null,
    issuer: cms.issuer,
    clientId: cms.clientId,
    clientSecret: cms.clientSecret,
    redirectUri: cms.redirectUri,
    postLogoutUri: cms.postLogoutUri,
  });
  cms.browserSignIn = { sub: '4821', email: 'linked.person@taxscan.test', emailVerified: true };

  await cleanup();
  const passwordHash = await bcrypt.hash(PASSWORD, 8);
  const mk = (name: string, role: 'ADMIN' | 'PUBLISHER', cms?: { sub: string; email: string; active: boolean | null }) =>
    prisma.user.create({
      data: {
        email: `${name}@localhost.test`,
        passwordHash,
        role,
        ...(cms ? { cmsIss: env.sso.issuer, cmsSub: cms.sub, cmsEmail: cms.email, cmsLinkedAt: new Date(), cmsActive: cms.active } : {}),
      },
    });
  await mk('ui-admin', 'ADMIN');
  await mk('ui-publisher', 'PUBLISHER');
  await mk('ui-linked', 'PUBLISHER', { sub: '4821', email: 'linked.person@taxscan.test', active: true });
  await mk('ui-inactive', 'PUBLISHER', { sub: '4822', email: 'inactive.person@taxscan.test', active: false });
  const inv = createInviteToken();
  await prisma.userInvite.create({ data: { email: 'ui-invitee@localhost.test', role: 'PUBLISHER', tokenHash: inv.tokenHash, expiresAt: inv.expiresAt } });

  const app = createApp({ rateLimit: { publicPerMin: 10000, loginPerMin: 10000 } });
  app.listen(3000, '127.0.0.1', () => console.log('app + admin: http://127.0.0.1:3000/admin/'));
  console.log(`invite link: http://127.0.0.1:3000/admin/accept-invite?token=${inv.token}`);

  const control = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const [, a, b] = u.pathname.split('/');
    let msg = 'ok';
    if (a === 'mode' && (b === 'off' || b === 'both' || b === 'sso_only')) {
      env.sso.mode = b;
      msg = `mode ${b}`;
    } else if (a === 'person') {
      cms.browserSignIn = { sub: u.searchParams.get('sub') ?? '4821', email: u.searchParams.get('email') ?? 'linked.person@taxscan.test', emailVerified: u.searchParams.get('verified') !== '0' };
      msg = 'person set';
    } else if (a === 'cms-unavailable') {
      cms.discoveryMode = b === 'on' ? '404' : 'ok';
      resetSsoProviderCache();
      msg = `cms unavailable ${b}`;
    } else if (a === 'status') {
      cms.statusActive.set(u.searchParams.get('sub') ?? '', u.searchParams.get('active') !== '0');
      msg = 'status set';
    } else if (a === 'run-status') {
      void runSsoStatusCheck({ sleep: async () => undefined }).then((r) => {
        res.end(JSON.stringify(r));
      });
      return;
    } else msg = 'unknown';
    res.end(msg);
  });
  control.listen(3001, '127.0.0.1', () => console.log('control: http://127.0.0.1:3001/mode/both …'));
}

void main();
