import { type DocumentDialog, previewFonts } from '../dialog';
import type { Convert } from '../jobs';
import type { Selection, TablePreview, Workbook } from './sheet';
import { rangeControls } from './controls';

export function sampleOf({ sample, header }: Pick<TablePreview, 'sample' | 'header'>) {
  const box = Object.assign(document.createElement('div'), { className: 'cell-sample', tabIndex: 0 });
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', 'Selected cells preview');
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const value of ['Row', ...sample.columns]) head.append(Object.assign(document.createElement('th'), { textContent: value, scope: 'col' }));
  const body = table.createTBody();
  for (const [i, data] of sample.rows.entries()) {
    const row = body.insertRow();
    if (header && !i) row.className = 'column-names';
    row.append(Object.assign(document.createElement('th'), { textContent: String(data.name), scope: 'row' }));
    for (const text of data.values) Object.assign(row.insertCell(), { textContent: text, dir: 'auto' });
  }
  box.append(table);
  previewFonts(box);
  return box;
}

export async function chooseSheet(dialog: DocumentDialog, book: Pick<Workbook, 'names' | 'format'>, convert: Convert) {
  const fields = Object.assign(document.createElement('div'), { className: 'table-options sheet-options' });
  const label = (name: string, field: HTMLElement) => {
    const item = Object.assign(document.createElement('label'), { textContent: name });
    item.append(field);
    fields.append(item);
    return item;
  };
  const page = document.createElement('select');
  for (const [i, name] of book.names.entries()) page.add(new Option(name, String(i)));
  label('Sheet', page);
  const area = document.createElement('select');
  const areaLabel = label('Area', area);
  const { cells, details, help, offer } = rangeControls();
  label('Cell range', cells);
  const heading = Object.assign(document.createElement('input'), { type: 'checkbox' });
  const header = document.createElement('label');
  header.append(heading, 'First row contains column names');
  const sample = document.createElement('div');
  fields.append(header, details, help, sample);

  let current: TablePreview | undefined;
  let active = false, change = 0, timer = 0;
  let pending: Selection | undefined;
  function show(result: TablePreview, options: Selection) {
    current = result;
    heading.checked = result.header;
    if (options.range === undefined) cells.value = result.range;
    area.replaceChildren(...result.areas.map((a) => new Option(a.name + ' · ' + a.range, a.range)));
    area.add(new Option('Custom range', ''));
    area.value = result.areas.some((a) => a.range === result.range) ? result.range : '';
    areaLabel.hidden = !result.areas.length;
    cells.setCustomValidity(result.error ?? '');
    offer(result.range, result.error);
    if (result.error) {
      details.textContent = result.error;
      sample.replaceChildren();
      return;
    }
    const { rows, columns, notes } = result;
    const clipped = rows > result.sample.rows.length || columns > result.sample.columns.length;
    const part = clipped ? ` Previewing the first ${result.sample.rows.length} × ${result.sample.columns.length}.` : '';
    details.textContent = [`${rows} row${rows === 1 ? '' : 's'} × ${columns} column${columns === 1 ? '' : 's'}.${part}`, ...notes].join(' ');
    sample.replaceChildren(sampleOf(result));
  }
  // Serialize requests to a single disposable worker. If the range changes while it loads, skip stale results.
  async function update() {
    if (active || dialog.signal.aborted) return;
    active = true;
    try {
      while (pending && !dialog.signal.aborted) {
        const options = pending;
        pending = undefined;
        const id = change;
        try {
          const result = await convert({ kind: 'sheet', options });
          if (id === change && !dialog.signal.aborted) show(result, options);
        } catch (error) {
          if (id !== change || dialog.signal.aborted) continue;
          const message = error instanceof Error ? error.message : 'Try a different sheet.';
          cells.setCustomValidity(message);
          details.textContent = message;
        }
      }
    } finally { active = false; }
  }

  function schedule(range?: string, header?: boolean, wait = 0) {
    change++;
    current = undefined;
    clearTimeout(timer);
    cells.setCustomValidity('Wait for the table preview.');
    details.textContent = 'Reading cells…';
    sample.replaceChildren();
    if (range === undefined) {
      cells.value = '';
      help.hidden = true;
      areaLabel.hidden = true;
    }
    pending = { sheet: page.selectedIndex, range, header };
    if (wait) timer = window.setTimeout(update, wait);
    else void update();
  }
  page.onchange = () => schedule();
  area.onchange = () => {
    if (!area.value) { cells.select(); return; }
    cells.value = area.value;
    schedule(cells.value);
  };
  cells.oninput = () => schedule(cells.value.trim().toUpperCase(), heading.checked, 180);
  heading.onchange = () => schedule(cells.value.trim().toUpperCase(), heading.checked);
  schedule();
  try {
    const answer = await dialog.choose(`Import ${book.format} table?`, [
      'Only selected visible cells become Markdown. Formulas use saved results and never run.',
      'The entire workbook, including hidden sheets, stays in this browser with the copy.',
    ], [['apply', 'Open Markdown copy']], fields);
    if (!answer || !current?.text || current.error) return null;
    return {
      text: current.text, images: new Map(),
      original: {
        format: book.format, method: 'converted' as const,
        notes: [`Imported ${book.names[page.selectedIndex]} · ${current.range}. Only visible values were copied.`, ...current.notes],
      },
    };
  } finally { clearTimeout(timer); }
}
