import { type Doc, editorText, type Original, untitled } from '../doc';
import type { ToImport } from '../files';
import type { ImagePath } from '../images';
import type { Bytes } from '../protocol';
import { MARGINS_LABEL, PAPER_LABEL, type PageSettings, THEME_OPTIONS } from '../settings';
import { DocumentDialog, LOCAL, preview } from './dialog';
import type { Converted } from './convert';
import { check, MAX_INPUT } from './limits';
import { languageChoices } from './ocr/recognize';
import { type Convert, documentTask, withConverter } from './jobs';
import type { OfficeFile } from './office';
import { MANIFEST, type Recovered } from './source';
import { Archive } from './zip';

export interface Copy {
  text: string;
  entry?: string;
  images: ReadonlyMap<ImagePath, Blob>;
  original: Omit<Original, 'input'>;
  positions?: Uint32Array;
  settings?: PageSettings;
}

export async function offerSource(dialog: DocumentDialog, source: Recovered, options: { pages?: number; note?: string; changed?: boolean } = {}): Promise<Copy | 'pages' | null> {
  const { pages, note, changed } = options;
  const { paper, margins, theme } = source.settings;
  const { missing } = source;
  const images = source.images.size;
  const details = `${PAPER_LABEL[paper]} · ${MARGINS_LABEL[margins]} · ${THEME_OPTIONS[theme].label} · ${images} image${images === 1 ? '' : 's'}`;
  const choices: ['source' | 'pages', string][] = [['source', changed ? 'Use unverified source' : 'Open source']];
  if (pages) choices.push(['pages', 'Read printed pages']);
  if (changed) choices.reverse();
  const choice = await dialog.choose(changed ? 'Source may be out of date' : 'Open editable source?', [
    note ?? '', details, missing ? `${missing} referenced image${missing === 1 ? ' is' : 's are'} missing.` : '',
    pages ? 'The attached Markdown can contain material that does not appear on the pages. Check it before sharing.' : '',
    pages && changed ? 'After opening the source, use Compare to check the printed pages against the draft.' : '',
    LOCAL,
  ], choices, preview(source.text));
  if (choice !== 'source') return choice;
  return { ...source, original: { format: pages ? 'PDF' : 'ZIP', method: changed ? 'unverified' : 'source', notes: note ? [note] : [], pages } };
}

async function fromPdf(bytes: Bytes, dialog: DocumentDialog, file: File): Promise<Copy | null> {
  const [{ readPdf, isProtected }, { inspectSource }, { reconstruct, MAX_PAGES }] = await Promise.all([
    import('./pdf/reader'), import('./pdf/source'), import('./pdf/reconstruct'),
  ]);
  const pdf = await readPdf(bytes, dialog.signal, file, dialog);
  const { source, note: warning, changed } = await inspectSource(pdf, bytes, dialog.signal);
  const note = [warning, isProtected(file) ? 'The original is encrypted. The local Markdown copy and exports are unencrypted.' : ''].filter(Boolean).join(' ');
  dialog.signal.throwIfAborted();
  const pages = pdf.numPages;
  if (source) {
    const copy = await offerSource(dialog, source, { note, changed, pages });
    if (copy !== 'pages') {
      if (copy && changed) {
        dialog.progress('Checking for review comments…');
        const { returnedComments } = await import('./pdf/comments');
        await returnedComments(pdf, copy, MAX_PAGES, dialog.signal);
      }
      if (copy && isProtected(file)) copy.original.locked = true;
      return copy;
    }
  }
  const range = document.createElement('div');
  range.className = 'page-range';
  function field(text: string, value: number) {
    const input = Object.assign(document.createElement('input'), { type: 'number', required: true, min: '1', max: String(pages), value: String(value) });
    const label = document.createElement('label');
    label.append(text, input);
    range.append(label);
    return input;
  }
  const from = field('From page', 1);
  const to = field('To page', Math.min(MAX_PAGES, pages));
  const boundaries = Object.assign(document.createElement('input'), { type: 'checkbox' });
  const validate = () => {
    const count = to.valueAsNumber - from.valueAsNumber + 1;
    boundaries.disabled = !(count > 1);
    to.setCustomValidity(count < 1 ? 'End with this page or a later page.' : count > MAX_PAGES ? `Choose up to ${MAX_PAGES} pages.` : '');
  };
  range.addEventListener('input', validate);
  const choice = document.createElement('div');
  const ocr = languageChoices('import');
  if (pages > 1) {
    const option = Object.assign(document.createElement('label'), { className: 'visual-import' });
    option.append(boundaries, 'Keep page breaks in Markdown');
    choice.append(range, option);
  }
  const info = (await pdf.getMetadata().catch(() => null))?.info as Record<string, unknown> | undefined;
  const forms = Object.assign(document.createElement('input'), { type: 'checkbox' });
  if (info?.IsAcroFormPresent) {
    const option = Object.assign(document.createElement('label'), { className: 'visual-import' });
    const detail = Object.assign(document.createElement('p'), {
      className: 'ocr-help', id: 'forms-help',
      textContent: 'Saved answers can contain personal details or differ from the printed page. Hidden and password fields are skipped.',
    });
    forms.setAttribute('aria-describedby', detail.id);
    option.append(forms, 'Include saved form answers');
    choice.append(option, detail);
  } else if (info?.IsXFAPresent) {
    choice.append(Object.assign(document.createElement('p'), { textContent: 'This dynamic form may not display correctly. Check it against the received file.' }));
  }
  const label = Object.assign(document.createElement('label'), { className: 'visual-import' });
  const visual = Object.assign(document.createElement('input'), { type: 'checkbox' });
  const help = Object.assign(document.createElement('p'), { className: 'ocr-help', id: 'visual-help' });
  visual.setAttribute('aria-describedby', help.id);
  const method = () => {
    forms.disabled = visual.checked;
    ocr.allPages(visual.checked);
    help.textContent = visual.checked ? 'Keep each page as a picture or choose a language to recognize the visible text.' :
      'The PDF text layer can include covered or invisible text. Ignore it for damaged text or difficult layouts.';
  };
  method();
  visual.onchange = method;
  label.append(visual, 'Ignore the PDF text layer');
  choice.append(label, help, ocr.group);
  const go = await dialog.choose('Read printed pages?', [
    !source && note ? note : '',
    `${pages} ${pages === 1 ? 'page' : 'pages'}. Liveprint will infer text and structure. Check columns, formulas, figures and notes against the original.`,
    pages > MAX_PAGES ? `Choose up to ${MAX_PAGES} pages at a time.` : '',
    LOCAL,
  ], [['read', 'Reconstruct Markdown']], choice);
  if (!go) return null;
  check(from.validity.valid && to.validity.valid && from.valueAsNumber <= to.valueAsNumber, 'Choose a valid page range.');
  const copy = await reconstruct(pdf, {
    first: from.valueAsNumber, last: to.valueAsNumber, signal: dialog.signal, progress: (text) => dialog.progress(text),
    language: ocr.language(), visual: visual.checked, includeForms: forms.checked && !visual.checked, keepPages: boundaries.checked,
  });
  if (note) copy.original.notes.unshift(note);
  if (isProtected(file)) copy.original.locked = true;
  return copy;
}

