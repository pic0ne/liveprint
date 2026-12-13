import type { Bytes } from '../../protocol';
import { inspectImage } from '../assets';
import type { DocumentDialog } from '../dialog';
import type { Copy } from '../import';
import { check, MAX_IMAGE } from '../limits';
import { uprightBitmap } from '../raster';
import { languageChoices } from './recognize';

/** Keep the received image untouched. Review and OCR use an oriented, opaque page with a bounded pixel count. */
export async function photoPage(bytes: Bytes, signal: AbortSignal) {
  signal.throwIfAborted();
  check(bytes.length <= MAX_IMAGE, 'Choose an image up to 16 MB.');
  const { type, width, height, orientation, animated } = inspectImage(bytes);
  check(!animated && ['image/jpeg', 'image/png', 'image/webp'].includes(type), 'Open a still JPEG, PNG or WebP scan.');
  const bitmap = await uprightBitmap(bytes, type, orientation);
  try {
    signal.throwIfAborted();
    check(width === bitmap.width && height === bitmap.height, 'The image dimensions do not match the scan.');
    const scale = Math.min(2, 3600 / Math.max(width, height), Math.sqrt(6_000_000 / (width * height)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(width * scale));
    canvas.height = Math.max(1, Math.floor(height * scale));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally { bitmap.close(); }
}

export async function openPhoto(bytes: Bytes, dialog: DocumentDialog): Promise<Copy | null> {
  const { signal } = dialog;
  const canvas = await photoPage(bytes, signal);
  try {
    const preview = document.createElement('div');
    const ocr = languageChoices('scan');
    canvas.className = 'photo-preview';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'Scanned page');
    preview.append(canvas, ocr.group);
    const choice = await dialog.choose('Open a scanned image?', [
      'Open a Markdown copy with recognized text or a page-sized picture. The original, including camera metadata, stays with the copy in this browser.',
      'To add a picture to the current document, paste it or drop it in the editor.',
    ], [['read', 'Recognize text'], ['image', 'Keep as image']], preview);
    if (!choice) return null;
    dialog.progress('Preparing a copy…');
    const { scanImage } = await import('../pdf/reconstruct');
    signal.throwIfAborted();
    return await scanImage(canvas, {
      first: 1, last: 1, signal, progress: (text) => dialog.progress(text),
      language: choice === 'read' ? ocr.language() : '',
    });
  } finally { canvas.width = 0; }
}
