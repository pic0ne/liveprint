import type { SyntaxNode } from '@lezer/common';
import { Headings } from './anchors';
import { safeLink } from './links';

/** A link reference definition's URL, and where it starts in the Markdown. */
export interface Ref {
  url: string;
  from: number;
}

export const childrenOf = (node: SyntaxNode): SyntaxNode[] => {
  const out: SyntaxNode[] = [];
  for (let c = node.firstChild; c; c = c.nextSibling) out.push(c);
  return out;
};
export const named = (node: SyntaxNode, name: string) => childrenOf(node).filter((c) => c.name === name);

export function normalizeLabel(label: string): string {
  return label.slice(1, -1).trim().replace(/\s+/g, ' ').toLowerCase();
}

export function linkTarget(url: string): string | undefined {
  if (/^www\./i.test(url)) return safeLink(`https://${url}`);
  if (/^[^\s@/:]+@[^\s@/]+\.[^\s@/]+$/.test(url)) return safeLink(`mailto:${url}`);
  return safeLink(url);
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™',
  mdash: '—', ndash: '–', hellip: '…', laquo: '«', raquo: '»', times: '×', middot: '·', deg: '°',
};

export function entity(raw: string): string {
  const body = raw.slice(1, -1);
  const code = body.startsWith('#x') || body.startsWith('#X') ? parseInt(body.slice(2), 16) : body.startsWith('#') ? parseInt(body.slice(1), 10) : NaN;
  if (Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) return String.fromCodePoint(code);
  return ENTITIES[body] ?? raw;
}

export const FOOTNOTE_LABEL = /^\[\^([^\]]+)\]/;

export const MARKS = new Set([
  'ListMark', 'QuoteMark', 'HeaderMark', 'EmphasisMark', 'FormatMark', 'CodeMark', 'CodeInfo', 'LinkMark', 'LinkLabel', 'LinkTitle',
  'TaskMarker', 'StrikethroughMark', 'TableDelimiter', 'MathMark', 'FrontMatterMark', 'FrontMatterKey', 'FrontMatterValue', 'FootnoteLabel',
]);

/** Only documents with a fragment link need a heading index in the live rendering path. */
export function sectionLinks(root: SyntaxNode, src: string, refs: ReadonlyMap<string, Ref>): Headings<number> | undefined {
  if (!/\]\(\s*<?#/.test(src) && !Array.from(refs.values()).some((ref) => ref.url.startsWith('#'))) return;
  const targets = new Headings<number>();
  const label = (n: SyntaxNode, from = n.from, to = n.to): string => {
    let text = '', at = from;
    for (let child = n.firstChild; child; child = child.nextSibling) {
      if (child.to <= from) continue;
      if (child.from >= to) break;
      text += src.slice(at, child.from);
      at = child.to;
      if (MARKS.has(child.name)) continue;
      if (child.name === 'Link' || child.name === 'Image') {
        const [start, end] = child.getChildren('LinkMark');
        text += label(child, start?.to, end?.from);
      } else if (child.name === 'Escape') text += src.slice(child.from + 1, child.to);
      else if (child.name === 'Entity') text += entity(src.slice(child.from, child.to));
      else if (!['FootnoteReference', 'Comment', 'ProcessingInstruction'].includes(child.name)) text += label(child);
    }
    return text + src.slice(at, to);
  };
  for (let n = root.firstChild; n; n = n.nextSibling) {
    if (/^(?:ATX|Setext)Heading[1-6]$/.test(n.name)) targets.add(n.from, label(n));
  }
  return targets;
}

/** The blocks that hold other blocks, which is where link reference and footnote definitions can be. */
const CONTAINERS = new Set(['Document', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem', 'FootnoteDefinition']);

/**
 * Link reference definitions by their normalised label, footnote definitions by their folded label, and whether there
 * is a table of contents. The first of two definitions with one label wins. One walk, which never enters a leaf block.
 */
export function collectDefinitions(root: SyntaxNode, src: string): { refs: Map<string, Ref>; footnotes: Map<string, SyntaxNode>; hasContents: boolean } {
  const refs = new Map<string, Ref>();
  const footnotes = new Map<string, SyntaxNode>();
  let hasContents = false;
  root.cursor().iterate((n) => {
    if (n.name === 'TableOfContents') hasContents = true;
    if (n.name === 'LinkReference') {
      const label = n.node.getChild('LinkLabel');
      const url = n.node.getChild('URL');
      if (label && url) {
        const key = normalizeLabel(src.slice(label.from, label.to));
        const text = src.slice(url.from, url.to);
        if (!refs.has(key)) refs.set(key, { url: text.replace(/^<|>$/g, ''), from: url.from + (text.startsWith('<') ? 1 : 0) });
      }
    } else if (n.name === 'FootnoteDefinition') {
      const label = FOOTNOTE_LABEL.exec(src.slice(n.from, n.to))![1]!.toLowerCase();
      if (!footnotes.has(label)) footnotes.set(label, n.node);
    }
    return CONTAINERS.has(n.name);
  });
  return { refs, footnotes, hasContents };
}

/** Count blank cells too. A short Markdown file can describe a very large ragged grid. */
export const MAX_TABLE_CELLS = 100_000;
export const TABLE_LIMIT = 'This table is too large to print. Choose a smaller range of cells.';
export const PRINT_COLUMNS = 10;

export function tableCells(row: SyntaxNode): (SyntaxNode | null)[] {
  const kids = childrenOf(row);
  const cells: (SyntaxNode | null)[] = [];
  let current: SyntaxNode | null = null;
  for (const kid of kids) {
    if (kid.name === 'TableDelimiter') {
      cells.push(current);
      current = null;
    } else if (kid.name === 'TableCell') {
      current = kid;
    }
  }
  cells.push(current);
  if (kids[0]?.name === 'TableDelimiter' && kids[0].from === row.from) cells.shift();
  const last = kids[kids.length - 1];
  if (last?.name === 'TableDelimiter' && last.to === row.to) cells.pop();
  return cells;
}

export function alignments(text: string): ('left' | 'center' | 'right')[] {
  return text
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((spec) => {
      const s = spec.trim();
      return s.endsWith(':') ? (s.startsWith(':') ? 'center' : 'right') : 'left';
    });
}

export function frontFields(node: SyntaxNode, src: string): Map<string, SyntaxNode[]> {
  const fields = new Map<string, SyntaxNode[]>();
  let key = '';
  for (const child of childrenOf(node)) {
    if (child.name === 'FrontMatterKey') fields.set((key = src.slice(child.from, child.to)), []);
    else if (child.name === 'FrontMatterValue') fields.get(key)?.push(child);
  }
  return fields;
}
