import { type ImagePath, imagePath } from '../images';
import { rightToLeft } from '../markdown/direction';
import { languageTag } from '../markdown/language';
import { markdownParser } from '../markdown/parser';
import {
  alignments, childrenOf, collectDefinitions, entity, FOOTNOTE_LABEL, frontFields, linkTarget, MARKS, named, normalizeLabel,
  MAX_TABLE_CELLS, PRINT_COLUMNS, type Ref, sectionLinks, TABLE_LIMIT, tableCells,
} from '../markdown/structure';
import { mathPieces } from './mathText';

type SyntaxNode = ReturnType<typeof markdownParser.parse>['topNode'];

/** A formula's Typst call, `mi("…")` or `mitex("…")`, exactly as the converter writes it. */
export type MathCall = string & { readonly __brand: 'MathCall' };

/** `text[i]` renders the Markdown character at offset `from + i`. */
export interface TextPiece {
  from: number;
  text: string;
  /** `text` is the symbol a LaTeX command at `from` prints, such as α for `\alpha`, not a copy of the Markdown. */
  symbol?: true;
  /** `text` prints out of the Markdown's order: a footnote at the foot of its page, or a heading in the table of contents. */
  aside?: true;
}

export interface Converted {
  typst: string;
  /** The Markdown text the Typst source shows, in document order. Generated text (bullets, numbers) and math have none. */
  pieces: TextPiece[];
  /** Every local image the Markdown references, in document order, each once, whether it is available or not. */
  images: ImagePath[];
  hasTables?: boolean;
  /** The Markdown of each image shown, in document order, which is the order of their marks on the pages. */
  shownImages: ShownImage[];
  /** The rejected formulas the Markdown has, shown as typed, in document order. */
  typedMath: MathCall[];
  /** What the front matter says, or null when the Markdown has none with a title, author or date. */
  frontMatter: FrontMatter | null;
}

/** A calendar date, as Typst's `datetime(year:, month:, day:)` takes it. */
export interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

/** The front matter's title, authors and date, as plain text, for the prelude and the PDF's metadata. */
export interface FrontMatter {
  language?: string;
  title: string | null;
  authors: string[];
  /** A date written `YYYY-MM-DD`, with or without a time, or else the text as written. */
  date: CalendarDate | string | null;
}

/** A stretch of the Markdown, from offset `from` up to `to`. */
export interface Span {
  from: number;
  to: number;
}

/** The Markdown of an image the document shows, and the path of its file. */
export interface ShownImage extends Span {
  path: ImagePath;
}

interface Doc {
  src: string;
  refs: ReadonlyMap<string, Ref>;
  pieces: TextPiece[];
  available: ReadonlySet<ImagePath>;
  images: Set<ImagePath>;
  hasTables?: boolean;
  shownImages: ShownImage[];
  rejected: Pick<ReadonlySet<MathCall>, 'has'>;
  typedMath: MathCall[];
  frontMatter: FrontMatter | null;
  /** Footnote definitions by label, folded as link labels are. */
  footnotes: ReadonlyMap<string, SyntaxNode>;
  /** The footnotes already printed, by label, with the number of each one's Typst label. */
  noted: Map<string, number>;
  /** Whether a footnote is being printed, inside which a reference stays text. */
  inFootnote: boolean;
  /** Whether a heading is being printed, which the table of contents prints again. */
  inHeading: boolean;
  /** Whether the document has a table of contents. */
  hasContents: boolean;
  sections: ReturnType<typeof sectionLinks>;
}

type Emit = (node: SyntaxNode, doc: Doc) => string;

