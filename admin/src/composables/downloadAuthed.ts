/**
 * An authenticated file download (the Ad report's CSV). Kept apart from waBrowser.ts so that file stays what the other WhatsApp screens
 * import; DOM-only, like it (jest has no DOM, so the pure part, `dispositionFilename`, lives in whatsappAdsView.ts).
 */
import { dispositionFilename } from './whatsappAdsView';

export type DownloadResult = { ok: true; filename: string } | { ok: false; status: number; message: string };

/**
 * Download a file the server makes (the Ad report CSV) with the session cookie, and save it under the server's own file name. A plain
 * link would show a refused range as a page of JSON; this keeps the refusal as the server's own sentence for the screen to show.
 * The file is the server's: nothing here builds or edits it.
 */
export async function downloadAuthed(path: string, fallbackName: string): Promise<DownloadResult> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'include' });
  } catch {
    return { ok: false, status: 0, message: 'Could not reach the server. Check your connection and try again.' };
  }
  if (res.status === 401) return { ok: false, status: 401, message: 'Your session expired. Sign in again, then press Download CSV.' };
  if (!res.ok) {
    const body = (await res.json().catch(() => undefined)) as { message?: unknown; error?: unknown } | undefined;
    const message = typeof body?.message === 'string' && body.message.trim() ? body.message.trim() : `The download failed (${res.status}).`;
    return { ok: false, status: res.status, message };
  }
  const blob = await res.blob();
  const filename = dispositionFilename(res.headers.get('Content-Disposition')) ?? fallbackName;
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  return { ok: true, filename };
}
