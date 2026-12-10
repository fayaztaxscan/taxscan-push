/**
 * "Schedule again" (brief 2026-12-10-whatsapp-ads-stage-b, Follow-up 5): the pure logic of the dialog on Campaigns and of the Compose
 * pre-fill it leads to. No Vue, no DOM: everything here is unit-tested (src/__tests__/whatsappAdsStageBView.test.ts).
 *
 * Two doors from one button:
 *  - "Everywhere": Compose opens pre-filled from the old push (`GET /api/campaigns/:id/compose-copy`) with "Schedule for later" set. Nothing
 *    exists until the sender presses Schedule, and every Compose check runs as usual.
 *  - "WhatsApp lists only": `POST /api/whatsapp-devices/promos/:id/again` asks the chosen lists (devices, and the Premium Group) to post the
 *    same course / product / page again from a time. Seniors only; nothing goes to subscribers.
 *
 * ALL TIMES ARE IST (+05:30, no daylight saving). The quick picks are computed here from "now", and the ones already past are left out.
 */
import type { AgainOptions } from '../../../src/services/whatsapp/deviceTypes';
import { istDayOffset, istLocalToIso, isoToIstLocal, longStamp, validatePostFrom } from './deviceView';

const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;
export const AGAIN_NOTE_MAX = 140;
/** A pick this close to "now" is treated as past: by the time Compose opens (or the request lands) it would be. */
export const PICK_MIN_LEAD_MS = 2 * MIN_MS;

export type AgainMode = 'everywhere' | 'lists';

// ---------------------------------------------------------------------------------------------------------------------------
// The time quick picks
// ---------------------------------------------------------------------------------------------------------------------------

export type AgainPick = {
  key: 'in3h' | 'evening' | 'tomorrow9' | 'tomorrow13';
  /** "In 3 hours", "This evening", "Tomorrow 09:00", "Tomorrow 13:00". */
  name: string;
  /** The instant as ISO with the IST offset: "2026-12-11T09:00:00+05:30". */
  at: string;
  /** The same instant for an IST `datetime-local` field: "2026-12-11T09:00". */
  local: string;
  /** "Fri 11 Dec, 09:00" (IST). */
  when: string;
};

/** An instant written in IST with its offset. Whole minutes only (the seconds are dropped). */
export function istIso(ms: number): string {
  return istLocalToIso(isoToIstLocal(new Date(ms).toISOString())) ?? '';
}

/** `ms` rounded UP to the next multiple of `stepMin` minutes (an exact multiple stays). */
export function roundUpMinutes(ms: number, stepMin: number): number {
  const step = stepMin * MIN_MS;
  return Math.ceil(ms / step) * step;
}

function pick(key: AgainPick['key'], name: string, ms: number): AgainPick {
  const at = istIso(ms);
  return { key, name, at, local: isoToIstLocal(at), when: longStamp(at, ms) };
}

/** The IST clock time `HH:MM` on the IST day `dayKey` ("YYYY-MM-DD"), as an instant in ms. */
function istClock(dayKey: string, hhmm: string): number {
  return Date.parse(`${dayKey}T${hhmm}:00+05:30`);
}

/**
 * The four quick picks, past ones left out: In 3 hours (rounded up to the next 5 minutes), This evening 18:00 (only while it is still ahead),
 * Tomorrow 09:00, Tomorrow 13:00. "Tomorrow" is the next IST day.
 */
export function againQuickPicks(nowMs: number): AgainPick[] {
  const today = istDayOffset(nowMs, 0);
  const tomorrow = istDayOffset(nowMs, 1);
  const out: AgainPick[] = [pick('in3h', 'In 3 hours', roundUpMinutes(nowMs + 3 * 60 * MIN_MS, 5))];
  const evening = istClock(today, '18:00');
  if (evening >= nowMs + PICK_MIN_LEAD_MS) out.push(pick('evening', 'This evening', evening));
  out.push(pick('tomorrow9', 'Tomorrow 09:00', istClock(tomorrow, '09:00')), pick('tomorrow13', 'Tomorrow 13:00', istClock(tomorrow, '13:00')));
  return out;
}

