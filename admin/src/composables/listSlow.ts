/**
 * "Taking too long — tap Refresh": what every WhatsApp list screen (Channel, Premium Group, device Post, Plan, the Devices shell)
 * says when the server gave up on a slow list. The server answers `503 { error: 'list_slow' }` after 15 s; the shared client retries
 * once (LIST_REQUEST in useApi.ts) and then throws the last answer, so the status and the body's code are what we read here.
 *
 * Pure and import-free so it can be unit-tested (src/__tests__/whatsappListSlowView.test.ts) and shared by every screen.
 */
export const LIST_SLOW_MESSAGE = 'Taking too long — tap Refresh';

/** The one sentence for a slow list, or null when this error is anything else (the caller then words it as it always did). */
export function listSlowMessage(e: unknown): string | null {
  const err = e as { status?: unknown; body?: unknown } | null | undefined;
  if (err?.status !== 503) return null;
  const body = err.body as { error?: unknown } | null | undefined;
  return body?.error === 'list_slow' ? LIST_SLOW_MESSAGE : null;
}
