import { baselineRows, bounds, type Box, commonSize, type Fragment, right, type Sheet } from './geometry';
import type { Ruled } from './tables';

interface Cell extends Box {
  tokens: Fragment[];
}
interface Line {
  cells: Cell[];
  baseline: number;
}
const middle = (b: Box) => b.x + b.width / 2;
const value = (c: Cell) => c.tokens.some((t) => t.mathFont || /[\p{N}=]/u.test(t.text));

function lineOf(tokens: Fragment[], size: number): Line {
  const groups: Fragment[][] = [];
  let end = -Infinity;
  for (const token of tokens.sort((a, b) => a.x - b.x)) {
    if (token.x - end > size * 0.53) groups.push([]);
    groups.at(-1)!.push(token);
    end = Math.max(end, right(token));
  }
  return { cells: groups.map((group) => ({ ...bounds(group), tokens: group })),
    baseline: tokens.find((t) => t.size >= size * 0.9)?.baseline ?? tokens[0]!.baseline };
}

/** A dense record provides candidate column gaps. Adjust each gap to the widest
 * neighbouring cells, leaving space for longer labels and right-aligned amounts. */
function separators(rows: Line[], box: Box, size: number) {
  const candidates = rows.filter((row) => row.cells.length >= 2 && row.cells.length <= 32 && row.cells.some(value));
  const score = (row: Line) => row.cells.length * 2 + row.cells.filter(value).length +
    row.cells.reduce((w, cell) => w + cell.width, 0) / box.width;
  candidates.sort((a, b) => score(b) - score(a));
  const seed = candidates[0]?.cells;
  if (!seed || candidates.length < 2) return;
  const xs = [box.x];
  for (let i = 1; i < seed.length; i++) {
    const a = seed[i - 1]!, b = seed[i]!;
    const pivot = (a.x + a.width + b.x) / 2;
    let left = right(a), rightEdge = b.x;
    for (const { cells } of rows) {
      if (cells.length < 2) continue;
      for (const cell of cells) {
        if (right(cell) <= pivot + size * 0.1) left = Math.max(left, right(cell));
        if (cell.x >= pivot - size * 0.1) rightEdge = Math.min(rightEdge, cell.x);
      }
    }
    xs.push((left + rightEdge) / 2);
  }
  xs.push(right(box));
  return { xs, seed };
}

const empty = (xs: number[]) => xs.slice(1).map((): Fragment[] => []);
const column = (xs: number[], cell: Cell) => xs.findIndex((v) => middle(cell) < v) - 1;

function children(lines: Line[], index: number, cell: Cell, size: number): Cell[] | undefined {
  const parent = lines[index]!;
  if (/^\s*[-+.0-9]/.test(cell.tokens[0]!.text)) return;
  for (const { cells } of lines.slice(index + 1)) {
    if (cells.length < 2) continue;
    const sub = cells.filter((c) => c.x < right(cell) + size * 0.6 && right(c) > cell.x - size * 0.6);
    if (sub.length >= 2 && Math.abs(middle(bounds(sub)) - middle(cell)) < size * 0.9 &&
      (cells.length > parent.cells.length || sub.some((child) => child.x < cell.x) && sub.some((child) => right(child) > right(cell)))) return sub;
    // A group title may be much narrower than the labels it spans. Require a
    // matching centre over the entire run (possibly excluding a stub column).
    if (parent.cells.length === 1 && cells.length >= 3) {
      for (const group of [cells, cells.slice(1)]) {
        if (Math.abs(middle(bounds(group)) - middle(cell)) < size * 0.55) return group;
      }
    }
  }
}

function header(lines: Line[], xs: number[], seed: Cell[], size: number): Fragment[][] {
  const row = empty(xs);
  for (const [j, line] of lines.entries()) {
    for (const cell of line.cells) {
      const col = column(xs, cell);
      // A label centred between two child labels qualifies both. Never repeat
      // any data values, even when a value is printed across more than one cell.
      const sub = children(lines, j, cell, size);
      if (sub) {
        for (const k of new Set(sub.map((c) => column(xs, c)))) row[k]!.push(...cell.tokens);
      } else {
        const match = seed.findIndex((ref) => Math.abs(middle(ref) - middle(cell)) < size * 0.35);
        row[match >= 0 ? match : col]!.push(...cell.tokens);
      }
    }
  }
  return row;
}

