import type { PDFPageProxy } from 'pdfjs-dist';
import { type Box, bottom, clip, finite, right } from './geometry';

type Viewport = ReturnType<PDFPageProxy['getViewport']>;
const masks = new WeakMap<PDFPageProxy, Box[]>();
export const REDACTION_WARNING = 'Liveprint covered areas marked for redaction. The original file can still reveal them.';

export function annotationBox(viewport: Viewport, rect: number[]): Box | undefined {
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) return;
  const [x0, y0] = viewport.convertToViewportPoint(rect[0]!, rect[1]!) as [number, number];
  const [x1, y1] = viewport.convertToViewportPoint(rect[2]!, rect[3]!) as [number, number];
  const box = clip({ x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x0 - x1), height: Math.abs(y0 - y1) }, viewport);
  if (finite(box) && box.width && box.height) return box;
}

export const overlaps = (a: Box, b: Box) =>
  a.x < right(b) && b.x < right(a) && a.y < bottom(b) && b.y < bottom(a);

/**
 * A pending /Redact does not remove any content and the PDF renderer may draw nothing for it.
 * Use its whole enclosing rectangle, even for a hidden annotation or a multiline selection.
 * Cache only the rectangles. Never persist annotation contents or the pre-mask pixels.
 */
export async function pageAnnotations(page: PDFPageProxy) {
  const annotations = await page.getAnnotations({ intent: 'any' });
  const view = page.getViewport({ scale: 1 });
  const areas: Box[] = [];
  for (const item of annotations) {
    if (item.subtype !== 'Redact') continue;
    const box = annotationBox(view, item.rect);
    if (!box || areas.length >= 512) {
      // If the geometry itself cannot be trusted, keep this page out of OCR and text extraction.
      areas.splice(0, areas.length, { x: 0, y: 0, width: view.width, height: view.height });
      break;
    }
    areas.push(box);
  }
  masks.set(page, areas);
  const visible = annotations.filter((item) => {
    if (item.subtype === 'Redact' || item.hidden || (item.annotationFlags & 35)) return false;
    if (!areas.length) return true;
    const box = annotationBox(view, item.rect);
    return box && !areas.some((area) => overlaps(box, area));
  });
  return { visible, areas };
}

export async function redactions(page: PDFPageProxy): Promise<Box[]> {
  return masks.get(page) ?? (await pageAnnotations(page)).areas;
}

export function paintMasks(canvas: HTMLCanvasElement, view: Viewport, scale: number, areas: Box[]): void {
  if (!areas.length) return;
  const ctx = canvas.getContext('2d')!;
  ctx.save();
  ctx.resetTransform();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = '#000';
  for (const area of areas) {
    const x = Math.floor(area.x * scale) - 1, y = Math.floor(area.y * scale) - 1;
    const end = Math.ceil(Math.min(right(area), view.width) * scale) + 1;
    const base = Math.ceil(Math.min(bottom(area), view.height) * scale) + 1;
    ctx.fillRect(x, y, end - x, base - y);
  }
  ctx.restore();
}
