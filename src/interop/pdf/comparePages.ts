import { AnnotationMode, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist';
import { check } from '../limits';
import { redactions } from './annotations';
import { advances, characterEdges } from './decoration';
import { changedAreas, type Difference, pageDifference, type Word, wordChanges } from './differences';
import { clip } from './geometry';
import { readPage } from './page';
import { drawPage } from './reader';

export interface Comparison {
  words: Difference[];
  appearance: Difference[];
  changed: number;
  skipped: number;
}

export type Documents = readonly [PDFDocumentProxy, PDFDocumentProxy];

export const WIDTH = 1200;
const ALL = { x: 0, y: 0, width: 1, height: 1 };

/** Read the same text layer as Capture. Do not quote a page with apparent concealment,
 * pending redactions or text for which the drawing operations could not be checked. */
async function words(page: PDFPageProxy, signal: AbortSignal): Promise<Word[]> {
  check(!(await redactions(page)).length, 'Marked for redaction');
  const sheet = await readPage(page, ALL, false, signal);
  check(!sheet.omitted?.length, 'Partially hidden text');
  const ops = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
  const fonts = advances(ops);
  const items: Word[] = [];
  let length = 0;
  for (const token of sheet.fragments) {
    check((length += token.text.length) <= 180_000 && token.text.length < 32768, 'Too much text');
    if (token.vertical || token.width < 0.1) continue;
    const { chars, at } = characterEdges(token, fonts.get(token.fontKey ?? ''));
    // Keep decimals and diacritics together. Word breaks in the PDF determine spacing.
    const re = /\p{Script=Han}\p{M}*|\p{N}+(?:[.,]\p{N}+)*|(?:(?!\p{Script=Han})\p{L}[\p{M}\u200c\u200d]*)+|[^\s\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
    let index = 0, offset = 0;
    for (const match of token.text.matchAll(re)) {
      const start = index + [...token.text.slice(offset, match.index)].length;
      index = start + [...match[0]].length;
      offset = match.index! + match[0].length;
      const left = at(token.rtl ? chars.length - index : start);
      const right = at(token.rtl ? chars.length - start : index);
      const box = clip({ x: left / sheet.width, y: token.y / sheet.height,
        width: (right - left) / sheet.width, height: token.height / sheet.height }, ALL);
      if (box.width > 0 && box.height > 0) items.push({ text: match[0], box });
      check(items.length <= 24_000, 'Too many printed words');
    }
  }
  check(items.length, 'No text layer');
  return items;
}

export function pixels(canvas: HTMLCanvasElement): Uint32Array {
  return new Uint32Array(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data.buffer);
}

/** Compare the appearance of page N with page N. Reflow can move the same text to
 * another page. Do not infer identity or revision history from a visual match. */
export async function comparePages(
  documents: Documents, from: number, to: number, signal: AbortSignal, progress: (message: string) => void,
): Promise<Comparison> {
  const [original, preview] = documents;
  const report: Comparison = { words: [], appearance: [], changed: 0, skipped: 0 };
  for (let n = from; n <= to; n++) {
    signal.throwIfAborted();
    progress(`Comparing page ${n} of ${to}…`);
    if (n > original.numPages || n > preview.numPages) {
      report.changed++;
      report.appearance.push(pageDifference(n, n <= original.numPages, n <= preview.numPages,
        n > original.numPages ? 'This page is only in the preview.' : 'This page is only in the original.'));
      continue;
    }
    const a = await original.getPage(n), b = await preview.getPage(n);
    let first: HTMLCanvasElement | undefined, second: HTMLCanvasElement | undefined;
    try {
      first = await drawPage(a, WIDTH, signal);
      second = await drawPage(b, WIDTH, signal);
      const x = a.getViewport({ scale: 1 }), y = b.getViewport({ scale: 1 });
      const size = Math.abs(x.width - y.width) > 0.01 || Math.abs(x.height - y.height) > 0.01 ||
        first.width !== second.width || first.height !== second.height;
      const ink = size ? [ALL] : changedAreas(pixels(first), pixels(second), first.width, first.height);
      if (!ink.length) continue;
      report.changed++;
      if (size) report.appearance.push(pageDifference(n, true, true, 'The page size changed.'));
      else for (const box of ink) report.appearance.push({ page: n, before: { box }, after: { box } });
      try {
        const old = await words(a, signal), current = await words(b, signal);
        report.words.push(...wordChanges(n, old, current, ink));
      } catch {
        signal.throwIfAborted();
        report.skipped++;
      }
    } finally {
      if (first) first.width = 0;
      if (second) second.width = 0;
      a.cleanup();
      b.cleanup();
    }
  }
  return report;
}
