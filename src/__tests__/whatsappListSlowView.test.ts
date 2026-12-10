/**
 * "Taking too long — tap Refresh" (brief 2026-12-10-whatsapp-lists-speed): the pure mapping from the server's slow-list answer
 * (503 { error: 'list_slow' }) to the one sentence every WhatsApp list screen shows. No DB, no browser: plain objects shaped like the
 * ApiError that admin/src/composables/useApi.ts throws.
 */
import { LIST_SLOW_MESSAGE, listSlowMessage } from '../../admin/src/composables/listSlow';
import { deviceErrorMessage } from '../../admin/src/composables/deviceView';

type Err = { status?: number; body?: unknown; message?: string; outcomeUnknown?: boolean };
const err = (status: number | undefined, body?: unknown, extra: Partial<Err> = {}): Err => ({ status, body, message: `Request failed: ${status}`, ...extra });

describe('listSlowMessage', () => {
  it('the sentence is exactly the one the server sends', () => {
    expect(LIST_SLOW_MESSAGE).toBe('Taking too long — tap Refresh');
  });

  it('503 + list_slow gives the sentence, whatever else the body carries', () => {
    expect(listSlowMessage(err(503, { error: 'list_slow', message: 'Taking too long — tap Refresh' }))).toBe(LIST_SLOW_MESSAGE);
    expect(listSlowMessage(err(503, { error: 'list_slow' }))).toBe(LIST_SLOW_MESSAGE);
    expect(listSlowMessage(err(503, { error: 'list_slow', message: 'something reworded on the server' }))).toBe(LIST_SLOW_MESSAGE);
  });

  it('any other 503 (a deploy window, a proxy page) is not a slow list', () => {
    expect(listSlowMessage(err(503))).toBeNull();
    expect(listSlowMessage(err(503, undefined))).toBeNull();
    expect(listSlowMessage(err(503, null))).toBeNull();
    expect(listSlowMessage(err(503, { error: 'unavailable', message: 'Back soon' }))).toBeNull();
    expect(listSlowMessage(err(503, 'Service Unavailable'))).toBeNull();
    expect(listSlowMessage(err(503, { error: 42 }))).toBeNull();
  });

  it('the code on another status is not a slow list either', () => {
    for (const status of [0, 200, 400, 401, 403, 404, 409, 500, 502, 504, 524]) {
      expect(listSlowMessage(err(status, { error: 'list_slow' }))).toBeNull();
    }
    expect(listSlowMessage(err(undefined, { error: 'list_slow' }))).toBeNull();
  });

  it('never throws on odd input', () => {
    expect(listSlowMessage(undefined)).toBeNull();
    expect(listSlowMessage(null)).toBeNull();
    expect(listSlowMessage('list_slow')).toBeNull();
    expect(listSlowMessage(503)).toBeNull();
    expect(listSlowMessage(new Error('boom'))).toBeNull();
    expect(listSlowMessage({})).toBeNull();
  });
});

describe('deviceErrorMessage on a slow list', () => {
  it('says the one sentence, even when the body has no message or another one', () => {
    expect(deviceErrorMessage(err(503, { error: 'list_slow' }), 'Could not load the plan.')).toBe(LIST_SLOW_MESSAGE);
    expect(deviceErrorMessage(err(503, { error: 'list_slow', message: 'Taking too long — tap Refresh' }), 'Request failed')).toBe(LIST_SLOW_MESSAGE);
    expect(deviceErrorMessage(err(503, { error: 'list_slow', message: 'reworded' }))).toBe(LIST_SLOW_MESSAGE);
  });

  it('every other failure is worded exactly as before', () => {
    expect(deviceErrorMessage(err(503, { error: 'unavailable', message: 'Back soon' }), 'fallback')).toBe('Back soon');
    expect(deviceErrorMessage(err(503), 'Could not load the plan.')).toBe('Could not load the plan.');
    expect(deviceErrorMessage(err(403))).toMatch(/permission/);
    expect(deviceErrorMessage(err(404))).toMatch(/no longer there/);
    expect(deviceErrorMessage(err(0, undefined, { message: 'The server took too long to respond. Please try again in a moment.' }))).toBe(
      'The server took too long to respond. Please try again in a moment.',
    );
  });

  it('a write whose reply was lost keeps its own warning (never "tap Refresh")', () => {
    const lost = err(503, undefined, { outcomeUnknown: true, message: 'No reply from the server in time — the change may still have gone through. Check before trying again.' });
    expect(deviceErrorMessage(lost)).toBe(lost.message);
  });
});
