import type { PDFDocumentProxy } from 'pdfjs-dist';
import { Headings } from '../../markdown/anchors';
import { bottom, type Fragment, type Jump, type Passage, right, type Sheet, type Tag } from './geometry';

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const pageRef = (p: unknown): p is { num: number; gen: number } => !!p && typeof p === 'object' &&
  'num' in p && Number.isSafeInteger(p.num) && 'gen' in p && Number.isSafeInteger(p.gen);

/** Only look up points on pages already selected and read. Never follow actions or request other documents. */
export async function resolveDestinations(pdf: PDFDocumentProxy, sheets: Sheet[], signal: AbortSignal) {
  const pages = new Map(sheets.map((sheet) => [sheet.page, sheet]));
  const named = new Map<string, unknown[] | null>();
  const jumps = new Set<Jump>();
  for (const sheet of sheets) for (const item of sheet.fragments) if (item.jump) jumps.add(item.jump);
  for (const jump of jumps) {
    signal.throwIfAborted();
    const ref = jump.destination;
    if (typeof ref === 'string' && !named.has(ref)) {
      if (named.size >= 512) continue;
      named.set(ref, await pdf.getDestination(ref).catch(() => null));
    }
    const args = typeof ref === 'string' ? named.get(ref) : ref;
    if (!Array.isArray(args)) continue;
    const [page, type, a, b] = args;
    if (!type || typeof type !== 'object' || !('name' in type)) continue;
    const horizontal = type.name === 'FitH' || type.name === 'FitBH';
    const rawX = horizontal ? null : a, rawY = horizontal ? a : b;
    if (!horizontal && type.name !== 'XYZ' || !finite(rawY) || rawX !== null && !finite(rawX)) continue;
    const n = finite(page) && Number.isInteger(page) ? page + 1 : pageRef(page) ? pdf.cachedPageNumber(page) : null;
    const dest = n && pages.get(n);
    if (!dest || !dest.transform || dest.recognized || dest.scan) continue;
    const m = dest.transform;
    if (rawX == null && m[1] !== 0) continue;
    const x = rawX == null ? undefined : m[0]! * rawX + m[2]! * rawY + m[4]!;
    const y = m[1]! * (rawX ?? 0) + m[3]! * rawY + m[5]!;
    if (Number.isFinite(y) && (x === undefined || Number.isFinite(x))) jump.point = { page: dest.page, x, y };
  }
}

/** Require a single heading close to the printed destination. Omit a link rather than guess across columns. */
export function connectSections(pages: Map<Sheet, Passage[]>): Set<Sheet> {
  const changed = new Set<Sheet>();
  if (![...pages.keys()].some((s) => s.fragments.some((t) => t.jump?.point))) return changed;
  const anchors = new Headings<Passage>();
  const targets = new Map<number, { x: number; y: number; height: number; slug: string }[]>();
  for (const [sheet, blocks] of pages) {
    const list = [];
    for (const block of blocks) {
      if (!block.heading) continue;
      const { x, y, height } = block.mark;
      const { slug } = anchors.add(block, block.heading);
      list.push({ x: x * sheet.width, y: y * sheet.height, height: height * sheet.height, slug });
    }
    targets.set(sheet.page, list);
  }
  const resolved = new Map<Jump, string | undefined>();
  let budget = 2_000_000;
  for (const sheet of pages.keys()) for (const item of sheet.fragments) {
    const jump = item.jump;
    const point = jump?.point;
    if (!jump || !point || item.href || item.replacement || item.definition) continue;
    if (!resolved.has(jump)) {
      const candidates = targets.get(point.page) ?? [];
      if ((budget -= candidates.length) < 0) return changed;
      const hits = candidates.filter((h) => {
        const tolerance = Math.min(20, Math.max(12, h.height * 0.7));
        return point.y >= h.y - tolerance && point.y <= h.y + tolerance / 2 &&
          (point.x == null || Math.abs(h.x - point.x) <= 24);
      });
      resolved.set(jump, hits.length === 1 ? hits[0]!.slug : undefined);
    }
    const slug = resolved.get(jump);
    if (slug) {
      item.href = '#' + slug;
      changed.add(sheet);
    }
  }
  return changed;
}

const label = (n: Tag) => n.fragments.slice(0, 5).map((t) => t.text).join('').normalize('NFKC').replace(/^\[|\]$|[.)]$/g, '').trim();
const pattern = /^(?:fn|_ftn|footnote-)(ref-?)?(\d{1,5})(?:-\d+)?$/i;
type Occurrence = Tag | Fragment;

/**
 * Web-to-PDF printers can flatten doc-endnotes to a list of anonymous nodes on a later page. Require a numbered
 * reference, a matching printed label and a link back. A one-way anchor alone is not evidence of a footnote.
 * The selected pages are the entire universe here. No lookup or navigation of a destination.
 */
export function pairNotes(sheets: Sheet[]): void {
  const references = new Map<string, Set<Occurrence>>(), definitions = new Map<string, Set<Occurrence>>();
  const parents: Tag[] = [];
  function record(map: Map<string, Set<Occurrence>>, key: string, value: Occurrence): void {
    const matches = map.get(key) ?? new Set();
    matches.add(value);
    map.set(key, matches);
  }
  function visit(node: Tag): void {
    const dest = node.destination;
    if (dest) {
      const match = pattern.exec(dest);
      if (!match) return;
      const number = match[2]!;
      const backlink = !!match[1];
      for (let i = parents.length - 1; i >= 0; i--) {
        const tag = parents[i]!;
        if (tag.role === 'Note' || tag.role === 'Document') break;
        if (!tag.fragments.length) continue;
        if (!backlink) {
          if (tag.fragments.length <= 4 && label(tag) === number) record(references, number, tag);
          break;
        }
        const marker = tag.children.find((c) => c.role === 'Lbl');
        if (marker && label(marker) === number && tag.fragments.length > marker.fragments.length) {
          record(definitions, number, tag);
          break;
        }
      }
      return;
    }
    parents.push(node);
    for (const child of node.children) visit(child);
    parents.pop();
  }
  for (const sheet of sheets) {
    if (sheet.tree) { visit(sheet.tree); continue; }
    if (!sheet.anchors || sheet.anchors.length * sheet.fragments.length > 2_000_000) continue;
    for (const anchor of sheet.anchors) {
      const match = pattern.exec(anchor.destination);
      if (!match) continue;
      const number = match[2]!;
      const back = !!match[1];
      const labels = sheet.fragments.filter((t) => {
        const midline = t.y + t.height / 2;
        if (midline < anchor.y - 1 || midline > bottom(anchor) + 1) return false;
        if (back) return t.x < anchor.x && /^(\d{1,5})[.)]?(?:\s|$)/.exec(t.text)?.[1] === number;
        const center = t.x + t.width / 2;
        return center >= anchor.x - 1 && center <= right(anchor) + 1 && t.text.normalize('NFKC').replace(/^\[|\]$/g, '') === number;
      });
      if (labels.length === 1) record(back ? definitions : references, number, labels[0]!);
    }
  }
  for (const [number, candidates] of definitions) {
    const refs = references.get(number);
    if (!refs?.size || candidates.size !== 1) continue;
    const note = [...candidates][0]!;
    const key = 'fn' + number;
    if ('role' in note) { note.role = 'Note'; note.noteKey = key; }
    else note.definition = key;
    for (const ref of refs) {
      if ('role' in ref) ref.noteKey = key;
      else ref.replacement = { note: key };
    }
  }
}
