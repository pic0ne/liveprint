import { contentsTitle } from '../labels';
import { Grid } from '../convert';
import { type Alignment, frontMatter, type Inline, markdownBlock, markdownInline, plain, skipText, taskMarker } from '../rich';
import { type Box, bounds, commonSize, descendants, type Figure, type Fragment, inlines, markOf, type Passage, replace, right, type Sheet, type Tag, taskBox } from './geometry';
import { equation } from './math';

const MATH = 'Check the inferred formula against the original.';
const TABLE = 'Check cell boundaries and column alignment.';
const NOTE = 'Check the footnote and its reference.';
const TASK = 'Check the inferred checkbox state.';
const IMAGE = 'Check the cropped figure and its description.';

function inlineIssue(content: Inline[]) {
  if (content.some((run) => 'image' in run)) return IMAGE;
  if (content.some((run) => 'math' in run)) return MATH;
  if (content.some((run) => 'note' in run)) return NOTE;
}

/** Match complete visible lines before considering a property. A file's hidden author or save date is never enough. */
function titleBlock(sheet: Sheet, nodes: Tag[]) {
  const { title, author } = sheet;
  if (!title) return;
  const names = author?.split(', ').filter(Boolean) ?? [];
  const printed = new Set([author, names.join(' '), [...names.slice(0, -1), names.at(-1)].join(', ').replace(/, ([^,]+)$/, ' and $1')]);
  const iso = /^D:(\d{4})(\d\d)(\d\d)/.exec(sheet.date ?? '');
  const date = iso?.slice(1).join('-');
  const dates = new Set<string>();
  if (date && Number.isFinite(Date.parse(date))) {
    dates.add(date);
    for (const locale of ['en-GB', 'en-US']) dates.add(new Date(date).toLocaleDateString(locale, { dateStyle: 'long', timeZone: 'UTC' }));
  }
  const tokens: Fragment[] = [];
  let match: { count: number; text: string; boxes: Fragment[] } | undefined;
  for (const [i, node] of nodes.slice(0, 3).entries()) {
    if (!/^(Span|Title|P)$/.test(node.role) || node.fragments.length > 200) break;
    tokens.push(...node.fragments);
    const visible = plain(inlines(tokens, true)).trim().replace(/\s+/g, ' ');
    if (visible !== title && !visible.startsWith(title + ' ')) continue;
    let tail = visible.slice(title.length).trim();
    const visibleDate = [...dates].find((d) => tail === d || tail.endsWith(' ' + d));
    if (visibleDate) tail = tail.slice(0, -visibleDate.length).replace(/\s*·?\s*$/, '');
    if (tail && !printed.has(tail)) continue;
    const text = frontMatter({ title, language: sheet.language, authors: tail ? names : undefined, date: visibleDate ? date : undefined });
    match = { count: i + 1, text, boxes: tokens.slice() };
  }
  return match;
}

/** Some writers wrap a display equation in one or more paragraphs or spans. */
export function standaloneFormula(node: Tag): Tag | undefined {
  if (!node.fragments.length) return;
  if (node.role === 'Formula') return node;
  if (node.role !== 'P' && node.role !== 'Span') return;
  const child = node.children.find((c) => c.fragments.length === node.fragments.length);
  return child && standaloneFormula(child);
}

export function cellsAligned(cells: Fragment[][][]): Alignment[] {
  return (cells[0] ?? []).map((_, i) => {
    const boxes = cells.flatMap((row) => row[i]?.length ? [bounds(row[i]!)] : []);
    if (boxes.length < 2) return 'left';
    const spread = (values: number[]) => Math.max(...values) - Math.min(...values);
    const left = spread(boxes.map((box) => box.x));
    if (left < 1.5) return 'left';
    const end = spread(boxes.map(right));
    const middle = spread(boxes.map((box) => box.x + box.width / 2));
    if (Math.min(end, middle) > Math.max(2, left / 4)) return 'left';
    return middle < end ? 'center' : 'right';
  });
}

