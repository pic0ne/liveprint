import { frontMatter } from '../rich';
import type { PageMark } from '../../doc';
import { MAX_TABLE_CELLS } from '../../markdown/structure';
import { check, encode, MAX_TEXT } from '../limits';
import { originalBox } from '../ocr/scan';
import { REDACTION_WARNING } from './annotations';
import { linkAnswers } from './forms';
import { commonSize, markOf, type Passage, type Sheet } from './geometry';
import { layout, runningLines } from './layout';
import { connectSections, pairNotes } from './links';
import type { ReadOptions } from './reconstruct';
import { linkRows, type TableStart } from './rowLinks';
import { tagged } from './tagged';

export interface Reconstruction {
  text: string;
  hasTables: boolean;
  marks: PageMark[];
  positions: Uint32Array;
  notes: string[];
}

/** Some tagged tables break within a row. Both pages then refer to the same TR among the same set of rows.
 * The Markdown renderer escapes all literal pipes in cells, so these separators are unambiguous. */
function joinSplitRow(text: string, previous: Passage, block: Passage) {
  const a = previous.tableRows, b = block.tableRows;
  if (!a || !b || previous.mark.page + 1 !== block.mark.page || a.total !== b.total || a.last !== b.first || b.first < 1) return;
  const start = text.lastIndexOf('\n') + 1;
  const lines = block.text.split('\n');
  const before = text.slice(start + 2, -2).split(' | ');
  const after = lines[0]!.slice(2, -2).split(' | ');
  if (before.length !== after.length || before.every((cell) => /^:?-+:?$/.test(cell))) return;
  let position = -1;
  let row = '| ';
  for (const [i, left] of before.entries()) {
    const right = after[i]!;
    row += left;
    if (left && right) row += ' ';
    if (right && position < 0) position = start + row.length;
    row += right + (i + 1 === before.length ? ' |' : ' | ');
  }
  if (position < 0) return;
  return { text: text.slice(0, start) + [row, ...lines.slice(2)].join('\n'), position };
}

/** Retain the locations of uncertain words, including re-read cells. Map their ink independently
 * of the passage so a tilted or sideways scan still points at the exact printed word. */
function reviewScan(sheet: Sheet, passages: Passage[]) {
  const words = sheet.fragments.filter((t) => t.uncertain).slice(0, 96).map((token) => {
    const { x, y, width, height } = markOf(sheet, [token]);
    return { text: token.text, x: x + width / 2, y: y + height / 2, box: { x, y, width, height } };
  });
  for (const { mark, kind } of passages) {
    const weak = words.filter(({ x, y }) => x >= mark.x && x <= mark.x + mark.width && y >= mark.y && y <= mark.y + mark.height).slice(0, 16);
    if (sheet.rotation?.angle) {
      const { x, y, width, height } = mark;
      mark.upright = { x, y, width, height, angle: sheet.rotation.angle };
      Object.assign(mark, originalBox(mark, sheet.rotation));
    }
    mark.recognized = true;
    if (kind === 'figure') continue;
    if (weak.length) {
      mark.uncertain = weak.map(({ box }) => sheet.rotation ? originalBox(box, sheet.rotation) : box);
      const sample = weak.slice(0, 3).map(({ text }) => `“${text.slice(0, 32)}”`).join(', ');
      mark.issue = `Check ${sample}${weak.length > 3 ? ' and other marked words' : ''}. ${mark.issue ?? ''}`.trimEnd();
    }
    mark.issue = 'Recognized text. ' + (mark.issue ?? 'Check it against the scan.');
  }
}

/** Printers often supply the OS locale even for a document written in another script.
 * Decline an obvious mismatch, without guessing a language from particular words. */
function matchesScript(sheets: Sheet[], language: string): boolean {
  const script = new Intl.Locale(language).maximize().script;
  if (!script) return true;
  let matches: RegExp;
  try {
    matches = script === 'Jpan' ? /[\p{scx=Hani}\p{scx=Hira}\p{scx=Kana}]/u :
      script === 'Kore' ? /[\p{scx=Hani}\p{scx=Hang}]/u :
      /^(Hant|Hans|Hanb)$/.test(script) ? /[\p{scx=Hani}\p{scx=Bopo}]/u :
      new RegExp(`\\p{scx=${script}}`, 'u');
  } catch { return true; }
  let letters = 0, same = 0, seen = 0;
  sample: for (const sheet of sheets) {
    for (const { text } of sheet.fragments) {
      for (const char of text) {
        if (++seen > 4096) break sample;
        if (!/\p{L}/u.test(char)) continue;
        letters++;
        if (matches.test(char)) same++;
      }
    }
  }
  return letters < 32 || same * 8 >= letters;
}

