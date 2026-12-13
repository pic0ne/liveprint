import { OPS, type PDFPageProxy } from 'pdfjs-dist';
import type { PDFOperatorList } from 'pdfjs-dist/types/src/display/api';
import { check } from '../limits';
import { advances, characterEdges } from './decoration';
import { type Box, type Fragment, right, type Sheet } from './geometry';
import { drawPage } from './reader';

export interface Paint extends Box { index: number }
const TOO_MUCH = 'Too many overlapping graphics to check this page.';
const compact = (s: string) => s.normalize('NFKC').replace(/[\s\p{Cf}]/gu, '');

interface Run {
  index: number;
  ordinal: number;
  start: number;
  invisible: boolean;
  uncertain: boolean;
}

/**
 * The operator list has paint order and rendering modes. TextContent supplies more reliable
 * words and positions. Correlate runs in stream order, tolerating differences in spacing and
 * skipped artifacts. A glyph can be one of several in a text object, or part of a ligature.
 */
function textPaint(ops: PDFOperatorList) {
  let letters = '';
  const runs: Run[] = [];
  let state = { mode: 0, pale: false, opacity: 1 };
  const stack: (typeof state)[] = [];
  const marked: boolean[] = [];
  let optional = false, complex = false, textNumber = 0;
  for (const [index, op] of ops.fnArray.entries()) {
    const args = ops.argsArray[index];
    switch (op) {
      case OPS.save: case OPS.paintFormXObjectBegin: stack.push({ ...state }); break;
      case OPS.restore: case OPS.paintFormXObjectEnd: state = stack.pop() ?? state; break;
      case OPS.setTextRenderingMode: state.mode = args[0] & 3; break;
      case OPS.setFillRGBColor: state.pale = /^#(?:[ef][0-9a-f]){3}$/i.test(args[0]); break;
      case OPS.setFillGray: state.pale = args[0] > 0.9; break;
      case OPS.setGState:
        for (const [key, value] of args[0]) if (key === 'ca') state.opacity = value;
        break;
      case OPS.beginMarkedContent: marked.push(optional); break;
      case OPS.beginMarkedContentProps: marked.push(optional); optional ||= args[0] === 'OC'; break;
      case OPS.endMarkedContent: optional = marked.pop() ?? false; break;
      case OPS.showText: {
        const ordinal = textNumber++;
        const glyphs = args[0];
        if (!Array.isArray(glyphs)) break;
        const ink = compact(glyphs.map((g) => g?.unicode ?? '').join(''));
        if (!ink) break;
        check(runs.length < 120_000 && letters.length + ink.length <= 350_000, TOO_MUCH);
        const invisible = state.mode === 3 || state.mode === 0 && state.opacity === 0;
        const uncertain = optional || state.mode === 0 && (state.pale || state.opacity < 0.1);
        runs.push({ index, ordinal, start: letters.length, invisible, uncertain });
        complex ||= invisible || uncertain;
        letters += ink;
        break;
      }
    }
  }
  let at = 0, first = 0;
  const match = (token: Fragment) => {
    const ink = compact(token.text);
    if (!ink) return [];
    const from = letters.slice(at, at + ink.length + 256).indexOf(ink);
    if (from < 0) return [];
    const start = from + at;
    at = start + ink.length;
    while (first + 1 < runs.length && runs[first + 1]!.start <= start) first++;
    const entries = [];
    for (let i = first; i < runs.length && runs[i]!.start < at; i++) entries.push(runs[i]!);
    return entries;
  };
  return { match, runs, complex };
}

async function inkDetector(page: PDFPageProxy, sheet: Sheet, omit: Set<number>, signal: AbortSignal) {
  // Comparing the two renders also works over photographs, shaded boxes and white backgrounds.
  // Leave newer, visible text operators in both. They can replace older text at the same position.
  async function pixels(skip?: Set<number>) {
    const canvas = await drawPage(page, Math.min(1400, Math.ceil(sheet.width * 2)), signal, skip);
    try {
      return canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    } finally { canvas.width = canvas.height = 0; }
  }
  const visible = await pixels(), without = await pixels(omit);
  const sx = visible.width / sheet.width, sy = visible.height / sheet.height;
  let budget = 18_000_000;
  return (t: Fragment, left: number, end: number) => {
    const lo = Math.max(0, Math.round(left * sx)), hi = Math.min(visible.width, Math.round(end * sx));
    const top = Math.max(0, Math.floor((t.y + 0.08 * t.height) * sy));
    const base = Math.min(visible.height, Math.ceil((t.y + 0.9 * t.height) * sy));
    if (base <= top || hi <= lo) return true;
    check((budget -= (base - top) * (hi - lo)) >= 0, TOO_MUCH);
    for (let y = top; y < base; y++) {
      for (let p = (y * visible.width + lo) * 4, limit = p + (hi - lo) * 4; p < limit; p++) {
        if (Math.abs(visible.data[p]! - without.data[p]!) > 3) return true;
      }
    }
    return false;
  };
}

