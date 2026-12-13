import { pdfName } from '../../doc';
import { download } from '../../files';
import { XLSX } from '../detect';
import { DocumentDialog } from '../dialog';
import type { Snapshot } from '../export';
import { withConverter } from '../jobs';
import { sampleOf } from './choose';
import type { Decimal, TableChoice } from './export';

const action = 'Download spreadsheet';

function selectTables(dialog: DocumentDialog, choices: TableChoice[]) {
  const box = Object.assign(document.createElement('div'), { className: 'table-options workbook-options' });
  const decimal = document.createElement('select');
  for (const [value, label] of [['text', 'Keep all values as text'], ['.', 'Numbers with a point · 1234.50'], [',', 'Numbers with a comma · 1234,50']] as const) {
    decimal.add(new Option(label, value));
  }
  const numbers = Object.assign(document.createElement('label'), { textContent: 'Cell values' });
  numbers.append(decimal);
  const title = Object.assign(document.createElement('p'), { className: 'table-details' });
  const status = Object.assign(document.createElement('p'), { className: 'ocr-help', role: 'status' });
  const preview = document.createElement('div');

  let active = choices.findIndex((table) => table.selected);
  const inputs = choices.map(({ selected, sample }, i) => {
    const input = Object.assign(document.createElement('input'), { type: 'checkbox', checked: selected });
    const text = sample.rows[0]!.values.filter(Boolean).join(' · ');
    const label = Object.assign(document.createElement('label'), { className: 'visual-import' });
    const full = `Table ${i + 1}` + (text ? ' · ' + text : '');
    label.append(input, Object.assign(document.createElement('bdi'), { textContent: full, title: full }));
    input.onchange = () => { show(input.checked ? i : indices()[0] ?? i); update(); };
    return { input, label };
  });
  const indices = () => inputs.flatMap(({ input }, i) => input.checked ? [i] : []);
  const all = Object.assign(document.createElement('input'), { type: 'checkbox' });
  if (inputs.length > 1) {
    const group = Object.assign(document.createElement('fieldset'), { className: 'workbook-tables' });
    const label = Object.assign(document.createElement('label'), { className: 'visual-import' });
    label.append(all, 'All tables');
    all.onchange = () => {
      for (const { input } of inputs) input.checked = all.checked;
      update();
    };
    const list = document.createElement('div');
    list.append(...inputs.map((item) => item.label));
    group.append(Object.assign(document.createElement('legend'), { textContent: 'Tables to include' }), label, list);
    box.append(group);
    requestAnimationFrame(() => {
      const label = inputs[active]!.label;
      if (label.offsetTop + label.offsetHeight > list.clientHeight) list.scrollTop = label.offsetTop;
    });
  }

  function show(i: number) {
    active = i;
    const table = choices[i]!;
    const label = inputs.length > 1 ? `Table ${i + 1} · ` : '';
    const sample = table.sample;
    const clipped = table.rows > sample.rows.length || table.columns > sample.columns.length;
    title.textContent = label + `${table.rows} rows × ${table.columns} columns` +
      (clipped ? ` · Showing the first ${sample.rows.length} × ${sample.columns.length}` : '');
    preview.replaceChildren(sampleOf({ sample, header: true }));
  }
  const mode = () => decimal.value as Decimal;
  function update() {
    const selected = indices();
    const n = selected.length;
    all.checked = n === inputs.length;
    all.indeterminate = n > 0 && !all.checked;
    dialog.primary(action, n > 0);
    if (!n) { status.textContent = 'Select at least one table.'; return; }
    const count = selected.reduce((total, i) => total + choices[i]!.numbers[mode()], 0);
    status.textContent = [`${n} ${n === 1 ? 'sheet' : 'sheets'}.`,
      mode() === 'text' ? 'Cell values stay as text.' :
        `${count} numeric ${count === 1 ? 'cell' : 'cells'}. Only ungrouped numbers and percentages up to 15 digits. Leading zeros stay text. Decimal display follows the spreadsheet locale.`,
      ...new Set(selected.flatMap((i) => choices[i]!.notes))].join(' ');
  }
  decimal.onchange = update;
  box.append(title, preview, numbers, status);
  show(active);
  update();
  return { box, indices, mode };
}

export async function saveTables({ text, settings, name }: Snapshot, from: number, to: number) {
  const filename = pdfName(name).slice(0, -4) + '.xlsx';
  const dialog = new DocumentDialog('Export tables', filename);
  try {
    dialog.progress('Reading tables…');
    await withConverter(async (convert) => {
      const choices = await convert({ kind: 'tables', text, from, to });
      const { box, indices, mode } = selectTables(dialog, choices);
      const choice = await dialog.choose('Export tables to Excel?', [
        'Each selected table becomes one worksheet. Text that looks like a formula stays text.',
      ], [['xlsx', action]], box);
      if (!choice || !indices().length) return;
      dialog.progress('Creating the workbook…');
      const bytes = await convert({ kind: 'xlsx', indices: indices(), decimal: mode(), paper: settings.paper });
      dialog.signal.throwIfAborted();
      download(filename, new Blob([bytes], { type: XLSX }));
    }, dialog.signal);
  } finally { dialog.close(); }
}
