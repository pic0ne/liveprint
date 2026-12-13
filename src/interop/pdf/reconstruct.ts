import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Original, PageMark } from '../../doc';
import type { PageSettings } from '../../settings';
import { Assets, printWidth } from '../assets';
import { check, MAX_TEXT } from '../limits';
import { type Language, ocrFragments, Recognition } from '../ocr/recognize';
import { gridRules } from '../ocr/rulings';
import { straighten } from '../ocr/scan';
import { bounds, clip, commonSize, type Figure, markOf, type Sheet, type Tag } from './geometry';
import { assemble, assemblePages } from './assemble';
import { resolveDestinations } from './links';
import { needsCrop } from './math';
import { emptyPage, readPage } from './page';
import { linkComments } from './comments';
import { redactions } from './annotations';
import { drawPage } from './reader';
import { standaloneFormula } from './tagged';

export const MAX_PAGES = 100;

/** A display equation that would lose important two-dimensional relations is better kept as a crop. */
function preserveMath(sheet: Sheet, node: Tag): void {
  if (node.role === 'Table' || node.role === 'L') return;
  const formula = standaloneFormula(node);
  if (formula) {
    if (formula.tex) return;
    const tokens = node.fragments;
    const size = commonSize(tokens);
    const box = bounds(tokens);
    if (tokens.length > 0 && (box.height > size * 2.85 || needsCrop(tokens, sheet.rules))) {
      const bleed = size * 0.4;
      const figure: Figure = {
        ...clip({ x: box.x - bleed, y: box.y - bleed, width: box.width + 2 * bleed, height: box.height + 2 * bleed }, sheet),
        equation: true, alt: `Equation on page ${sheet.page}`,
      };
      formula.figures = [figure];
      sheet.figures.push(figure);
    }
    return;
  }
  if (node.role === 'P' || node.role === 'Span') return;
  for (const child of node.children) preserveMath(sheet, child);
}

export async function crop(canvas: HTMLCanvasElement, rectangle: Pick<PageMark, 'x' | 'y' | 'width' | 'height'>, photo = false): Promise<Blob> {
  const x = Math.floor(rectangle.x * canvas.width);
  const y = Math.floor(rectangle.y * canvas.height);
  const width = Math.min(canvas.width - x, Math.ceil(rectangle.width * canvas.width));
  const height = Math.min(canvas.height - y, Math.ceil(rectangle.height * canvas.height));
  check(width > 0 && height > 0, 'This region is empty.');
  const part = Object.assign(document.createElement('canvas'), { width, height });
  part.getContext('2d')!.drawImage(canvas, x, y, width, height, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) => part.toBlob(resolve, photo ? 'image/jpeg' : 'image/png', 0.92));
  part.width = 0;
  check(blob, 'Could not save an image from this page.');
  return blob;
}

