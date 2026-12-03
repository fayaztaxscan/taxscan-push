import { ref, type Ref } from 'vue';
import { toPng } from 'html-to-image';

/**
 * Download / Copy / Share for a ShareCard rendered off-screen in `host` (the same behaviour as Reports.vue's own buttons, kept here so the
 * Audience tab owns its image without growing that 2,000-line view). The card is a fixed 480 px layout exported at 2.25x = 1080 px wide,
 * so a share from a phone and one from a desktop produce the same picture.
 *
 * Share = the phone's own share sheet, offered only on touch devices that can share files. Safari only opens the sheet shortly after a
 * tap and rendering can outlast that, so on NotAllowedError the finished file is kept and the next tap shares it instantly.
 */
export function useShareImage(host: Ref<HTMLElement | null>, filename: () => string, ready: () => boolean) {
  const notice = ref<string | null>(null);
  const error = ref<string | null>(null);
  const canShareFiles = ref(false);
  const pendingShare = ref<File | null>(null);

  function detectFileShare(): void {
    try {
      canShareFiles.value =
        window.matchMedia('(pointer: coarse)').matches &&
        typeof navigator.canShare === 'function' &&
        navigator.canShare({ files: [new File([new Blob()], 'report.png', { type: 'image/png' })] });
    } catch {
      canShareFiles.value = false;
    }
  }

  function reset(): void {
    pendingShare.value = null; // a held image belongs to the report that made it
    notice.value = null;
    error.value = null;
  }

  async function renderPng(): Promise<string> {
    const node = host.value?.firstElementChild as HTMLElement | null;
    if (!node || !ready()) throw new Error('Report not ready.');
    return toPng(node, { backgroundColor: '#ffffff', pixelRatio: 2.25 });
  }

  async function download(): Promise<void> {
    error.value = null;
    notice.value = null;
    try {
      const a = document.createElement('a');
      a.href = await renderPng();
      a.download = filename();
      a.click();
      notice.value = 'Image downloaded — attach it in WhatsApp.';
    } catch (e) {
      error.value = `Could not generate image: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  async function copy(): Promise<void> {
    error.value = null;
    notice.value = null;
    try {
      const blob = await (await fetch(await renderPng())).blob();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      notice.value = 'Image copied — paste it into WhatsApp.';
    } catch {
      error.value = 'Copy isn’t supported in this browser — use Download instead.';
    }
  }

  async function share(): Promise<void> {
    error.value = null;
    notice.value = null;
    let file = pendingShare.value;
    pendingShare.value = null;
    try {
      if (!file) {
        const blob = await (await fetch(await renderPng())).blob();
        file = new File([blob], filename(), { type: 'image/png' });
      }
      await navigator.share({ files: [file] });
    } catch (e) {
      const name = e instanceof DOMException ? e.name : '';
      if (name === 'AbortError') return; // closed the share sheet — not an error
      if (name === 'NotAllowedError' && file) {
        pendingShare.value = file;
        notice.value = 'Image ready — tap Share image again to send it.';
        return;
      }
      error.value = `Could not share the image: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  return { notice, error, canShareFiles, detectFileShare, reset, download, copy, share };
}
