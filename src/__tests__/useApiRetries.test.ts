import { LIST_REQUEST, apiErrorMessage, useApi, type ApiError } from '../../admin/src/composables/useApi';

/**
 * Brief 2026-12-10-whatsapp-lists-speed: a slow WhatsApp list answers 503 `list_slow` after the server's 15 s, and the shared client must not turn that into
 * three attempts (~45 s): the list reads ask for `LIST_REQUEST` = one retry at most, and wait a little longer than the server's limit so its answer arrives first.
 * Every other request keeps the old rule (up to 3 attempts for a read). No browser, no database: `fetch` is a fake.
 */
const LIST_SLOW = { error: 'list_slow', message: 'Taking too long — tap Refresh' };
type Reply = { status: number; json?: unknown } | Error;
let replies: Reply[];
let calls: Array<{ path: string; method: string; signal: AbortSignal | undefined }>;
const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  replies = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    calls.push({ path, method: init?.method ?? 'GET', signal: init?.signal ?? undefined });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (r instanceof Error) throw r;
    return { ok: r.status < 400, status: r.status, json: async () => r.json ?? {} } as unknown as Response;
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('the one-retry rule for the WhatsApp list reads', () => {
  it('LIST_REQUEST: one retry at most, and a wait longer than the server\'s 15 s limit', () => {
    expect(LIST_REQUEST.maxRetries).toBe(1);
    expect(LIST_REQUEST.timeoutMs).toBeGreaterThan(15_000);
  });

  it('a list that answers 503 list_slow is asked TWICE (not three times); the error carries the server\'s line for the screen', async () => {
    replies = [{ status: 503, json: LIST_SLOW }];
    const err = (await useApi().get('/api/whatsapp/premium', LIST_REQUEST).catch((e: unknown) => e)) as ApiError;
    expect(calls).toHaveLength(2);
    expect(err.status).toBe(503);
    expect(err.body).toEqual(LIST_SLOW);
    expect(apiErrorMessage(err)).toBe('Taking too long — tap Refresh');
  });

  it('503 then a good answer: the retry is taken and the list loads', async () => {
    replies = [{ status: 503, json: LIST_SLOW }, { status: 200, json: { rows: [] } }];
    await expect(useApi().get('/api/whatsapp/premium', LIST_REQUEST)).resolves.toEqual({ rows: [] });
    expect(calls).toHaveLength(2);
  });

  it('a dropped connection is retried once too, and then reported', async () => {
    replies = [new TypeError('fetch failed')];
    const err = (await useApi().get('/api/whatsapp-devices/me', LIST_REQUEST).catch((e: unknown) => e)) as ApiError;
    expect(calls).toHaveLength(2);
    expect(err.status).toBe(0);
  });

  it('the attempt\'s own clock is LIST_REQUEST.timeoutMs (the signal is not aborted before then)', async () => {
    replies = [{ status: 200, json: {} }];
    await useApi().get('/api/whatsapp/queue', LIST_REQUEST);
    expect(calls[0].signal?.aborted).toBe(false);
  });

  it('maxRetries: 0 asks once', async () => {
    replies = [{ status: 503, json: LIST_SLOW }];
    await useApi().get('/x', { maxRetries: 0 }).catch(() => undefined);
    expect(calls).toHaveLength(1);
  });
});

describe('everything else keeps the old rule', () => {
  it('a plain read still gets up to 3 attempts on a 503 (default maxRetries 2)', async () => {
    replies = [{ status: 503, json: {} }];
    const err = (await useApi().get('/api/metrics').catch((e: unknown) => e)) as ApiError;
    expect(calls).toHaveLength(3);
    expect(err.status).toBe(503);
  }, 10_000);

  it('a write is never replayed, whatever the options', async () => {
    replies = [{ status: 503, json: LIST_SLOW }];
    const err = (await useApi().post('/api/send', { a: 1 }).catch((e: unknown) => e)) as ApiError;
    expect(calls).toHaveLength(1);
    expect(err.outcomeUnknown).toBe(true);
  });

  it('a good answer is one request', async () => {
    replies = [{ status: 200, json: { ok: true } }];
    await expect(useApi().get('/api/metrics')).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(1);
  });
});
