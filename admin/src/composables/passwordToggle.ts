/**
 * The "Show password" eye (brief 2026-12-10-forgot-password-email-code, Follow-up 1): the pure pieces of
 * admin/src/components/PasswordInput.vue, so the words and the caret rule can be checked without a browser.
 *
 * The toggle changes ONE thing on the input, its `type` (password <-> text). Some browsers move or reset the caret when the type
 * flips, so the component reads the selection before the flip and puts it back after, clamped to the text that is there.
 */

export type CaretDirection = 'forward' | 'backward' | 'none';

export type Caret = { start: number; end: number; direction: CaretDirection };

/** What the toggle button is called: the action it will do, never the state. (`aria-pressed` carries the state.) */
export function toggleLabel(shown: boolean): 'Show password' | 'Hide password' {
  return shown ? 'Hide password' : 'Show password';
}

/** The only attribute the toggle changes on the input. */
export function inputTypeFor(shown: boolean): 'text' | 'password' {
  return shown ? 'text' : 'password';
}

type CaretSource = {
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectionDirection: string | null;
};

/** The caret as it is now. A browser that reports no selection (null) reads as "at the end of the text". */
export function readCaret(el: CaretSource): Caret {
  const len = el.value.length;
  const start = el.selectionStart ?? len;
  const end = el.selectionEnd ?? len;
  const d = el.selectionDirection;
  return { start, end, direction: d === 'forward' || d === 'backward' ? d : 'none' };
}

/** Keeps a caret inside the text (0..length) and the start no later than the end. Whole numbers only. */
export function clampCaret(c: Caret, length: number): Caret {
  const n = Math.max(0, Math.floor(length));
  const fix = (x: number) => (Number.isFinite(x) ? Math.min(n, Math.max(0, Math.floor(x))) : n);
  const start = fix(c.start);
  const end = fix(c.end);
  return start <= end ? { start, end, direction: c.direction } : { start: end, end: start, direction: c.direction };
}

/** Do two carets mean the same selection? (Direction is ignored when nothing is selected.) */
export function sameCaret(a: Caret, b: Caret): boolean {
  if (a.start !== b.start || a.end !== b.end) return false;
  return a.start === a.end || a.direction === b.direction;
}
