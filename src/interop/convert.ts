import type { ImagePath } from '../images';
import { MAX_TABLE_CELLS } from '../markdown/structure';
import type { PageSettings } from '../settings';
import { Bookmarks } from './anchors';
export { CHECK_LINK } from './anchors';
import type { PageChoice } from './pageParts';
import { Assets } from './assets';
import { check, encode, MAX_TEXT } from './limits';
import { type Alignment, type Block, type Inline, markdown, normalizePages, plain, type RichDocument, trimInline } from './rich';
import { COMPLEX } from './tree';

export interface Converted {
  text: string;
  images: ReadonlyMap<ImagePath, Blob>;
  notes: string[];
  settings?: PageSettings;
  comments?: { message: string; offset?: number }[];
  missingImages?: ImagePath[];
  encoding?: string;
  /** Present only for a single adjustable table. False if column names were generated. */
  tableHeader?: boolean;
  hasPageParts?: boolean;
  pageChoices?: PageChoice[];
}

export class Conversion {
  readonly doc: RichDocument = { blocks: [], notes: new Map() };
  readonly warnings = new Set<string>();
  readonly assets: Assets;
  readonly bookmarks = new Bookmarks();
  readonly #labels = new Map<string, string>();
  readonly #reserved: ReadonlySet<string>;
  #next = 1;

  constructor(used?: ReadonlyMap<ImagePath, Blob>, reserved: ReadonlySet<string> = new Set()) {
    this.assets = new Assets(used);
    this.#reserved = reserved;
  }

  note(id: string): string {
    if (!this.#labels.has(id)) {
      while (this.#reserved.has(String(this.#next))) this.#next++;
      this.#labels.set(id, String(this.#next++));
    }
    return this.#labels.get(id)!;
  }

  finish(settings?: PageSettings): Converted {
    normalizePages(this.doc);
    this.bookmarks.resolve(this.doc, this.warnings);
    check(this.doc.blocks.length || this.doc.title || this.doc.authors?.length || this.doc.date,
      'There is no readable content to import in this document.');
    const text = markdown(this.doc);
    check(text.trim(), 'There is no readable content to import in this document.');
    check(encode(text).length <= MAX_TEXT, 'This document produces more than 2 MB of Markdown. Try a smaller section.');
    const result: Converted = { text, notes: [...this.warnings], images: this.assets.images, settings };
    const [only] = this.doc.blocks;
    if (this.doc.blocks.length === 1 && only?.kind === 'table' && !this.doc.notes.size && text.startsWith('| ')) {
      result.tableHeader = !only.generatedHeader;
    }
    return result;
  }
}

/** Put successive Word paragraphs into real Markdown lists, including transitions in level and numbering. */
export class ListBuilder {
  #levels: { id: string; family?: string; list: Extract<Block, { kind: 'list' }> }[] = [];
  readonly blocks: Block[] = [];

  add(block: Block): void {
    this.#levels = [];
    this.blocks.push(block);
  }

  /** Word represents subsequent paragraphs of an item with an unprinted list marker. */
  continue(block: Block, depth: number): void {
    const level = Math.max(0, Math.min(this.#levels.length - 1, Math.trunc(depth) || 0));
    const parent = this.#levels[level]?.list.entries.at(-1)?.blocks;
    if (!parent) return this.add(block);
    this.#levels.length = level + 1;
    const prev = parent.at(-1);
    if (block.kind === 'quote' && prev?.kind === 'quote') prev.blocks.push(...block.blocks);
    else parent.push(block);
  }

  item(block: Block, id: string, depth: number, start?: number, checked?: boolean, numbering?: { family?: string; restart?: boolean }): void {
    const level = Math.max(0, Math.min(this.#levels.length, Math.trunc(depth) || 0, 8));
    this.#levels.length = Math.min(level + 1, this.#levels.length);
    let current = this.#levels[level];
    // Writer can put a start override on just the first item, then use the parent numbering instance.
    const shared = numbering?.family && current?.family === numbering.family && !numbering.restart;
    if (!current || current.id !== id && !shared || (current.list.start === undefined) !== (start === undefined)) {
      const parent = this.#levels[level - 1]?.list.entries.at(-1)?.blocks ?? this.blocks;
      const list: Extract<Block, { kind: 'list' }> = { kind: 'list', entries: [], start };
      parent.push(list);
      current = this.#levels[level] = { id, list, family: numbering?.family };
    }
    current.list.entries.push({ blocks: [block], checked });
  }
}

export function asInline(blocks: Block[], inCell = false): Inline[] {
  const runs: Inline[] = [];
  for (const block of blocks) {
    if (runs.length) runs.push(inCell ? { br: true } : { text: ' ' });
    switch (block.kind) {
      case 'paragraph': runs.push(...block.content); break;
      case 'code': runs.push({ code: true, text: block.text }); break;
      case 'quote': runs.push(...asInline(block.blocks, inCell)); break;
      case 'list':
        for (const [i, entry] of block.entries.entries()) {
          if (inCell && i > 0) runs.push({ br: true });
          runs.push({ text: block.start === undefined ? ' • ' : ` ${block.start + i}. ` }, ...asInline(entry.blocks, inCell));
        }
        break;
      case 'table':
        for (const row of block.rows) runs.push({ text: row.map(plain).join(' / ') + ' ' });
        break;
      case 'math': runs.push({ math: block.tex }); break;
      default: break;
    }
  }
  return trimInline(runs);
}

export const alignment = (value?: string): Alignment | undefined =>
  value === 'right' || value === 'end' ? 'right' : value === 'center' ? 'center' : value === 'left' || value === 'start' ? 'left' : undefined;

/** Normalize spans into blank continuation cells. Bound the rectangular *output*, not just the input cell count. */
export class Grid<T = Inline> {
  readonly rows: T[][][] = [];
  readonly align: Alignment[] = [];
  readonly #until: number[] = [];
  readonly #warnings: Set<string>;
  #cols = 0;

  constructor(warnings: Set<string>) {
    this.#warnings = warnings;
  }

  row(): void {
    this.rows.push([]);
    check(this.rows.length <= 10_000 && this.rows.length * this.#cols <= MAX_TABLE_CELLS, COMPLEX);
  }

  add(content: T[], align?: Alignment, across = 1, down = 1): void {
    const cells = this.rows.at(-1)!;
    while ((this.#until[cells.length] ?? 0) >= this.rows.length) cells.push([]);
    check(Number.isSafeInteger(across) && Number.isSafeInteger(down) && across > 0 && down > 0 && cells.length + across <= 256, COMPLEX);
    if (down > 1 || across > 1) this.#warnings.add('Merged cells were expanded into a rectangular table. Check the blank cells.');
    for (let i = 0; i < across; i++) {
      const col = cells.length;
      this.#until[col] = this.rows.length + down - 1;
      if (align) this.align[col] = align;
      cells.push(i ? [] : content);
    }
    this.#cols = Math.max(this.#cols, cells.length);
    check(this.rows.length * this.#cols <= MAX_TABLE_CELLS, COMPLEX);
  }

  block(this: Grid<Inline>): Block | undefined {
    if (!this.#cols) return;
    return { kind: 'table', rows: this.rows, align: this.align };
  }
}

export const MISSING_IMAGE = 'Some images were unavailable or unsupported. Their descriptions were kept where possible.';
export const EXTERNAL_IMAGE = 'Linked images were not fetched. Only images supplied with the document can be included.';
export const CHECK_MATH = 'Some formulas could not be converted. Compare the notation with the original.';
export const RUBY = 'Pronunciation guides appear in parentheses after the base text.';
