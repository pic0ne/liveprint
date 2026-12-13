import type { Bytes } from '../protocol';
import { MAX_TABLE_CELLS, PRINT_COLUMNS } from '../markdown/structure';
import { decodeAs, type Decoded, encodingName } from './encoding/read';
import { check, encode, MAX_TEXT, MiB } from './limits';
import { type Alignment, type Inline, markdownBlock } from './rich';
import { COLUMNS, nameOf, type Range, rangeOf, ROWS } from './sheet/address';

export type Separator = ',' | ';' | '\t' | '|';
export interface TableOptions {
  hint: 'csv' | 'tsv';
  encoding?: string;
  separator?: Separator;
  header?: boolean;
  range?: string;
  preview?: boolean;
  /** Defined only when reselecting a range in a table produced by our own Markdown writer. */
  markdownHeader?: boolean;
}
export interface TableCopy {
  text: string;
  encoding?: string;
  separator: Separator;
  header: boolean;
  rows: number;
  columns: number;
  range: string;
  extent: string;
  error?: string;
  notes: string[];
}

const LARGE = 'This table is too large for a printable document. Choose a smaller range of cells.';
const INVALID = 'Check the separator and quotes in this table. A quoted field must end before the next separator or row.';

/** Read complete records. Embedded newlines and escaped double quotes are legal inside a quoted field. */
function records(input: string, separator: Separator, sample = false, range?: Range) {
  const rows: string[][] = [];
  let row: string[] = [], at = 0, column = 0, columns = 0, height = 0;
  let large = false;
  while (at <= input.length) {
    if (at === input.length && !column) break;
    column++;
    const keep = !range || (height + 1 >= range.top && height + 1 <= range.bottom && column >= range.left && column <= range.right);
    check(column <= COLUMNS && height < ROWS, LARGE);
    const start = at;
    let value = '';
    if (input[at] === '"') {
      at++;
      for (;;) {
        const close = input.indexOf('"', at);
        check(close !== -1, INVALID);
        value += input.slice(at, close);
        at = close + 1;
        if (input[at] !== '"') break;
        value += '"';
        at++;
      }
      while (input[at] === ' ') at++;
      check(at === input.length || input[at] === separator || input[at] === '\n', INVALID);
    } else {
      while (at < input.length && input[at] !== separator && input[at] !== '\n') at++;
      value = input.slice(start, at);
    }
    const end = input[at++];
    if (keep && !large && row.length < 256) row.push(value);
    if (end === separator) continue;
    height++;
    columns = Math.max(columns, column);
    column = 0;
    // Keep counting the full extent without allocating a dense, unbounded grid. Logical record
    // numbers include empty rows but quoted line breaks are still inside the current cell.
    if (!range && !sample && (columns > 256 || height > 10_000 || height * columns > MAX_TABLE_CELLS)) large = true;
    if (!large && (!range || height >= range.top && height <= range.bottom)) rows.push(row);
    if (sample && rows.length === 64) break;
    row = [];
  }
  return { rows, height, columns, large };
}

/** Prefer consistent rows and respect a TSV hint. A decimal comma in a semicolon file is not a new column. */
function guess(input: string, hint: TableOptions['hint']): Separator {
  const choices: Separator[] = hint === 'tsv' ? ['\t', ',', ';', '|'] : [',', ';', '\t', '|'];
  let best = choices[0]!, score = 0;
  for (const separator of choices) {
    if (!input.includes(separator)) continue;
    let rows: string[][];
    try { rows = records(input, separator, true).rows; } catch { continue; }
    const widths = new Map<number, number>();
    for (const row of rows) if (row.length > 1) widths.set(row.length, (widths.get(row.length) ?? 0) + 1);
    const count = Math.max(0, ...widths.values());
    const consistency = count / rows.length + (rows[0]?.length === 1 ? 0 : 0.1);
    if (count && consistency > score) { score = consistency; best = separator; }
  }
  return best;
}

