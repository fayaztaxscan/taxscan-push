import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A local fake of the Mailercloud API on an ephemeral port, for the
 * Mailercloud client tests (docs/EMAIL_DIGEST_DESIGN.md §13 task 2). Real HTTP,
 * no mocks of fetch: the client is pointed at `base.v1` / `base.v2`.
 *
 * Default behaviour is a tiny stateful provider (create → Draft, schedule →
 * Scheduled, GET campaign, list search). `script(route, …)` overrides the next
 * replies of one route, in order:
 *   { status, body }      — reply with JSON
 *   'hang'                — read the request, never answer (client timeout)
 *   'reset'               — read the request, then destroy the socket
 *   'applyThenReset'      — ACT on the request, then destroy the socket (the reply is lost)
 *
 * Routes: 'GET /v1/client/plan', 'POST /v2/campaign/save', 'POST /v1/campaign/schedule',
 * 'GET /v1/campaign', 'POST /v1/campaign/list', 'POST /v1/campaign/testmail',
 * 'GET /v1/webhooks/detail' (task 13; `webhooks` holds id → status word).
 *
 * "Send to other lists" (brief 2026-12-23-digest-other-lists), as seen on the real account:
 *  - `POST /v1/lists/search` — `contact_count` is a string; 'POST /v1/lists/search'
 *  - segments take list NAMES (an id is refused), names are unique, no delete; a GET shows tag ids as NUMBERS, and a new
 *    or re-PUT segment first reads `ready` with 0, then its count; 'POST /v1/segments', 'PUT /v1/segments', 'GET /v1/segments'
 *  - the contact side (its own client and key in production): 'POST /v1/contact/search' returns `list_ids` and `tags`
 *    (comma-joined NAMES, key absent with none), 'PUT /v1/contacts' sets tags, 'POST /v1/tags/search'.
 */

export type FakeReply = { status: number; body?: unknown } | 'hang' | 'reset' | 'applyThenReset';
export type FakeRequest = { method: string; path: string; route: string; headers: http.IncomingHttpHeaders; body: unknown };
export type FakeCampaign = {
  id: string;
  name: string;
  status: string;
  body: Record<string, unknown>;
  summary: {
    queued_total: number | string;
    sent: number | string;
    opens: number;
    clicks: number;
    hard_bounce?: number;
    unsubscribe?: number;
    spam_complaints_count?: number;
  };
};
export type FakeContactRow = { email: string; listIds: string[]; tags: string[] };
export type FakeSegment = {
  id: string;
  name: string;
  match: string;
  lists: string[];
  rules: { filter_type: string; operator: string; filter_by: string; value: string[] }[];
  /** GETs since it was created or PUT: the first reads `ready` with 0. */
  reads: number;
};

/** In each part between hyphens or spaces the first letter is a capital, every other letter small (`6528ba9a0e` → `6528Ba9a0e`). */
export const titleCaseName = (name: string): string =>
  name
    .split(/([- ])/)
    .map((part) => part.toLowerCase().replace(/[a-z]/, (c) => c.toUpperCase()))
    .join('');

