import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import type { ImagePath } from '../../images';
import type { CaptureRequest } from '../../review';
import { Assets, printWidth } from '../assets';
import { DocumentDialog } from '../dialog';
import { check } from '../limits';
import { languageChoices, ocrFragments, Recognition, type Result } from '../ocr/recognize';
import { gridRules } from '../ocr/rulings';
import { straighten } from '../ocr/scan';
import { markdownInline } from '../rich';
import type { Box } from './geometry';
import { readPage } from './page';
import { assemble } from './assemble';
import { crop } from './reconstruct';
import { regionPicker } from './selection';

/** Reuse the page reader for tabular regions. Preserve the recognizer's line breaks for ordinary excerpts. */
function transcript(result: Result, width: number, height: number) {
  const scale = 600 / width;
  const fragments = ocrFragments(result, scale);
  const weak = fragments.filter((word) => word.uncertain).slice(0, 3);
  const warning = weak.length ? `Check ${weak.map((w) => `“${w.text.slice(0, 32)}”`).join(', ')} against the selected area.` :
    result.confidence < 70 ? 'Several words may be unreliable. Check the selection carefully.' : '';
  const sheet = {
    page: 1, recognized: true, figures: [], warnings: [], fragments,
    width: (result.rotation?.width ?? width) * scale, height: (result.rotation?.height ?? height) * scale,
    ...gridRules(result.grids ?? [], scale),
  };
  const formatted = fragments.length ? assemble([sheet]) : null;
  const value = formatted?.hasTables ? formatted.text.trimEnd() :
    result.text.split('\n').map((line) => markdownInline([{ text: line }])).join('\n');
  return { warning, value };
}

async function extract(loadPage: NonNullable<CaptureRequest['loadPage']>, rect: Box, signal: AbortSignal): Promise<string> {
  const page = await loadPage();
  try {
    signal.throwIfAborted();
    const sheet = await readPage(page, rect, false, signal);
    check(sheet.fragments.length, 'No PDF text in this area. Choose an image language or adjust the selection.');
    return assemble([sheet]).text.trimEnd();
  } finally { page.cleanup(); }
}

/** A bounding rectangle on a tilted page also contains pieces of the lines above and below.
 * Offer the same upright coordinates that were used to read the selected passage. */
/** Explicitly copy a figure or review extracted text before making a single undoable change. */
export async function captureRegion(
  { canvas, mark, page, offset, width, loadPage }: CaptureRequest,
  view: EditorView,
  images: ReadonlyMap<ImagePath, Blob>,
  setImages: (next: ReadonlyMap<ImagePath, Blob>) => Promise<void>,
): Promise<void> {
  const title = `Capture from page ${page}`;
  const dialog = new DocumentDialog(title, loadPage ? 'Original PDF' : 'Original image', { wide: true });
  const original = view.state.doc;
  const { from, to } = view.state.selection.main;
  const replace = (text: string, a = from, b = to) => {
    check(original === view.state.doc, 'The Markdown changed. Select the passage again.');
    view.dispatch({ changes: { from: a, to: b, insert: text }, selection: { anchor: a + text.length }, scrollIntoView: true,
      annotations: isolateHistory.of('full'), userEvent: 'input.paste' });
  };
  let edited = false;
  let source = canvas;
  try {
    if (mark?.upright) source = straighten(canvas, mark.upright.angle);
    const picker = regionPicker(source, mark?.upright ?? mark);
    const scan = !loadPage || !!mark?.scan || mark?.recognized;
    const ocr = languageChoices(scan ? 'scan' : 'region');
    picker.panel.append(ocr.group);
    let problem = '';
    while (!dialog.signal.aborted) {
      const request = await dialog.choose(title, [
        from === to ? 'Insert a picture or editable text at the cursor.' : 'The captured content will replace the selected Markdown.',
        source === canvas ? '' : 'The scan is straightened here for selection. The original stays unchanged.',
        problem,
      ], [['read', scan ? 'Recognize text' : 'Extract text'], ['image', 'Insert image']], picker.panel);
      if (!request) return;
      const rect = picker.selected();
      const entire = rect.width >= 0.999 && rect.height >= 0.999;
      const language = ocr.language();
      dialog.progress(request === 'image' ? 'Copying the selected image…' : language ? 'Recognizing text on this device…' : 'Reading PDF text…');
      const image = await crop(source, rect, request === 'image' && rect.width * rect.height > 0.36);
      dialog.signal.throwIfAborted();
      if (request === 'image') {
        const assets = new Assets(images);
        const bytes = new Uint8Array(await image.arrayBuffer());
        const path = await assets.add('page-' + page + '-crop', printWidth(bytes, Math.min(rect.width * source.width * width / canvas.width, 460)));
        dialog.signal.throwIfAborted();
        await setImages(new Map([...images, ...assets.images]));
        dialog.signal.throwIfAborted();
        replace(markdownInline([{ image: path, alt: `Detail from page ${page}` }]));
        edited = true;
        return;
      }

      let value: string;
      let warning = '';
      try {
        if (language) {
          const recognition = new Recognition(language, dialog.signal);
          const w = Math.max(1, source.width * rect.width), h = Math.max(1, source.height * rect.height);
          const result = await recognition.read(image, canvas.width * 72 / width, !entire && (h < 240 || w < 360),
            (status) => dialog.progress(status));
          check(result.text, 'No text was found. Try a tighter region or a different language.');
          ({ value, warning } = transcript(result, w, h));
        } else {
          check(loadPage, 'Choose a language to recognize the image.');
          value = await extract(loadPage, rect, dialog.signal);
          warning = 'Compare the PDF text with the image, especially near the edges of the selection.';
        }
      } catch (error) {
        problem = error instanceof Error ? error.message : 'Could not extract text. Try another area.';
        continue;
      }
      dialog.signal.throwIfAborted();
      const placeholder = offset !== undefined && mark?.scan && from === to && entire ?
        markdownInline([{ image: mark.scan, alt: `Page ${page}` }]) : '';
      const canSwap = placeholder && offset !== undefined && original.sliceString(offset, offset + placeholder.length) === placeholder;
      const preview = document.createElement('div');
      const reference = Object.assign(document.createElement('img'), { alt: 'Selected area from the original page', src: URL.createObjectURL(image) });
      dialog.signal.addEventListener('abort', () => URL.revokeObjectURL(reference.src), { once: true });
      const field = Object.assign(document.createElement('textarea'), { value, rows: 7, dir: 'auto' });
      field.setAttribute('aria-label', language ? 'Recognized Markdown' : 'Extracted Markdown');
      preview.className = 'capture-result';
      preview.append(reference, field);
      const choices: ['swap' | 'insert', string][] = [['insert', from === to ? 'Insert text' : 'Replace selection']];
      if (canSwap) choices.unshift(['swap', 'Replace page image']);
      const answer = await dialog.choose(language ? 'Check recognized text' : 'Check PDF text', [
        'Correct the Markdown below before inserting it. The original will stay unchanged.',
        warning,
      ], choices, preview);
      if (!answer) return;
      check(field.value.trim(), 'There is no text to insert.');
      if (answer === 'swap' && offset !== undefined && canSwap) replace(field.value, offset, offset + placeholder.length);
      else replace(field.value);
      edited = true;
      return;
    }
  } catch (error) {
    if (!dialog.signal.aborted) throw error;
  } finally {
    if (source !== canvas) source.width = 0;
    dialog.close();
    if (edited) view.focus();
  }
}
