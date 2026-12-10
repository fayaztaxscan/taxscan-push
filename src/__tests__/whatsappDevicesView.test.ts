import {
  adActions,
  adFormToInput,
  adToForm,
  canCancelRequest,
  cleanWindows,
  dayLabel,
  deviceErrorMessage,
  emptyAdForm,
  errorCode,
  istDayOffset,
  istLocalNowRounded,
  istLocalToIso,
  isoToIstLocal,
  kindLabel,
  longStamp,
  postFromBounds,
  repostLine,
  slugFromName,
  slugProblem,
  stamp,
  targetWord,
  validatePostFrom,
  type AdForm,
  type AdView,
} from '../../admin/src/composables/deviceView';

/**
 * WhatsApp Devices (brief 2026-12-10-whatsapp-devices): the screen's pure logic, admin/src/composables/deviceView.ts. Everything on the
 * screen is IST while the server speaks UTC, so the conversions are the part worth pinning: a repost "from 18:00" that arrived as
 * 18:00 UTC would go out five and a half hours late. What the screens look like is checked in a browser, not here.
 */

// Thu 10 Dec 2026, 14:30 IST = 09:00 UTC.
const NOW = Date.parse('2026-12-10T09:00:00Z');

describe('IST conversions', () => {
  it('a datetime-local value is read as IST and sent with +05:30', () => {
    expect(istLocalToIso('2026-12-11T18:00')).toBe('2026-12-11T18:00:00+05:30');
    expect(new Date(istLocalToIso('2026-12-11T18:00')!).toISOString()).toBe('2026-12-11T12:30:00.000Z');
  });

  it.each(['', '2026-12-11', '2026-12-11 18:00', '2026-02-31T10:00', '2026-12-11T24:00', '2026-12-11T10:60', 'tomorrow'])('refuses %p', (v) => {
    expect(istLocalToIso(v)).toBeNull();
  });

  it('an instant becomes the IST wall clock, and back', () => {
    expect(isoToIstLocal('2026-12-11T12:30:00.000Z')).toBe('2026-12-11T18:00');
    expect(isoToIstLocal('2026-12-10T19:00:00Z')).toBe('2026-12-11T00:30'); // crosses midnight IST
    expect(istLocalToIso(isoToIstLocal('2026-12-11T12:30:00.000Z'))).toBe('2026-12-11T18:00:00+05:30');
    expect(isoToIstLocal('not a date')).toBe('');
  });

  it('the Today / Tomorrow days are IST days, not UTC days', () => {
    // 20:00 UTC on the 10th is already 01:30 on the 11th in India.
    const lateUtc = Date.parse('2026-12-10T20:00:00Z');
    expect(istDayOffset(lateUtc, 0)).toBe('2026-12-11');
    expect(istDayOffset(lateUtc, 1)).toBe('2026-12-12');
    expect(istDayOffset(NOW, 0)).toBe('2026-12-10');
  });

  it('labels days and times in IST', () => {
    expect(dayLabel('2026-12-10T05:00:00Z', NOW)).toBeNull(); // 10:30 IST today
    expect(dayLabel('2026-12-09T05:00:00Z', NOW)).toBe('Yesterday');
    expect(dayLabel('2026-12-11T05:00:00Z', NOW)).toBe('Tomorrow');
    expect(dayLabel('2026-12-02T05:00:00Z', NOW)).toBe('2 Dec');
    expect(stamp('2026-12-10T05:00:00Z', NOW)).toBe('Today 10:30');
    expect(stamp('2026-12-09T18:45:00Z', NOW)).toBe('Today 00:15'); // 18:45 UTC = 00:15 IST on the 10th
    expect(stamp(null, NOW)).toBe('—');
    expect(stamp('garbage', NOW)).toBe('—');
    expect(longStamp('2026-12-14T02:30:00Z', NOW)).toBe('Mon 14 Dec, 08:00');
    expect(longStamp('2027-01-04T02:30:00Z', NOW)).toBe('Mon 4 Jan 2027, 08:00');
  });

  it('rounds the default start up to the next quarter hour in IST', () => {
    expect(istLocalNowRounded(NOW)).toBe('2026-12-10T14:30');
    expect(istLocalNowRounded(NOW + 60_000)).toBe('2026-12-10T14:45');
  });
});