/**
 * Quiet hours (23:00-07:00 IST: readers are promised no alerts at night). A push to subscribers scheduled inside them would still go out then,
 * so the dialog says so for "Everywhere". The WhatsApp lists reach no subscriber, so they are not affected.
 */
export function inQuietHours(atIso: string): boolean {
  const ms = Date.parse(atIso);
  if (Number.isNaN(ms)) return false;
  const hour = new Date(ms + 330 * MIN_MS).getUTCHours();
  return hour >= 23 || hour < 7;
}
export const QUIET_HOURS_LINE = 'That time is in quiet hours (11 pm – 7 am IST). Readers are promised no alerts at night, so choose a time after 7 am.';

/** Why a typed date and time cannot be used, in words; null = fine (not in the past, at most 14 days ahead). The server checks again. */
export function customTimeProblem(local: string, nowMs: number): string | null {
  return validatePostFrom(local, nowMs + MIN_MS);
}

// ---------------------------------------------------------------------------------------------------------------------------
// What the dialog offers (GET again-options)
// ---------------------------------------------------------------------------------------------------------------------------

/**
 * How the "WhatsApp lists only" choice looks:
 *  - `available`: a course / product / page push, and the person may use it;
 *  - `not_promo`: shown but off, with {@link NOT_PROMO_LINE}: an article cannot be repeated on the lists this way;
 *  - `hidden`: not a senior (403), WhatsApp Devices is switched off (404), or the options could not be read: only "Everywhere" is offered.
 */
export type ListsChoice = 'available' | 'not_promo' | 'hidden';
export const NOT_PROMO_LINE = 'Only courses, products and pages can be repeated on the WhatsApp lists.';

export function listsChoice(options: Pick<AgainOptions, 'promo'> | null): ListsChoice {
  if (!options) return 'hidden'; // 403 / 404 / any failure: the screen shows "Everywhere" only
  return options.promo ? 'available' : 'not_promo';
}

export type AgainList = AgainOptions['lists'][number];

/** Every list ticked: the starting state. */
export const allListKeys = (lists: readonly AgainList[]): string[] => lists.map((l) => l.listKey);

export function toggleList(selected: readonly string[], listKey: string, on: boolean): string[] {
  const rest = selected.filter((k) => k !== listKey);
  return on ? [...rest, listKey] : rest;
}

/** The tick state in the server's order (so a summary and the request never depend on the order of the clicks). */
export const chosenLists = (lists: readonly AgainList[], selected: readonly string[]): AgainList[] => lists.filter((l) => selected.includes(l.listKey));

export const listsProblem = (lists: readonly AgainList[], selected: readonly string[]): string | null =>
  chosenLists(lists, selected).length === 0 ? 'Choose at least one list.' : null;

export type AgainBody = { deviceIds: 'all' | string[]; premium: boolean; postFrom: string; note?: string };

/**
 * The body of `POST …/promos/:id/again`: `deviceIds: 'all'` when every device is ticked (so a device added a moment later is still named
 * by the server's own "all"), else the ticked device ids; `premium` when the Premium Group is ticked. A note is sent only when typed.
 */
export function againRequestBody(lists: readonly AgainList[], selected: readonly string[], postFromIso: string, note: string): AgainBody {
  const ticked = chosenLists(lists, selected);
  const devices = lists.filter((l) => l.kind === 'device');
  const tickedDevices = ticked.filter((l) => l.kind === 'device');
  const allDevices = devices.length > 0 && tickedDevices.length === devices.length;
  const body: AgainBody = {
    deviceIds: allDevices ? 'all' : tickedDevices.map((l) => l.deviceId as string),
    premium: ticked.some((l) => l.kind === 'premium'),
    postFrom: postFromIso,
  };
  const n = note.trim();
  if (n) body.note = n.slice(0, AGAIN_NOTE_MAX);
  return body;
}