async function pictures(render: (width: number) => Promise<HTMLCanvasElement>, sheet: Sheet, assets: Assets, options: ReadOptions, ocr: { reader?: Recognition }): Promise<void> {
  const { signal, progress } = options;
  const hasBackground = sheet.figures.some((figure) => figure.width * figure.height > sheet.width * sheet.height * 0.82);
  const foliosOnly = sheet.fragments.every((t) => (t.y < sheet.height * 0.08 || t.y > sheet.height * 0.9) && /^\d+$/.test(t.text));
  const stamps = sheet.fragments.length < 10 && sheet.fragments.every((t) => t.y < sheet.height * 0.2 || t.y > sheet.height * 0.8);
  if (!sheet.fragments.length || hasBackground && (foliosOnly || stamps || sheet.omitted)) {
    sheet.fragments = [];
    sheet.scan = true;
    sheet.tree = undefined;
    sheet.figures = [{ x: 0, y: 0, width: sheet.width, height: sheet.height, pageImage: true, alt: `Page ${sheet.page}` }];
  } else {
    sheet.figures = sheet.figures.filter((figure) => figure.width * figure.height < sheet.width * sheet.height * 0.82);
    if (sheet.tree) preserveMath(sheet, sheet.tree);
  }
  if (!sheet.figures.length) return;
  const canvas = await render(sheet.scan ? ocr.reader ? 2200 : 1580 : 1700);
  let source = canvas;
  try {
    if (sheet.scan && ocr.reader) {
      try {
        progress(`Recognizing text on page ${sheet.page}…`);
        const image = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
        check(image, 'Could not read the scan.');
        const result = await ocr.reader.read(image, canvas.width * 72 / sheet.width, false,
          (status) => progress(`Page ${sheet.page} · ${status}`));
        const scale = sheet.width / (result.rotation?.sourceWidth ?? canvas.width);
        const words = ocrFragments(result, scale);
        // Keep the scan when recognition produces no usable words.
        if (words.length && result.confidence >= 50) {
          sheet.recognized = true;
          sheet.scan = false;
          sheet.fragments = words;
          sheet.figures = (result.figures ?? []).map(({ x, y, width, height }) => ({
            x: x * scale, y: y * scale, width: width * scale, height: height * scale, alt: `Illustration on page ${sheet.page}`,
          }));
          Object.assign(sheet, gridRules(result.grids ?? [], scale));
          sheet.bullets = sheet.tasks = undefined;
          if (result.rotation) {
            sheet.rotation = result.rotation;
            sheet.width = result.rotation.width * scale;
            sheet.height = result.rotation.height * scale;
          }
          if (result.enhanced) sheet.warnings.push('Faint text was enhanced for recognition. Check punctuation and lighter details.');
          if (result.confidence < 70) sheet.warnings.push('Some words may be unreliable. Check the scan carefully.');
          if (!sheet.figures.length) return;
        } else sheet.warnings.push('No reliable text was recognized. This page was kept as an image.');
      } catch (error) {
        signal.throwIfAborted();
        const reason = error instanceof Error ? error.message : 'Text recognition failed.';
        if (/unavailable|could not start/i.test(reason)) ocr.reader = undefined;
        sheet.warnings.push(reason);
      }
    }
    if (sheet.rotation?.angle) source = straighten(canvas, sheet.rotation.angle);
    let count = 0;
    for (const figure of sheet.figures) {
      signal.throwIfAborted();
      const rect = markOf(sheet, [figure]);
      const name = `page-${sheet.page}` + (sheet.scan ? '' : `-figure-${++count}`);
      try {
        const image = await crop(source, rect, sheet.scan || sheet.recognized || rect.width * rect.height > 0.36);
        const bytes = new Uint8Array(await image.arrayBuffer());
        figure.path = await assets.add(name, printWidth(bytes, Math.min(figure.width, figure.width / figure.height * 630)));
      } catch {
        if (sheet.scan) throw new Error(`Could not keep page ${sheet.page} as an image. Try a smaller page range.`);
        sheet.warnings.push('Some figures could not be copied. Check the original.');
        break;
      }
    }
  } finally {
    if (source !== canvas) source.width = 0;
    canvas.width = 0;
  }
}

export interface ReadOptions {
  first: number;
  last: number;
  signal: AbortSignal;
  progress: (text: string) => void;
  language?: Language | '';
  visual?: boolean;
  includeForms?: boolean;
  keepPages?: boolean;
}

/** An image selected with Open follows the same recognition, correction and fallback path as a scanned PDF. */
export async function scanImage(canvas: HTMLCanvasElement, options: ReadOptions) {
  const { signal, language } = options;
  const assets = new Assets();
  const scale = 792 / Math.max(canvas.width, canvas.height);
  const sheet: Sheet = { page: 1, width: canvas.width * scale, height: canvas.height * scale,
    fragments: [], rules: [], figures: [], warnings: [] };
  await pictures(async () => canvas, sheet, assets, options, { reader: language ? new Recognition(language, signal) : undefined });
  signal.throwIfAborted();
  const { text, notes, marks, positions } = assemble([sheet]);
  if (!language && marks[0]) marks[0].issue = 'Page kept as an image. Use Capture to recognize all or part of it.';
  const original: Omit<Original, 'input'> = { format: 'Image', method: 'inferred', pages: 1, marks, notes };
  return { text, images: assets.images, original, positions };
}

