import { MAX_TABLE_CELLS, PRINT_COLUMNS } from '../../markdown/structure';
import { literalTable } from '../delimited';
import { check, MAX_TEXT } from '../limits';
import type { Alignment, Inline, Style } from '../rich';
import { COMPLEX } from '../tree';
import { COLUMNS, column, Hidden, LARGE, lowerBound, nameOf, type Range, rangeOf, ROWS } from './range';

export type WorkbookType = 'XLSX' | 'ODS' | 'FODS';
export interface Workbook {
  format: WorkbookType;
  names: string[];
  load(index: number): Promise<Sheet>;
}
export interface Cell {
  text: string;
  numeric?: boolean;
  align?: Alignment;
  rich?: Inline[];
  style?: Style;
  formula?: 'cached' | 'missing';
  approximate?: boolean;
}
interface Area { name: string; range: string; header?: boolean }
export interface Selection { sheet: number; range?: string; header?: boolean }
export interface TablePreview {
  areas: Area[];
  range: string;
  header: boolean;
  rows: number;
  columns: number;
  sample: { columns: string[]; rows: { name: number; values: string[] }[] };
  notes: string[];
  text: string;
  error?: string;
}

/** All coordinates are one-based. A repeated ODS cell takes one entry, even for a million rows. */
export class Sheet {
  readonly hiddenRows = new Hidden();
  readonly hiddenColumns = new Hidden();
  readonly merges: Range[] = [];
  readonly tables: Area[] = [];
  filter?: Range;
  readonly notes = new Set<string>();
  readonly #cells: { box: Range; value: Cell }[] = [];
  #areas?: Area[];

  put(row: number, col: number, value: Cell, rows = 1, columns = 1) {
    if (!value.text) return;
    const bottom = row + rows - 1, right = col + columns - 1;
    check(row > 0 && col > 0 && bottom <= ROWS && right <= COLUMNS && value.text.length <= 100_000, COMPLEX);
    this.#cells.push({ box: { top: row, left: col, bottom, right }, value });
  }

  #used(): Area[] {
    let top = Infinity, bottom = 0, left = Infinity, right = 0;
    const cells: Range[] = [];
    for (const { box } of this.#cells) {
      const row = this.hiddenRows.first(box.top), col = this.hiddenColumns.first(box.left);
      if (row > box.bottom || col > box.right) continue;
      const lastRow = this.hiddenRows.last(box.bottom), lastColumn = this.hiddenColumns.last(box.right);
      top = Math.min(row, top);
      left = Math.min(col, left);
      bottom = Math.max(lastRow, bottom);
      right = Math.max(lastColumn, right);
      if (!this.tables.length) cells.push({ top: row, left: col, bottom: lastRow, right: lastColumn });
    }
    if (!bottom) return [];
    const used = { name: 'Used cells', range: nameOf({ top, bottom, left, right }) };
    // A standalone sheet filter provides an explicit header and table boundary,
    // including intentionally empty last rows or columns. Do not select an
    // unrelated range or expand a workbook-sized filter just to preserve blanks.
    const f = this.filter;
    if (!this.tables.length && f && f.top <= top && f.left <= left && f.bottom >= bottom && f.right >= right &&
      f.bottom - f.top < 10_000 && f.right - f.left < 256 && (f.bottom - f.top + 1) * (f.right - f.left + 1) <= MAX_TABLE_CELLS) {
      return [{ name: 'Filtered table', range: nameOf(f), header: true }];
    }
    if (this.tables.length) return [used, ...this.tables];

