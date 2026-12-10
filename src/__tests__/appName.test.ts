/**
 * The app is called "Taxscan Reach" (renamed from "Taxscan Push", brief
 * 2026-12-10-rename-taxscan-reach). Pins the two server-side places a person
 * reads the name without opening the admin: the invite email and the default
 * sender name of internal mail.
 */
import { buildInviteEmail } from '../lib/email';

describe('app name: Taxscan Reach', () => {
  it('invite email subject, HTML and text say Taxscan Reach, never Taxscan Push', () => {
    const m = buildInviteEmail({
      inviteUrl: 'https://push.taxscan.in/admin/accept-invite?token=abc',
      role: 'PUBLISHER',
      inviterEmail: 'admin@example.com',
      expiresAt: new Date('2026-12-13T00:00:00Z'),
    });
    expect(m.subject).toBe('You have been invited to Taxscan Reach');
    expect(m.html).toContain('<strong>Taxscan Reach</strong>');
    expect(m.text).toContain('to join Taxscan Reach as a publisher.');
    for (const part of [m.subject, m.html, m.text]) expect(part).not.toContain('Taxscan Push');
  });

  it('env.email.fromName defaults to "Taxscan Reach" when EMAIL_FROM_NAME is unset', () => {
    const saved = process.env.EMAIL_FROM_NAME;
    delete process.env.EMAIL_FROM_NAME;
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { env } = require('../lib/env') as typeof import('../lib/env');
        expect(env.email.fromName).toBe('Taxscan Reach');
      });
    } finally {
      if (saved === undefined) delete process.env.EMAIL_FROM_NAME;
      else process.env.EMAIL_FROM_NAME = saved;
    }
  });

  it('an explicit EMAIL_FROM_NAME still wins (prod sets it; the owner changes it after deploy)', () => {
    const saved = process.env.EMAIL_FROM_NAME;
    process.env.EMAIL_FROM_NAME = 'Someone Else';
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { env } = require('../lib/env') as typeof import('../lib/env');
        expect(env.email.fromName).toBe('Someone Else');
      });
    } finally {
      if (saved === undefined) delete process.env.EMAIL_FROM_NAME;
      else process.env.EMAIL_FROM_NAME = saved;
    }
  });
});
