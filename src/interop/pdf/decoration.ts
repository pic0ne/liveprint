import { OPS } from 'pdfjs-dist';
import type { PDFOperatorList } from 'pdfjs-dist/types/src/display/api';
import { type Box, bottom, type Fragment, type Jump, right, type Sheet } from './geometry';

/** A PDF reader can coalesce a whole sentence containing a link or strikethrough into one text item. */
interface Decoration extends Box {
  url?: string;
  jump?: Jump;
  line?: 'underline' | 'highlight';
}

export function advances(ops: PDFOperatorList): Map<string, Map<string, number>> {
  const fonts = new Map<string, Map<string, number>>();
  let widths: Map<string, number> | undefined;
  let left = 300_000;
  for (const [i, op] of ops.fnArray.entries()) {
    const args = ops.argsArray[i];
    if (op === OPS.setFont && typeof args?.[0] === 'string') {
      widths = fonts.get(args[0]) ?? new Map();
      fonts.set(args[0], widths);
    } else if (op === OPS.showText && widths && Array.isArray(args?.[0])) {
      for (const glyph of args[0]) {
        if (--left <= 0) return fonts;
        if (typeof glyph?.unicode === 'string' && glyph.unicode.length <= 2 && glyph.width > 0) widths.set(glyph.unicode, glyph.width);
      }
    }
  }
  return fonts;
}

export function characterEdges(token: Fragment, widths?: Map<string, number>) {
  const chars = [...token.text];
  if (token.rtl) chars.reverse();
  const edges = [0];
  for (const c of chars) edges.push(edges.at(-1)! + (widths?.get(c) ?? (c === ' ' ? 250 : 500)));
  const scale = token.width / edges.at(-1)!;
  const at = (i: number) => token.x + edges[i]! * scale;
  const nearest = (x: number) => {
    let n = 0;
    while (n < chars.length && at(n + 1) - x < x - at(n)) n++;
    return n;
  };
  return { chars, at, nearest };
}

/** When the user draws a selection through a line, take the glyphs inside it, not the entire PDF text run. */
export function selectedText(tokens: Fragment[], rect: Box, ops: PDFOperatorList | null): Fragment[] {
  let fonts: ReturnType<typeof advances> | undefined;
  const selected: Fragment[] = [];
  for (const token of tokens) {
    const y = token.y + token.height / 2;
    if (y < rect.y || y > bottom(rect) || right(token) <= rect.x || token.x >= right(rect)) continue;
    if (token.x >= rect.x - 0.1 && right(token) <= right(rect) + 0.1) { selected.push(token); continue; }
    if (token.text.length > 32_768) continue;
    if (!fonts && ops) fonts = advances(ops);
    const { chars, at, nearest } = characterEdges(token, fonts?.get(token.fontKey ?? ''));
    const from = nearest(rect.x), to = nearest(right(rect));
    const part = chars.slice(from, to);
    const text = (token.rtl ? part.reverse() : part).join('').trim();
    if (text) selected.push({ ...token, x: at(from), width: at(to) - at(from), text });
  }
  return selected;
}

/** Infer a span only when both of its edges agree with visible character boundaries. */
function slice(token: Fragment, box: Decoration, widths?: Map<string, number>): Fragment[] {
  const style = box.url ? { href: box.url } : box.jump ? { jump: box.jump } :
    box.line === 'highlight' ? { highlight: true } : box.line === 'underline' ? { underline: true } : { strike: true };
  const error = token.size * 0.23;
  const start = Math.max(box.x, token.x), end = Math.min(right(box), right(token));
  if (start - token.x < error && right(token) - end < error) return [{ ...token, ...style }];
  if (!widths || token.rtl || token.text.length > 4096 || token.width < token.size) return [token];
  const { chars, at, nearest } = characterEdges(token, widths);
  const from = nearest(start), to = nearest(end);
  if (from >= to || Math.abs(at(from) - start) > error || Math.abs(at(to) - end) > error) return [token];
  const parts: Fragment[] = [];
  for (const [a, b, decorated] of [[0, from, false], [from, to, true], [to, chars.length, false]] as const) {
    let i = a, j = b;
    while (i < j && !chars[i]!.trim()) i++;
    while (j > i && !chars[j - 1]!.trim()) j--;
    if (j > i) parts.push({ ...token, ...(decorated ? style : {}), x: at(i), width: at(j) - at(i), text: chars.slice(i, j).join('') });
  }
  return parts;
}

export function decorate(sheet: Sheet, links: Decoration[], ops: PDFOperatorList | null): void {
  let fonts: ReturnType<typeof advances> | undefined;
  const all: Decoration[] = [...links, ...sheet.rules, ...(sheet.highlights ?? []).map((b) => ({ ...b, line: 'highlight' as const }))];
  if (!all.length || sheet.fragments.length * all.length > 4_000_000) return;
  const next: Fragment[] = [];
  for (const token of sheet.fragments) {
    let parts = [token];
    for (let box of all) {
      if (right(box) <= token.x + 0.25 || box.x >= right(token) - 0.25) continue;
      if (box.url || box.jump) {
        const y = token.y + token.height / 2;
        if (y < box.y - 0.5 || y > bottom(box) + 0.5) continue;
      } else {
        if (token.mathFont || token.width < token.size * 0.6 ||
          box.x < token.x - token.size * 0.23 || right(box) > right(token) + token.size * 0.23) continue;
        const offset = (box.y + box.height / 2 - token.baseline) / token.size;
        if (box.line === 'highlight') {
          // A marker sits directly behind the letters. Ignore shaded cells, headings and large panels.
          if (box.height < token.size * 0.78 || box.height > token.size * 1.45 || Math.abs(offset + 0.32) > 0.19) continue;
        } else {
          if (box.height > token.size * 0.15) continue;
          if (offset >= 0.05 && offset <= 0.18) box = { ...box, line: 'underline' };
          else if (Math.abs(offset + 0.31) > 0.105) continue;
        }
      }
      if (!fonts && ops && box.width < token.width - token.size * 0.23) fonts = advances(ops);
      const widths = fonts?.get(token.fontKey ?? '');
      parts = parts.flatMap((part) => box.x < right(part) && right(box) > part.x ? slice(part, box, widths) : [part]);
      if (parts.length >= 32) break;
    }
    next.push(...parts);
  }
  sheet.fragments = next;
}