async function fromArchive(bytes: Bytes, dialog: DocumentDialog): Promise<Copy | null> {
  const zip = new Archive(bytes);
  const opc = zip.has('[Content_Types].xml');
  const book = zip.has('META-INF/container.xml');
  const odf = zip.has('content.xml') && (zip.has('META-INF/manifest.xml') || !book && zip.has('mimetype'));
  check([opc, odf, book, zip.has(MANIFEST)].filter(Boolean).length <= 1, 'This ZIP contains more than one type of document.');
  if (book) {
    const { chooseSections } = await import('./epub/choose');
    const range = await chooseSections(dialog, await documentTask({ kind: 'book', bytes: bytes.slice() }, dialog.signal));
    if (!range) return null;
    dialog.progress('Reading the book on this device…');
    return offerConversion(dialog, 'EPUB', await documentTask({ kind: 'EPUB', bytes, range }, dialog.signal));
  }
  if (opc || odf) return fromOffice(bytes, opc ? 'opc' : 'odf', dialog);
  if (zip.has(MANIFEST)) {
    const result = await offerSource(dialog, await documentTask({ kind: 'recover', bytes }, dialog.signal));
    return result === 'pages' ? null : result;
  }
  const entries = zip.names.filter((name) =>
    /\.(?:md|markdown|html?)$/i.test(name) && !/(?:^|\/)(?:__MACOSX\/|\.)|[\u202a-\u202e\u2066-\u2069]/.test(name));
  check(entries.length, 'This ZIP has no Word, Excel, OpenDocument, EPUB, Markdown, HTML or liveprint document.');
  let entry = entries[0]!;
  if (entries.length > 1) {
    const label = Object.assign(document.createElement('label'), { className: 'archive-entry', textContent: 'Document in ZIP' });
    const select = document.createElement('select');
    for (const name of entries) select.add(new Option(name, name));
    label.append(select);
    const next = await dialog.choose('Choose a document', [
      'Only the chosen document and its referenced images will open. The entire original ZIP stays with the copy in this browser.',
    ], [['next', 'Preview document']], label);
    if (!next) return null;
    entry = select.value;
    dialog.progress('Reading the selected document…');
  }
  const html = /\.html?$/i.test(entry);
  const { text, images, notes } = await documentTask({ kind: html ? 'webpage' : 'markdown', bytes, entry }, dialog.signal);
  const open = await dialog.choose(html ? 'Import HTML?' : 'Open Markdown from ZIP?', [
    `${entry} · ${images.size} image${images.size === 1 ? '' : 's'}`,
    'The entire original ZIP stays in this browser with the Markdown copy.',
    html ? 'Some formatting and layout may change.' : '', ...notes,
  ], [['open', 'Open Markdown copy']], preview(text));
  if (!open) return null;
  return { text, images, entry: entries.length > 1 ? entry : undefined,
    original: { format: html ? 'HTML' : 'ZIP', method: html ? 'converted' : 'source', notes: [`Opened ${entry} from the archive.`, ...notes] } };
}

