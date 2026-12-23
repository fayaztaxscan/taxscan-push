import {
  canCancelPush,
  DOUBLED_LINK_MESSAGE,
  MOVED_SHOP_MESSAGE,
  openableHref,
  pushLinkProblem,
} from '../../admin/src/composables/pushLink';
import * as server from '../lib/urlAllowlist';

/** The admin's link rules (admin/src/composables/pushLink.ts): the same two checks and sentences as the server, and the details pop-up's two gates. */

describe('pushLinkProblem', () => {
  it.each([
    'https://www.taxscan.in/https://shopscan.in/products/x',
    'https://www.taxscan.in/http://shopscan.in/products/x',
    'https://www.taxscan.in/https%3A//shopscan.in/products/x',
    'https://www.taxscan.in/HTTPS:%2F%2Fshop.taxscan.in/products/x',
  ])('doubled: %s', (link) => {
    expect(pushLinkProblem(link)).toBe(DOUBLED_LINK_MESSAGE);
    expect(server.isDoubledUrl(link)).toBe(true);
  });

  it.each(['https://shop.taxscan.in/products/x', 'http://SHOP.taxscan.in/collections/all'])('old shop: %s', (link) => {
    expect(pushLinkProblem(link)).toBe(MOVED_SHOP_MESSAGE);
    expect(server.isMovedShopUrl(link)).toBe(true);
  });

  it.each([
    '',
    'https://',
    'www.taxscan.in/a',
    'https://shopscan.in/products/x?utm_source=a',
    'https://www.taxscan.in/a/b?next=https://x.com',
    'https://www.taxscan.in/top-stories/http-error-explained-123456',
  ])('says nothing for %j', (link) => {
    expect(pushLinkProblem(link)).toBeNull();
  });

  it('uses the server’s sentences', () => {
    expect(DOUBLED_LINK_MESSAGE).toBe(server.DOUBLED_LINK_MESSAGE);
    expect(MOVED_SHOP_MESSAGE).toBe(server.MOVED_SHOP_MESSAGE);
  });
});

describe('openableHref', () => {
  it('opens http and https only', () => {
    expect(openableHref('https://shopscan.in/products/x')).toBe('https://shopscan.in/products/x');
    expect(openableHref('http://www.taxscan.in/a')).toBe('http://www.taxscan.in/a');
    expect(openableHref('javascript:alert(1)')).toBeNull();
    expect(openableHref('data:text/html,x')).toBeNull();
    expect(openableHref('not a link')).toBeNull();
    expect(openableHref(undefined)).toBeNull();
  });
});

describe('canCancelPush', () => {
  it('is only a push waiting for its time', () => {
    expect(canCancelPush({ status: 'SCHEDULED', scheduledAt: '2026-12-24T03:30:00.000Z' })).toBe(true);
    expect(canCancelPush({ status: 'SCHEDULED', scheduledAt: null })).toBe(false); // the pacer's claim
    for (const status of ['DRAFT', 'SENT', 'FAILED', 'EXPIRED', 'CANCELLED']) {
      expect(canCancelPush({ status, scheduledAt: '2026-12-24T03:30:00.000Z' })).toBe(false);
    }
  });
});
