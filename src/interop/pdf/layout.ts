import { type Inline, markdownBlock, markdownInline, plain, skipText, taskMarker } from '../rich';
import { baselineRows, type Box, bounds, commonSize, type Fragment, gap, inlines, markOf, type Passage, replace, right, type Sheet, taskBox } from './geometry';
import { equation, groupMath } from './math';
import { cellsAligned, codeText, picture } from './tagged';
import { byline } from './byline';
import { openTables } from './openTables';
import { ruledTables } from './tables';

export interface Row extends Box {
  symbolNote?: string;
  tokens: Fragment[];
  cells: Fragment[][];
  baseline: number;
  size: number;
  text: string;
  table?: Passage;
}

function rowOf(fragments: Fragment[]): Row {
  const size = commonSize(fragments);
  const rtl = fragments.filter((token) => token.rtl).length > fragments.length / 2;
  const tokens = fragments.sort((a, b) => rtl ? b.x - a.x : a.x - b.x).filter((token, i, all) =>
    !i || token.text !== all[i - 1]!.text || Math.abs(token.x - all[i - 1]!.x) > 0.6,
  );
  const cells: Fragment[][] = [];
  for (const [i, token] of tokens.entries()) {
    if (!i || gap(tokens[i - 1]!, token) > size * 1.15) cells.push([]);
    cells.at(-1)!.push(token);
  }
  return {
    ...bounds(tokens), tokens, cells, size,
    baseline: tokens.find((t) => Math.abs(t.size - size) < 0.3)?.baseline ?? tokens[0]!.baseline,
    text: plain(inlines(tokens)).trim(),
  };
}

function rowsOf(fragments: Fragment[]): Row[] {
  return baselineRows(fragments).map(rowOf);
}

const edgeKey = (sheet: Sheet, row: Row): string => {
  const edge = row.baseline / sheet.height;
  if (edge > 0.105 && edge < 0.895 || row.text.length > 140) return '';
  const text = row.text.toLowerCase().replace(/\s+/g, ' ');
  // Normalize actual folios only. Changing invoice numbers and totals near either edge are content.
  const folio = /^(?:(?:page|página|seite|pag\.)\s*)?\d+(?:\s*(?:\/|of|de)\s*\d+)?$/i.test(text);
  return (edge < 0.5 ? 'top:' : 'bottom:') + (folio ? text.replace(/\d+/g, '#') : text);
};

