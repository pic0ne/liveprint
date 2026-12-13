import { check } from '../limits';
import { readMarkdown } from '../markdown';
import type { Block, Inline } from '../rich';
import { column } from './address';
import type { TablePreview } from './sheet';

export type Decimal = 'text' | '.' | ',';
export type SourceTable = Extract<Block, { kind: 'table' }>;
export interface TableChoice extends Pick<TablePreview, 'sample' | 'rows' | 'columns'> {
  selected: boolean;
  numbers: Record<Decimal, number>;
  notes: string[];
}

export function asText(run: Inline): string {
  if ('text' in run) return run.text;
  if ('br' in run) return '\n';
  if ('math' in run) return '$' + run.math + '$';
  if ('image' in run) return run.alt || '[Image]';
  return '[Note]';
}

/** Excel keeps at most 15 significant digits. Do not guess at thousands
 * separators, dates, currency, signed identifiers or scientific notation. */
export function numberOf(cell: Inline[], decimal: Decimal) {
  if (decimal === 'text' || !cell.length || !cell.every((r) => 'text' in r && !r.script && !r.code && !r.href)) return;
  const text = cell.map(asText).join('');
  if (text.length > 18) return;
  const m = /^(-?)(0|[1-9]\d*)(?:([.,])(\d+))?(%?)$/.exec(text);
  if (!m || m[3] && decimal !== m[3]) return;
  const unit = m[2]!, fraction = m[4] ?? '', percent = !!m[5];
  if (unit.length + fraction.length > 15 || m[1] && !Number(unit + fraction)) return;
  // Shift percentages in decimal, without introducing binary rounding digits.
  const digits = percent ? unit.padStart(3, '0') : unit;
  const whole = percent ? digits.slice(0, -2) : digits;
  const tail = percent ? digits.slice(-2) + fraction : fraction;
  return { value: m[1] + whole + (tail ? '.' + tail : ''),
    format: '0' + (fraction ? '.' + '0'.repeat(fraction.length) : '') + (percent ? '%' : '') };
}

function summarize(table: SourceTable, selected: boolean): TableChoice {
  const columns = table.align?.length ?? table.rows[0]!.length;
  const rows = table.rows.length;
  const sample: TablePreview['sample'] = {
    columns: Array.from({ length: Math.min(columns, 8) }, (_, i) => column(i + 1)), rows: [],
  };
  const notes = new Set<string>();
  const numbers = { text: 0, '.': 0, ',': 0 };
  for (const [i, row] of table.rows.entries()) {
    if (i < 5) sample.rows.push({ name: i + 1, values: row.slice(0, 8).map((cell) => {
      const t = cell.map(asText).join('');
      return t.length > 90 ? t.slice(0, 90) + '…' : t;
    }) });
    for (const cell of row) {
      if (i) {
        if (numberOf(cell, '.')) numbers['.']++;
        if (numberOf(cell, ',')) numbers[',']++;
      }
      for (const run of cell) {
        if ('image' in run) notes.add('Pictures become their descriptions or [Image].');
        if ('math' in run) notes.add('Equations become literal TeX.');
        if ('note' in run) notes.add('Footnote markers become [Note]. The note text stays out.');
        if (run.href) notes.add('Only the visible link text is included.');
      }
    }
  }
  if (rows > 10_000 || columns > 256) notes.add('This sheet is larger than Liveprint can reopen in one range. Select a smaller range when importing.');
  return { columns, rows, notes: [...notes], sample, selected, numbers };
}

/** The worker holds the parsed cells. A workbook never receives the rest of the
 * source, filenames, original attachment, pictures, review history or settings. */
export function exportTables(text: string, caret: number, end = caret) {
  const found: { table: SourceTable; from: number; to: number }[] = [];
  readMarkdown(text, (table, from, to) => found.push({ table, from, to }));
  found.sort((a, b) => a.from - b.from);
  check(found.length, 'No Markdown table was found. Add a table with a header and a separator row.');
  check(found.length <= 512, 'This document has more than 512 tables. Export a smaller document.');
  const choices = found.map(({ table, from, to }) => summarize(table,
    end > caret ? from < end && to > caret : from <= caret && caret <= to));
  if (!choices.some((c) => c.selected)) choices[0]!.selected = true;
  return { choices, tables: found.map(({ table }) => table) };
}
