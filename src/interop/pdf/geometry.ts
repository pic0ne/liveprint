import type { ImagePath } from '../../images';
import type { PageMark } from '../../doc';
import type { Rotation } from '../ocr/scan';
import { type Inline, type Style } from '../rich';

/** Display coordinates in points, with the origin at top left, after applying the page's rotation. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Jump {
  destination: string | unknown[];
  point?: { page: number; x?: number; y: number };
}

export interface Fragment extends Box, Style {
  text: string;
  size: number;
  baseline: number;
  id?: string;
  fontKey?: string;
  definition?: string;
  rtl?: boolean;
  ocrParagraph?: string;
  uncertain?: boolean;
  mathFont?: boolean;
  /** TeX uses an upright text font for the numerals and operators inside math. */
  roman?: boolean;
  texFace?: 'extension' | 'blackboard';
  vertical?: boolean;
  replacement?: Inline;
  jump?: Jump;
}

export interface Figure extends Box {
  id?: string;
  path?: ImagePath;
  alt?: string;
  equation?: boolean;
  diagram?: boolean;
  pageImage?: boolean;
}

export interface Tag {
  role: string;
  children: Tag[];
  fragments: Fragment[];
  figures: Figure[];
  contentId?: string;
  tex?: string;
  style?: Style;
  tableRef?: string;
  destination?: string;
  noteKey?: string;
  alt?: string;
  span?: number;
  rowSpan?: number;
}

export function descendants(node: Tag, role: string): Tag[] {
  return node.role === role ? [node] : node.children.flatMap((child) => descendants(child, role));
}

export interface Sheet {
  page: number;
  width: number;
  height: number;
  fragments: Fragment[];
  figures: Figure[];
  rules: Box[];
  highlights?: Box[];
  redactions?: Box[];
  omitted?: Box[];
  verticals?: Box[];
  tasks?: (Box & { checked: boolean })[];
  bullets?: Box[];
  transform?: number[];
  anchors?: (Box & { destination: string })[];
  comments?: { mark: PageMark; quote: string; nearby?: boolean }[];
  answers?: (Box & { value: string; checked?: boolean })[];
  tree?: Tag;
  warnings: string[];
  scan?: boolean;
  visual?: boolean;
  recognized?: boolean;
  rotation?: Rotation;
  language?: string;
  title?: string;
  author?: string;
  date?: string;
}

export interface Passage {
  text: string;
  mark: PageMark;
  heading?: string;
  kind?: 'figure' | 'table' | 'table-row' | 'note' | 'list' | 'paragraph' | 'toc' | 'metadata';
  /** Physical rows on this page, before repeated or missing headings are reconciled. */
  grid?: { cells: Fragment[][][]; xs?: number[]; ys?: number[]; partial?: boolean };
  /** Untagged table headings and their normalized column centres, for matching page continuations. */
  labels?: { at: number[]; rows: number };
  /** Rows in the PDF structure tree, including blank entries belonging to other pages. */
  tableRows?: { first: number; last: number; total: number; ref?: string; columns: number; header: boolean };
}

export const right = (box: Box) => box.x + box.width;
export const bottom = (box: Box) => box.y + box.height;
export const finite = (box: Box) => [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width >= 0 && box.height >= 0;

export function bounds(boxes: readonly Box[]): Box {
  let x = Infinity, y = Infinity, r = -Infinity, b = -Infinity;
  for (const box of boxes) {
    x = Math.min(x, box.x);
    y = Math.min(y, box.y);
    r = Math.max(r, right(box));
    b = Math.max(b, bottom(box));
  }
  return boxes.length ? { x, y, width: r - x, height: b - y } : { x: 0, y: 0, width: 0, height: 0 };
}

export function clip(box: Box, size: Pick<Box, 'width' | 'height'>): Box {
  const x = Math.max(0, Math.min(box.x, size.width));
  const y = Math.max(0, Math.min(box.y, size.height));
  return { x, y, width: Math.max(0, Math.min(right(box), size.width) - x), height: Math.max(0, Math.min(bottom(box), size.height) - y) };
}

export function markOf(sheet: Pick<Sheet, 'page' | 'width' | 'height'>, boxes: Box[], issue?: string): PageMark {
  const box = clip(bounds(boxes), sheet);
  return { page: sheet.page, x: box.x / sheet.width, y: box.y / sheet.height, width: box.width / sheet.width, height: box.height / sheet.height, issue };
}

export function baselineRows(fragments: Fragment[]): Fragment[][] {
  const groups: Fragment[][] = [];
  const sorted = fragments.slice().sort((a, b) => a.baseline - b.baseline || a.x - b.x);
  let anchor: Fragment | undefined;
  for (const token of sorted) {
    const last = anchor;
    const small = last && Math.min(last.size, token.size) < Math.max(last.size, token.size) * 0.9;
    if (!last || token.baseline - last.baseline > Math.max(last.size, token.size) * (small ? 0.52 : 0.29)) {
      groups.push([]);
      anchor = token;
    } else if (small && token.size > last.size) anchor = token;
    groups.at(-1)!.push(token);
  }
  return groups;
}

export function commonSize(tokens: Fragment[]): number {
  const counts = new Map<number, number>();
  for (const token of tokens) {
    const size = Math.round(token.size * 2) / 2;
    counts.set(size, (counts.get(size) ?? 0) + token.text.length);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 11;
}

export const sameLine = (a: Fragment, b: Fragment) => Math.abs(a.baseline - b.baseline) < Math.max(a.size, b.size) * 0.45;
export const gap = (a: Fragment, b: Fragment) => Math.max(a.x - right(b), b.x - right(a));
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}。、「」『』，：；！？，（）]/u;
const endsCjk = new RegExp(cjk.source + '$', 'u');
const startsCjk = new RegExp('^' + cjk.source, 'u');

