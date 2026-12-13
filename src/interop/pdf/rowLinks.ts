import type { PageMark, PrintedCell } from '../../doc';
import { originalBox } from '../ocr/scan';
import { bounds, type Fragment, markOf, type Passage, right, type Sheet } from './geometry';

/** In the absence of rules, use the whitespace between the widest ink extents.
 * Overlapping or empty bands (including merged cells) cannot be resolved this way. */
function edges(ranges: { start: number; end: number }[]): number[] | undefined {
  const values = [ranges[0]!.start];
  for (const [i, { start, end }] of ranges.entries()) {
    if (!(start < end)) return;
    if (!i) continue;
    const before = ranges[i - 1]!.end;
    if (before - start > 1) return;
    values.push((before + start) / 2);
  }
  values.push(ranges.at(-1)!.end);
  return values;
}

function axes(cells: Fragment[][][]) {
  const column = () => ({ start: Infinity, end: -Infinity });
  const col = Array.from({ length: Math.max(...cells.map((row) => row.length)) }, column);
  const rows = cells.map((row) => {
    const y = column();
    for (const [i, tokens] of row.entries()) for (const token of tokens) {
      y.start = Math.min(y.start, token.y);
      y.end = Math.max(y.end, token.y + token.height);
      col[i]!.start = Math.min(col[i]!.start, token.x);
      col[i]!.end = Math.max(col[i]!.end, token.x + token.width);
    }
    return y;
  });
  return { xs: edges(col), ys: edges(rows) };
}

/** Which rows of the physical table became lines in the copy? A continuation may have lost a
 * repeated header, gained one from another page or shared a single row across the page boundary. */
export type TableStart = 'header' | 'repeated' | 'added' | 'data' | 'split';

export function linkRows(
  sheet: Sheet, grid: NonNullable<Passage['grid']>, text: string, start: number, mode: TableStart,
  marks: PageMark[], positions: number[],
): void {
  const count = grid.cells.length;
  if (count < 2 || !grid.cells[0]?.length) return;
  const { xs, ys } = grid.xs && grid.ys ? grid : axes(grid.cells);
  if (!ys) return;
  const table = marks.length, parent = marks[table - 1]!;
  const original = parent.upright ?? parent;
  const advance = () => {
    const end = text.indexOf('\n', start);
    start = end < 0 ? text.length : end + 1;
  };
  if (mode === 'added') { advance(); advance(); }
  if (mode === 'split') advance();
  for (let i = mode === 'repeated' || mode === 'split' ? 1 : 0; i < count; i++) {
    if (i === 1 && mode === 'header') advance();
    if (text[start] !== '|') break;
    const y = ys[i]!, height = ys[i + 1]! - y;
    const box = { x: original.x, y: y / sheet.height, width: original.width, height: height / sheet.height };
    const turn = sheet.rotation?.angle ? sheet.rotation : undefined;
    const cells = xs?.slice(1).map((right, j) => {
      const area = markOf(sheet, [{ x: xs[j]!, width: right - xs[j]!, y, height }]);
      const rect = { x: area.x, y: area.y, width: area.width, height: area.height };
      return turn ? originalBox(rect, turn) : rect;
    });
    if (i && xs && cells && grid.partial) joinSpans(cells, grid.cells[i]!, xs);
    parent.table = table;
    marks.push({ page: parent.page, table, row: { number: i + 1, cells }, recognized: parent.recognized,
      upright: turn && { ...box, angle: turn.angle }, ...turn ? originalBox(box, turn) : box });
    positions.push(start);
    advance();
  }
}

/** A borderless table can print one amount over several otherwise independent
 * columns. The Markdown contains it once. Either half of the ink should select it. */
function joinSpans(cells: PrintedCell[], row: Fragment[][], xs: number[]): void {
  for (const [first, tokens] of row.entries()) {
    if (!tokens.length || first + 1 >= cells.length) continue;
    const ink = bounds(tokens);
    let last = first;
    while (last + 1 < cells.length && !row[last + 1]!.length &&
      right(ink) - xs[last + 1]! > tokens[0]!.size * 0.45) last++;
    if (last === first) continue;
    const area = { ...bounds(cells.slice(first, last + 1)), span: { first, last } };
    cells.fill(area, first, last + 1);
  }
}
