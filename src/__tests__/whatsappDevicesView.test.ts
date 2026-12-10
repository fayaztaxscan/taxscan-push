import {
  adHeadline,
  adMarkRequest,
  adStatusLine,
  canCancelRequest,
  dayLabel,
  deviceErrorMessage,
  errorCode,
  istDayOffset,
  istLocalNowRounded,
  istLocalToIso,
  isoToIstLocal,
  kindLabel,
  longStamp,
  postFromBounds,
  promoKindLabel,
  repostLine,
  rowChips,
  slugFromName,
  slugProblem,
  stamp,
  targetWord,
  validatePostFrom,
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

describe('repost requests', () => {
  const req = (over: object = {}) => ({
    cancelled: false,
    requestedBy: { id: 'u1', email: 'a@x.in' },
    targets: [
      { deviceId: 'd1', deviceName: 'ABD', premium: false, status: 'TODO' as const, actedBy: null, actedAt: null },
      { deviceId: 'd2', deviceName: 'Blue', premium: false, status: 'POSTED' as const, actedBy: null, actedAt: null },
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
    expect(canCancelRequest(req({ targets: [{ deviceId: 'd1', deviceName: 'ABD', premium: false, status: 'SKIPPED', actedBy: null, actedAt: null }] }), 'u1', true)).toBe(false);
  });
  it('a promo request with only the Premium Group still open can be cancelled', () => {
    const targets = [
      { deviceId: 'd1', deviceName: 'ABD', premium: false, status: 'POSTED' as const, actedBy: null, actedAt: null },
      { deviceId: null, deviceName: 'WhatsApp Premium Group', premium: true, status: 'TODO' as const, actedBy: null, actedAt: null },
    ];
    expect(canCancelRequest(req({ targets }), 'u1', false)).toBe(true);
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
  it('reads the error code, and shows the server’s sentence for a code we have no words for', () => {
    expect(errorCode(err(409, { error: 'bad_items' }))).toBe('bad_items');
    expect(deviceErrorMessage(err(400, { error: 'not_a_promo', message: 'Only a course, a product or a page push can be repeated on the WhatsApp lists.' }))).toBe(
      'Only a course, a product or a page push can be repeated on the WhatsApp lists.',
    );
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

describe('the ad card', () => {
  const promo = (over: object = {}) => ({ key: 'k1', campaignId: 'c1', title: 'Diwali course', kind: 'course' as const, pushedAt: '2026-12-10T08:00:00Z', pushedTime: '13:30', imageUrl: null, again: null, ...over });

  it('status line: due now, or how many more articles come first (singular / plural)', () => {
    expect(adStatusLine({ promo: promo(), due: true, afterMore: 0 })).toBe('Ad due now');
    expect(adStatusLine({ promo: promo(), due: false, afterMore: 1 })).toBe('Ad after 1 more article');
    expect(adStatusLine({ promo: promo(), due: false, afterMore: 2 })).toBe('Ad after 2 more articles');
  });
  it('no ad waiting: no status line', () => {
    expect(adStatusLine({ promo: null, due: false, afterMore: 0 })).toBe('');
  });
  it('headline: "Next ad: …", or "Again: … — asked by …" with the note', () => {
    expect(adHeadline(promo())).toBe('Next ad: Diwali course');
    expect(adHeadline(promo({ again: { targetId: 't1', askedBy: 'asha@x.in', note: null } }))).toBe('Again: Diwali course — asked by asha@x.in');
    expect(adHeadline(promo({ again: { targetId: 't1', askedBy: 'asha@x.in', note: 'offer ends tonight' } }))).toBe('Again: Diwali course — asked by asha@x.in · offer ends tonight');
    expect(adHeadline(promo({ again: { targetId: 't1', askedBy: null, note: null } }))).toBe('Again: Diwali course');
  });
  it('kind chip words', () => {
    expect(promoKindLabel('course')).toBe('Course');
    expect(promoKindLabel('product')).toBe('Product');
    expect(promoKindLabel('page')).toBe('Page');
    expect(promoKindLabel(null)).toBe('');
  });
  it('an ordinary ad is marked like a row: a device by key, the Premium Group by key in the path', () => {
    expect(adMarkRequest({ kind: 'device', deviceId: 'dev 1' }, { key: 'promo:abc', again: null }, 'POSTED')).toEqual({
      path: '/api/whatsapp-devices/dev%201/mark',
      body: { key: 'promo:abc', status: 'POSTED' },
    });
    expect(adMarkRequest({ kind: 'premium' }, { key: 'promo:abc', again: null }, 'POSTED')).toEqual({
      path: '/api/whatsapp/premium/promo%3Aabc',
      body: { status: 'POSTED' },
    });
  });
  it('a "Schedule again" ad is marked by its target, on a device and on Premium', () => {
    const again = { targetId: 't9' };
    expect(adMarkRequest({ kind: 'device', deviceId: 'd1' }, { key: 'again:t9', again }, 'POSTED')).toEqual({
      path: '/api/whatsapp-devices/d1/repost-mark',
      body: { targetId: 't9', status: 'POSTED' },
    });
    expect(adMarkRequest({ kind: 'premium' }, { key: 'again:t9', again }, 'POSTED')).toEqual({
      path: '/api/whatsapp/premium/reposts/t9',
      body: { status: 'POSTED' },
    });
  });
  it('Undo is the same call with TODO (no time limit)', () => {
    expect(adMarkRequest({ kind: 'device', deviceId: 'd1' }, { key: 'k1', again: null }, 'TODO').body).toEqual({ key: 'k1', status: 'TODO' });
    expect(adMarkRequest({ kind: 'premium' }, { key: 'again:t9', again: { targetId: 't9' } }, 'TODO').body).toEqual({ status: 'TODO' });
  });
  it('an Ad row shows "Ad" first, then its kind, then its category; an article only its category', () => {
    expect(rowChips({ ad: true, kind: 'course', category: null })).toEqual([{ text: 'Ad', ad: true }, { text: 'Course', ad: false }]);
    expect(rowChips({ ad: true, kind: 'product' })).toEqual([{ text: 'Ad', ad: true }, { text: 'Shop', ad: false }]);
    expect(rowChips({ ad: true, kind: 'page', category: 'GST' })).toEqual([
      { text: 'Ad', ad: true },
      { text: 'Page', ad: false },
      { text: 'GST', ad: false },
    ]);
    expect(rowChips({ ad: false, kind: 'article', category: 'Income Tax' })).toEqual([{ text: 'Income Tax', ad: false }]);
    expect(rowChips({ ad: false })).toEqual([]);
    expect(rowChips({})).toEqual([]);
  });
});