/** "ABD, Blue and the WhatsApp Premium Group": the lists in one phrase (names as the server gave them). */
export function listsPhrase(names: readonly string[]): string {
  if (names.length === 0) return '';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The confirmation after a request is made: which lists, and from when. */
export function againDoneLine(names: readonly string[], postFromIso: string): string {
  const n = names.length;
  const who = n > 3 ? `${n} lists` : listsPhrase(names);
  return `${who} will show it from ${longStamp(postFromIso)} IST, until they mark it.`;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Everywhere → Compose
// ---------------------------------------------------------------------------------------------------------------------------

export type ComposeQuery = { from: string; at: string };

/** The query Compose is opened with. `at` is the IST ISO instant. */
export const composeQuery = (campaignId: string, atIso: string): ComposeQuery => ({ from: campaignId, at: atIso });

/** Reads Compose's query: both pieces must be there and look right, else null (a normal, empty Compose). A `+` turned into a space by a hand-typed URL is mended. */
export function readComposeQuery(query: Record<string, unknown>): ComposeQuery | null {
  const one = (v: unknown): string | null => (typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null);
  const from = one(query.from)?.trim() ?? '';
  const raw = one(query.at)?.trim() ?? '';
  if (!from || from.length > 60 || !/^[\w-]+$/.test(from)) return null;
  const at = raw.replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?) (\d{2}:\d{2})$/, '$1+$2');
  if (!at || Number.isNaN(Date.parse(at))) return null;
  return { from, at };
}

/** An instant as the value of a `datetime-local` field in the browser's own time (offset in minutes EAST of UTC, e.g. 330 for IST). */
export function localInputValue(atIso: string, offsetMinutes: number): string {
  const ms = Date.parse(atIso);
  if (Number.isNaN(ms)) return '';
  return new Date(ms + offsetMinutes * MIN_MS).toISOString().slice(0, 16);
}

export type SchedulePrefill = { local: string; problem: string | null };

/**
 * What "Schedule for later" shows after the copy: the chosen time in the browser's own time, or EMPTY with a sentence when that time has
 * passed (Compose would send at once for a time in the past, so a stale time is never put in the field).
 */
export function schedulePrefill(atIso: string, nowMs: number, offsetMinutes: number): SchedulePrefill {
  const ms = Date.parse(atIso);
  if (Number.isNaN(ms)) return { local: '', problem: 'The time you chose is not valid. Choose when it should go out.' };
  if (ms < nowMs + MIN_MS) return { local: '', problem: 'The time you chose has passed. Choose when it should go out.' };
  if (ms > nowMs + 14 * DAY_MS) return { local: '', problem: 'The time you chose is more than 14 days away. Choose an earlier time.' };
  return { local: localInputValue(atIso, offsetMinutes), problem: null };
}

/** What `GET /api/campaigns/:id/compose-copy` answers. */
export type ComposeCopy = {
  campaignId: string;
  title: string;
  body: string;
  url: string;
  icon: string | null;
  target: { type: 'all' } | { type: 'topics'; topics: string[] };
  /** The unticked Post-to pages (keys), already limited by the server to pages still in use. */
  socialSkip: string[];
  picture: { id: string; url: string } | null;
};

export type ComposeFill = {
  title: string;
  body: string;
  url: string;
  icon: string;
  targetMode: 'all' | 'topics';
  topics: string[];
  /** The UNTICKED Post-to keys (Compose's `socialOff`). */
  socialOff: string[];
  picture: { id: string; url: string } | null;
};

/** The copy's fields as Compose holds them. Breaking and Force are NOT part of it: a repeat is never an urgent send. */
export function composeFill(copy: ComposeCopy): ComposeFill {
  const topics = copy.target.type === 'topics' ? [...copy.target.topics] : [];
  return {
    title: copy.title,
    body: copy.body,
    url: copy.url,
    icon: copy.icon ?? '',
    targetMode: copy.target.type === 'topics' ? 'topics' : 'all',
    topics,
    socialOff: [...copy.socialSkip],
    picture: copy.picture ? { id: copy.picture.id, url: copy.picture.url } : null,
  };
}

/** The line Compose shows above the form after a copy. */
export const copiedFromLine = (title: string): string => `Copied from “${title}”. Review it, then press Schedule.`;