export function numeric(value: string): boolean {
  const text = value.trim().replace(/[\s\u00a0\u202f]/g, '');
  return text.length < 128 && /^[+−(-]?\p{Sc}?\d+(?:[.,'’]\d+)*(?:[Ee][+-]?\d+)?[%\p{Sc}]?\)?$/u.test(text);
}

export function readTable(bytes: Bytes, options: TableOptions, decoded?: Decoded): TableCopy {
  check(bytes.length <= 4 * MiB, LARGE);
  const { text, encoding } = decoded ?? decodeAs(bytes, options.encoding);
  if (options.markdownHeader !== undefined) return selectTable(text, options.markdownHeader, options);
  const notes: string[] = [];
  if (encoding) notes.push(`Read as ${encodingName(encoding)}. Check the letters and numbers.`);
  check(!/[\0-\x08\x0e-\x1f]/.test(text), 'This looks like a binary file. Save a table as CSV or TSV first.');
  let input = text.replace(/\r\n?/g, '\n');
  const directive = /^sep=([,;\t|])\n/i.exec(input);
  if (directive) input = input.slice(directive[0].length);
  const separator = options.separator ?? (directive?.[1] as Separator | undefined) ?? guess(input, options.hint);
  const box = rangeOf(options.range);
  check(options.range === undefined || box, 'Enter a cell or range like B2:F20.');
  if (box) {
    const height = box.bottom - box.top + 1, width = box.right - box.left + 1;
    check(height <= 10_000 && width <= 256 && height * width <= MAX_TABLE_CELLS, LARGE);
  }
  const data = records(input, separator, false, box);
  check(data.height && input.trim().length, 'There are no cells in this table.');
  const extent = nameOf({ left: 1, top: 1, right: data.columns, bottom: data.height });
  check(!box || (box.right <= data.columns && box.bottom <= data.height), `Choose cells within ${extent}.`);
  const range = box ? nameOf(box) : extent;
  const rows = data.rows;
  const columns = box ? box.right - box.left + 1 : data.columns;
  const height = box ? box.bottom - box.top + 1 : data.height;
  const header = options.header ?? (height > 1 && !!rows[0]?.length && !rows[0]!.some(numeric));
  const result = { separator, header, rows: height, columns, range, extent, notes, encoding };
  if (data.large || (height + Number(!header)) * columns > MAX_TABLE_CELLS) {
    check(options.preview, LARGE);
    return { ...result, text: '', error: LARGE };
  }
  if (range !== extent) notes.push(`Selected ${range} within ${extent}.`);
  if (columns === 1) notes.push('Only one column was found. Check the separator.');
  if (rows.some((row) => row.length !== columns)) notes.push('Rows have different lengths. Short rows were padded with empty cells.');
  if (rows.some((row) => row.some((field) => field.includes('\t')))) notes.push('Tabs inside cells were replaced with spaces.');
  if (columns > PRINT_COLUMNS) notes.push('The PDF will split this table into column groups and repeat the first column or row numbers.');
  const align: Alignment[] = Array.from({ length: columns }, (_, i) => {
    const cells = rows.slice(header ? 1 : 0).map((row) => row[i]?.trim() ?? '').filter(Boolean);
    return cells.length && cells.every(numeric) ? 'right' : 'left';
  });
  if (!header) rows.unshift(align.map((_, i) => 'Column ' + (i + 1)));
  for (const row of rows) while (row.length < columns) row.push('');
  try {
    return { ...result, text: literalTable(rows, align) };
  } catch (error) {
    if (options.preview && error instanceof Error && error.message === LARGE) return { ...result, text: '', error: LARGE };
    throw error;
  }
}

/** The pipe writer escapes every literal pipe in cells. Slice its rows without parsing or
 * regenerating inline markup, so styles, line breaks, pictures and links survive exactly. */
function selectTable(text: string, hadHeader: boolean, options: TableOptions): TableCopy {
  const invalid = 'Could not adjust this table.';
  const lines = text.trim().split('\n');
  check(lines.length >= 2 && lines.length <= 10_002, invalid);
  const cells = (line: string) => {
    check(line.startsWith('| ') && line.endsWith(' |'), invalid);
    return line.slice(2, -2).split(' | ');
  };
  const rule = cells(lines[1]!);
  check(rule.length <= 256 && rule.every((entry) => /^:?-{3}:?$/.test(entry)), invalid);
  lines.splice(1, 1);
  if (!hadHeader) lines.shift();
  check(lines.length > 0 && lines.length * rule.length <= MAX_TABLE_CELLS, invalid);
  const whole = { top: 1, left: 1, right: rule.length, bottom: lines.length };
  const extent = nameOf(whole);
  const box = options.range === undefined ? whole : rangeOf(options.range);
  check(box, 'Enter a cell or range like B2:F20.');
  check(box.right <= whole.right && box.bottom <= whole.bottom, `Choose cells within ${extent}.`);
  const header = options.header ?? (box.top === 1 && hadHeader);
  const columns = box.right - box.left + 1;
  const rows = box.bottom - box.top + 1;
  check((rows + Number(!header)) * columns <= MAX_TABLE_CELLS, LARGE);
  const line = (values: string[]) => '| ' + values.join(' | ') + ' |';
  const result = lines.slice(box.top - 1, box.bottom).map((value) => {
    const parts = cells(value);
    check(parts.length === rule.length, invalid);
    return line(parts.slice(box.left - 1, box.right));
  });
  if (!header) result.unshift(line(Array.from({ length: columns }, (_, i) => 'Column ' + (i + 1))));
  result.splice(1, 0, line(rule.slice(box.left - 1, box.right)));
  const output = result.join('\n') + '\n';
  check(encode(output).length <= MAX_TEXT, LARGE);
  return { text: output, separator: '\t', header, columns, rows, extent, range: nameOf(box), notes: [] };
}

/** Spreadsheet cells and delimited fields represent displayed values. Never interpret them as Markdown. */
export function literalTable(rows: string[][], align: Alignment[], rich?: (row: number, col: number) => Inline[] | undefined): string {
  const result = rows.map((row, i) => row.map((field, j) => rich?.(i, j) ?? [{ text: field.replace(/\t/g, ' ') }]));
  // An escaped [label](address) can still autolink its URL in GFM. Cells are literal strings.
  const text = markdownBlock({ kind: 'table', rows: result, align })
    .replace(/\b(https?|ftp):(?=\/\/)/gi, '$1\\:').replace(/\b(www)\./gi, '$1\\.').replaceAll('@', '\\@') + '\n';
  check(encode(text).length <= MAX_TEXT, LARGE);
  return text;
}