/** A white-out can cover just a few words inside a single long text item. */
function partial(token: Fragment, boxes: Box[], hasInk: Awaited<ReturnType<typeof inkDetector>>, widths?: Map<string, number>) {
  const edges = characterEdges(token, widths);
  const hidden = new Set<number>();
  for (const box of boxes) {
    const left = Math.max(box.x, token.x), end = Math.min(right(box), right(token));
    if (hasInk(token, left, end)) continue;
    let first = edges.nearest(left), last = edges.nearest(end);
    while (first < last && !edges.chars[first]!.trim()) first++;
    while (last > first && !edges.chars[last - 1]!.trim()) last--;
    for (let i = first; i < last; i++) hidden.add(i);
  }
  if (!hidden.size) return token;
  const chars = edges.chars.map((c, i) => hidden.has(i) ? hidden.has(i - 1) ? '' : '[…]' : c);
  if (token.rtl) chars.reverse();
  return { ...token, text: chars.join(''), replacement: undefined, href: undefined, jump: undefined };
}

/** Suppress high-confidence invisible and covered runs. This cannot certify that a PDF is sanitized. */
export async function visibleText(
  sheet: Sheet, page: PDFPageProxy, ops: PDFOperatorList, covers: Paint[], signal: AbortSignal,
) {
  if (!sheet.fragments.length) return;
  if (!covers.length && !ops.fnArray.some((op, i) => op === OPS.setTextRenderingMode || op === OPS.setGState ||
    op === OPS.setFillRGBColor && /^#[ef]/i.test(ops.argsArray[i][0]) ||
    op === OPS.beginMarkedContentProps && ops.argsArray[i][0] === 'OC')) return;
  const paint = textPaint(ops);
  if (!paint.complex && !covers.length) return;
  const remove = new Set<Fragment>();
  const areas: Box[] = [];
  const checkInk = new Map<Fragment, Paint[]>();
  const skip = new Set<number>();
  let compareAll = false;
  const byY = new Map<number, Paint[]>();
  for (const box of covers) {
    const top = Math.floor(Math.max(0, box.y / sheet.height) * 64);
    const bottom = Math.floor(Math.min(1, (box.y + box.height) / sheet.height) * 64);
    for (let i = top; i <= bottom; i++) {
      const row = byY.get(i) ?? [];
      row.push(box);
      byY.set(i, row);
    }
  }
  let budget = 3_000_000;
  for (const t of sheet.fragments) {
    const runs = paint.match(t);
    if (runs.some((r) => r.invisible)) {
      remove.add(t);
      continue;
    }
    const y = t.y + t.height / 2;
    const row = byY.get(Math.floor(y / sheet.height * 64));
    check((budget -= row?.length ?? 0) >= 0, TOO_MUCH);
    const later = row?.filter((b) => b.index > (runs[0]?.index ?? -1) &&
      b.height >= t.height * 0.45 && y >= b.y && y < b.y + b.height &&
      Math.min(right(b), right(t)) - Math.max(b.x, t.x) > Math.min(t.width * 0.33, t.size * 0.5)) ?? [];
    if (!later.length && !(runs.length ? runs.some((r) => r.uncertain) : paint.complex)) continue;
    for (const run of runs) skip.add(run.ordinal);
    if (!runs.length) compareAll = true;
    checkInk.set(t, later);
  }
  if (checkInk.size) {
    if (compareAll) for (const run of paint.runs) skip.add(run.ordinal);
    const hasInk = await inkDetector(page, sheet, skip, signal);
    let fonts: ReturnType<typeof advances> | undefined;
    for (const [t, covers] of checkInk) {
      if (!hasInk(t, t.x, right(t))) remove.add(t);
      else if (covers.length && t.text.length < 8192) {
        fonts ??= advances(ops);
        const kept = partial(t, covers, hasInk, fonts.get(t.fontKey ?? ''));
        if (kept !== t) {
          Object.assign(t, kept);
          areas.push(...covers);
        }
      }
    }
  }
  if (remove.size) {
    sheet.fragments = sheet.fragments.filter((t) => !remove.has(t));
    for (const { x, y, width, height } of remove) areas.push({ x, y, width, height });
  }
  if (areas.length) sheet.omitted = areas;
}