async function offerConversion(dialog: DocumentDialog, format: Exclude<Original['format'], 'PDF' | 'ZIP'>, result: Converted, convert?: Convert): Promise<Copy | null> {
  const available = result.comments;
  const body = document.createElement('div');
  const review = Object.assign(document.createElement('input'), { type: 'checkbox' });
  if (available?.length) {
    const option = Object.assign(document.createElement('label'), { className: 'visual-import' });
    const detail = Object.assign(document.createElement('p'), {
      className: 'ocr-help', id: 'comments-help',
      textContent: 'Read comments and check them off beside the preview. They stay with this local copy and are excluded from exports.',
    });
    review.setAttribute('aria-describedby', detail.id);
    option.append(review, `Review ${available.length} ${available.length === 1 ? 'comment' : 'comments'}`);
    body.append(option, detail);
  }
  const include = result.hasPageParts && convert ? (await import('./chooseParts')).chooseParts(dialog, body, convert) : undefined;
  body.append(preview(result.text));
  const open = await dialog.choose(`Import ${format}?`, [
    LOCAL, 'Some formatting and layout may change.', ...result.notes,
  ], [['open', 'Open Markdown copy']], body);
  if (!open) return null;
  const { text, images, settings, notes, comments } = include ? await include(result) : result;
  const copy: Copy = { text, images, settings, original: { format, method: 'converted', notes } };
  if (review.checked && comments?.length) {
    copy.original.feedback = comments.map(({ message, offset }) => ({ issue: message, comment: offset === undefined ? 'unlinked' : 'text' }));
    copy.positions = Uint32Array.from(comments, ({ offset }) => offset ?? text.length);
    copy.original.notes.push('Reviewer comments are kept locally, separate from the Markdown and exports. Check the original for complete threads and revision history.');
  }
  return copy;
}

async function fromOffice(bytes: Bytes, file: OfficeFile, dialog: DocumentDialog): Promise<Copy | null> {
  return withConverter(async (convert) => {
    const result = await convert({ kind: 'office', file, bytes });
    if ('content' in result) return offerConversion(dialog, result.format, result.content, convert);
    return (await import('./sheet/choose')).chooseSheet(dialog, result, convert);
  }, dialog.signal);
}

async function fromTable(bytes: Bytes, kind: 'csv' | 'tsv', dialog: DocumentDialog): Promise<Copy | null> {
  const { tablePreview } = await import('./tablePreview');
  const table = await tablePreview(dialog, bytes, kind);
  if (!table) return null;
  return {
    text: table.text, images: new Map(),
    original: { format: kind === 'csv' ? 'CSV' : 'TSV', method: 'converted', notes: table.notes },
  };
}

/** No importer can provide a writable handle, disk path or custom prelude. Keep an immutable copy of the input. */
export async function importFile({ input, format, images }: ToImport, canKeep: boolean): Promise<Doc | null> {
  check(input.size <= MAX_INPUT, 'Choose a file up to 64 MB.');
  const dialog = new DocumentDialog('Open a copy', input.name, {
    notice: canKeep ? undefined : 'Local storage is unavailable. The copy and original are available only in this tab. Save your work before leaving or reloading.',
  });
  try {
    dialog.progress('Reading locally…');
    const bytes = new Uint8Array(await input.arrayBuffer());
    dialog.signal.throwIfAborted();
    const file = new File([bytes], input.name, { type: input.type, lastModified: input.lastModified });
    const copy = format === 'pdf' ? await fromPdf(bytes, dialog, file)
      : format === 'text' ? await (await import('./encoding/choose')).importText(bytes, images, dialog)
      : format === 'image' ? await (await import('./ocr/photo')).openPhoto(bytes, dialog)
      : format === 'csv' || format === 'tsv' ? await fromTable(bytes, format, dialog)
      : format === 'rtf' ? await fromOffice(bytes, 'rtf', dialog)
      : format === 'fodt' ? await fromOffice(bytes, 'flat', dialog)
      : format === 'archive' ? await fromArchive(bytes, dialog)
      : await (await import('./html/companions')).importPage(bytes, file, images, dialog);
    if (!copy || dialog.signal.aborted) return null;
    const original = { ...copy.original, input: file };
    const basename = copy.entry?.split('/').at(-1) ?? input.name;
    const name = basename.replace(/(?:\.editable)?\.(pdf|docx?|xls[xm]?|f?od[ts]|rtf|html?|epub|zip|md|markdown|txt|csv|tsv|jpe?g|png|webp)$/i, '') || 'Untitled';
    const doc = untitled(editorText(copy.text));
    doc.file.name = name + (format === 'text' && /\.md$/i.test(input.name) ? '-UTF8.md' : '.md');
    doc.file.saved = copy.text;
    const reviewing = original.method === 'inferred' || !!original.feedback?.length || !!original.marks?.some((mark) => mark.comment);
    return { ...doc, images: copy.images, original, layout: copy.settings, positions: copy.positions, reviewing };
  } catch (error) {
    if (dialog.signal.aborted) return null;
    throw error;
  } finally {
    dialog.close();
  }
}