/** Repeated headers and folios need agreement across pages. A unique first-page heading stays. */
export function runningLines(sheets: Sheet[]): Set<string> {
  const seen = new Map<string, number>();
  for (const sheet of sheets) {
    const rows = rowsOf(sheet.fragments.filter((t) => t.baseline < sheet.height * 0.105 || t.baseline > sheet.height * 0.895));
    for (const key of new Set(rows.map((row) => edgeKey(sheet, row)))) if (key) seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return new Set([...seen].filter(([, n]) => n >= Math.max(2, sheets.length * 0.5)).map(([key]) => key));
}

/**
 * Project each paragraph-sized cell onto the horizontal axis. A gutter must stay clear down the section, with
 * several lines of prose on both sides at overlapping heights. Neighbouring columns can use different baselines.
 */
function sectionColumns(rows: Row[], width: number, body: number): Row[][] {
  if (rows.length < 3) return [rows];
  const cells = rows.flatMap((row) => row.table ? [{ ...row, prose: true, table: true }] : row.cells.map((cell) => ({
    table: false,
    ...bounds(cell), prose: cell.some((token) => !token.code) && cell.reduce((n, token) => n + (token.text.match(/\p{L}/gu)?.length ?? 0), 0) >= 10,
  }))).sort((a, b) => a.x - b.x);
  const bands: { left: number; end: number; top: number; bottom: number; lines: number }[] = [];
  for (const cell of cells) {
    let band = bands.at(-1);
    if (!band || cell.x - band.end > body * 0.62) {
      band = { left: cell.x, end: right(cell), top: Infinity, bottom: 0, lines: 0 };
      bands.push(band);
    }
    band.end = Math.max(band.end, right(cell));
    if (cell.prose && cell.width > Math.max(body * 5, width * 0.1)) {
      band.lines += cell.table ? 3 : 1;
      band.top = Math.min(band.top, cell.y);
      band.bottom = Math.max(band.bottom, cell.y + cell.height);
    }
  }
  // Reject the narrow gutters of lists and numeric tables. Review uncertain prose tables alongside the original.
  const substantial = bands.filter((band) => band.lines >= 3);
  if (substantial.length < 2 || substantial.length > 3) return [rows];
  const splits: number[] = [];
  for (const [i, band] of substantial.entries()) {
    if (!i) continue;
    const before = substantial[i - 1]!;
    // A code sample or a long URL may protrude a little into an otherwise
    // consistent gutter. Require a clear gap for almost every line of prose.
    if (band.left - before.end < body * 1.15) {
      const reaches = cells.filter((c) => c.x >= before.left && c.x <= before.end && c.prose);
      if (reaches.length < 6 || reaches.filter((c) => right(c) > band.left - 1.15 * body).length > reaches.length * 0.16) return [rows];
    }
    if (Math.min(band.bottom, before.bottom) - Math.max(band.top, before.top) < body * 2) return [rows];
    const x = (band.left + before.end) / 2;
    if (x < width * 0.2 || x > width * 0.8 || bands.some((b) => b.left < x && b.end > x)) return [rows];
    splits.push(x);
  }
  const groups = substantial.map(() => ({ tokens: [] as Fragment[], tables: [] as Row[] }));
  function column(left: number) {
    const col = splits.findIndex((x) => left < x);
    return groups[col === -1 ? groups.length - 1 : col]!;
  }
  for (const row of rows) {
    if (row.table) column(row.x).tables.push(row);
    else for (const token of row.tokens) column(token.x).tokens.push(token);
  }
  // Rebuild lines independently. A superscript in the left column can otherwise split a line on the right.
  if (rows.filter((row) => row.tokens[0]?.rtl).length > rows.length / 2) groups.reverse();
  return groups.map(({ tokens, tables }) => {
    const lines = rowsOf(tokens);
    return tables.length ? lines.concat(tables).sort((a, b) => a.baseline - b.baseline) : lines;
  });
}

function centered(row: Row, width: number): boolean {
  return Math.abs(row.x + row.width / 2 - width / 2) < width * 0.055 && row.x < width * 0.48 && right(row) > width * 0.52;
}

/** Start a fresh section at each spanning heading, full-width line or ruled table. Keep single-column prose together. */
function columns(rows: Row[], width: number, body: number): Row[][] {
  const groups: Row[][] = [];
  let section: Row[] = [], single: Row[] = [];
  const flush = () => {
    const cols = sectionColumns(section, width, body);
    if (cols.length === 1) single.push(...section);
    else {
      if (single.length) groups.push(single);
      groups.push(...cols);
      single = [];
    }
    section = [];
  };
  for (const [i, row] of rows.entries()) {
    // A middle newspaper column is also centered, but usually has overlapping text to the left or right.
    const isolated = row.baseline - (rows[i - 1]?.baseline ?? -Infinity) > row.size * 0.75 &&
      (rows[i + 1]?.baseline ?? Infinity) - row.baseline > row.size * 0.75;
    if (row.table && row.x < width * 0.48 && right(row) > width * 0.52 || (row.cells.length === 1 && (row.width > width * 0.52 || isolated && centered(row, width) ||
      row.size > body * 1.16 && row.x < width * 0.48 && right(row) > width * 0.52))) {
      flush();
      single.push(row);
    } else section.push(row);
  }
  flush();
  if (single.length) groups.push(single);
  return groups;
}

const marker = /^(?:(\d{1,9})[.)]|[•∙●▪◦‣–—-]|([☐☑☒]))(?:\s+|$)/;
const numberNote = /^(\d{1,3})[.)]?\s+/;

/** Short paired blocks above an invoice or letter can share baselines without
 * belonging to the same sentence. Require a wide gutter, stable edges and
 * words on both sides. A row of short labels over amounts is still a table. */