export class FakeMailercloud {
  readonly requests: FakeRequest[] = [];
  readonly campaigns = new Map<string, FakeCampaign>();
  /** Webhook id → its status as Mailercloud would show it ("Active" / "Inactive"). */
  readonly webhooks = new Map<string, string | number>();
  /** "Send to other lists": lists by id (`count` overrides the real number of contacts), contacts, tags and segments. */
  readonly lists = new Map<string, { id: string; name: string; count?: number }>();
  readonly contacts = new Map<string, FakeContactRow>();
  tags: { id: string; tag_name: string }[] = [];
  readonly segments = new Map<string, FakeSegment>();
  /** Fixed answers for the next segment counts (null = the real behaviour). */
  countScript: ({ count_status: string; active_count: number } | null)[] = [];
  /** PUT /v1/contacts answers 200 but changes nothing (a tag that never shows up). */
  ignoreTagWrites = false;
  private readonly scripts = new Map<string, FakeReply[]>();
  private server: http.Server | null = null;
  private seq = 0;
  base = { v1: '', v2: '' };

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    const { port } = this.server.address() as AddressInfo;
    this.base = { v1: `http://127.0.0.1:${port}/v1`, v2: `http://127.0.0.1:${port}/v2` };
    return this;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server!.close(() => r()));
    this.server = null;
  }

  script(route: string, ...replies: FakeReply[]): this {
    (this.scripts.get(route) ?? this.scripts.set(route, []).get(route)!).push(...replies);
    return this;
  }

  /** Requests made to one route. */
  to(route: string): FakeRequest[] {
    return this.requests.filter((r) => r.route === route);
  }

  /** Adds a campaign directly (as if made earlier, e.g. by a lost-reply create). */
  /** As seen on the real account (2026-12-23): a saved campaign name comes back title-cased. Segment names do not. */
  addCampaign(sent: string, status = 'Draft'): FakeCampaign {
    const name = titleCaseName(sent);
    const id = `mc${++this.seq}`;
    const c: FakeCampaign = { id, name, status, body: {}, summary: { queued_total: 0, sent: 0, opens: 0, clicks: 0 } };
    this.campaigns.set(id, c);
    return c;
  }

  addList(id: string, name: string): this {
    this.lists.set(id, { id, name });
    return this;
  }

  addContact(email: string, listIds: string[], tags: string[] = []): FakeContactRow {
    const c = { email, listIds, tags };
    this.contacts.set(email, c);
    return c;
  }

  contactsOn(listId: string): FakeContactRow[] {
    return [...this.contacts.values()].filter((c) => c.listIds.includes(listId));
  }

  /** Distinct contacts on the segment's lists who carry none of the excluded tags. */
  segmentCount(s: FakeSegment): number {
    const ids = [...this.lists.values()].filter((l) => s.lists.includes(l.name)).map((l) => l.id);
    const excluded = s.rules.flatMap((r) => r.value.map((id) => this.tags.find((t) => t.id === id)?.tag_name ?? id));
    return [...this.contacts.values()].filter((c) => c.listIds.some((l) => ids.includes(l)) && !c.tags.some((t) => excluded.includes(t))).length;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const path = (req.url ?? '').split('?')[0];
      const route = routeOf(req.method ?? '', path);
      this.requests.push({ method: req.method ?? '', path, route, headers: req.headers, body });

      const scripted = this.scripts.get(route)?.shift();
      if (scripted === 'applyThenReset') {
        this.defaultReply(req.method ?? '', path, body);
        req.socket.destroy();
        return;
      }
      const reply = scripted ?? this.defaultReply(req.method ?? '', path, body);
      if (reply === 'hang') return; // never answer
      if (reply === 'reset') {
        req.socket.destroy();
        return;
      }
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
    });
  }

  private listsReply(method: string, path: string, b: Record<string, unknown>): { status: number; body?: unknown } | null {
    let m: RegExpExecArray | null;
    const page = <T>(all: T[]) => all.slice((Number(b.page) - 1) * Number(b.limit), Number(b.page) * Number(b.limit));
    if (method === 'POST' && path === '/v1/lists/search') {
      const all = [...this.lists.values()].map((l) => ({ id: l.id, name: l.name, contact_count: String(l.count ?? this.contactsOn(l.id).length), list_status: 1 }));
      return { status: 200, body: { data: page(all), list_count: all.length } };
    }
    if (method === 'POST' && path === '/v1/segment/search') {
      // As documented: all five fields are required, `search` filters by name, `list` is the names in one string.
      if (!b.limit || !b.page || !b.search || !b.sort_field || !b.sort_order) return { status: 400, body: { error_code: 1, message: 'missing field' } };
      const found = [...this.segments.values()].filter((s) => s.name.includes(String(b.search)));
      return { status: 200, body: { count: found.length, data: page(found.map((s) => ({ id: s.id, name: s.name, list: s.lists.join(','), active_count: 0 }))) } };
    }
    const save = method === 'POST' && path === '/v1/segments';
    if (save || (method === 'PUT' && (m = /^\/v1\/segments\/([^/]+)$/.exec(path)))) {
      const id = save ? `seg${++this.seq}` : decodeURIComponent((/^\/v1\/segments\/([^/]+)$/.exec(path) as RegExpExecArray)[1]);
      const names = (b.lists as string[]) ?? [];
      if (names.some((n) => ![...this.lists.values()].some((l) => l.name === n))) return { status: 400, body: { message: 'unknown list' } };
      if (save && [...this.segments.values()].some((s) => s.name === b.name)) return { status: 400, body: { message: 'segment name already exists' } };
      this.segments.set(id, { id, name: String(b.name), match: String(b.match), lists: names, rules: b.rules as FakeSegment['rules'], reads: 0 });
      return { status: save ? 201 : 200, body: { id, count_status: 'pending' } };
    }
    if (method === 'GET' && (m = /^\/v1\/segments\/([^/]+)$/.exec(path))) {
      const s = this.segments.get(decodeURIComponent(m[1]));
      if (!s) return { status: 404, body: { message: 'Record not found' } };
      s.reads += 1;
      // read 1 = the read-back right after creating/PUT; it and the next say `ready` with 0.
      const count = this.countScript.shift() ?? { count_status: 'ready', active_count: s.reads <= 2 ? 0 : this.segmentCount(s) };
      const rules = s.rules.map((r, i) => ({ ...r, value: r.value.map(() => 26430 + i) }));
      return { status: 200, body: { id: s.id, name: s.name, match: s.match, lists: s.lists, rules, ...count } };
    }
    if (method === 'POST' && (m = /^\/v1\/contact\/search\/([^/]+)$/.exec(path))) {
      const all = this.contactsOn(decodeURIComponent(m[1])).map((c) => ({
        email: c.email,
        list_ids: c.listIds.join(','),
        ...(c.tags.length ? { tags: c.tags.join(',') } : {}),
      }));
      return { status: 200, body: { data: page(all) } };
    }
    if (method === 'PUT' && (m = /^\/v1\/contacts\/([^/]+)$/.exec(path))) {
      const c = this.contacts.get(decodeURIComponent(m[1]));
      if (!c) return { status: 404, body: { message: 'Record not found' } };
      if (!this.ignoreTagWrites) c.tags = [...(b.tags as string[])];
      return { status: 200, body: { message: 'Contact updated' } };
    }
    if (method === 'POST' && path === '/v1/tags/search') {
      return { status: 200, body: { data: page(this.tags) } };
    }
    return null;
  }

  private defaultReply(method: string, path: string, body: unknown): { status: number; body?: unknown } {
    const b = (body ?? {}) as Record<string, unknown>;
    const notFound = { status: 404, body: { errors: [{ field: 'id', message: 'Record not found with the given Id' }] } };
    let m: RegExpExecArray | null;
    const lists = this.listsReply(method, path, b);
    if (lists) return lists;
    if (method === 'GET' && path === '/v1/client/plan') {
      return { status: 200, body: { data: { plan: 'Test plan', remaining_contacts: 1 } } };
    }
    if (method === 'POST' && path === '/v2/campaign/save') {
      const c = this.addCampaign(String(b.name), b.is_publish === '0' ? 'Draft' : 'Scheduled');
      c.body = b;
      return { status: 201, body: { id: c.id } };
    }
    if (method === 'POST' && (m = /^\/v1\/campaign\/schedule\/([^/]+)$/.exec(path))) {
      const c = this.campaigns.get(decodeURIComponent(m[1]));
      if (!c) return notFound;
      c.status = 'Scheduled';
      return { status: 200, body: { message: 'Campaign has been scheduled' } };
    }
    if (method === 'POST' && (m = /^\/v1\/campaign\/testmail\/([^/]+)$/.exec(path))) {
      return this.campaigns.has(decodeURIComponent(m[1]))
        ? { status: 200, body: { message: 'Test mail was successfully sent' } }
        : notFound;
    }
    if (method === 'POST' && path === '/v1/campaign/list') {
      const search = String(b.search ?? '');
      const limit = Number(b.limit);
      const page = Number(b.page);
      const all = [...this.campaigns.values()].filter((c) => c.name.toLowerCase().includes(search.toLowerCase())); // ignores case
      const slice = all.slice((page - 1) * limit, page * limit);
      // Documented shape: data is an object keyed "0", "1", …
      const data = Object.fromEntries(slice.map((c, i) => [String(i), { id: c.id, name: c.name, status: c.status }]));
      return { status: 200, body: { count: [{ count: all.length }], data } };
    }
    if (method === 'GET' && (m = /^\/v1\/webhooks\/detail\/([^/]+)$/.exec(path))) {
      const id = decodeURIComponent(m[1]);
      const st = this.webhooks.get(id);
      if (st === undefined) return notFound;
      return { status: 200, body: { data: { id, url: 'https://push.taxscan.in/api/webhooks/mailercloud/<token>', status: st } } };
    }
    if (method === 'GET' && (m = /^\/v1\/campaign\/([^/]+)$/.exec(path))) {
      const c = this.campaigns.get(decodeURIComponent(m[1]));
      if (!c) return notFound;
      return { status: 200, body: { data: { '0': { id: c.id, name: c.name, status: c.status, report_summary: c.summary } } } };
    }
    return { status: 404, body: { message: 'no such route' } };
  }
}

function routeOf(method: string, path: string): string {
  const by = /^\/v1\/(segments|contacts|contact\/search)\/[^/]+$/.exec(path);
  if (by) return `${method} /v1/${by[1]}`;
  const m = /^\/v1\/campaign\/(schedule|testmail)\/[^/]+$/.exec(path);
  if (m) return `${method} /v1/campaign/${m[1]}`;
  if (method === 'GET' && /^\/v1\/campaign\/[^/]+$/.test(path)) return 'GET /v1/campaign';
  if (method === 'GET' && /^\/v1\/webhooks\/detail\/[^/]+$/.test(path)) return 'GET /v1/webhooks/detail';
  return `${method} ${path}`;
}