describe('repost "post from" time', () => {
  it('accepts a time from now up to 14 days ahead', () => {
    expect(validatePostFrom('2026-12-10T18:00', NOW)).toBeNull();
    expect(validatePostFrom('2026-12-24T14:00', NOW)).toBeNull(); // 13 d 23.5 h
  });
  it('refuses empty, invalid, past and too-far times in plain words', () => {
    expect(validatePostFrom('', NOW)).toBe('Choose a date and time.');
    expect(validatePostFrom('2026-02-31T10:00', NOW)).toBe('That is not a valid date and time.');
    expect(validatePostFrom('2026-12-10T14:00', NOW)).toMatch(/already passed/); // 14:00 IST < 14:30 IST
    expect(validatePostFrom('2026-12-25T00:00', NOW)).toMatch(/within the next 14 days/);
  });
  it('gives the field its IST min and max', () => {
    expect(postFromBounds(NOW)).toEqual({ min: '2026-12-10T14:30', max: '2026-12-24T14:30' });
  });
});

describe('device code', () => {
  it('suggests a code from the name', () => {
    expect(slugFromName('ABD')).toBe('abd');
    expect(slugFromName('Blue Phone 2')).toBe('blue-phone-2');
    expect(slugFromName('  ¿White?!  ')).toBe('white');
    expect(slugFromName('a'.repeat(40))).toHaveLength(30);
    expect(slugFromName('***')).toBe('');
  });
  it('says what is wrong with a code', () => {
    expect(slugProblem('abd')).toBeNull();
    expect(slugProblem('blue-2')).toBeNull();
    expect(slugProblem('')).toBe('Enter a code.');
    expect(slugProblem('ABD')).toMatch(/lowercase/);
    expect(slugProblem('a b')).toMatch(/lowercase/);
    expect(slugProblem('x'.repeat(31))).toMatch(/30/);
  });
});