function pairedBlocks(rows: Row[], from: number, sheet: Sheet) {
  const first = rows[from]!;
  if (first.cells.length !== 2 || first.baseline > sheet.height * 0.35 || marker.test(first.text)) return;
  const [left, rightmost] = first.cells.map(bounds).sort((a, b) => a.x - b.x);
  const gap = rightmost!.x - right(left!);
  if (gap < Math.max(sheet.width * 0.18, first.size * 5) || rightmost!.x < sheet.width * 0.55) return;
  const bands = [left!, rightmost!].map((anchor) => ({ anchor, lines: [] as Fragment[][] }));
  let stop = from;
  for (; stop < rows.length; stop++) {
    const row = rows[stop]!;
    if (row.table || row.cells.length > 2 || marker.test(row.text) ||
      stop > from && row.baseline - rows[stop - 1]!.baseline > first.size * 2.85) break;
    const values = row.cells.map((cell) => {
      const box = bounds(cell);
      return bands.find(({ anchor }) => Math.min(Math.abs(box.x - anchor.x),
        Math.abs(right(box) - right(anchor))) < first.size * 1.4 && box.width < sheet.width * 0.42);
    });
    if (values.some((band) => !band) || new Set(values).size !== values.length) break;
    if (stop - from >= 6) return;
    values.forEach((band, i) => band!.lines.push(row.cells[i]!));
  }
  if (bands.some(({ lines }) => lines.length < 2 ||
    lines.filter((line) => (line.map((t) => t.text).join('').match(/\p{L}/gu)?.length ?? 0) >= 3).length < 2)) return;
  if (bands.every(({ lines }) => lines.length === stop - from) &&
    (first.tokens.every((t) => t.bold) || !/\d/.test(first.text) && bands.some(({ lines }) =>
      lines[0]!.every((t) => !/\s/.test(t.text)) && lines[0]!.length === 1))) return;
  if (first.tokens[0]?.rtl) bands.reverse();
  return { stop, passages: bands.map(({ lines }) => ({
    text: lines.map((row) => markdownInline(inlines(row)).trim()).join('  \n'),
    mark: markOf(sheet, lines.flat(), 'Check the reading order of these side-by-side lines.'),
  })) };
}

/** Repeated values in an unlabelled table are data. Only consider dropping a repeated
 * first line when several columns have plausible headings and the body is different. */
function tableLabels(cells: Fragment[][][], width: number): Passage['labels'] {
  const header = cells[0]!;
  const labels = header.filter((cell) => cell.some((t) => /\p{L}/u.test(t.text)));
  if (labels.length < 2) return;
  const emphasized = header.every((cell) => cell.every((t) => t.bold));
  if (!emphasized && (header.some((cell) => cell.some((t) => /\d/.test(t.text))) ||
    !cells.slice(1, 5).some((row) => row.some((cell) => cell.some((t) => /\d/.test(t.text)))))) return;
  const at = header.map((cell) => {
    if (!cell.length) return -1;
    const box = bounds(cell);
    return (box.x + box.width / 2) / width;
  });
  return { at, rows: cells.length };
}

/** Infer a sparse row from the edges of a more complete row. This also handles a blank corner heading. */
function alignRow(row: Row, columns: Box[]): Fragment[][] | undefined {
  const cells = columns.map((): Fragment[] => []);
  let start = 0;
  for (const [i, cell] of row.cells.entries()) {
    const box = bounds(cell);
    let best = -1, distance = row.size * 0.8;
    for (let j = start; j <= columns.length - (row.cells.length - i); j++) {
      const column = columns[j]!;
      const left = column.x - box.x, end = right(column) - right(box);
      const diff = Math.min(Math.abs(left), Math.abs(end), Math.abs(left + end) / 2);
      if (diff < distance) { distance = diff; best = j; }
    }
    if (best < 0) return;
    cells[best] = cell.slice();
    start = best + 1;
  }
  return cells;
}

