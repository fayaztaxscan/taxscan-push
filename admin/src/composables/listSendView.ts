/**
 * Pure view logic for "Send to other lists" (the Digests screen). Every gate is the server's; these only turn payload values
 * into words and say how often to ask again. An unknown number is "—", never 0.
 */
import { count, timeIst, type SendState } from './digestView';

export type ListSendState = Exclude<SendState, 'SKIPPED'>;

export type ListSend = {
  id: string;
  runId: string;
  state: ListSendState;
  lists: string[];
  subject: string;
  pressedAt: string;
  pressedBy: string | null;
  counted: number | null;
  sent: number | null;
  unsubscribes: number | null;
  bounces: number | null;
  complaints: number | null;
  error: string | null;
  /** It provably never left: its lists can be sent again today. */
  released: boolean;
  /** The complaint brake switched its lists off. */
  complaintBrake: boolean;
};

export type ListSendPanelData = {
  button: { show: boolean; enabled: boolean; reason: string | null };
  sends: ListSend[];
  sentToday: { mcListId: string; name: string; at: string }[];
};

export type ListOption = { mcListId: string; name: string; contactCount: number | null; sentTodayAt: string | null };

export type CheckState = 'preparing' | 'tagging' | 'counting' | 'ready' | 'timed_out' | 'refused';
export type ListCheck = {
  checkId: string;
  runId: string;
  status: CheckState;
  code: string | null;
  message: string | null;
  lists: { mcListId: string; name: string }[];
  toTag: number | null;
  count: number | null;
  question: string | null;
  subject: string | null;
  note: string | null;
  warning: string | null;
};

export type AllowedList = {
  id: string;
  mcListId: string;
  name: string;
  active: boolean;
  offReason: string | null;
  addedAt: string;
  addedBy: string | null;
};

export type FoundList = {
  mcListId: string;
  name: string;
  contactCount: number | null;
  /** The setting that already uses this list, or null. */
  reserved: string | null;
  added: boolean;
  active: boolean | null;
};

export const CONSENT_LABEL = 'People on this list signed up with us or bought from us';

/** How long to wait before asking about a check again; null = it has stopped, do not ask. Counting only moves when asked. */
export function pollDelayMs(status: CheckState): number | null {
  if (status === 'preparing' || status === 'counting') return 3000;
  if (status === 'tagging') return 7000;
  return null;
}

/** Still moving: the run is re-read every 30 s while one of these is on it. */
export function hasOpenSend(sends: readonly ListSend[] | undefined): boolean {
  return !!sends?.some((s) => s.state === 'PENDING' || s.state === 'CREATED' || s.state === 'SCHEDULED');
}

export function listSendStateLabel(s: Pick<ListSend, 'state' | 'released'>): string {
  if (s.state === 'FAILED' && s.released) return 'Not sent';
  const words: Record<ListSendState, string> = {
    PENDING: 'Handing over',
    CREATED: 'Ready to send',
    SCHEDULED: 'Sending',
    SENT: 'Sent',
    PARTIALLY_SENT: 'Partly sent',
    FAILED: 'Failed',
  };
  return words[s.state];
}

/** The plain sentences under a send: its last error, whether the lists are free again, the complaint brake. */
export function listSendNotes(s: Pick<ListSend, 'state' | 'released' | 'error' | 'complaintBrake'>): string[] {
  const out: string[] = [];
  if (s.error && s.state !== 'SENT') out.push(s.error);
  if (s.released) out.push('These lists can be sent again today.');
  if (s.complaintBrake) out.push('Spam complaints were over the limit: its lists were switched off.');
  return out;
}

export function pressedLine(s: Pick<ListSend, 'pressedAt' | 'pressedBy'>): string {
  return `${timeIst(s.pressedAt)} IST${s.pressedBy ? ` by ${s.pressedBy}` : ''}`;
}

/** A list's size as Mailercloud stores it (it includes people who cannot be mailed, and can be stale). */
export function contactsLabel(n: number | null): string {
  return n === null ? 'size unknown' : `${count(n)} contacts`;
}

export function selectionLabel(n: number): string {
  return n === 0 ? 'No list ticked' : `${n} ${n === 1 ? 'list' : 'lists'} ticked`;
}

/** What a search result offers: an Add button, or why there is none. */
export function foundListState(l: FoundList): { canAdd: boolean; note: string | null } {
  if (l.reserved) return { canAdd: false, note: `Already used by the digest (${l.reserved})` };
  if (l.added) return { canAdd: false, note: l.active ? 'Already in Other lists' : 'In Other lists, switched off' };
  return { canAdd: true, note: null };
}