describe('ad form → request body', () => {
  const ok = (over: Partial<AdForm> = {}): AdForm => ({
    ...emptyAdForm(NOW),
    title: ' Course promo ',
    advertiser: 'Taxscan Academy',
    text: 'Join the GST course',
    url: 'https://academy.taxscan.in/course/gst',
    startsAt: '2026-12-11T09:00',
    endsAt: '2026-12-18T21:00',
    ...over,
  });

  it('builds the body the server wants: trimmed text, IST instants, no cap, all devices', () => {
    const r = adFormToInput(ok());
    expect(r.problem).toBeNull();
    expect(r.input).toEqual({
      title: 'Course promo',
      advertiser: 'Taxscan Academy',
      text: 'Join the GST course',
      url: 'https://academy.taxscan.in/course/gst',
      imageId: null,
      startsAt: '2026-12-11T09:00:00+05:30',
      endsAt: '2026-12-18T21:00:00+05:30',
      dailyCap: null,
      windows: [],
      allDevices: true,
      deviceIds: [],
    });
  });

  it('an ad with no link and a cap, windows and chosen devices', () => {
    const r = adFormToInput(ok({ url: '  ', dailyCap: '3', windows: [{ from: '17:00', to: '21:00' }, { from: '', to: '' }], allDevices: false, deviceIds: ['d1', 'd2'] }));
    expect(r.input).toMatchObject({ url: null, dailyCap: 3, windows: [{ from: '17:00', to: '21:00' }], allDevices: false, deviceIds: ['d1', 'd2'] });
  });

  it('refuses what is plainly wrong before the round trip', () => {
    expect(adFormToInput(ok({ title: ' ' })).problem).toMatch(/title/);
    expect(adFormToInput(ok({ advertiser: '' })).problem).toMatch(/advertiser/);
    expect(adFormToInput(ok({ text: '' })).problem).toMatch(/post text/);
    expect(adFormToInput(ok({ url: 'http://example.com' })).problem).toBe('The link must start with https://');
    expect(adFormToInput(ok({ url: 'https://example.com/' + 'a'.repeat(2000) })).problem).toMatch(/too long/);
    expect(adFormToInput(ok({ startsAt: '' })).problem).toMatch(/starts/);
    expect(adFormToInput(ok({ endsAt: '' })).problem).toMatch(/ends/);
    expect(adFormToInput(ok({ startsAt: '2026-12-18T21:00', endsAt: '2026-12-11T09:00' })).problem).toBe('The ad must start before it ends.');
    expect(adFormToInput(ok({ startsAt: '2026-12-11T09:00', endsAt: '2026-12-11T09:00' })).problem).toBe('The ad must start before it ends.');
    expect(adFormToInput(ok({ dailyCap: '0' })).problem).toMatch(/daily cap/);
    expect(adFormToInput(ok({ dailyCap: '2.5' })).problem).toMatch(/daily cap/);
    expect(adFormToInput(ok({ dailyCap: 'many' })).problem).toMatch(/daily cap/);
    // A number where the form types a string (the lesson of a type="number" field): still read, never a crash.
    expect(adFormToInput(ok({ dailyCap: 3 as unknown as string })).input?.dailyCap).toBe(3);
    expect(adFormToInput(ok({ allDevices: false, deviceIds: [] })).problem).toMatch(/devices/);
  });

  it('never builds a link: the destination goes up as typed', () => {
    const r = adFormToInput(ok({ url: 'https://example.org/p?a=1&utm_source=x' }));
    expect(r.input?.url).toBe('https://example.org/p?a=1&utm_source=x');
  });

  it('an ad read back from the server fills the form and survives the round trip', () => {
    const ad: AdView = {
      id: 'a1',
      title: 'T',
      advertiser: 'A',
      text: 'X',
      url: 'https://example.org/',
      imageId: 'img1',
      imageUrl: 'https://push.taxscan.in/social-images/img1.jpg',
      startsAt: '2026-12-11T03:30:00.000Z',
      endsAt: '2026-12-18T15:30:00.000Z',
      dailyCap: 4,
      windows: [{ from: '17:00', to: '21:00' }],
      allDevices: false,
      deviceIds: ['d1'],
      status: 'DRAFT',
      displayStatus: 'DRAFT',
      postsTotal: 0,
      postsToday: 0,
    };
    const form = adToForm(ad);
    expect(form).toMatchObject({ startsAt: '2026-12-11T09:00', endsAt: '2026-12-18T21:00', dailyCap: '4', imageId: 'img1' });
    const back = adFormToInput(form).input!;
    expect(new Date(back.startsAt).toISOString()).toBe(ad.startsAt);
    expect(new Date(back.endsAt).toISOString()).toBe(ad.endsAt);
    expect(back.windows).toEqual(ad.windows);
  });
});

describe('time windows', () => {
  it('drops blank rows and keeps good ones', () => {
    expect(cleanWindows([{ from: '', to: '' }, { from: '08:00', to: '10:00' }])).toEqual({ windows: [{ from: '08:00', to: '10:00' }], problem: null });
  });
  it('refuses a half-filled, malformed or backwards window', () => {
    expect(cleanWindows([{ from: '08:00', to: '' }]).problem).toMatch(/both times/);
    expect(cleanWindows([{ from: '8:00', to: '10:00' }]).problem).toMatch(/both times/);
    expect(cleanWindows([{ from: '21:00', to: '17:00' }]).problem).toMatch(/after it starts/);
    expect(cleanWindows([{ from: '10:00', to: '10:00' }]).problem).toMatch(/after it starts/);
  });
});

describe('ad row buttons', () => {
  const a = (status: AdView['status'], displayStatus: AdView['displayStatus']) => adActions({ status, displayStatus });
  it('a draft can be scheduled or ended, not paused', () => {
    expect(a('DRAFT', 'DRAFT')).toEqual({ edit: true, activate: 'Schedule', pause: false, end: true });
  });
  it('a live or scheduled ad can be paused or ended', () => {
    expect(a('SCHEDULED', 'LIVE')).toEqual({ edit: true, activate: null, pause: true, end: true });
    expect(a('SCHEDULED', 'SCHEDULED')).toEqual({ edit: true, activate: null, pause: true, end: true });
  });
  it('a paused ad resumes', () => {
    expect(a('PAUSED', 'PAUSED')).toEqual({ edit: true, activate: 'Resume', pause: false, end: true });
  });
  it('an ad past its end only offers Edit (its dates are how it comes back); an ended one can be activated', () => {
    expect(a('SCHEDULED', 'ENDED')).toEqual({ edit: true, activate: null, pause: false, end: false });
    expect(a('ENDED', 'ENDED')).toEqual({ edit: true, activate: 'Activate', pause: false, end: false });
  });
});

