import { isShuttingDown } from '../../lib/lifecycle';
import { ContactError, LIST_CONTACTS_PAGE_SIZE, type McContactClient, type McListContact } from '../audience/mcContacts';
import { Pacer, holdWriter, isWriterRunning } from '../audience/writer';

/**
 * The newsletter tag (brief 2026-12-23-digest-other-lists, point 11). Newsletter subscribers already get the digest through
 * Send Free, so those who are also on an allowed list get `AUDIENCE_MC_TAG_NEWSLETTER`, and every list-send segment leaves
 * that tag out.
 *
 * Tags only: `putTags` with the union of the tags already there and ours. It never creates a contact, never touches a status
 * or another tag, and never removes the tag. At most 5 writes a second. The audience writer is held off meanwhile (both PUT
 * a union of tags they read a moment earlier).
 *
 * Fail closed: an unreadable page, a short read, a refused write or a re-read without the tag is a refusal, never "nothing to
 * do". No address is ever logged or returned in an error.
 */

export type TagClient = Pick<McContactClient, 'listTags' | 'searchListContacts' | 'putTags'>;

export const TAG_WRITE_RPS = 5;
const READ_PARALLEL = 5;
const TRIES = 3;
/** This many refusals in a row is an account problem (key, quota), not one bad address: stop. */
const REFUSED_IN_A_ROW = 10;
const WRITER_WAIT_MS = 5 * 60_000;
const REREAD_PAUSE_MS = 10_000;

export type TagRequest = {
  client: TagClient;
  newsletterListId: string;
  tagId: string;
  /** The newsletter list's `contact_count`; null (not known) refuses. */
  expectedCount: number | null;
  /** Only contacts on one of these lists are written. */
  listIds: string[];
  /** Told once, before the first write, how many contacts need the tag. */
  onPlan?: (toTag: number) => void;
  sleep?: (ms: number) => Promise<void>;
};

export type TagResult =
  | { ok: true; tagged: number }
  | { ok: false; code: 'tags_incomplete' | 'tags_refused' | 'tags_busy'; detail: string; refusedByList: Record<string, number> };

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const refusal = (code: Extract<TagResult, { ok: false }>['code'], detail: string, refusedByList: Record<string, number> = {}): TagResult => ({
  ok: false,
  code,
  detail,
  refusedByList,
});

/* One tagging run at a time in this process (the daily pass and the Check top-ups). */
let tail: Promise<unknown> = Promise.resolve();
let active = 0;

export function isTagging(): boolean {
  return active > 0;
}

/** Tags the untagged newsletter contacts on `listIds`. Never throws. */
export async function tagNewsletter(req: TagRequest): Promise<TagResult> {
  active += 1;
  const run = tail.then(() => withWriterHeld(req));
  tail = run.catch(() => undefined);
  try {
    return await run;
  } catch (err) {
    // Our own messages only (the client redacts); never an address.
    return refusal('tags_incomplete', err instanceof ContactError ? err.message : 'unexpected error');
  } finally {
    active -= 1;
  }
}

async function withWriterHeld(req: TagRequest): Promise<TagResult> {
  const sleep = req.sleep ?? pause;
  const release = holdWriter();
  try {
    for (let waited = 0; isWriterRunning(); waited += 1000) {
      if (waited >= WRITER_WAIT_MS) return refusal('tags_busy', 'the subscriber sync is writing');
      await sleep(1000);
    }
    return await tagOnce(req, sleep);
  } finally {
    release();
  }
}

