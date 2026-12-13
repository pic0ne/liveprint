import { bottom, type Box, type Fragment, right, type Sheet } from './geometry';

/** Vector table borders carry information that spaces alone cannot provide, in particular empty and wrapped cells. */
interface Line {
  at: number;
  start: number;
  end: number;
}

export interface Ruled {
  partial?: boolean;
  box: Box;
  xs: number[];
  ys: number[];
  cells: Fragment[][][];
  tokens: Fragment[];
}

// Some writers draw one long line, others stroke a box for every cell. Coalesce only touching segments.
function merge(lines: Line[]): Line[] {
  const merged: Line[] = [];
  lines.sort((a, b) => a.at - b.at);
  for (let i = 0; i < lines.length;) {
    let end = i + 1;
    while (end < lines.length && lines[end]!.at - lines[i]!.at <= 1.4) end++;
    const group = lines.slice(i, end).sort((a, b) => a.start - b.start);
    let line = group[0]!;
    for (const next of group.slice(1)) {
      if (next.start > line.end + 1.5) { merged.push(line); line = next; }
      else line.end = Math.max(line.end, next.end);
    }
    merged.push(line);
    i = end;
  }
  return merged;
}

const inside = (axis: number[], value: number) => axis.findIndex((v) => value < v) - 1;

/** Require a closed grid with at least two rows and two columns. More involved tables fall back to reading the text. */
export function ruledTables(sheet: Sheet): Ruled[] {
  if (!sheet.verticals?.length || sheet.rules.length < 3) return [];
  const vertical = merge(sheet.verticals.map((b) => ({ at: b.x + b.width / 2, start: b.y, end: bottom(b) })));
  const horizontal = merge(sheet.rules.map((b) => ({ at: b.y + b.height / 2, start: b.x, end: right(b) })));
  const groups: Line[][] = [];
  for (const line of vertical) {
    if (line.end - line.start < 15) continue;
    const group = groups.find(([first]) => Math.abs(line.start - first!.start) <= 1.5 && Math.abs(line.end - first!.end) <= 1.5);
    if (group) group.push(line);
    else if (groups.length < 256) groups.push([line]);
  }
  const found: Ruled[] = [];
  const used = new Set<Fragment>();
  for (const group of groups) {
    if (group.length < 3 || group.length > 65) continue;
    const xs = group.map((line) => line.at);
    const { start, end } = group[0]!;
    const left = xs[0]!, last = xs.at(-1)!;
    const ys = horizontal.filter((line) => line.start <= left + 1.5 && line.end >= last - 1.5 &&
      line.at >= start - 1.5 && line.at <= end + 1.5).map((line) => line.at);
    if (ys.length < 3 || ys[0]! > start + 1.5 || ys.at(-1)! < end - 1.5 || xs.length * ys.length > 12_000) continue;
    if ([xs, ys].some((axis) => axis.some((v, i) => i > 0 && v - axis[i - 1]! < 5))) continue;
    const cells = ys.slice(1).map(() => xs.slice(1).map((): Fragment[] => []));
    const tokens: Fragment[] = [];
    let crosses = false;
    for (const t of sheet.fragments) {
      const x = t.x + t.width / 2, y = t.y + t.height / 2;
      if (x < left || x >= last || y < start || y > end) continue;
      const col = inside(xs, x), row = inside(ys, y);
      if (used.has(t) || row < 0 || col < 0 || t.x < xs[col]! - 2 || right(t) > xs[col + 1]! + 2) { crosses = true; break; }
      cells[row]![col]!.push(t);
      tokens.push(t);
    }
    if (crosses || tokens.length < 3 || cells.filter((row) => row.some((cell) => cell.length)).length < 2) continue;
    for (const token of tokens) used.add(token);
    found.push({ box: { x: left, y: start, width: last - left, height: end - start }, cells, tokens, xs, ys });
    if (found.length === 64) break;
  }
  return found;
}