describe('repost requests', () => {
  const req = (over: object = {}) => ({
    cancelled: false,
    requestedBy: { id: 'u1', email: 'a@x.in' },
    targets: [
      { deviceId: 'd1', deviceName: 'ABD', status: 'TODO' as const, actedBy: null, actedAt: null },
      { deviceId: 'd2', deviceName: 'Blue', status: 'POSTED' as const, actedBy: null, actedAt: null },
    ],
    ...over,
  });
  it('the requester and an admin may cancel a request that still has an open device', () => {
    expect(canCancelRequest(req(), 'u1', false)).toBe(true);
    expect(canCancelRequest(req(), 'u2', true)).toBe(true);
    expect(canCancelRequest(req(), 'u2', false)).toBe(false);
    expect(canCancelRequest(req(), undefined, false)).toBe(false);
  });
  it('nobody cancels a finished or already cancelled request', () => {
    expect(canCancelRequest(req({ cancelled: true }), 'u1', true)).toBe(false);
    expect(canCancelRequest(req({ targets: [{ deviceId: 'd1', deviceName: 'ABD', status: 'SKIPPED', actedBy: null, actedAt: null }] }), 'u1', true)).toBe(false);
  });
  it('words', () => {
    expect(targetWord('TODO')).toBe('not yet');
    expect(targetWord('POSTED')).toBe('posted');
    expect(targetWord('SKIPPED')).toBe('skipped');
    expect(repostLine({ askedBy: { id: 'u1', email: 'a@x.in' }, note: 'evening readers' })).toBe('Post again — asked by a@x.in · evening readers');
    expect(repostLine({ askedBy: null, note: null })).toBe('Post again');
    expect(kindLabel('course')).toBe('Course');
    expect(kindLabel('product')).toBe('Shop');
    expect(kindLabel('page')).toBe('Page');
    expect(kindLabel('article')).toBeNull();
    expect(kindLabel(undefined)).toBeNull();
  });
});

describe('plain error messages', () => {
  const err = (status: number, body?: unknown, extra: object = {}) => Object.assign(new Error(`Request failed: ${status}`), { status, body, ...extra });
  it('too_late is said plainly whatever else comes with it', () => {
    expect(deviceErrorMessage(err(409, { error: 'too_late', message: 'x' }))).toBe('The 10 minutes to undo this bundle have passed.');
    expect(errorCode(err(409, { error: 'too_late' }))).toBe('too_late');
  });
  it("the server's own sentence wins over our fallback for its code", () => {
    expect(deviceErrorMessage(err(400, { error: 'invalid_request', message: 'The link must be https.' }))).toBe('The link must be https.');
    expect(deviceErrorMessage(err(409, { error: 'slug_taken' }))).toMatch(/already uses that code/);
    expect(deviceErrorMessage(err(400, { error: 'headline_required' }))).toMatch(/headline/);
  });
  it('a lost reply on a write says it may have gone through, never "try again"', () => {
    const e = err(0, undefined, { outcomeUnknown: true, message: 'No reply from the server in time — the mark may still have gone through.' });
    expect(deviceErrorMessage(e)).toBe('No reply from the server in time — the mark may still have gone through.');
  });
  it('falls back by status, then to the caller’s words', () => {
    expect(deviceErrorMessage(err(403))).toMatch(/permission/);
    expect(deviceErrorMessage(err(404))).toMatch(/no longer there/);
    expect(deviceErrorMessage(err(500))).toBe('That did not work. Please try again.');
    expect(deviceErrorMessage(err(500), 'The ad was not saved.')).toBe('The ad was not saved.');
    expect(deviceErrorMessage(undefined)).toBe('That did not work. Please try again.');
  });
});