/** Marked text for a piece of code often has one span per token. Indentation is sometimes only a position. */
export function codeText(fragments: Fragment[]): string {
  const box = bounds(fragments);
  const widths = fragments.filter((f) => f.width && f.text.length).map((f) => f.width / [...f.text].length).sort((a, b) => a - b);
  const cell = widths[Math.floor(widths.length / 2)] || 6;
  let previous: Fragment | undefined;
  let line = '';
  const lines: string[] = [];
  for (const fragment of fragments) {
    if (previous && Math.abs(fragment.baseline - previous.baseline) > previous.size * 0.6) {
      lines.push(line);
      line = '';
    }
    const indent = Math.round((fragment.x - box.x) / cell);
    line += ' '.repeat(Math.min(160, Math.max(0, indent - line.length))) + fragment.text;
    previous = fragment;
  }
  return [...lines, line].join('\n');
}

export function picture(sheet: Sheet, figure: Figure): Passage | null {
  if (!figure.path) return null;
  const alt = figure.alt ?? `Figure on page ${sheet.page}`;
  const issue = figure.pageImage ? 'No usable text layer. This page was kept as an image.'
    : figure.diagram ? 'Diagram kept as one image. Check the crop, labels and description.'
    : figure.equation ? 'Complex formula kept as an image. Transcribe it here if needed.' : IMAGE;
  const mark = markOf(sheet, [figure], issue);
  if (figure.pageImage) mark.scan = figure.path;
  return { kind: 'figure', text: markdownInline([{ image: figure.path, alt }]), mark };
}