function readTable(box: Box, rules: number[], tokens: Fragment[]): Ruled | undefined {
  const size = commonSize(tokens);
  const bands = rules.slice(1).map((): Fragment[] => []);
  for (const token of tokens) {
    const j = rules.findIndex((y) => token.y + token.height / 2 < y);
    if (j < 1 || token.vertical || token.x < box.x - 2 || right(token) > right(box) + 2) return;
    bands[j - 1]!.push(token);
  }
  if (bands.some((b) => !b.length || b.length > 4000)) return;
  const grouped = bands.map((band) => baselineRows(band).map((tokens) => lineOf(tokens, size)));
  const headings = grouped[0]!;
  // Some tables put a full-width rule between the grouped title and the
  // actual column labels, instead of using short rules for each group.
  const second = grouped[1]!;
  const another = grouped.length >= 3 && headings.length === 1 && second.length === 1 &&
    second[0]!.cells.length > headings[0]!.cells.length && second[0]!.cells.length >= 3 &&
    second[0]!.cells.every((c) => c.tokens.some((t) => /\p{L}/u.test(t.text)) && !c.tokens.some((t) => /^\d/.test(t.text)));
  const from = another ? 2 : 1;
  if (another) headings.push(...second);
  const body = grouped.slice(from), rows = body.flat();
  if (headings.length > 4 || rows.length < 2 || rows.length > 256 || !bands[0]!.some((t) => /\p{L}/u.test(t.text))) return;
  const cols = separators(rows, box, size);
  if (!cols) return;
  const { xs, seed } = cols;
  const cells = [header(headings, xs, seed, size)];
  const ys = [rules[0]!, rules[from]!];
  let aligned = 0, numeric = 0, conflicts = 0, total = 0;
  for (const [i, band] of body.entries()) {
    const start = rules[i + from]!, end = rules[i + from + 1]!;
    // Row-spanning group labels are sometimes centred between records. Put
    // such a label in the first empty cell of its band, without filling it down.
    const side = band.length >= 3 && band.find(({ cells }) => cells.length === 1 && right(cells[0]!) < xs[1]! &&
      band.every((row) => row.cells === cells || row.cells[0]!.x > xs[1]!));
    const data = band.filter((row) => row !== side);
    for (const [k, line] of data.entries()) {
      if (k) ys.push((line.baseline + data[k - 1]!.baseline) / 2 - size * 0.33);
      const row = empty(xs);
      if (side && !k) row[0]!.push(...side.cells[0]!.tokens);
      let matches = 0;
      for (const cell of line.cells) {
        let j = column(xs, cell);
        if (j < 0 || !row[j]) return;
        // A centred value can straddle two columns. Preserve it once in the
        // first covered cell and leave the other cells empty, as for Office.
        if (line.cells.length === 1 && cell.width > box.width * 0.48) j = 0;
        else while (j > 0 && xs[j]! - cell.x > size * 0.55 && !row[j - 1]!.length) j--;
        const ref = seed[j]!;
        if (line.cells.length > 1 && (cell.x < xs[j]! - size * 0.22 || right(cell) > xs[j + 1]! + size * 0.22)) conflicts++;
        if (Math.min(Math.abs(ref.x - cell.x), Math.abs(right(ref) - right(cell)), Math.abs(middle(ref) - middle(cell))) < size * 0.42) matches++;
        row[j]!.push(...cell.tokens);
        total++;
      }
      if (line.cells.some(value)) numeric++;
      if (matches >= 2) aligned++;
      cells.push(row);
    }
    // With an odd number of rows a vertically centred group label can
    // share the middle baseline exactly, instead of forming its own line.
    if (!side && data.length >= 3 && data.length % 2) {
      const block = cells.slice(-data.length);
      const pivot = block[Math.floor(data.length / 2)]!;
      if (pivot[0]!.length && block.every((r) => r === pivot || !r[0]!.length) &&
        /^\([\p{L}\d]{1,4}\)$/u.test(pivot[0]!.map((t) => t.text).join(''))) {
        block[0]![0] = pivot[0]!;
        pivot[0] = [];
      }
    }
    if (ys.at(-1)! < start || ys.at(-1)! >= end) return;
    ys.push(end);
  }
  if (numeric < 2 || aligned < Math.max(2, rows.length * 0.54) || conflicts > total * 0.13) return;
  return { box, xs, ys, cells, tokens, partial: true };
}

/** Horizontal table rules (common in papers and financial reports) enclose
 * bands, not necessarily individual rows. Do not mix in the adjacent column. */
export function openTables(sheet: Sheet, closed: Ruled[]): Ruled[] {
  if (sheet.recognized || sheet.rules.length < 3) return [];
  const groups: Box[][] = [];
  const rules = sheet.rules.filter((r) => r.width > sheet.width * 0.12 && r.width >= 60).sort((a, b) => a.y - b.y);
  for (const r of rules) {
    const match = groups.find(([first]) => Math.abs(first!.x - r.x) <= 1.5 && Math.abs(right(first!) - right(r)) <= 1.5);
    if (!match) { if (groups.length < 128) groups.push([r]); }
    else if (r.y - match.at(-1)!.y > 3) match.push(r);
  }
  const found: Ruled[] = [];
  const used = new Set(closed.flatMap((t) => t.tokens));
  for (const group of groups) {
    if (group.length < 2 || group.length > 256) continue;
    const box = bounds(group);
    if (box.height < 18) continue;
    const ys = group.map((r) => r.y + r.height / 2);
    if (group.length === 2) {
      // Separate rules under each column group can replace the header rule.
      const partial = sheet.rules.filter((r) => r.y > box.y + 5 && r.y < box.y + Math.min(box.height * 0.5, 65) &&
        r.width > box.width * 0.12 && r.x >= box.x - 2 && right(r) <= right(box) + 2);
      let cut: number | undefined;
      if (partial.length < 32) for (const r of partial) {
        const aligned = partial.filter((s) => Math.abs(r.y - s.y) < 1.5);
        const cover = bounds(aligned);
        if (aligned.length >= 2 && cover.width > box.width * 0.95 &&
          aligned.reduce((n, s) => n + s.width, 0) > box.width * 0.8) cut = Math.max(cut ?? 0, r.y + r.height / 2);
      }
      if (!cut) continue;
      ys.splice(1, 0, cut);
    }
    const tokens = sheet.fragments.filter((t) => t.y + t.height / 2 > ys[0]! && t.y + t.height / 2 < ys.at(-1)! &&
      middle(t) >= box.x && middle(t) < right(box));
    if (tokens.length < 6 || tokens.length > 8000 || tokens.some((t) => used.has(t))) continue;
    const table = readTable(box, ys, tokens);
    if (table) {
      found.push(table);
      for (const t of tokens) used.add(t);
      if (found.length === 32) break;
    }
  }
  return found;
}