const TEXT_SPECIALS = /[\\#*_`$<>@[\]~/]/g;
const LINE_START_MARKER = /^(\s*)(?:(=+|[+-])|(\d+)\.)(?=\s|$)/;

const softBreaks = (text: string) => text.replace(/[ \t]*\n[ \t]*/g, ' ');
const escapeText = (text: string) => softBreaks(text).replace(TEXT_SPECIALS, '\\$&');

/** Content that opens a line or a content block must not read as a heading, list or enum marker. */
const defuseLineStart = (markup: string) =>
  markup.replace(LINE_START_MARKER, (_, space: string, marker?: string, digits?: string) =>
    marker ? `${space}\\${marker}` : `${space}${digits}\\.`,
  );

/** `text` as a Typst string literal. */
export function str(text: string): string {
  return `"${text.replace(/[\\"\n\r\t]/g, (c) => STRING_ESCAPES[c]!)}"`;
}
const STRING_ESCAPES: Record<string, string> = { '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t' };

const slice = (node: SyntaxNode, doc: Doc) => doc.src.slice(node.from, node.to);

/** Shows `text` as typed at `from`, so its characters link back to the Markdown. */
function shown(doc: Doc, from: number, text: string): string {
  if (text !== '') doc.pieces.push({ from, text });
  return text;
}
const verbatim = (doc: Doc, from: number, to: number) => shown(doc, from, doc.src.slice(from, to));
function inline(node: SyntaxNode, doc: Doc, from = node.from, to = node.to): string {
  let out = '';
  let pos = from;
  const text = (end: number) => {
    if (end > pos) out += escapeText(verbatim(doc, pos, end));
  };
  for (const child of childrenOf(node)) {
    if (child.to <= from || child.from >= to) continue;
    text(child.from);
    out += emit(child, doc);
    pos = child.to;
  }
  text(to);
  return defuseLineStart(out.trim());
}

const blankLineBetween = (doc: Doc, from: number, to: number) => /\n[ \t>]*\n/.test(doc.src.slice(from, to));

function blocks(nodes: SyntaxNode[], doc: Doc, separator = '\n\n'): string {
  return nodes
    .map((n) => emit(n, doc))
    .filter((s) => s !== '')
    .join(separator);
}

const contentOf = (node: SyntaxNode) => childrenOf(node).filter((c) => !MARKS.has(c.name));

function joinChildren(node: SyntaxNode, doc: Doc, part: string): string {
  return named(node, part)
    .map((c) => slice(c, doc))
    .join('');
}

const shownChildren = (node: SyntaxNode, doc: Doc, part: string) =>
  named(node, part)
    .map((c) => verbatim(doc, c.from, c.to))
    .join('');

function inlineBetweenMarks(node: SyntaxNode, doc: Doc): string {
  const [open, close] = named(node, 'LinkMark');
  return inline(node, doc, open?.to ?? node.from, close?.from ?? node.to);
}

function link(doc: Doc, url: string, body: string): string {
  const target = url.trim().replace(/^<|>$/g, '');
  if (target.startsWith('#')) {
    const section = doc.sections?.find(target);
    return section ? `#link(<liveprint-heading-${section.number}>)[${body}];` : body;
  }
  const destination = linkTarget(target);
  return destination ? `#link(${str(destination)})[${body}];` : body;
}

function directed(node: SyntaxNode, doc: Doc, body: string): string {
  return rightToLeft(slice(node, doc)) ? `#text(dir: rtl)[${body}]` : body;
}

function heading(level: number): Emit {
  return (node, doc) => {
    const outer = doc.inHeading;
    doc.inHeading = true;
    const body = inline(node, doc);
    doc.inHeading = outer;
    const anchor = doc.sections?.get(node.from);
    const label = anchor ? `<liveprint-heading-${anchor.number}>` : '';
    return directed(node, doc, `#heading(level: ${level})[${body}]${label}`);
  };
}

function list(node: SyntaxNode, doc: Doc): string {
  const items = named(node, 'ListItem');
  const loose =
    items.some((item, i) => i > 0 && blankLineBetween(doc, items[i - 1]!.to, item.from)) ||
    items.some((item) => {
      const kids = contentOf(item);
      return kids.some((kid, i) => i > 0 && blankLineBetween(doc, kids[i - 1]!.to, kid.from));
    });
  const args = [`tight: ${!loose}`];
  if (node.name === 'OrderedList') {
    const first = items[0]?.getChild('ListMark');
    const start = first ? parseInt(slice(first, doc), 10) : 1;
    if (Number.isFinite(start) && start !== 1) args.push(`start: ${start}`);
  }
  if (items.length > 0 && items.every((item) => item.getChild('Task'))) args.push('marker: []');
  const bodies = items.map((item) => `[${blocks(contentOf(item), doc, loose ? '\n\n' : '\n')}]`);
  return `#${node.name === 'OrderedList' ? 'enum' : 'list'}(${args.join(', ')})${bodies.join('')}`;
}

type Row = (SyntaxNode | null)[];

// Choose a representative word rather than just counting characters. Typst measures it in the actual typeface.
function approximateWidth(value: string) {
  let width = 0;
  for (const ch of value) {
    if (/[ilI.,!':;| ]/.test(ch)) width += 0.28;
    else if (/[WM@%]|[\u2e80-\uffff]/.test(ch)) width += 0.95;
    else if (/[A-Z]/.test(ch)) width += 0.7;
    else width += 0.53;
  }
  return width;
}

interface WordSample { row: number; line: string; word: string; width: number }

/** One longer identifier in a ledger shouldn't change every column on every page. Let the widest
 * one percent of a well-populated column use their own cell width when close to its normal range.
 * Substantially wider values and sparse columns still get the full fitting pass. */
function fitOutliers(
  sample: { values: WordSample[]; wordWidth: number; word: string; line: string }, rows: string[][], column: number,
) {
  const { values } = sample;
  if (values.length < 100) return;
  const widths = values.map(({ width }) => width).sort((a, b) => b - a);
  const common = widths[Math.min(32, Math.floor(widths.length / 100))]!;
  if (common === sample.wordWidth || common < 3 || sample.wordWidth > common * 1.6) return;
  sample.word = values.find(({ width }) => width === common)!.word;
  sample.wordWidth = common;
  sample.line = '';
  for (const { row, width, line } of values) {
    if (width > common) {
      const cells = rows[row]!;
      cells[column] = `[#fit-outlier${cells[column]}]`;
    } else if (line.length > sample.line.length) sample.line = line;
  }
}

/** Give Typst a bounded sample of the printed text to measure, irrespective of how many rows the table has. */
function tableGroup(records: Row[], aligns: string[], indices: number[], doc: Doc): string {
  const columns = indices.length;
  const samples = indices.map(() => ({ label: '', word: '', line: '', labelWidth: 0, wordWidth: 0, values: [] as WordSample[] }));
  const rows = records.map((row, i) => indices.map((column, j) => {
    const cell = row[column];
    const start = doc.pieces.length;
    const number = i ? String(i) : 'Row';
    const body = column === -1 ? number : cell ? inline(cell, doc) : '';
    const sample = samples[j]!;
    let value = column === -1 ? number : '';
    for (let k = start; k < doc.pieces.length; k++) {
      const piece = doc.pieces[k]!;
      if (!piece.aside) value += piece.text;
    }
    value = value.trim();
    const key = i ? 'word' : 'label';
    const size = i ? 'wordWidth' : 'labelWidth';
    let word = '', widest = 0;
    for (const token of value.split(/\s+/)) {
      const width = approximateWidth(token);
      if (width > widest) { widest = width; word = token; }
    }
    if (widest > sample[size]) { sample[size] = widest; sample[key] = word; }
    if (records.length > 100 && value) sample.values.push({ row: i, line: value, word, width: i ? widest : 0 });
    if (value.length > sample.line.length) sample.line = value;
    return `[${body}]`;
  }));
  const fit = columns >= 6 || samples.some(({ labelWidth, wordWidth }) => Math.max(labelWidth, wordWidth) > 12) ||
    samples.reduce((n, { labelWidth, wordWidth }) => n + Math.max(labelWidth, wordWidth), 0) > 26;
  if (fit) samples.forEach((sample, j) => fitOutliers(sample, rows, j));
  const hint = (s: string) => str(s.slice(0, 64).replace(/[\ud800-\udbff]$/, ''));
  const sizes = samples.map(({ label, word, line }) => `(${hint(label)}, ${hint(word)}, ${hint(line)})`);
  const align = indices.map((index) => aligns[index] ?? 'right');
  const cells = rows.map((row) => row.join(', '));
  if (fit) return `#fit-table((${sizes.join(', ')},), align: (${align.join(', ')},),\n  ${cells.join(',\n  ')},\n)`;
  return [
    `#table(columns: ${columns}, align: (${align.join(', ')},),`,
    `  table.hline(), table.header(${cells[0]}), table.hline(),`,
    ...cells.slice(1).map((r) => `  ${r},`),
    `  table.hline(),`,
    `)`,
  ].join('\n');
}

function table(node: SyntaxNode, doc: Doc): string {
  const header = node.getChild('TableHeader');
  const rule = node.getChild('TableDelimiter');
  if (!header || !rule) return paragraphFallback(node, doc);
  doc.hasTables = true;
  const aligns = alignments(slice(rule, doc));
  const rows = [header, ...named(node, 'TableRow')];
  if (rows.length * aligns.length > MAX_TABLE_CELLS) {
    // Keep references for a source save, but never allocate or silently truncate this grid in a PDF.
    for (const row of rows) for (const cell of tableCells(row)) if (cell) inline(cell, doc);
    return `#panic(${str(TABLE_LIMIT)})`;
  }
  const records = rows.map(tableCells);
  const indices = aligns.map((_, i) => i);
  if (aligns.length <= PRINT_COLUMNS) return tableGroup(records, aligns, indices, doc);

  // Keep the table intact in Markdown. A short key makes each printed group understandable on its own.
  // Never multiply a large cell, a picture or a footnote across groups. Use row numbers in that case.
  const key = records.every(([cell]) => cell && cell.to - cell.from <= 96 && !/[!\[]/.test(slice(cell, doc))) ? 0 : -1;
  if (key === 0) indices.shift();
  const width = Math.ceil(indices.length / Math.ceil(indices.length / (PRINT_COLUMNS - 1)));
  const groups = [];
  for (let i = 0; i < indices.length; i += width) {
    groups.push(tableGroup(records, aligns, [key, ...indices.slice(i, i + width)], doc));
  }
  return groups.join('\n\n');
}

const textBlock = (doc: Doc, from: number, to: number) => defuseLineStart(escapeText(verbatim(doc, from, to).trim()));

const paragraphFallback: Emit = (node, doc) => textBlock(doc, node.from, node.to);

const drop: Emit = () => '';

/** A formula, or its LaTeX between its marks in a quiet monospace face when it was rejected or is not closed. */
const math: Emit = (node, doc) => {
  const block = node.name === 'BlockMath';
  const marks = named(node, 'MathMark').map((mark) => slice(mark, doc));
  const tex = joinChildren(node, doc, 'MathText');
  const call = `${marks[0] === '$$' ? 'mitex' : 'mi'}(${str(block ? tex.trim() : tex)})` as MathCall;
  const closed = marks.length === 2;
  if (closed && !doc.rejected.has(call)) {
    for (const part of named(node, 'MathText')) doc.pieces.push(...mathPieces(slice(part, doc), part.from));
    return `#${call}`;
  }
  if (closed) doc.typedMath.push(call);
  const typed = `${marks[0]}${shownChildren(node, doc, 'MathText')}${marks[1] ?? ''}`;
  return `#typed-math(raw(${str(block ? typed : typed.replace(/\n/g, ' '))}${block ? ', block: true' : ''}))`;
};

/** An image's URL as written, or as its reference defines it. Undefined for a reference with no definition. */
function imageTarget(node: SyntaxNode, doc: Doc): Ref | undefined {
  const url = node.getChild('URL');
  if (url) {
    const text = slice(url, doc);
    return { url: text, from: url.from };
  }
  const label = node.getChild('LinkLabel');
  const alt = named(node, 'LinkMark');
  return doc.refs.get(normalizeLabel(label ? slice(label, doc) : `[${doc.src.slice(alt[0]?.to ?? node.from, alt[1]?.from ?? node.to)}]`));
}

/** The image's local path, noted as referenced, if it names one that is available. */
function local(target: Ref, doc: Doc): ImagePath | null {
  const path = imagePath(target.url);
  if (!path) return null;
  doc.images.add(path);
  return doc.available.has(path) ? path : null;
}

/** Text as the reader would say it: marks, URLs and markup dropped, escapes and entities resolved. */
function plain(node: SyntaxNode, doc: Doc, from: number, to: number): string {
  let out = '';
  let pos = from;
  for (const child of childrenOf(node)) {
    if (child.to <= from || child.from >= to) continue;
    out += doc.src.slice(pos, child.from);
    if (child.name === 'Escape') out += doc.src.slice(child.from + 1, child.to);
    else if (child.name === 'Entity') out += entity(slice(child, doc));
    else if (!MARKS.has(child.name) && child.name !== 'URL') out += plain(child, doc, child.from, child.to);
    pos = child.to;
  }
  return out + doc.src.slice(pos, to);
}

/**
 * The image, marked so the preview can link it to the Markdown that names it. It shows no Markdown text: its alt text
 * is for screen readers and the PDF's tags, not printed.
 */
function image(node: SyntaxNode, doc: Doc, path: ImagePath): string {
  const [open, close] = named(node, 'LinkMark');
  const alt = softBreaks(plain(node, doc, open?.to ?? node.from, close?.from ?? node.to)).trim();
  const typst = `image(${str(`/images/${path}`)}, alt: ${str(alt)})`;
  // The table of contents prints a heading again, and its image's marks with it, which would no longer pair up.
  if (doc.inHeading && doc.hasContents) return typst;
  doc.shownImages.push({ from: node.from, to: node.to, path });
  return `linked-image(${typst})`;
}

const PLACEHOLDER = 'block(stroke: (paint: luma(185), thickness: 0.5pt, dash: "dashed"), inset: 10pt, text(fill: luma(115))';

/** An image that cannot be shown keeps its place: its alt text in a quiet frame, or its URL when it has no alt text. */
function placeholder(node: SyntaxNode, doc: Doc, target: Ref): string {
  const alt = inlineBetweenMarks(node, doc);
  const body = alt !== '' ? alt : defuseLineStart(escapeText(shown(doc, target.from, target.url.trim())));
  return `${PLACEHOLDER}[${body}])`;
}

/** A paragraph of nothing but images, each centred on its own line. Null for any other paragraph. */
function blockImages(node: SyntaxNode, doc: Doc): string | null {
  const kids = childrenOf(node);
  const targets = kids.map((kid) => (kid.name === 'Image' ? imageTarget(kid, doc) : undefined));
  const gaps = kids.map((kid, i) => doc.src.slice(i === 0 ? node.from : kids[i - 1]!.to, kid.from)).concat(doc.src.slice(kids.at(-1)?.to ?? node.from, node.to));
  if (kids.length === 0 || targets.includes(undefined) || gaps.some((gap) => gap.trim() !== '')) return null;
  return kids
    .map((kid, i) => {
      const target = targets[i]!;
      const path = local(target, doc);
      return `#align(center, ${path ? `block(breakable: false, ${image(kid, doc, path)})` : placeholder(kid, doc, target)})`;
    })
    .join('\n');
}

/** `2026-10-18`, or `2026-10-18T09:30:00Z` and the like, when it names a real day. */
export function calendarDate(text: string): CalendarDate | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ][\d:.]+(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/.exec(text);
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? { year, month, day } : null;
}

export const datetime = ({ year, month, day }: CalendarDate) => `datetime(year: ${year}, month: ${month}, day: ${day})`;

/**
 * The theme's title block, from the front matter's `title`, `author` and `date`. The title and authors print as
 * written, so they link. A date that is not a calendar date also prints as written; a calendar date is the theme's
 * to format. Other keys print nothing.
 */
const frontMatter: Emit = (node, doc) => {
  const fields = frontFields(node, doc.src);
  // A title over several lines, as a block scalar writes it, is one line of text.
  const title = fields.get('title') ?? [];
  const authors = fields.get('author') ?? [];
  const [date] = fields.get('date') ?? [];
  const text = (n: SyntaxNode) => slice(n, doc);
  const [lang] = fields.get('lang') ?? [];
  const language = lang && languageTag(text(lang));
  const visible = title.length > 0 || authors.length > 0 || !!date;
  if (!visible && !language) return '';
  const printed = (n: SyntaxNode) => `[${textBlock(doc, n.from, n.to)}]`;
  const calendar = date ? calendarDate(text(date)) : null;
  doc.frontMatter = { title: title.length > 0 ? title.map(text).join(' ') : null, authors: authors.map(text), date: calendar ?? (date ? text(date) : null) };
  if (language) doc.frontMatter.language = language;
  if (!visible) return '';
  const args = [
    `title: ${title.length > 0 ? `[${title.map((n) => textBlock(doc, n.from, n.to)).join(' ')}]` : 'none'}`,
    `authors: (${authors.map((a) => `${printed(a)},`).join(' ')})`,
    `date: ${calendar ? datetime(calendar) : date ? printed(date) : 'none'}`,
  ];
  return `#title-block(${args.join(', ')})`;
};

/** The pieces `print` adds, marked as asides: text that prints out of the Markdown's order. */
function aside(doc: Doc, print: () => string): string {
  const pieces = doc.pieces;
  doc.pieces = [];
  const out = print();
  pieces.push(...doc.pieces.map((piece): TextPiece => ({ ...piece, aside: true })));
  doc.pieces = pieces;
  return out;
}

const footnoteLabel = (node: SyntaxNode, doc: Doc) => FOOTNOTE_LABEL.exec(slice(node, doc))![1]!.toLowerCase();

/**
 * A footnote prints its definition where the first reference to it is; a later reference repeats its number. A
 * reference with no definition, or inside a footnote, shows as typed. One in a heading has no Typst label, since the
 * table of contents prints the heading again and a label may occur once, so the next reference prints it again.
 */
const footnoteReference: Emit = (node, doc) => {
  const label = footnoteLabel(node, doc);
  const definition = doc.footnotes.get(label);
  if (!definition || doc.inFootnote) return escapeText(verbatim(doc, node.from, node.to));
  const number = doc.noted.get(label);
  if (number !== undefined) return `#footnote(<liveprint-footnote-${number}>);`;
  doc.inFootnote = true;
  const body = aside(doc, () => blocks(contentOf(definition), doc));
  doc.inFootnote = false;
  if (doc.inHeading) return `#footnote[${body}];`;
  doc.noted.set(label, doc.noted.size);
  return `#footnote[${body}]<liveprint-footnote-${doc.noted.size - 1}>`;
};

const HEADING = /^(?:ATX|Setext)Heading([1-6])$/;
/** The heading levels the table of contents lists. */
const CONTENTS_DEPTH = 3;

/** The table of contents. Its entries print the headings' text again, so they link to the headings as asides. */
const tableOfContents: Emit = (node, doc) => {
  let root = node;
  while (root.parent) root = root.parent;
  const headings: SyntaxNode[] = [];
  root.cursor().iterate((n) => {
    const level = HEADING.exec(n.name)?.[1];
    if (level && Number(level) <= CONTENTS_DEPTH) headings.push(n.node);
  });
  const scratch: Doc = { ...doc, pieces: [], images: new Set(), shownImages: [], typedMath: [], noted: new Map(), inFootnote: true };
  aside(scratch, () => headings.map((heading) => inline(heading, scratch)).join(''));
  doc.pieces.push(...scratch.pieces);
  return `#outline(depth: ${CONTENTS_DEPTH})`;
};

const EMITTERS: Record<string, Emit> = {
  Document: (node, doc) => blocks(childrenOf(node), doc),
  FrontMatter: frontMatter,
  FootnoteDefinition: drop,
  TableOfContents: tableOfContents,
  PageBreak: () => '#pagebreak(weak: true)',
  Paragraph: (node, doc) => blockImages(node, doc) ?? directed(node, doc, inline(node, doc)),
  ATXHeading1: heading(1), ATXHeading2: heading(2), ATXHeading3: heading(3),
  ATXHeading4: heading(4), ATXHeading5: heading(5), ATXHeading6: heading(6),
  SetextHeading1: heading(1), SetextHeading2: heading(2),
  Blockquote: (node, doc) => `#quote(block: true)[\n${blocks(contentOf(node), doc)}\n]`,
  BulletList: list,
  OrderedList: list,
  Task: (node, doc) => {
    const marker = node.getChild('TaskMarker');
    const done = marker ? /x/i.test(slice(marker, doc)) : false;
    return `#task(${done})[${inline(node, doc, marker?.to ?? node.from)}]`;
  },
  FencedCode: (node, doc) => {
    const info = node.getChild('CodeInfo');
    const lang = info ? slice(info, doc).split(/\s/)[0]! : '';
    return `#raw(${str(shownChildren(node, doc, 'CodeText'))}, block: true${lang ? `, lang: ${str(lang)}` : ''})`;
  },
  CodeBlock: (node, doc) => `#raw(${str(shownChildren(node, doc, 'CodeText').replace(/\n+$/, ''))}, block: true)`,
  HorizontalRule: () => '#line(length: 100%)',
  Table: table,
  BlockMath: math,
  HTMLBlock: paragraphFallback,
  LinkReference: drop,
  CommentBlock: (node, doc) => textBlock(doc, node.from + (/^[^]*-->/.exec(slice(node, doc))?.[0].length ?? 0), node.to),
  ProcessingInstructionBlock: drop,

  Emphasis: (node, doc) => `#emph[${inline(node, doc)}];`,
  StrongEmphasis: (node, doc) => `#strong[${inline(node, doc)}];`,
  Strikethrough: (node, doc) => `#strike[${inline(node, doc)}];`,
  Underline: (node, doc) => `#underline[${inline(node, doc)}];`,
  Highlight: (node, doc) => `#highlight[${inline(node, doc)}];`,
  Superscript: (node, doc) => `#super[${inline(node, doc)}];`,
  Subscript: (node, doc) => `#sub[${inline(node, doc)}];`,
  InlineCode: (node, doc) => {
    const [open, close] = named(node, 'CodeMark');
    let from = open?.to ?? node.from;
    let to = close?.from ?? node.to;
    if (/^ .*[^ ].* $/.test(doc.src.slice(from, to).replace(/\n/g, ' '))) [from, to] = [from + 1, to - 1];
    return `#raw(${str(verbatim(doc, from, to).replace(/\n/g, ' '))});`;
  },
  InlineMath: (node, doc) => `${math(node, doc)};`,
  Link: (node, doc) => {
    const url = node.getChild('URL');
    if (url) return link(doc, slice(url, doc), inlineBetweenMarks(node, doc));
    const label = node.getChild('LinkLabel');
    const target = doc.refs.get(normalizeLabel(label ? slice(label, doc) : `[${doc.src.slice(node.from + 1, node.to - 1)}]`));
    return target === undefined ? escapeText(verbatim(doc, node.from, node.to)) : link(doc, target.url, inlineBetweenMarks(node, doc));
  },
  Image: (node, doc) => {
    const target = imageTarget(node, doc);
    const path = target && local(target, doc);
    return path ? `#box(${image(node, doc, path)});` : inlineBetweenMarks(node, doc);
  },
  URL: (node, doc) => link(doc, slice(node, doc), escapeText(verbatim(doc, node.from, node.to))),
  Autolink: (node, doc) => {
    const url = node.getChild('URL');
    return url ? emit(url, doc) : escapeText(verbatim(doc, node.from, node.to));
  },
  FootnoteReference: footnoteReference,
  HardBreak: () => '#linebreak();',
  Escape: (node, doc) => escapeText(verbatim(doc, node.from + 1, node.to)),
  Entity: (node, doc) => escapeText(shown(doc, node.from, entity(slice(node, doc)))),
  HTMLTag: (node, doc) => escapeText(verbatim(doc, node.from, node.to)),
  Comment: drop,
  ProcessingInstruction: drop,
};

function emit(node: SyntaxNode, doc: Doc): string {
  if (MARKS.has(node.name)) return '';
  const emitter = EMITTERS[node.name];
  return emitter ? emitter(node, doc) : paragraphFallback(node, doc);
}

/**
 * Markdown to the Typst document body, the Markdown text it shows, and the local images it references. Images in
 * `available` are typeset from `/images/<path>`, and formulas whose call is in `rejected` show as typed. Pure and
 * total: every input yields Typst that parses. Piece offsets count in the text after `\r\n` became `\n`; the editor's
 * text never has `\r`.
 */
export function convert(
  markdown: string,
  available: ReadonlySet<ImagePath> = new Set(),
  rejected: Pick<ReadonlySet<MathCall>, 'has'> = new Set(),
): Converted {
  const src = markdown.replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD');
  const root = markdownParser.parse(src).topNode;
  const { refs, footnotes, hasContents } = collectDefinitions(root, src);
  const doc: Doc = {
    src, refs, pieces: [], available, images: new Set(), shownImages: [], rejected, typedMath: [], frontMatter: null,
    footnotes, noted: new Map(), inFootnote: false, inHeading: false, hasContents, sections: sectionLinks(root, src, refs),
  };
  const typst = `${emit(root, doc)}\n`;
  return { typst, pieces: doc.pieces, images: [...doc.images], hasTables: doc.hasTables, shownImages: doc.shownImages, typedMath: doc.typedMath, frontMatter: doc.frontMatter };
}