/** Follow logical reading order and roles when the PDF gives them. Layout heuristics are the fallback. */
export function tagged(sheet: Sheet): Passage[] {
  const root = sheet.tree!;
  const passages: Passage[] = [];
  const reported = new Set<Figure>();
  const visible = (tag: Tag) => tag.fragments.length > 0 ||
    (sheet.figures.length > 0 && descendants(tag, 'Figure').some((n) => n.figures.some((f) => f.path)));
  const noteIds = new Map<string, string>();
  const allNotes = descendants(root, 'Note').filter(visible);
  const label = (tag: Tag) => tag.fragments.map((t) => t.text).join('').normalize('NFKC').replace(/[.)]$/, '').trim();
  for (const [i, note] of allNotes.entries()) {
    const marker = note.children.find((n) => n.role === 'Lbl');
    const key = marker && label(marker);
    if (key) noteIds.set(key, note.noteKey ?? `p${sheet.page}-${i + 1}`);
  }
  const bodySize = commonSize(sheet.fragments);
  function emit(text: string, boxes: Box[], issue?: string, kind?: Passage['kind'], heading?: string): void {
    if (text.trim()) passages.push({ text: text.trim(), mark: markOf(sheet, boxes, issue), kind, heading });
  }

  function spans(tag: Tag): Fragment[] {
    if (tag.role === 'Note') return [];
    if (tag.role === 'Figure') {
      const images: Fragment[] = [];
      for (const figure of tag.figures) {
        if (!figure.path || reported.has(figure)) continue;
        reported.add(figure);
        const alt = figure.alt ?? `Figure on page ${sheet.page}`;
        images.push({
          ...figure, text: '', size: bodySize, baseline: figure.y + figure.height,
          replacement: { image: figure.path, alt },
        });
      }
      if (images.length) return images;
    }
    if (!visible(tag)) return [];
    if (tag.noteKey) return [replace(tag.fragments, { note: tag.noteKey })];
    if (tag.role === 'Formula') return [replace(tag.fragments, { math: tag.tex ?? equation(tag.fragments, sheet.rules) })];
    if (tag.role === 'Lbl' || tag.role === 'Reference' ||
      (tag.role === 'Link' || tag.role === 'Span' && !tag.style?.script) && tag.fragments.every((t) => !t.href && t.size < bodySize * 0.9)) {
      const note = noteIds.get(label(tag));
      if (note) return [replace(tag.fragments, { note })];
    }
    if (!tag.children.length) return tag.fragments;
    const tokens = tag.children.flatMap(spans);
    if (tag.style) return tokens.map((token) => ({ ...token, ...tag.style }));
    if (/^(Strong|Em|Code)$/.test(tag.role)) {
      const property = tag.role === 'Strong' ? 'bold' : tag.role === 'Em' ? 'italic' : 'code';
      return tokens.map((token) => ({ ...token, [property]: true }));
    }
    return tokens;
  }

  function table(tag: Tag): void {
    const rows = descendants(tag, 'TR').map((row) => row.children.filter((c) => c.role === 'TH' || c.role === 'TD'));
    if (!rows.some((row) => row.some(visible)) && tag.fragments.length) {
      emit(markdownInline(inlines(tag.fragments)), tag.fragments, 'Incomplete table tags. Check its rows and columns.');
      return;
    }
    const warnings = new Set<string>();
    const grid = new Grid<Fragment>(warnings);
    let first = -1, last = -1;
    for (const [i, row] of rows.entries()) {
      if (!row.some(visible)) continue;
      if (first < 0) first = i;
      last = i;
      grid.row();
      for (const cell of row) grid.add(spans(cell), undefined, cell.span || 1, cell.rowSpan || 1);
    }
    sheet.warnings.push(...warnings);
    const columns = grid.rows;
    const header = !!rows[first]?.some((c) => c.role === 'TH');
    // Some writers wrap all heading rows in a P. On continuation pages
    // PDF.js then supplies an empty caption and wrapper without any THs.
    const partial = tag.children[0]?.role === 'Caption' && !visible(tag.children[0]) &&
      tag.children[1]?.role === 'P' && !visible(tag.children[1]);
    const continuation = !header && (partial || rows[0]?.some((c) => c.role === 'TH') && !rows[0].some(visible));
    const cells = columns.map((row, i) => row.map((tokens) => inlines(tokens, !continuation && i === 0)));
    const text = markdownBlock({ kind: 'table', rows: cells, align: cellsAligned(columns) });
    if (text) passages.push({
      text, mark: markOf(sheet, columns.flat(2), TABLE), kind: continuation ? 'table-row' : 'table',
      grid: { cells: columns },
      tableRows: { first, last, total: rows.length, ref: tag.tableRef, columns: Math.max(...columns.map((row) => row.length)), header },
    });
  }

  function list(tag: Tag, indent = ''): void {
    for (const entry of tag.children) {
      if (entry.role === 'Note' || !visible(entry)) continue;
      if (entry.role !== 'LI' && !entry.children.some((n) => n.role === 'Lbl' || n.role === 'LBody')) {
        walk(entry);
        continue;
      }
      const marker = entry.children.find((n) => n.role === 'Lbl');
      const body = entry.children.find((n) => n.role === 'LBody') ?? entry;
      const tokens = body.children.filter((c) => c.role !== 'L' && (c.role !== 'Lbl' ||
        c !== marker && noteIds.has(label(c)) && c.children.some((n) => n.role === 'Link'))).flatMap(spans);
      // Older Word and Writer tag the printed label inside LBody, without a separate Lbl element.
      const printed = inlines(tokens);
      const prefix = !marker?.fragments.length ? /^(?:(\d{1,9})[.)]|[•∙●▪◦‣])\s+/.exec(plain(printed)) : null;
      const number = prefix?.[1] ?? (marker && /^(\d{1,9})$/.exec(label(marker))?.[1]);
      const bullet = number ? number + '. ' : '- ';
      const runs = prefix ? skipText(printed, prefix[0].length) : printed;
      const box = taskBox(sheet, tokens[0]);
      const task = taskMarker(runs);
      const checked = task?.checked ?? box?.checked ?? (marker && /^[☑☐☒]$/.test(label(marker)) ? label(marker) !== '☐' : undefined);
      const text = markdownInline(task?.body ?? runs).trim();
      if (text) passages.push({
        text: indent + bullet + (checked === undefined ? '' : checked ? '[x] ' : '[ ] ') + text, kind: 'list',
        mark: markOf(sheet, box ? [box, ...tokens] : tokens, checked !== undefined || entry.children.some((c) => c.role === 'Form') ? TASK :
          marker && !marker.fragments.length ? 'Check whether this list item had a checkbox.' : inlineIssue(runs)),
      });
      for (const child of body.children) if (child.role === 'L') list(child, indent + ' '.repeat(bullet.length));
    }
  }

  function addImage(figure: Figure): void {
    if (reported.has(figure)) return;
    reported.add(figure);
    const block = picture(sheet, figure);
    if (block) passages.push(block);
  }

  /** LibreOffice can emit a nested list as three adjacent lists with a deeper middle indent. */
  function siblings(children: Tag[]): void {
    const front = !passages.length && titleBlock(sheet, children);
    if (front) {
      emit(front.text, front.boxes, undefined, 'metadata');
      children = children.slice(front.count);
    }
    const levels: { x: number; indent: string; padding: number }[] = [];
    for (const [i, tag] of children.entries()) {
      if (children[i + 1]?.role === 'TOC' && /^H[1-6]?$/.test(tag.role) && contentsTitle(label(tag))) continue;
      if (tag.role !== 'L') {
        if (tag.fragments.length) levels.length = 0;
        walk(tag);
        continue;
      }
      const body = descendants(tag, 'LBody').find((n) => n.fragments.length);
      const x = body?.fragments[0]?.x;
      if (x === undefined) { list(tag); continue; }
      while (levels.length && x < levels.at(-1)!.x + bodySize * 0.92) levels.pop();
      const parent = levels.at(-1);
      const indent = parent ? parent.indent + ' '.repeat(parent.padding) : '';
      const first = descendants(tag, 'Lbl').find((n) => n.fragments.length);
      const padding = first && /^\d{1,9}$/.test(label(first)) ? label(first).length + 2 : 2;
      if (levels.length < 8) levels.push({ x, indent, padding });
      list(tag, indent);
    }
  }

  function walk(tag: Tag): void {
    const { role, fragments, children } = tag;
    if (role === 'Note' || role === 'Artifact') return;
    if (role === 'Table' || role === 'Figure' && tag.figures.some((figure) => figure.path)) {
      // Captions can be structural children, before or after their object.
      // Keep them editable in the same position as in the document.
      const before = children[0]?.role === 'Caption' ? children[0] : undefined;
      if (before && visible(before)) walk(before);
      if (role === 'Table') table(tag);
      else for (const figure of tag.figures) addImage(figure);
      for (const child of children) if (child !== before && child.role === 'Caption' && visible(child)) walk(child);
      return;
    }
    if (role === 'Figure') {
      if (tag.alt && !fragments.length) emit(markdownInline([{ text: tag.alt }]), [], 'Figure unavailable. Check its description.');
    }
    if (role === 'L') return list(tag);
    if (role === 'TOC' && fragments.length) return emit('[[toc]]', fragments, 'Check the regenerated table of contents.', 'toc');
    const formula = standaloneFormula(tag);
    if (formula) {
      const crop = formula.figures.find((figure) => figure.equation && figure.path);
      if (crop) return addImage(crop);
      return emit(markdownBlock({ kind: 'math', tex: formula.tex ?? equation(fragments, sheet.rules) }), fragments, MATH);
    }
    if ((role === 'Code' || role === 'P' && fragments.every((f) => f.code)) && fragments.length) {
      return emit(markdownBlock({ kind: 'code', text: codeText(fragments) }), fragments, 'Check code indentation.');
    }
    if (role === 'BlockQuote' && fragments.length) {
      const groups = children.some((n) => n.role === 'P') ? children : [tag];
      return emit(markdownBlock({ kind: 'quote', blocks: groups.map((group) => ({ kind: 'paragraph', content: inlines(spans(group)) })) }), fragments);
    }
    const divisionTitle = role === 'Div' && children.every((c) => c.role === 'content') && fragments.length &&
      commonSize(fragments) > bodySize * 1.4 && fragments.map((t) => t.text).join('').length <= 135;
    if (children.length && !divisionTitle && !/^(?:H[1-6]?|Title|P|Caption|Span|Link|Strong|Em)$/.test(role)) {
      siblings(children);
      return;
    }
    const tokens = spans(tag);
    if (tokens.length) {
      const head = /^H([1-6])$/.exec(role);
      const level = head ? Number(head[1]) : role === 'Title' || role === 'H' || divisionTitle || (/^(P|Span)$/.test(role) && commonSize(tokens) > bodySize * 1.4) ? 1 : undefined;
      const content: Inline[] = inlines(tokens, !!level);
      const task = level ? undefined : taskMarker(content);
      if (task) return emit((task.checked ? '- [x] ' : '- [ ] ') + markdownInline(task.body), tokens, TASK, 'list');
      emit(markdownBlock({ kind: 'paragraph', level, content }), tokens, inlineIssue(content), level ? undefined : 'paragraph', level ? plain(content) : undefined);
    }
    for (const figure of descendants(tag, 'Figure')) for (const image of figure.figures) addImage(image);
  }

  walk(root);
  for (const note of allNotes) {
    const marker = note.children.find((n) => n.role === 'Lbl');
    const id = note.noteKey ?? (marker && noteIds.get(label(marker)));
    const tokens = note.children.filter((n) => n !== marker).flatMap(spans);
    const text = markdownInline(inlines(tokens)).trim();
    if (text) emit((id ? `[^${id}]: ` : '') + text, tokens, NOTE, 'note');
  }
  for (const figure of sheet.figures) addImage(figure);
  return passages;
}
