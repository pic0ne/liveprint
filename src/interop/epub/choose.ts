import type { DocumentDialog } from '../dialog';
import { languageTag } from '../rich';
import type { BookSummary } from './read';
import type { BookDetails } from './write';

export async function chooseDetails(dialog: DocumentDialog, defaults: BookDetails): Promise<BookDetails | undefined> {
  const fields = document.createElement('div');
  fields.className = 'book-options';
  const field = (textContent: string, value: string, maxLength: number) => {
    const label = Object.assign(document.createElement('label'), { textContent, className: 'archive-entry' });
    const input = Object.assign(document.createElement('input'), { required: true, value, maxLength, dir: 'auto' });
    label.append(input);
    fields.append(label);
    return input;
  };
  const title = field('Book title', defaults.title, 240);
  title.autofocus = true;
  title.oninput = () => title.setCustomValidity(title.value.trim() ? '' : 'Enter a book title.');
  const language = field('Language tag', defaults.language, 48);
  const help = Object.assign(document.createElement('small'), {
    id: 'book-language-help', textContent: 'Use a language tag such as es, en or fr-CA. Leave und for an unspecified language.',
  });
  language.autocapitalize = 'off';
  language.spellcheck = false;
  language.setAttribute('aria-describedby', help.id);
  language.oninput = () => language.setCustomValidity(languageTag(language.value) ? '' : help.textContent);
  fields.append(help);
  const ok = await dialog.choose('Export EPUB', [
    'The book includes this title, any authors shown in the document, a new identifier and the export time. Images can contain private metadata.',
  ], [['export', 'Download EPUB']], fields);
  if (ok) return { title: title.value.trim(), language: language.value.trim() };
}

export async function chooseSections(dialog: DocumentDialog, { title, sections, fixed }: BookSummary) {
  if (sections.length === 1) return { first: 1, last: 1 };
  const fields = document.createElement('div');
  fields.className = 'book-options';
  const selector = (textContent: string, value: number) => {
    const label = Object.assign(document.createElement('label'), { textContent, className: 'archive-entry' });
    const select = document.createElement('select');
    for (const [i, title] of sections.entries()) select.add(new Option(`${i + 1} · ${title}`, String(i + 1)));
    select.value = String(value);
    label.append(select);
    fields.append(label);
    return select;
  };
  const first = selector('First section', 1), last = selector('Last section', sections.length);
  first.onchange = () => { if (+first.value > +last.value) last.value = first.value; };
  last.onchange = () => { if (+last.value < +first.value) first.value = last.value; };
  const ok = await dialog.choose('Open EPUB', [
    title, 'Open the whole book or choose a range. The full original stays in this browser with your Markdown copy.',
    fixed ? 'This book has a fixed layout. Its reading order and picture placement may change.' : '',
  ], [['read', 'Preview Markdown']], fields);
  return ok ? { first: +first.value, last: +last.value } : null;
}