function spacedTable(rows: Row[], from: number, sheet: Sheet) {
  const header = rows[from]!;
  const second = rows[from + 1];
  if (!second || header.table || header.cells.length < 2 || marker.test(header.text) || header.tokens.every((t) => t.code)) return;
  // A printed link broken at the line boundary can look like several
  // perfectly aligned cells when a paragraph is fully justified.
  const link = header.tokens.at(-1)?.href;
  if (link && link === second.tokens[0]?.href) return;
  const full = second.cells.length === header.cells.length + 1 ? second : header;
  if (full.cells.length > 32) return;
  const columns = full.cells.map(bounds);
  const cells: Fragment[][][] = [];
  let stop = from;
  for (; stop < rows.length && cells.length * columns.length < 100_000; stop++) {
    const row = rows[stop]!;
    if (row.table || marker.test(row.text) || row.cells.length > columns.length ||
      stop > from && row.baseline - rows[stop - 1]!.baseline > header.size * (sheet.recognized ? 3.65 : 2.7)) break;
    const aligned = alignRow(row, columns);
    if (!aligned) break;
    if (row.cells.length === 1) {
      // A printed column rule is good evidence. On a scan, accept an indented continuation between
      // aligned rows too. Never consume a caption or a paragraph after the last row this way.
      const index = aligned.findIndex((column) => column.length);
      const prior = cells.at(-1)?.[index];
      const next = rows[stop + 1];
      const wrapped = sheet.recognized && index > 0 && next && next.cells.length >= Math.max(2, columns.length / 2) &&
        next.baseline - row.baseline < 3.65 * header.size && alignRow(next, columns);
      if (!prior?.length || cells.length < 2 || row.baseline - rows[stop - 1]!.baseline > header.size * 1.65 ||
        !wrapped && !sheet.verticals?.some((v) => Math.abs(v.x - row.x) < row.size * 2 && v.x < row.x && v.y < row.baseline && v.y + v.height > row.y + row.height / 2)) break;
      prior.push(...row.tokens);
    } else if (row.cells.length >= columns.length / 2) cells.push(aligned);
    else break;
  }
  if (cells.length < 2 || cells.length === 2 && columns.length === 2 &&
    (sheet.recognized || !header.tokens[0]!.bold && !/\d/.test(second.text))) return;
  return { cells, stop };
}

function mathRuns(tokens: Fragment[], sheet: Sheet): Fragment[] {
  const result: Fragment[] = [];
  for (let i = 0; i < tokens.length;) {
    if (!tokens[i]!.mathFont || /^[•∙●▪◦‣∗{}]$/.test(tokens[i]!.text)) { result.push(tokens[i++]!); continue; }
    const first = i++;
    while (i < tokens.length && tokens[i]!.mathFont) i++;
    const run = tokens.slice(first, i);
    result.push(replace(run, { math: equation(run, sheet.rules) }));
  }
  return result;
}

function heading(row: Row, size: number, levels: number[]): number | undefined {
  // Taller descenders alone can inflate an OCR line. Preserve a clear leading title.
  if (row.tokens[0]?.ocrParagraph && row.size !== levels[0] && row.size < size * 1.35) return;
  if (row.text.length > 160 || row.tokens.every((t) => t.code) || /@[\w-]+\.|^(?:figure|fig\.|table)\s+\d+/i.test(row.text) ||
    (row.text.match(/[,∗]/g)?.length ?? 0) >= 3) return;
  if (marker.test(row.text) && !(row.size > size * 1.17 || /^\d+\.\s/.test(row.text) && row.tokens.every((t) => t.bold))) return;
  const section = /^((?:\d+|[A-Z])(?:\.\d+){1,4})\.?\s+\p{L}/u.exec(row.text);
  if (section && row.tokens.every((t) => t.bold)) return Math.min(6, section[1]!.split('.').length + 1);
  if (row.size < size * 1.4 && row.text.length > 87 && !row.tokens[0]?.bold) return;
  if (row.size > size * 1.17) return Math.max(1, Math.min(6, levels.indexOf(row.size) + 1));
  if (row.size >= size && row.tokens.every((t) => t.bold) && row.text.length < 85 && !/[.!?]$/.test(row.text)) return 2;
}

/** End-of-page text in smaller type with a matching raised number in the body. */
function notes(rows: Row[], sheet: Sheet, size: number): Map<Row, string> {
  const notes = new Map<Row, string>();
  const indices = new Map<string, Fragment>();
  for (const row of rows) {
    const named = row.symbolNote ?? row.tokens[0]?.definition;
    if (named) { notes.set(row, named); continue; }
    if (row.baseline / sheet.height > 0.7 && row.size <= size * 0.92) {
      const first = row.tokens[0]!;
      // TeX places a raised label directly against the first word of the note.
      const number = numberNote.exec(row.text)?.[1] ?? (first.size < row.size * 0.85 &&
        first.baseline < row.baseline - row.size * 0.1 && /^\d{1,3}$/.test(first.text) ? first.text : undefined);
      const ref = number && indices.get(number);
      if (ref) {
        const id = `p${sheet.page}-${number}`;
        notes.set(row, id);
        ref.replacement = { note: id };
        indices.delete(number!);
      }
    }
    for (const token of row.tokens) {
      if (!token.replacement && /^\d{1,3}$/.test(token.text) && token.size < row.size * 0.85 && token.baseline < row.baseline - row.size * 0.1) indices.set(token.text, token);
    }
  }
  return notes;
}

