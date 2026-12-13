import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { closestMark, editorText } from '../../doc';
import type { Copy } from '../import';
import { annotationBox, pageAnnotations } from './annotations';
import { markOf, type Sheet } from './geometry';

interface Annotation {
  subtype: string;
  annotationFlags?: number;
  rect: number[];
  contentsObj?: { str?: unknown };
  overlaidText?: unknown;
}

type Viewport = ReturnType<PDFPageProxy['getViewport']>;
type Comment = NonNullable<Sheet['comments']>[number];
const LIMIT = 300;
const labels = new Map([
  ['Text', 'Note'], ['FreeText', 'Text box'], ['Highlight', 'Highlight'],
  ['Squiggly', 'Wavy underline'], ['Underline', 'Underline'], ['StrikeOut', 'Strikeout'],
]);

function plain(value: unknown, limit: number): string {
  if (typeof value !== 'string') return '';
  const text = value.slice(0, limit).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim();
  return value.length > limit ? text + '…' : text;
}

/** Only visible review marks. Ignore popups, author metadata, actions, links, forms and hidden annotations. */
export function pageComments(page: number, viewport: Viewport, annotations: Annotation[]): Comment[] {
  const comments: Comment[] = [];
  for (const { subtype, annotationFlags, rect, contentsObj, overlaidText } of annotations.slice(0, 1000)) {
    const label = labels.get(subtype);
    if (!label || ((annotationFlags ?? 0) & (1 | 2 | 32))) continue;
    const box = annotationBox(viewport, rect);
    if (!box) continue;
    const text = plain(contentsObj?.str, 2000);
    if (!text && (subtype === 'Text' || subtype === 'FreeText')) continue;
    const issue = text ? `${label} · ${text}` : label;
    const mark = markOf({ page, width: viewport.width, height: viewport.height }, [box], issue);
    comments.push({ mark, quote: plain(overlaidText, 320) });
    if (comments.length > LIMIT) break;
  }
  return comments;
}

// Ignore punctuation, wrapping and Markdown syntax. Keep offsets in UTF-16 for CodeMirror.
// Exclude ambiguous quotes rather than sending someone to a different copy of a repeated phrase.
function quoteIndex(text: string) {
  const original = new Uint32Array(text.length);
  let length = 0;
  const needle = /[^\p{L}\p{M}\p{N}]+/gu;
  const compact = text.replace(needle, '');
  for (let i = 0; i < text.length; i++) {
    if (text[i] === compact[length]) original[length++] = i;
  }
  return (value: string): number | undefined => {
    const key = value.replace(needle, '');
    if (key.length < 4) return;
    const index = compact.indexOf(key);
    if (index >= 0 && compact.indexOf(key, index + 1) < 0) return original[index];
  };
}

/** Merge into the existing edit/undo tracking in offset order, including unmatched notes for page-only review. */
export function linkComments(copy: Copy, comments: Comment[]): void {
  if (!comments.length) return;
  const text = editorText(copy.text);
  const find = quoteIndex(text);
  const { original, positions } = copy;
  const marks = original.marks ?? [];
  const all = marks.map((mark, i) => ({ mark, offset: positions![i]! }));
  let offset = 0;
  for (const { mark, quote, nearby: approximate } of comments.slice(0, LIMIT)) {
    const index = closestMark(marks, mark.page, mark.x + mark.width / 2, mark.y + mark.height / 2);
    const nearby = positions?.[index];
    const match = find(quote);
    if (match !== undefined && (nearby === undefined || (match >= nearby && match < (positions?.[index + 1] ?? text.length)))) {
      offset = match;
      mark.comment = approximate ? 'nearby' : 'quote';
    } else if (nearby !== undefined) {
      offset = nearby;
      mark.comment = 'nearby';
    } else {
      mark.comment = 'unlinked';
    }
    all.push({ mark, offset });
  }
  all.sort((a, b) => a.offset - b.offset);
  original.marks = all.map(({ mark }) => mark);
  copy.positions = new Uint32Array(all.map(({ offset }) => offset));
  const n = Math.min(LIMIT, comments.length);
  original.notes.push(`${comments.length > LIMIT ? 'First ' : ''}${n} PDF review ${n === 1 ? 'comment' : 'comments'} kept separately from the Markdown. Check links against the original. Visible markings may appear in captured images.`);
}

// Sticky notes and text boxes have no selected range. Try the nearest long line on the page.
// The line is a transient search key. Only the matching offset is kept, and a guess is labeled as such.
async function nearbyLines(page: PDFPageProxy, viewport: Viewport, found: Comment[]): Promise<void> {
  const notes = found.filter((comment) => !comment.quote);
  if (!notes.length) return;
  const distances = new Float64Array(notes.length).fill(48);
  const text = await page.getTextContent();
  for (const item of text.items.slice(0, 24_000)) {
    if (!('str' in item) || item.str.trim().length < 10 || item.height < 1 || item.width <= 0) continue;
    const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]) as [number, number];
    for (let i = 0; i < notes.length; i++) {
      const note = notes[i]!, { mark } = note;
      const cx = (mark.x + mark.width / 2) * viewport.width;
      const cy = (mark.y + mark.height / 2) * viewport.height;
      const distance = Math.hypot(Math.max(0, x - cx, cx - x - item.width), cy - y + item.height * 0.4);
      if (distance < distances[i]!) {
        distances[i] = distance;
        note.quote = item.str.slice(0, 250);
        note.nearby = true;
      }
    }
  }
}

/** An external editor may have annotated a returned PDF. The source and annotations are independent. */
export async function returnedComments(pdf: PDFDocumentProxy, copy: Copy, maxPages: number, signal: AbortSignal): Promise<void> {
  const comments: Comment[] = [];
  let failed = false, marked = false;
  for (let n = 1; n <= Math.min(pdf.numPages, maxPages) && comments.length <= LIMIT; n++) {
    signal.throwIfAborted();
    try {
      const page = await pdf.getPage(n);
      try {
        const viewport = page.getViewport({ scale: 1 });
        const { visible, areas } = await pageAnnotations(page);
        marked ||= areas.length > 0;
        const found = pageComments(n, viewport, visible);
        comments.push(...found);
        if (viewport.rotation === 0) await nearbyLines(page, viewport, found);
      } finally { page.cleanup(); }
    } catch {
      signal.throwIfAborted();
      failed = true;
    }
  }
  linkComments(copy, comments);
  if (marked) copy.original.notes.unshift('This PDF has pending redactions. The attached Markdown and the original file can contain the marked information.');
  if (failed) copy.original.notes.push('Some PDF review comments could not be read.');
  if (pdf.numPages > maxPages) copy.original.notes.push(`Only the first ${maxPages} pages were checked for comments.`);
}