    // Offer regions separated by empty lines or columns, especially when a stray distant cell makes
    // the full worksheet too large. Only author-defined tables can be selected automatically.
    const groups: Range[][] = [];
    for (const cell of cells.sort((a, b) => a.top - b.top)) {
      if (!groups.length || cell.top > this.hiddenRows.first(bottom + 1)) {
        groups.push([]);
        bottom = 0;
      }
      groups.at(-1)!.push(cell);
      bottom = Math.max(bottom, cell.bottom);
    }
    const regions: Range[] = [];
    for (const group of groups) {
      let box: Range | undefined;
      for (const cell of group.sort((a, b) => a.left - b.left)) {
        if (!box || cell.left > this.hiddenColumns.first(box.right + 1)) {
          box = { ...cell };
          regions.push(box);
        } else {
          box.top = Math.min(box.top, cell.top);
          box.bottom = Math.max(box.bottom, cell.bottom);
          box.right = Math.max(box.right, cell.right);
        }
      }
    }
    const choices = regions.filter((r) => r.bottom > r.top && nameOf(r) !== used.range).slice(0, 24);
    return [used, ...choices.map((box, i) => ({ name: 'Block ' + (i + 1), range: nameOf(box) }))];
  }

  /** Trim to the requested rectangle before expanding cell runs, then mask any covered merge cells. */
  #table(visible: Range, rows: number[], columns: number[], notes: Set<string>) {
    const grid = rows.map(() => Array<Cell | undefined>(columns.length));
    let count = 0, size = 0;
    const visit = (box: Range, write: (row: number, col: number) => void) => {
      if (box.top > visible.bottom || box.bottom < visible.top || box.left > visible.right || box.right < visible.left) return;
      const left = lowerBound(columns, box.left);
      if (left === columns.length || columns[left]! > box.right) return;
      for (let r = lowerBound(rows, box.top); r < rows.length && rows[r]! <= box.bottom; r++) {
        for (let c = left; c < columns.length && columns[c]! <= box.right; c++) {
          check(++count <= 2 * MAX_TABLE_CELLS, COMPLEX);
          write(r, c);
        }
      }
    };
    for (const { box, value } of this.#cells) visit(box, (r, c) => {
      check((size += value.text.length) <= MAX_TEXT, 'This range contains too much text. Choose fewer cells.');
      check(!grid[r]![c], 'This sheet contains overlapping cells.');
      grid[r]![c] = value;
    });
    for (const box of this.merges) visit(box, (r, c) => {
      if (rows[r] !== box.top || columns[c] !== box.left) grid[r]![c] = undefined;
      notes.add('Merged cells keep only the top-left value.');
    });
    return grid;
  }

  preview(options: Selection): TablePreview {
    const areas = this.#areas ??= this.#used();
    const area = areas.find((entry) => entry.range === options.range) ??
      (this.tables.length === 1 ? this.tables[0] : areas[0]);
    const address = options.range ?? area?.range ?? '';
    const out: TablePreview = {
      areas, range: address, header: options.header ?? area?.header ?? true, rows: 0, columns: 0,
      sample: { columns: [], rows: [] }, text: '', notes: [],
    };
    try {
      check(areas.length, 'This sheet has no visible values. Choose another sheet.');
      const range = rangeOf(address);
      check(range, 'Enter a cell or range like B2:F20 on the selected sheet.');
      const notes = new Set(this.notes);
      const rows = this.hiddenRows.visible(range.top, range.bottom, 10000);
      const columns = this.hiddenColumns.visible(range.left, range.right, 256);
      check(rows.length * columns.length <= MAX_TABLE_CELLS, LARGE);
      check(rows.length && columns.length, 'This range is hidden. Choose visible cells.');
      if (rows.length !== range.bottom - range.top + 1 || columns.length !== range.right - range.left + 1) {
        notes.add('Hidden rows or columns were skipped.');
      }
      const grid = this.#table(range, rows, columns, notes);
      let found = false;
      const values = grid.map((row) => columns.map((_, i) => {
        const cell = row[i];
        if (!cell) return '';
        if (cell.formula === 'cached') notes.add('Saved formula results may be out of date.');
        if (cell.formula === 'missing') notes.add('A dash marks each formula without a saved result.');
        if (cell.approximate) notes.add('Some number formats could only be approximated.');
        if (cell.text.includes('\t')) notes.add('Tabs inside cells were replaced with spaces.');
        if (cell.text.trim()) found = true;
        return cell.text;
      }));
      check(found, 'No visible values in this range. Choose other cells.');
      const suggested = area?.range === address ? area.header : undefined;
      const header = options.header ?? suggested ?? (rows.length > 1 && grid[0]!.some(Boolean) && !grid[0]!.some((c) => c?.numeric));
      const data = header ? grid.slice(1) : grid;
      const align = columns.map((_, i) => {
        const cells = data.map((row) => row[i]).filter(Boolean);
        const alignment = cells[0]?.align;
        if (alignment && cells.every((cell) => cell?.align === alignment)) return alignment;
        return cells.length && cells.every((cell) => cell?.numeric) ? 'right' as const : 'left' as const;
      });
      check((rows.length + Number(!header)) * columns.length <= MAX_TABLE_CELLS, LARGE);
      if (columns.length > PRINT_COLUMNS) notes.add('The PDF splits wide tables into column groups.');
      out.header = header;
      out.rows = rows.length;
      out.columns = columns.length;
      out.notes = [...notes];
      out.sample = {
        columns: columns.slice(0, 10).map(column),
        rows: values.slice(0, 6).map((cells, i) => ({
          name: rows[i]!, values: cells.slice(0, 10).map((s) => s.length > 100 ? s.slice(0, 99) + '…' : s),
        })),
      };
      if (!header) values.unshift(columns.map((n) => 'Column ' + column(n)));
      out.text = literalTable(values, align, (i, j) => {
        const cell = grid[i - Number(!header)]?.[j];
        // Calc can move an entire run's style into the cell font when saving.
        // Honor explicit runs first. The Markdown table header is already bold.
        if (cell?.rich || !cell?.style) return cell?.rich;
        return [{ text: cell.text.replace(/\t/g, ' '), ...cell.style, bold: i ? cell.style.bold : undefined }];
      });
    } catch (error) {
      out.error = error instanceof Error ? error.message : 'Choose a different range.';
    }
    return out;
  }
}
