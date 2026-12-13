import { MAX_TABLE_CELLS } from '../../markdown/structure';
import { alignment, Grid } from '../convert';
import { numeric } from '../delimited';
import { check } from '../limits';
import { type Alignment, type Block, type Inline, paragraph, plain } from '../rich';
import { child, COMPLEX, type Element, named } from '../tree';
import { styles } from './styles';

const span = (value?: string) => value && /^\d+$/.test(value) ? Number(value) || 1 : 1;
const rowsOf = (table: Element) => table.children.flatMap((c) => c.name === 'tr' ? [c] : named(c, 'tr'));
const cell = (node: Element) => node.name === 'td' || node.name === 'th';

/** A sheet can hide a whole column with one colgroup rule. Remove those cells before
 * indexing pictures, notes or links. Keep track of occupied positions across rowspans. */
export function removeHiddenColumns(table: Element, hidden: WeakSet<Element>): void {
  const columns = new Set<number>();
  let total = 0;
  for (const group of named(table, 'colgroup')) {
    const cols = named(group, 'col');
    for (const col of cols.length ? cols : [group]) {
      const end = total + span(col.attributes.span);
      check(end <= 16_384, COMPLEX);
      if (hidden.has(group) || hidden.has(col)) for (let i = total; i < end; i++) columns.add(i);
      total = end;
    }
  }
  const until: number[] = [];
  for (const [i, row] of rowsOf(table).entries()) {
    let at = 0;
    row.children = row.children.filter((node) => {
      if (!cell(node)) return true;
      if (!columns.size) return !hidden.has(node);
      while ((until[at] ?? 0) > i) at++;
      const width = span(node.attributes.colspan);
      const end = at + width;
      check(end <= 256, COMPLEX);
      const down = span(node.attributes.rowspan);
      let visible = 0;
      for (; at < end; at++) {
        until[at] = i + down;
        if (!columns.has(at)) visible++;
      }
      if (!visible || hidden.has(node)) return false;
      if (visible !== width) node.attributes = { ...node.attributes, colspan: String(visible) };
      return true;
    });
  }
}

interface Row {
  cells: Inline[][];
  alignment: (Alignment | undefined)[];
  header: boolean;
  merged: boolean;
}

/** Use the rendered contents only. Spreadsheet clipboard metadata can contain different
 * raw numbers, formulas and private notes. It identifies the producer, never the value. */
export function readTable(table: Element, warnings: Set<string>, read: (node: Element) => Inline[]): Block[] {
  const grid = new Grid(warnings);
  const rows: Row[] = [];
  let sheet = false;
  for (const row of rowsOf(table)) {
    grid.row();
    const cells = grid.rows.at(-1)!;
    const info: Row = { cells, alignment: [], header: false, merged: false };
    rows.push(info);
    for (const node of row.children) {
      if (!cell(node)) continue;
      const a = node.attributes;
      sheet ||= 'data-sheets-value' in a || 'data-sheets-formula' in a || 'sdnum' in a || 'sdval' in a ||
        'x:num' in a || 'x:fmla' in a || 'x:str' in a || /\bxl\d+\b/i.test(a.class ?? '') || /mso-number-format:/i.test(a.style ?? '');
      const p = child(node, 'p');
      const align = alignment(a.align ?? styles(node)['text-align']) ??
        (p ? alignment(p.attributes.align ?? styles(p)['text-align']) : undefined);
      const runs = read(node);
      // A single br is a common placeholder in otherwise empty spreadsheet cells.
      const content = runs.some((run) => !('br' in run)) ? runs : [];
      const width = span(a.colspan);
      grid.add(content, align, width, span(a.rowspan));
      info.alignment[cells.length - width] = align;
      info.header ||= node.name === 'th';
      info.merged ||= !!content.length && width > 1;
    }
  }
  const block = grid.block();
  if (!block) return [];
  if (!sheet) return [block];

  const blocks: Block[] = [];
  const occupied = (row: Row) => row.cells.some((runs) => runs.length);
  let start = rows.findIndex(occupied);
  if (start < 0) return [];
  let end = rows.length;
  while (end > start && !occupied(rows[end - 1]!)) end--;
  // The merged title of a Calc range may span a hidden column. Keep it above
  // the table, and size the real columns from the remaining visible rows.
  while (rows[start]!.merged) {
    const title = rows[start]!.cells.filter((runs) => runs.length);
    if (title.length !== 1) break;
    let next = start + 1;
    while (next < end && !occupied(rows[next]!)) next++;
    if (next === end) break;
    blocks.push(paragraph(title[0]!));
    start = next;
  }
  const body = rows.slice(start, end);
  const header = body[0]!.header || !body[0]!.cells.some((runs) => numeric(plain(runs)) && !runs.every((item) => item.bold));
  const count = body.reduce((max, row) => Math.max(max, row.cells.length), 0);
  const align: Alignment[] = [];
  for (let i = 0; i < count; i++) {
    // Don't let an empty final row or a text footer override a column of amounts.
    const votes = { left: 0, right: 0, center: 0 };
    for (let j = header ? 1 : 0; j < body.length; j++) {
      const row = body[j]!;
      const runs = row.cells[i];
      if (!runs?.length) continue;
      votes[row.alignment[i] ?? (numeric(plain(runs)) ? 'right' : 'left')]++;
    }
    const max = Math.max(votes.left, votes.right, votes.center);
    align.push(max && votes.right === max ? 'right' : max && votes.center === max ? 'center' :
      max ? 'left' : body[0]!.alignment[i] ?? 'left');
  }
  const data = body.map((row) => row.cells);
  if (!header) {
    check((data.length + 1) * count <= MAX_TABLE_CELLS, COMPLEX);
    data.unshift(align.map((_, i) => [{ text: 'Column ' + (i + 1) }]));
  }
  blocks.push({ kind: 'table', rows: data, align, generatedHeader: !header });
  return blocks;
}