export async function reconstruct(pdf: PDFDocumentProxy, options: ReadOptions) {
  const { first, last, signal, progress, language } = options;
  const ocr = { reader: language ? new Recognition(language, signal) : undefined };
  const sheets: Sheet[] = [];
  const assets = new Assets();
  const metadata = options.visual ? null : await pdf.getMetadata().catch(() => null);
  const info = metadata?.info as Record<string, unknown> | undefined;
  const field = (key: string) => {
    const text = info?.[key];
    if (typeof text === 'string' && text.length <= 1024) return text.trim().replace(/\s+/g, ' ');
  };
  let total = 0, chars = 0;
  check(first >= 1 && last <= pdf.numPages && last >= first && last - first < MAX_PAGES, 'Choose up to 100 consecutive pages.');
  for (let n = first; n <= last; n++) {
    signal.throwIfAborted();
    progress(`Reading page ${n} of ${pdf.numPages}…`);
    const page = await pdf.getPage(n);
    try {
      const sheet = options.visual ? emptyPage(page) : await readPage(page, undefined, options.includeForms, signal).catch(() => {
        signal.throwIfAborted();
        const fallback = emptyPage(page);
        fallback.warnings.push(`Page ${n} has unreadable or very complex text. Check the rendered page.`);
        return fallback;
      });
      sheet.visual = options.visual;
      if (options.visual || !sheet.fragments.length) sheet.redactions = await redactions(page);
      if (n === 1) {
        sheet.title = field('Title');
        sheet.author = field('Author');
        sheet.date = field('CreationDate');
      }
      await pictures((width) => drawPage(page, width, signal), sheet, assets, options, ocr);
      total += sheet.fragments.length;
      chars += sheet.fragments.reduce((sum, item) => sum + item.text.length, 0);
      chars += sheet.answers?.reduce((sum, item) => sum + item.value.length, 0) ?? 0;
      check(total <= 150_000 && chars <= MAX_TEXT, 'This PDF contains too much text to reconstruct at once. Choose fewer pages.');
      sheets.push(sheet);
    } finally {
      page.cleanup();
    }
  }
  await resolveDestinations(pdf, sheets, signal);
  signal.throwIfAborted();
  const { text, notes, marks, positions } = await assemblePages(sheets, options);
  if (info?.IsAcroFormPresent || info?.IsXFAPresent) {
    notes.unshift(options.includeForms ?
      'Check saved answers, choices and labels. Hidden, password and unsupported fields are skipped. Recognized scans use visible text.' :
      'Form values were not extracted from interactive fields. The original keeps the complete form.');
  }
  if (first > 1 || last < pdf.numPages) notes.unshift(`Imported pages ${first}–${last} of ${pdf.numPages}.`);
  const original: Omit<Original, 'input'> = { format: 'PDF', method: 'inferred', notes, pages: pdf.numPages, marks };
  const page = sheets[0]!;
  const width = page.rotation?.sourceWidth ?? page.width, height = page.rotation?.sourceHeight ?? page.height;
  const ratio = Math.max(width, height) / Math.min(width, height);
  const settings: PageSettings = { paper: Math.abs(ratio - 792 / 612) < 0.035 ? 'us-letter' : 'a4', margins: 'normal', theme: 'book' };
  const copy = { text, images: assets.images, original, positions, settings };
  linkComments(copy, sheets.flatMap((sheet) => sheet.comments ?? []));
  return copy;
}
