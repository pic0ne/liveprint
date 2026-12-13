import { DocumentDialog, preview } from './dialog';
import type { Snapshot } from './export';
import { documentTask } from './jobs';
import { check } from './limits';

export async function copyFormatted(source: Snapshot, selection: boolean): Promise<boolean> {
  const fallback = 'Try downloading a web page and copying from it.';
  check(typeof navigator.clipboard?.write === 'function' && typeof ClipboardItem !== 'undefined', 'Formatted copy is unavailable in this browser. ' + fallback);
  const title = selection ? 'Copy formatted selection?' : 'Copy formatted document?';
  const dialog = new DocumentDialog(title, source.name);
  try {
    dialog.progress('Preparing formatted text…');
    const result = await documentTask({ kind: 'publish', format: 'clipboard', source }, dialog.signal);
    const text = result.plain!;
    const html = new Blob([result.bytes], { type: 'text/html' });
    const item = new ClipboardItem({ 'text/html': html, 'text/plain': new Blob([text], { type: 'text/plain' }) });
    const copy = await dialog.choose(title, [
      selection ? 'Only selected Markdown is converted. Include any link and note definitions you need.' :
        'This copies the whole document. Select text in the editor first to copy just part of it.',
      'Paste into a rich text editor to keep formatting. Plain text preview below.',
      ...result.warnings,
      result.images ? 'Images are included. Common photo metadata is removed, but images can still contain private details.' : '',
    ], [['copy', 'Copy to clipboard']], preview(text, 'Plain text preview'));
    if (!copy) return false;
    // Start the write in the confirmation click, including on browsers with transient user activation.
    try { await navigator.clipboard.write([item]); }
    catch { throw new Error('The browser blocked clipboard access or could not copy this content. ' + fallback); }
    return true;
  } catch (error) {
    if (!dialog.signal.aborted) throw error;
    return false;
  } finally { dialog.close(); }
}