function* sections(sheets: Sheet[], keepPages: boolean): Generator<number, Reconstruction> {
  pairNotes(sheets);
  const untagged = sheets.filter((sheet) => !sheet.tree);
  const repeated = runningLines(untagged);
  const fragments = untagged.flatMap((sheet) => sheet.fragments.filter((t) => !t.vertical));
  const body = commonSize(fragments);
  const levels = [...new Set(fragments.map((t) => Math.round(t.size * 2) / 2).filter((size) => size > body * 1.17))].sort((a, b) => b - a);
  const passages: Passage[] = [];
  const notes = new Set<string>();
  const first = sheets[0];
  if (first?.language && !matchesScript(sheets, first.language)) {
    notes.add(`The PDF’s language tag (${first.language}) did not match the printed script and was omitted.`);
    first.language = undefined;
  }
  const scans: number[] = [];
  function read(sheet: Sheet): Passage[] {
    if (sheet.tree) {
      try {
        const page = tagged(sheet);
        if (page.length) return page;
      }
      catch { sheet.warnings.push('This page has a complex structure. Check its reading order and table cells.'); }
    }
    return layout(sheet, repeated, sheet.tree ? commonSize(sheet.fragments) : body, levels);
  }
  const pages = new Map<Sheet, Passage[]>();
  for (const sheet of sheets) {
    pages.set(sheet, read(sheet));
    yield sheet.page;
  }
  for (const sheet of connectSections(pages)) {
    pages.set(sheet, read(sheet));
    yield sheet.page;
  }
  for (const [sheet, page] of pages) {
    if (sheet.recognized) {
      notes.add('Scanned text was recognized on this device. Check the original for pictures, symbols and mistakes.');
      reviewScan(sheet, page);
    }
    if (sheet.scan) {
      scans.push(sheet.page);
      if (sheet.visual && page[0]) page[0].mark.issue = 'Page kept as an image. Use Capture to transcribe a region.';
    }
    for (const reason of sheet.warnings) {
      notes.add(reason);
      if (sheet.scan && page[0]) page[0].mark.issue = reason;
      else if (page[0]) page[0].mark.issue ??= reason;
    }
    if (!page.length) notes.add(`No editable content found on page ${sheet.page}.`);
    const linked = linkAnswers(sheet, page);
    if (sheet.omitted?.length) {
      const notice = 'Some covered or invisible text was omitted. Check this page before sharing.';
      notes.add(notice);
      if (sheet.scan || sheet.recognized) {
        if (linked[0]) linked[0].mark.issue ??= notice;
      } else {
        const mark = markOf(sheet, [sheet.omitted[0]!], notice);
        const index = linked.findIndex((entry) => entry.mark.y + entry.mark.height > mark.y);
        // Keep a correction target even when the covered text was the only content on its line.
        linked.splice(index < 0 ? linked.length : index, 0, { text: '', mark });
      }
    }
    if (sheet.redactions?.length) {
      notes.add(REDACTION_WARNING);
      if (sheet.scan || sheet.recognized) {
        if (linked[0]) linked[0].mark.issue = REDACTION_WARNING;
      } else {
        for (const area of sheet.redactions) {
          const mark = markOf(sheet, [area], REDACTION_WARNING);
          const index = linked.findIndex((entry) => entry.mark.y > mark.y);
          linked.splice(index < 0 ? linked.length : index, 0, { text: '\\[Marked for redaction\\]', mark });
        }
      }
    }
    passages.push(...linked);
  }
  if (sheets.some((sheet) => sheet.visual)) notes.add('Only rendered page images were used. The PDF text layer was ignored.');
  if (scans.length) notes.add(`Kept ${scans.length === 1 ? 'page' : 'pages'} ${scans.join(', ')} as ${scans.length === 1 ? 'an image' : 'images'}.`);
  const language = first?.language;
  let text = language && !first?.scan && passages.length && passages[0]?.kind !== 'metadata' ? frontMatter({ language }) : '';
  const marks: PageMark[] = [], positions: number[] = [];
  const byPage = new Map(sheets.map((sheet) => [sheet.page, sheet]));
  let linkBudget = MAX_TABLE_CELLS;
  const record = (block: Passage, start: number, mode: TableStart) => {
    marks.push(block.mark);
    positions.push(start);
    if (!block.grid || (linkBudget -= block.grid.cells.reduce((n, row) => n + row.length, 0)) < 0) return;
    linkRows(byPage.get(block.mark.page)!, block.grid, text, start, mode, marks, positions);
  };
  // Move definitions to the end and join table and list continuations across page breaks.
  let previous: Passage | undefined;
  let contents = false;
  let header: string | undefined;
  let inferredRows = 0;
  for (const block of [...passages.filter((p) => p.kind !== 'note'), ...passages.filter((p) => p.kind === 'note')]) {
    if (!block.text) {
      marks.push(block.mark);
      positions.push(text.length);
      continue;
    }
    if (block.kind === 'toc') {
      if (contents) continue;
      contents = true;
    }
    const pageBreak = keepPages && previous && previous.mark.page !== block.mark.page && block.kind !== 'note';
    const a = previous?.tableRows;
    const b = block.tableRows;
    const continuation = a && b && previous!.mark.page + 1 === block.mark.page && a.columns === b.columns &&
      (a.ref && b.ref ? a.ref === b.ref && !b.header : block.kind === 'table-row' && a.total === b.total);
    const labels = block.labels, prior = previous?.labels;
    if (labels && prior && previous && !pageBreak && previous.mark.page + 1 === block.mark.page &&
      previous.mark.y + previous.mark.height >= 0.74 && block.mark.y <= 0.24 &&
      header === block.text.split('\n', 1)[0] && labels.at.length === prior.at.length &&
      labels.at.every((center, i) => Math.abs(center - prior.at[i]!) < 0.018) &&
      (inferredRows + labels.rows - 1) * labels.at.length <= MAX_TABLE_CELLS) {
      // Keep the new page independently reviewable. Clicking its table goes to its first data row.
      notes.add('Tables with matching headings were joined across pages. Check their boundaries.');
      const start = text.length + 1;
      text += '\n' + block.text.split('\n').slice(2).join('\n');
      record(block, start, 'repeated');
      inferredRows += labels.rows - 1;
      previous = block;
      yield block.mark.page;
      continue;
    }
    inferredRows = labels?.rows ?? 0;
    if (block.kind === 'table' && !continuation) header = block.text.split('\n', 1)[0];
    else if (!continuation) header = undefined;
    if (pageBreak) text += '\n\n[[pagebreak]]';
    const joined = continuation && previous && !pageBreak && joinSplitRow(text, previous, block);
    if (joined) {
      text = joined.text;
      record(block, Math.max(positions.at(-1) ?? 0, joined.position), 'split');
      previous = block;
      continue;
    }
    const tight = !pageBreak && (continuation || (block.kind === 'list' && previous?.kind === 'list'));
    let content = block.text;
    let mode: TableStart = 'header';
    if (block.kind === 'table-row' || continuation) {
      // The first row on a continuation page is data. If a range starts mid-table,
      // retain it below an empty header instead of silently turning it into labels.
      const lines = content.split('\n');
      const divider = lines.splice(1, 1)[0]!;
      mode = 'data';
      if (!continuation || pageBreak) {
        mode = 'added';
        const empty = divider.replace(/:?-+:?/g, '');
        lines.unshift(header ?? empty, divider);
        if (!header) notes.add('A table starts before the selected rows. Check its empty column headings.');
        if (pageBreak && continuation && previous?.tableRows?.last === block.tableRows?.first) {
          block.mark.issue = 'This table continues from the previous page. Check for a split row.';
        }
      }
      content = lines.join('\n');
    }
    if (text) text += tight ? '\n' : '\n\n';
    const start = text.length;
    text += content;
    record(block, start, mode);
    if (block.grid) yield block.mark.page;
    previous = block;
  }
  check(text.length > 0, 'No readable content was found in the selected pages.');
  check(encode(text).length <= MAX_TEXT, 'This reconstruction is too long. Try a smaller page range.');
  const issues = marks.filter((mark) => mark.issue).length;
  if (issues) notes.add(`${issues} ${issues === 1 ? 'passage needs' : 'passages need'} a closer look. Use Next check to review them.`);
  return { text: text + '\n', hasTables: passages.some((p) => p.kind === 'table'),
    marks, positions: new Uint32Array(positions), notes: [...notes] };
}

export function assemble(sheets: Sheet[], keepPages = false): Reconstruction {
  const reader = sections(sheets, keepPages);
  while (true) {
    const result = reader.next();
    if (result.done) return result.value;
  }
}

export async function assemblePages(sheets: Sheet[], { keepPages, signal, progress }: ReadOptions) {
  const reader = sections(sheets, !!keepPages);
  let start = performance.now();
  while (true) {
    signal.throwIfAborted();
    const result = reader.next();
    if (result.done) return result.value;
    if (performance.now() - start < 12) continue;
    progress(`Reconstructing page ${result.value}…`);
    await new Promise((resolve) => setTimeout(resolve, 0));
    start = performance.now();
  }
}
