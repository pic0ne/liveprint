import type { Bytes } from '../protocol';
import type { Separator, TableCopy, TableOptions } from './delimited';
import { DocumentDialog, preview } from './dialog';
import { encodingField, encodingSample } from './encoding/choose';
import { documentTask } from './jobs';
import { check, encode, MiB } from './limits';
import { rangeControls } from './sheet/controls';

const separators: [string, Separator][] = [['Comma', ','], ['Semicolon', ';'], ['Tab', '\t'], ['Vertical bar', '|']];

/** One preview for files and pasted cell ranges. Changing the interpretation never edits the current document. */
export async function tablePreview(
  dialog: DocumentDialog, bytes: Bytes, hint: TableOptions['hint'], paste = false, markdownHeader?: boolean,
): Promise<TableCopy | null> {
  check(bytes.length <= 4 * MiB, 'Choose a table up to 4 MB, or copy a smaller selection of cells.');
  const adjust = markdownHeader !== undefined;
  const read = (options: TableOptions, signal: AbortSignal) =>
    documentTask({ kind: 'table', bytes: bytes.slice(), options: { ...options, preview: true, markdownHeader } }, signal);
  let current = await read({ hint }, dialog.signal);
  const fields = Object.assign(document.createElement('div'), { className: 'table-options sheet-options' });
  const separator = document.createElement('select');
  for (const [label, value] of separators) separator.add(new Option(label, value));
  separator.value = current.separator;
  const heading = Object.assign(document.createElement('input'), { type: 'checkbox', checked: current.header });
  const choose = Object.assign(document.createElement('label'), { textContent: 'Separator' });
  choose.hidden = adjust;
  const header = document.createElement('label');
  choose.append(separator);
  header.append(heading, 'First row contains column names');
  const { cells, details, help, offer } = rangeControls();
  const range = Object.assign(document.createElement('label'), { textContent: 'Cell range' });
  range.append(cells);
  const sample = document.createElement('div');
  const encoding = current.encoding && encodingField(current.encoding);
  if (encoding) fields.append(encoding.label);
  fields.append(choose, range, header, details, help, sample);
  const show = (auto: boolean) => {
    const { rows, columns, notes, text, error } = current;
    if (auto) cells.value = current.range;
    heading.checked = current.header;
    details.textContent = [`${rows} row${rows === 1 ? '' : 's'} × ${columns} column${columns === 1 ? '' : 's'}.`, ...notes, error].filter(Boolean).join(' ');
    cells.setCustomValidity(error ?? '');
    offer(current.range, error);
    if (text) sample.replaceChildren(preview(encoding ? encodingSample(text) : text));
  };
  show(true);
  let active: AbortController | undefined;
  let timer = 0, explicit: boolean | undefined;
  const update = (auto = false, wait = 0) => {
    clearTimeout(timer);
    active?.abort();
    active = new AbortController();
    const signal = active.signal;
    if (auto) cells.value = '';
    cells.setCustomValidity('Wait for the table preview.');
    details.textContent = 'Updating table…';
    help.hidden = true;
    sample.replaceChildren();
    timer = window.setTimeout(async () => {
      try {
        const range = cells.value.trim().toUpperCase();
        const next = await read({
          hint, header: explicit, separator: separator.value as Separator,
          encoding: encoding ? encoding.select.value : undefined,
          range: auto || range === current.extent && current.separator === separator.value ? undefined : range,
        }, signal);
        if (signal.aborted) return;
        current = next;
        show(auto);
      } catch (error) {
        if (signal.aborted) return;
        const message = error instanceof Error ? error.message : 'Try a different separator.';
        cells.setCustomValidity(message);
        details.textContent = message;
        offer(current.extent, message);
      }
    }, wait);
  };
  cells.oninput = () => update(false, 160);
  if (encoding) encoding.select.onchange = () => update(!cells.value);
  separator.onchange = () => update(true);
  heading.onchange = () => { explicit = heading.checked; update(!cells.value); };
  try {
    const answer = await dialog.choose(adjust ? 'Adjust pasted table' : paste ? 'Make a Markdown table?' : `Import ${hint.toUpperCase()}?`, [
      adjust ? 'A1 is the first pasted cell. Undo restores the whole table.' :
        paste ? 'Selected cells replace the pasted text. Undo restores the whole paste.' :
        'The entire original file stays in this browser with the Markdown copy.',
      encoding ? 'Check the suggested text encoding in the preview.' : '',
    ], [['apply', adjust ? 'Apply changes' : paste ? 'Make table' : 'Open Markdown copy']], fields);
    return answer && !current.error && current.text ? current : null;
  } finally {
    clearTimeout(timer);
    active?.abort();
  }
}

export async function pastedTable(text: string, markdownHeader?: boolean): Promise<string | undefined> {
  const dialog = new DocumentDialog(markdownHeader === undefined ? 'Make a Markdown table?' : 'Adjust pasted table', 'Pasted cells');
  try {
    dialog.progress('Reading cells…');
    const table = await tablePreview(dialog, encode(text), 'tsv', true, markdownHeader);
    return table?.text.trimEnd();
  } catch (error) {
    if (!dialog.signal.aborted) throw error;
  } finally { dialog.close(); }
}