/** PDF.js orders characters within a run. Tagged PDFs can still list those runs in paint order. */
function readingOrder(tokens: Fragment[]): Fragment[] {
  if (!tokens.some((token) => token.rtl)) return tokens;
  const result: Fragment[] = [];
  for (let i = 0, end; i < tokens.length; i = end) {
    end = i + 1;
    while (end < tokens.length && sameLine(tokens[i]!, tokens[end]!)) end++;
    const line = tokens.slice(i, end);
    if (!line.some((t) => t.rtl)) { result.push(...line); continue; }
    let balance = 0;
    for (const t of line) if (/\p{L}/u.test(t.text)) balance += t.rtl ? t.text.length : -t.text.length;
    const rtl = balance >= 0;
    // At a shared origin the advancing glyph is read before a non-advancing
    // trailing character, e.g. a lam-alef ligature printed by Chromium.
    line.sort((a, b) => a.x - b.x || (rtl ? a.width - b.width : b.width - a.width));
    const runs: Fragment[] = [];
    for (const t of line) {
      // Some producers map both a zero-width vowel sign and its base glyph to the
      // same Arabic cluster. Only remove the exact, geometrically overprinted copy.
      const prev = runs.at(-1);
      const match = t.rtl && !t.width && /^(\p{M}+)(\p{L})$/u.exec(t.text);
      if (match && prev?.rtl && prev.text.endsWith(t.text) && t.x <= right(prev)) {
        runs[runs.length - 1] = { ...prev, text: prev.text.slice(0, -t.text.length) + match[2] + match[1] };
      } else runs.push(t);
    }
    if (rtl) runs.reverse();
    // Keep an embedded phrase such as an English name or product code in its own reading direction.
    const opposite = (t: Fragment) => rtl ? !t.rtl && /[\p{L}\p{N}]/u.test(t.text) : !!t.rtl;
    if (rtl && runs.length > 1 && /^[.,;:!?،؛؟]$/.test(runs[0]!.text)) runs.push(runs.shift()!);
    for (let a = 0; a < runs.length;) {
      if (!opposite(runs[a]!)) { result.push(runs[a++]!); continue; }
      let b = a + 1;
      while (b < runs.length && opposite(runs[b]!)) b++;
      for (let j = b - 1; j >= a; j--) result.push(runs[j]!);
      a = b;
    }
  }
  return result;
}

/** Use actual glyph gaps. PDF.js inserts whitespace even between columns, and often none at line wraps. */
export function inlines(tokens: Fragment[], unstyled = false): Inline[] {
  const result: Inline[] = [];
  let previous: Fragment | undefined;
  for (const token of readingOrder(tokens)) {
    const { text, href, bold, italic, code, strike, script, highlight } = token;
    // Link styling should disappear with the link if its destination was
    // outside the selected page range. A leftover underline looks clickable.
    const underline = !href && !token.jump && token.underline;
    const run: Inline = token.replacement ?? (unstyled ? { text, href, script, underline, highlight, strike }
      : { text, href, bold, italic, strike, code, script, underline, highlight });
    if (previous) {
      const wrapped = !sameLine(previous, token);
      const last = result.at(-1);
      const joinLink = wrapped && href && href === previous.href && /[./?#%&=-]/.test(previous.text) &&
        href.includes(previous.text.slice(-36) + text.replace(/[.,;:!?]$/, '').slice(0, 25));
      const joinWord = !joinLink && wrapped && last && 'text' in last && /\p{L}[\u00ad-]$/u.test(last.text) && /^\p{Ll}/u.test(text);
      if (joinWord) last.text = last.text.slice(0, -1);
      else if (!joinLink && (endsCjk.test(previous.text) && startsCjk.test(text) ? !token.ocrParagraph && !wrapped && gap(previous, token) > token.size * 0.2 :
        token.ocrParagraph || wrapped || gap(previous, token) > token.size * 0.13) &&
        !/^[,.;:!?%،؛؟)\]}]/.test(text) && !token.script && !('note' in run)) {
        const space: Inline = { text: ' ' };
        if (previous.href && previous.href === href) space.href = href;
        if (previous.bold && bold && !unstyled) space.bold = true;
        if (previous.italic && italic && !unstyled) space.italic = true;
        if (previous.code && code && !unstyled) space.code = true;
        if (previous.strike && strike) space.strike = true;
        if (previous.underline && underline) space.underline = true;
        if (previous.highlight && highlight) space.highlight = true;
        result.push(space);
      }
    }
    result.push(run);
    previous = token;
  }
  return result;
}

/** Match only square outlines placed immediately to the left of the first word on the same baseline. */
export function taskBox(sheet: Sheet, first?: Fragment) {
  if (!first) return;
  return sheet.tasks?.find((box) => box.width >= first.size * 0.48 && box.width <= first.size * 1.16 &&
    first.x - right(box) >= 0 && first.x - right(box) <= first.size * 1.1 &&
    Math.abs(bottom(box) - first.baseline) < first.size * 0.28);
}

export function replace(tokens: Fragment[], replacement: Inline): Fragment {
  const first = tokens[0]!;
  return { ...first, ...bounds(tokens), replacement, text: 'math' in replacement ? replacement.math : '' };
}