/** Words in short, fully justified lines can be further apart than cells in a table. Only
 * continue through those gaps within the same OCR paragraph, and never through numeric cells. */
function justified(row: Row, other: Row) {
  if (row.cells.length <= 1) return true;
  const paragraph = other.tokens[0]?.ocrParagraph;
  return !!paragraph && row.tokens.length >= 3 && row.tokens.every((word, i) =>
    word.ocrParagraph === paragraph && /\p{L}/u.test(word.text) && (!i || gap(row.tokens[i - 1]!, word) < row.size * 1.7));
}

function paragraphs(rows: Row[], sheet: Sheet, body: number, levels: number[]): Passage[] {
  const out: Passage[] = [];
  const footnotes = notes(rows, sheet, body);
  const listLevels: { x: number; padding: number }[] = [];
  function indent(first: Row, marker: string): string {
    const x = first.x;
    const prev = out.at(-1);
    if (prev?.kind !== 'list' || first.y - (prev.mark.y + prev.mark.height) * sheet.height > first.size * 1.2) listLevels.length = 0;
    while (listLevels.length && x < listLevels.at(-1)!.x + first.size * 1.1) listLevels.pop();
    const padding = listLevels.reduce((sum, level) => sum + level.padding, 0);
    if (listLevels.length < 8) listLevels.push({ x, padding: marker.length });
    return ' '.repeat(padding);
  }
  const table = (from: number, to: number, cells: Fragment[][][]) => {
    const lines = rows.slice(from, to);
    const data = cells.map((row, i) => row.map((cell) => inlines(cell, i === 0)));
    out.push({
      text: markdownBlock({ kind: 'table', rows: data, align: cellsAligned(cells) }),
      mark: markOf(sheet, lines, 'Check this table inferred from column spacing.'), kind: 'table', grid: { cells },
      labels: tableLabels(cells, sheet.width),
    });
  };
  for (let i = 0; i < rows.length;) {
    const first = rows[i]!;
    if (first.table) { out.push(first.table); i++; continue; }
    const pair = pairedBlocks(rows, i, sheet);
    if (pair) { out.push(...pair.passages); i = pair.stop; continue; }
    const grid = spacedTable(rows, i, sheet);
    if (grid) { table(i, grid.stop, grid.cells); i = grid.stop; continue; }
    const level = heading(first, body, levels);
    const bullet = level ? null : marker.exec(first.text);
    const footnote = footnotes.get(first);
    const code = first.tokens.every((token) => token.code);
    const numbered = first.tokens.length > 1 && /^\(\d+(?:\.\d+)*[a-z]?\)$/.test(first.tokens.at(-1)!.text) &&
      first.tokens.slice(0, -1).every((t) => t.mathFont);
    const equationLine = !code && (numbered || first.tokens.every((t) => t.mathFont) || (first.x > sheet.width * 0.2 && /[=≈≤≥]/.test(first.text) && first.text.length < 64));
    const group = [first];
    i++;
    if (level) {
      // Numbered headings often wrap with a hanging indent. A short last line
      // can end in a period, which would otherwise disqualify it as a heading.
      const label = first.tokens[0]!;
      const hanging = /^(?:[A-Z]|\d+)(?:\.\d+)*\.?$/.test(label.text.trim()) && label.bold && first.tokens[1]?.bold
        ? first.tokens[1].x : undefined;
      const title = centered(first, sheet.width);
      while (i < rows.length && group.length < 3) {
        const row = rows[i]!;
        if (row.table || row.size !== first.size || row.baseline - group.at(-1)!.baseline > first.size * 1.38) break;
        const wrapped = hanging !== undefined && Math.abs(hanging - row.x) < first.size * 0.4 &&
          row.tokens.every((t) => t.bold) && !/^(?:\d+|[A-Z]\.\d+)\.?\s/u.test(row.text);
        if (!wrapped && !(title && centered(row, sheet.width) && heading(row, body, levels) === level)) break;
        group.push(row);
        i++;
      }
    } else if (!level && !equationLine) {
      while (i < rows.length) {
        const last = group.at(-1)!, row = rows[i]!;
        if (row.table || row.baseline - last.baseline > first.size * (sheet.recognized ? 1.95 : 1.65) ||
          sheet.recognized && (!justified(last, row) || !justified(row, last)) ||
          Math.abs(row.size - first.size) > first.size * 0.15 ||
          taskBox(sheet, row.tokens[0]) || taskMarker([{ text: row.text }]) ||
          heading(row, body, levels) || marker.test(row.text) || footnotes.has(row) || spacedTable(rows, i, sheet) ||
          row.tokens.every((token) => token.code) !== code || row.tokens.every((t) => t.mathFont)) break;
        const indent = row.x - first.x;
        if (!code && (bullet ? indent < first.size * 0.35 || indent > first.size * 4 : Math.abs(indent) > first.size * 1.5)) break;
        if (!code && !bullet && !footnote && /[.!?。؟:]["'“”’»)]?$/.test(last.text) && (last.width < row.width * 0.84 || indent > first.size)) break;
        group.push(row);
        i++;
      }
    }
    const tokens = group.flatMap((row) => row.tokens);
    if (code && (group.length > 1 || first.text.length > 24 || /[{}();]/.test(first.text))) {
      out.push({ text: markdownBlock({ kind: 'code', text: codeText(tokens) }), mark: markOf(sheet, tokens, 'Check the inferred code block.') });
      continue;
    }
    if (equationLine) {
      out.push({ text: markdownBlock({ kind: 'math', tex: equation(tokens, sheet.rules) }), mark: markOf(sheet, tokens, 'Check the inferred formula.') });
      continue;
    }
    const content: Inline[] = inlines(mathRuns(first.symbolNote ? tokens.slice(1) : tokens, sheet), !!level);
    const box = taskBox(sheet, first.tokens[0]);
    const task = taskMarker(content);
    if (task || box) {
      out.push({
        text: indent(first, '- ') + ((task?.checked ?? box?.checked) ? '- [x] ' : '- [ ] ') + markdownInline(task?.body ?? content),
        mark: markOf(sheet, box ? [box, ...tokens] : tokens, 'Check the inferred checkbox state.'), kind: 'list',
      });
      continue;
    }
    let issue = content.some((run) => 'math' in run) ? 'Check the inferred formula.' :
      content.some((run) => 'note' in run) ? 'Check the footnote and its reference.' : undefined;
    let text = markdownBlock({ kind: 'paragraph', content, level });
    let kind: Passage['kind'] = level ? undefined : 'paragraph';
    if (bullet || footnote) {
      const prefix = first.symbolNote ? null : /^(?:\d+[.)]?|[•∙●▪◦‣–—☐☑☒-])\s*/.exec(plain(content));
      const cut = markdownInline(prefix ? skipText(content, prefix[0].length) : content).trim();
      if (footnote) {
        text = `[^${footnote}]: ${cut}`;
        issue = 'Check the inferred footnote.';
        kind = 'note';
      } else {
        const mark = bullet![1] ? bullet![1] + '. ' : bullet![2] ? (bullet![2] === '☐' ? '- [ ] ' : '- [x] ') : '- ';
        text = indent(first, mark) + mark + cut;
        kind = 'list';
      }
    }
    if (text) out.push({ text, mark: markOf(sheet, tokens, issue), kind, heading: level && !kind ? plain(content) : undefined });
  }
  return out;
}

export function layout(sheet: Sheet, repeated: Set<string>, body: number, levels: number[]): Passage[] {
  const tables = ruledTables(sheet);
  tables.push(...openTables(sheet, tables));
  const inside = new Set(tables.flatMap((table) => table.tokens));
  // Typeset papers often carry a long vertical identifier down a margin.
  // Preserve it separately, instead of splicing it into a sentence mid-page.
  const margin = sheet.fragments.filter((t) => t.vertical && t.height > sheet.height * 0.14 &&
    (right(t) < sheet.width * 0.14 || t.x > sheet.width * 0.86) && !inside.has(t));
  for (const token of margin) inside.add(token);
  const rows = rowsOf(groupMath(sheet.fragments.filter((t) => !inside.has(t)), sheet.rules)).filter((row, i, all) => {
    const key = edgeKey(sheet, row);
    if (!key) return true;
    if (/^bottom:(?:page\s*)?#(?:\s*(?:\/|of)\s*#)?$/i.test(key)) return false;
    if (!repeated.has(key)) return true;
    if (sheet.page === 1 && key.startsWith('top:') && row.tokens.some((t) => t.size > body * 1.24 && /\p{L}/u.test(t.text))) return true;
    // Let aligned column headings reach the table parser. It needs the labels to
    // distinguish a repeating header from the first record on each page.
    if (row.cells.length < 2 || row.cells.length > 32) return false;
    const cells = row.cells.map(bounds);
    return [all[i - 1], all[i + 1]].some((other) => other && other.cells.length >= 2 &&
      Math.abs(other.baseline - row.baseline) < row.size * 2.5 && alignRow(other, cells));
  });
  if (sheet.bullets?.length && sheet.bullets.length * rows.length < 1_000_000) {
    for (const [i, row] of rows.entries()) {
      const first = row.tokens[0]!;
      if (marker.test(row.text) || first.rtl) continue;
      const dot = sheet.bullets.find((b) => b.width > row.size * 0.12 && b.width < row.size * 0.54 &&
        row.x - right(b) > row.size * 0.15 && row.x - right(b) < row.size * 1.3 &&
        Math.abs(b.y + b.height / 2 - row.baseline + row.size * 0.32) < row.size * 0.18);
      if (dot) rows[i] = rowOf([{ ...dot, text: '•', baseline: row.baseline, size: row.size }, ...row.tokens]);
    }
  }
  const order = new Map<Fragment, number>();
  if (tables.length) sheet.fragments.forEach((token, i) => order.set(token, i));
  for (const { tokens, box, cells, xs, ys, partial } of tables) {
    const data = cells.map((row, i) => row.map((cell) => {
      // Read math in the original paint order. Superscripts can otherwise land
      // beside a neighbouring header printed between the two baselines.
      if (cell.some((t) => t.mathFont)) cell.sort((a, b) => order.get(a)! - order.get(b)!);
      const ordered = rowsOf(groupMath(cell, sheet.rules)).flatMap((r) => r.tokens);
      return inlines(mathRuns(ordered, sheet), i === 0);
    }));
    const text = markdownBlock({ kind: 'table', rows: data, align: cellsAligned(partial ? cells.slice(1) : cells) });
    const issue = partial ? 'Check the inferred columns, grouped headers and blank cells.' : 'Check the cells and header of this ruled table.';
    const table: Passage = { text, mark: markOf(sheet, [box], issue),
      kind: 'table', grid: { cells, xs, ys, partial }, labels: tableLabels(cells, sheet.width) };
    rows.push({ ...box, tokens, cells: [], text, size: body, baseline: box.y, table });
  }
  if (tables.length) rows.sort((a, b) => a.baseline - b.baseline);
  const authors = byline(rows, sheet, body);
  const groups = columns(authors ? rows.slice(authors.stop) : rows, sheet.width, body);
  const out: Passage[] = [];
  if (authors) {
    if (authors.notice) out.push(authors.notice);
    out.push(...paragraphs(rows.slice(authors.notice ? authors.title : 0, authors.start), sheet, body, levels), ...authors.people);
  }
  for (const group of groups) out.push(...paragraphs(group, sheet, body, levels));
  for (const t of margin) out.push({
    text: markdownBlock({ kind: 'paragraph', content: inlines([t]) }),
    mark: markOf(sheet, [t], 'Check the vertical margin text.'),
  });
  if (groups.length > 1 && out.length) {
    sheet.warnings.push('Check the reading order of the columns.');
    out[0]!.mark.issue ??= 'Check the reading order of the columns.';
  }
  for (const figure of sheet.figures) {
    const block = picture(sheet, figure);
    if (!block) continue;
    const i = out.findIndex((passage) => passage.mark.y > block.mark.y && (groups.length === 1 || Math.abs(passage.mark.x - block.mark.x) < 0.4));
    out.splice(i === -1 ? out.length : i, 0, block);
  }
  return out;
}