async function tagOnce(req: TagRequest, sleep: (ms: number) => Promise<void>): Promise<TagResult> {
  const tagName = (await req.client.listTags()).find((t) => t.id === req.tagId)?.name;
  if (!tagName) return refusal('tags_incomplete', 'the newsletter tag was not found in Mailercloud (AUDIENCE_MC_TAG_NEWSLETTER)');
  const has = (c: McListContact) => c.tags.includes(tagName) || c.tags.includes(req.tagId);

  const first = await readNewsletter(req, sleep);
  if (typeof first === 'string') return refusal('tags_incomplete', first);
  const targets = first.filter((c) => !has(c) && c.listIds.some((id) => req.listIds.includes(id)));
  req.onPlan?.(targets.length);
  if (targets.length === 0) return { ok: true, tagged: 0 };

  const { done, refused } = await writeTags(req, targets, tagName, sleep);
  if (refused.length > 0) {
    // eslint-disable-next-line no-console
    console.warn(`[digest] newsletter tag refused count=${refused.length}`);
    return refusal('tags_refused', `${refused.length} contact(s) could not be tagged`, countByList(refused, req.listIds));
  }
  if (done.length < targets.length) return refusal('tags_incomplete', 'tagging was interrupted');

  // Re-read until every contact just tagged shows the tag.
  let missing = done.length;
  for (let i = 0; i < TRIES; i++) {
    if (i > 0) await sleep(REREAD_PAUSE_MS);
    const again = await readNewsletter(req, sleep);
    if (typeof again === 'string') return refusal('tags_incomplete', again);
    const tagged = new Set(again.filter(has).map((c) => c.email.toLowerCase()));
    missing = done.filter((c) => !tagged.has(c.email.toLowerCase())).length;
    if (missing === 0) return { ok: true, tagged: done.length };
  }
  return refusal('tags_incomplete', `${missing} contact(s) do not show the tag yet`);
}

async function writeTags(req: TagRequest, targets: McListContact[], tagName: string, sleep: (ms: number) => Promise<void>) {
  const pacer = new Pacer(TAG_WRITE_RPS, Date.now, sleep);
  const done: McListContact[] = [];
  const refused: McListContact[] = [];
  let inARow = 0;
  for (const c of targets) {
    if (isShuttingDown() || inARow >= REFUSED_IN_A_ROW) break;
    const ok = await withTries(async () => {
      await pacer.take();
      await req.client.putTags(c.email, [...c.tags, tagName]);
    }, sleep).then(
      () => true,
      () => false,
    );
    (ok ? done : refused).push(c);
    inARow = ok ? 0 : inARow + 1;
  }
  return { done, refused };
}

/** Retries a temporary failure; anything Mailercloud refuses is thrown at once. */
async function withTries<T>(fn: () => Promise<T>, sleep: (ms: number) => Promise<void>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= TRIES || (err instanceof ContactError && err.kind !== 'RETRYABLE')) throw err;
      await sleep(attempt * 1000);
    }
  }
}

/** The whole newsletter list, 5 pages at a time; a plain-words reason when it cannot be trusted as complete. */
async function readNewsletter(req: TagRequest, sleep: (ms: number) => Promise<void>): Promise<McListContact[] | string> {
  const expected = req.expectedCount;
  if (expected === null) return 'Mailercloud gave no size for the newsletter list';
  const page = (p: number) => withTries(() => req.client.searchListContacts(req.newsletterListId, p), sleep);
  const known = Math.max(1, Math.ceil(expected / LIST_CONTACTS_PAGE_SIZE));
  const pages: McListContact[][] = [];
  try {
    let next = 1;
    await Promise.all(
      Array.from({ length: Math.min(READ_PARALLEL, known) }, async () => {
        while (next <= known) {
          const p = next++;
          pages[p - 1] = await page(p);
        }
      }),
    );
    while (pages[pages.length - 1].length >= LIST_CONTACTS_PAGE_SIZE) pages.push(await page(pages.length + 1));
  } catch {
    return 'a page of the newsletter list could not be read';
  }
  const contacts = [...new Map(pages.flat().map((c) => [c.email.toLowerCase(), c])).values()];
  if (contacts.length < expected) return `read ${contacts.length} of ${expected} contacts`;
  // The overlap with the ticked lists is read from each contact's list ids: if they are not ids as we know them, stop.
  if (contacts.length > 0 && !contacts.some((c) => c.listIds.includes(req.newsletterListId))) {
    return 'the reply does not say which lists a contact is on';
  }
  return contacts;
}

function countByList(contacts: McListContact[], listIds: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const id of listIds) {
    const n = contacts.filter((c) => c.listIds.includes(id)).length;
    if (n > 0) out[id] = n;
  }
  return out;
}
