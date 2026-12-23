import {
  contactsLabel,
  foundListState,
  hasOpenSend,
  listSendNotes,
  listSendStateLabel,
  pollDelayMs,
  pressedLine,
  selectionLabel,
  type FoundList,
  type ListSend,
} from '../../admin/src/composables/listSendView';

const send = (over: Partial<ListSend> = {}): ListSend => ({
  id: 's1',
  runId: 'r1',
  state: 'SENT',
  lists: ['CA'],
  subject: 'S',
  pressedAt: '2026-12-23T05:00:00.000Z',
  pressedBy: 'editor@team.test',
  counted: 100,
  sent: null,
  unsubscribes: null,
  bounces: null,
  complaints: null,
  error: null,
  released: false,
  complaintBrake: false,
  ...over,
});

const found = (over: Partial<FoundList> = {}): FoundList => ({
  mcListId: 'a',
  name: 'CA',
  contactCount: 10,
  reserved: null,
  added: false,
  active: null,
  ...over,
});

describe('listSendView', () => {
  it('asks again only while a check is moving, slower while tagging', () => {
    expect(pollDelayMs('preparing')).toBe(3000);
    expect(pollDelayMs('counting')).toBe(3000);
    expect(pollDelayMs('tagging')).toBe(7000);
    expect(pollDelayMs('ready')).toBeNull();
    expect(pollDelayMs('timed_out')).toBeNull();
    expect(pollDelayMs('refused')).toBeNull();
  });

  it('keeps refreshing a run only while a send is on its way', () => {
    expect(hasOpenSend(undefined)).toBe(false);
    expect(hasOpenSend([send(), send({ state: 'FAILED' })])).toBe(false);
    for (const state of ['PENDING', 'CREATED', 'SCHEDULED'] as const) expect(hasOpenSend([send({ state })])).toBe(true);
  });

  it('says Not sent for a released failure and Failed for an unclear one', () => {
    expect(listSendStateLabel(send({ state: 'FAILED', released: true }))).toBe('Not sent');
    expect(listSendStateLabel(send({ state: 'FAILED' }))).toBe('Failed');
    expect(listSendStateLabel(send({ state: 'SCHEDULED' }))).toBe('Sending');
  });

  it('writes the error, the freed lists and the complaint brake under a send', () => {
    expect(listSendNotes(send())).toEqual([]);
    expect(listSendNotes(send({ state: 'FAILED', released: true, error: 'Mailercloud refused it' }))).toEqual([
      'Mailercloud refused it',
      'These lists can be sent again today.',
    ]);
    expect(listSendNotes(send({ complaintBrake: true }))[0]).toMatch(/switched off/);
  });

  it('names who pressed and when, in IST', () => {
    expect(pressedLine(send())).toMatch(/^10:30.* IST by editor@team\.test$/);
    expect(pressedLine(send({ pressedBy: null }))).not.toContain(' by ');
  });

  it('never shows an unknown size as zero', () => {
    expect(contactsLabel(null)).toBe('size unknown');
    expect(contactsLabel(0)).toBe('0 contacts');
    expect(selectionLabel(0)).toBe('No list ticked');
    expect(selectionLabel(1)).toBe('1 list ticked');
    expect(selectionLabel(2)).toBe('2 lists ticked');
  });

  it('offers Add only for a list that is neither used by the digest nor already added', () => {
    expect(foundListState(found())).toEqual({ canAdd: true, note: null });
    expect(foundListState(found({ reserved: 'DIGEST_FREE_LIST_IDS' }))).toEqual({
      canAdd: false,
      note: 'Already used by the digest (DIGEST_FREE_LIST_IDS)',
    });
    expect(foundListState(found({ added: true, active: true })).note).toBe('Already in Other lists');
    expect(foundListState(found({ added: true, active: false })).note).toBe('In Other lists, switched off');
  });
});
