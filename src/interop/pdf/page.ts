import { languageTag } from '../../markdown/language';
import { AnnotationMode, OPS, type PDFPageProxy, Util } from 'pdfjs-dist';
import type { PDFOperatorList, StructTreeContent, StructTreeNode } from 'pdfjs-dist/types/src/display/api';
import { check } from '../limits';
import { imageDescription, safeLink, type Style } from '../rich';
import { decorate, selectedText } from './decoration';
import { pageComments } from './comments';
import { overlaps, pageAnnotations } from './annotations';
import { formAnswers } from './forms';
import { type Paint, visibleText } from './visibility';
import { diagrams, type Drawing } from './diagrams';
import { bottom, bounds, type Box, clip, commonSize, descendants, finite, type Fragment, type Jump, right, type Sheet, type Tag } from './geometry';

const MAX_FRAGMENTS = 24_000;
const COMPLEX = 'This PDF page is too complex to reconstruct.';

function styleOf(page: PDFPageProxy, key: string, family: string): Style & Pick<Fragment, 'mathFont' | 'roman' | 'texFace'> {
  const font = page.commonObjs.has(key) ? page.commonObjs.get(key) : null;
  const name = font?.name ?? family;
  return {
    bold: Boolean(font?.bold || /bold|heavy|black|demi|(?:^|\+)(?:cm|lm)bx|nimbusrom\w*-medi/i.test(name)),
    italic: Boolean(font?.italic || /ital(?:ic)?$|italic|oblique|slant|(?:^|\+)(?:cm|lm)ti\d/i.test(name)),
    code: /mono|courier|consolas|typewriter|(?:^|\+)(?:cm|lm)tt\d/i.test(name),
    mathFont: /math|cm(?:b?sy|mi|ex)|ms[ab]m\d|symbolmt/i.test(name),
    roman: /(?:^|\+)(?:cm|lm)(?:r|bx|b)\d/i.test(name),
    texFace: /(?:^|\+)CMEX\d+$/i.test(name) ? 'extension' : /(?:^|\+)MSBM\d+$/i.test(name) ? 'blackboard' : undefined,
  };
}

function rectangle(matrix: number[], x: number, y: number, w: number, h: number): Box {
  const points = [x, x + w].flatMap((a) => [y, y + h].map((b) => ({
    x: a * matrix[0]! + b * matrix[2]! + matrix[4]!,
    y: a * matrix[1]! + b * matrix[3]! + matrix[5]!,
    width: 0, height: 0,
  })));
  return bounds(points);
}

/** Follow the graphics stack, including nested forms. We crop the rendered page, respecting rotation and masks. */
function graphics(sheet: Sheet, ops: PDFOperatorList, viewport: number[], prefix: string, paths: Drawing[], covers: Paint[]): Map<string, Box[]> {
  let matrix = viewport;
  const saved: number[][] = [];
  let yellow = false;
  const fills: boolean[] = [];
  const streams: string[] = [];
  // Null denotes a running decoration explicitly marked Artifact. It can
  // still cover text, but must not be added as a document illustration.
  const marked: (string | undefined | null)[] = [];
  const formIds = new Set<string>();
  const vectors = new Map<string, Box[]>();
  let paintedText = false;
  check(ops.fnArray.length <= 1_000_000, COMPLEX);
  for (let i = 0; i < ops.fnArray.length; i++) {
    const op = ops.fnArray[i];
    const args = ops.argsArray[i];
    const id = marked.at(-1);
    switch (op) {
      case OPS.showText: paintedText = true; break;
      case OPS.save: saved.push(matrix); fills.push(yellow); break;
      case OPS.setFillRGBColor:
        yellow = /^#(?:[ef][\da-f]){2}[0-4][\da-f]$/i.test(args?.[0]);
        break;
      case OPS.setFillGray: case OPS.setFillColorN: case OPS.setFillCMYKColor: yellow = false; break;
      case OPS.paintFormXObjectBegin:
        saved.push(matrix);
        fills.push(yellow);
        streams.push(prefix);
        if (typeof args?.[2] === 'string') prefix = 'p' + args[2] + '_mc';
        else if (args?.[2] === null) prefix = '';
        if (args?.[0]) matrix = Util.transform(matrix, args[0]);
        break;
      case OPS.paintFormXObjectEnd:
        prefix = streams.pop() ?? prefix;
        matrix = saved.pop() ?? viewport;
        yellow = fills.pop() ?? false;
        break;
      case OPS.restore: matrix = saved.pop() ?? viewport; yellow = fills.pop() ?? false; break;
      case OPS.transform: matrix = Util.transform(matrix, args); break;
      case OPS.beginMarkedContentProps: {
        const key = id === null || args?.[0] === 'Artifact' ? null : prefix && Number.isInteger(args?.[1]) ? prefix + args[1] : id;
        if (key && args?.[0] === 'Form') formIds.add(key);
        marked.push(key);
        break;
      }
      case OPS.beginMarkedContent: marked.push(args?.[0] === 'Artifact' ? null : id); break;
      case OPS.endMarkedContent: marked.pop(); break;
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject: {
        const box = clip(rectangle(matrix, 0, 0, 1, 1), sheet);
        if (paintedText && finite(box) && box.width >= 4 && box.height >= 4 && covers.length < 4000) covers.push({ ...box, index: i });
        if (id !== null && finite(box) && box.width >= 12 && box.height >= 12 && sheet.figures.length < 128) sheet.figures.push({ ...box, id });
        break;
      }
      case OPS.constructPath: {
        const rect = args?.[2];
        if (!rect || rect.length !== 4) break;
        const box = rectangle(matrix, rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]);
        if (!finite(box)) break;
        // Chromium prints checkbox controls as rounded square fills and, when selected, one two-segment tick.
        const segments = args[1]?.[0]?.length;
        if (yellow && segments === 13 && (args[0] === OPS.fill || args[0] === OPS.eoFill) &&
          box.width > 2 && box.height > 4 && (sheet.highlights?.length ?? 0) < 4000) (sheet.highlights ??= []).push(box);
        if (paintedText && box.height >= 3 && box.width >= 3 && segments === 13 && covers.length < 4000 &&
          (args[0] === OPS.fill || args[0] === OPS.eoFill || args[0] === OPS.fillStroke || args[0] === OPS.eoFillStroke))
          covers.push({ ...box, index: i });
        if (paths.length < 12_000 && args[0] !== OPS.endPath && Math.max(box.width, box.height) >= 3 &&
          box.width < sheet.width * 0.96 && box.height < sheet.height * 0.85) {
          const complex = box.width > 0.8 && box.height > 0.8 && (segments > 13 || args[0] !== OPS.stroke);
          paths.push({ ...box, complex });
        }
        if (box.width > 1.2 && box.width < 8 && Math.abs(box.height - box.width) < 0.2 && segments === 116 &&
          (sheet.bullets?.length ?? 0) < 1000) (sheet.bullets ??= []).push(box);
        if ((id && formIds.has(id) || segments === 128 || segments === 9) &&
          box.width < 36 && box.height < 36 && box.width > 3 && box.height > 3) {
          const previous = sheet.tasks?.at(-1);
          const inside = previous && box.x >= previous.x - 0.6 && box.y >= previous.y - 0.6 &&
            right(box) <= right(previous) + 0.6 && bottom(box) <= bottom(previous) + 0.6;
          if (inside && args[0] === OPS.stroke && args[1]?.[0]?.length === 9 && box.width < previous.width * 0.85) previous.checked = true;
          else if (!inside && segments === 128 && Math.abs(box.height - box.width) < 0.4 && (sheet.tasks?.length ?? 0) < 1000)
            (sheet.tasks ??= []).push({ ...box, checked: false });
          if (inside || id && formIds.has(id)) break;
        }
        if (box.height <= 2 && box.width > 4 && sheet.rules.length < 4000) sheet.rules.push(box);
        if (box.width <= 2 && box.height > 4 && (sheet.verticals?.length ?? 0) < 4000) (sheet.verticals ??= []).push(box);
        if (box.width > 10 && box.height > 6 && args[0] === OPS.stroke && args[1]?.[0]?.length === 13 &&
          sheet.rules.length < 3999 && (sheet.verticals?.length ?? 0) < 3999) {
          sheet.rules.push({ ...box, height: 0 }, { ...box, y: bottom(box), height: 0 });
          (sheet.verticals ??= []).push({ ...box, width: 0 }, { ...box, x: right(box), width: 0 });
        }
        // A task can be a pair of paths rather than a character. A dot or a filled square by itself is a bullet.
        if (box.width > 3 && box.width < 36 && Math.abs(box.height - box.width) < 0.3) {
          if (args[0] === OPS.stroke && args[1]?.[0]?.length === 13 && (sheet.tasks?.length ?? 0) < 1000) {
            (sheet.tasks ??= []).push({ ...box, checked: false });
          } else {
            const outer = sheet.tasks?.at(-1);
            if (outer && args[0] === OPS.fill && box.width < outer.width &&
              Math.abs(box.x + box.width / 2 - outer.x - outer.width / 2) < 0.5 &&
              Math.abs(box.y + box.height / 2 - outer.y - outer.height / 2) < 0.5) outer.checked = true;
          }
        }
        if (id && vectors.size < 10_000) {
          const boxes = vectors.get(id) ?? [];
          if (boxes.length < 2000) boxes.push(box);
          vectors.set(id, boxes);
        }
        break;
      }
    }
  }
  return vectors;
}

/** An accessible Figure can be drawn entirely with paths. Do not treat every rule or logo as a figure. */
function vectorFigures(sheet: Sheet, vectors: Map<string, Box[]>): void {
  if (sheet.tree) {
    for (const tag of descendants(sheet.tree, 'Figure')) {
      const boxes = tag.figures.map((figure) => figure as Box);
      for (const leaf of descendants(tag, 'content')) {
        const id = leaf.contentId;
        if (id && vectors.has(id)) boxes.push(...vectors.get(id)!);
      }
      const box = clip(bounds(boxes), sheet);
      if (box.width >= 12 && box.height >= 12) {
        const figure = { ...box, alt: tag.alt };
        tag.figures = [figure];
        sheet.figures.push(figure);
      }
    }
  }
}

/** Only use a structure tree when it accounts for the text. Broken or decorative tags are common. */
// PDF 2.0 allows other structure namespaces. Some PDF/UA-2 producers retain
// the HTML roles around their standard PDF tags and MathML subtrees.
const htmlRoles = new Map(Object.entries({
  h1: 'H1', h2: 'H2', h3: 'H3', h4: 'H4', h5: 'H5', h6: 'H6', p: 'P',
  strong: 'Strong', em: 'Em', blockquote: 'BlockQuote', a: 'Link', span: 'Span',
  ul: 'L', ol: 'L', li: 'LI', table: 'Table', tr: 'TR', th: 'TH', td: 'TD',
  img: 'Figure', svg: 'Figure', figcaption: 'Caption', caption: 'Caption',
}));

function structure(root: StructTreeNode, sheet: Sheet, links: Map<string, string>, mathSources: Map<Tag, unknown>): Tag | undefined {
  const content = new Map<string, Fragment[]>();
  const represented = new Set<Fragment>();
  const seen = new Set<string>();
  for (const item of sheet.fragments) {
    if (!item.id) continue;
    const run = content.get(item.id) ?? [];
    run.push(item);
    content.set(item.id, run);
  }
  let count = 0;
  let meaningful = false;
  function collect(node: StructTreeNode | StructTreeContent, depth: number): Tag {
    check(++count < 50_000 && depth < 64, COMPLEX);
    if ('role' in node) {
      const role = htmlRoles.get(node.role) ?? node.role;
      if (/^(P|H[1-6]?|Title|Table|L|Code|BlockQuote|Formula|Figure|Note)$/.test(role)) meaningful = true;
      const children = node.children.map((child) => collect(child, depth + 1));
      const alt = (node as { alt?: string }).alt;
      const fragments = children.flatMap((child) => child.fragments);
      // Chromium's MathML is often a deep series of NonStruct nodes, down to one per glyph.
      // A shared math font and a tight box distinguish a formula from a wrapper around a whole page.
      const math = node.role === 'NonStruct' && fragments.length > 0 && fragments.length <= 512 &&
        fragments.every((f) => f.mathFont) && bounds(fragments).height < commonSize(fragments) * 6 &&
        !children.some((c) => /^(?:P|L|Table|H\d?|Figure)$/.test(c.role));
      const tag: Tag = {
        role: math ? 'Formula' : role, children, fragments,
        figures: children.flatMap((child) => child.figures),
        alt: typeof alt === 'string' && !sheet.omitted ? imageDescription(alt) : undefined,
        span: node.colSpan, rowSpan: node.rowSpan,
        tableRef: (node as { tableRef?: string }).tableRef,
      };
      if (role === 'Span') {
        const { script, strike, underline, highlight } = node as Style;
        if (script || strike || underline || highlight) {
          tag.style = {};
          if (script === 'sub' || script === 'sup') tag.style.script = script;
          if (strike) tag.style.strike = true;
          if (underline) tag.style.underline = true;
          if (highlight) tag.style.highlight = true;
        }
      }
      if (node.role === 'Formula' && fragments.length && !sheet.omitted && mathSources.size < 256) {
        const source = (node as { mathML?: unknown }).mathML;
        if (source || children[0]?.role === 'math') mathSources.set(tag, source);
      }
      return tag;
    }
    const fragments = seen.has(node.id) ? [] : content.get(node.id) ?? [];
    seen.add(node.id);
    for (const item of fragments) represented.add(item);
    return { role: node.type, children: [], fragments, figures: [], contentId: node.id, destination: links.get(node.id) };
  }
  const tree = collect(root, 0);
  if (!meaningful) return;
  if (represented.size === sheet.fragments.length) return tree;
  // Even a small missing run can be a heading, amount or footnote. Keep the text by falling back to layout.
  sheet.warnings.push('This page has incomplete tags. Check its inferred reading order.');
  return;
}

function associateFigures(sheet: Sheet): void {
  if (!sheet.tree) return;
  for (const tag of descendants(sheet.tree, 'Figure')) {
    const identifiers = new Set(descendants(tag, 'content').map((leaf) => leaf.contentId));
    const images = sheet.figures.filter((figure) => figure.id && identifiers.has(figure.id));
    if (images.length > 0) {
      const box = bounds([...images, ...tag.figures]);
      sheet.figures = sheet.figures.filter((figure) => !images.includes(figure) && !tag.figures.includes(figure));
      const figure = { ...box, alt: tag.alt };
      sheet.figures.push(figure);
      tag.figures = [figure];
    }
  }
}

export function emptyPage(page: PDFPageProxy): Sheet {
  const viewport = page.getViewport({ scale: 1 });
  const { width, height } = viewport;
  check(width > 0 && height > 0 && Number.isFinite(width * height), 'Invalid PDF page size.');
  return { page: page.pageNumber, width, height, transform: viewport.transform, fragments: [], rules: [], figures: [], warnings: [] };
}

interface MarkedGroup {
  id?: string;
  skip: boolean;
  start: number;
  actual?: string;
}

/**
 * Inline ActualText often corrects a missing character or a ligature whose reused glyph
 * carries the wrong combining mark. A PDF may also supply unrelated invisible replacement
 * text. Only use it to repair short, visibly anchored glyphs, never to substitute prose.
 */
export function repairGlyphs(tokens: Fragment[], start: number, actual?: string): boolean {
  if (!actual || actual.length > 32 || /[\p{Cc}\p{Co}\ufffd\u202a-\u202e\u2066-\u2069]/u.test(actual) ||
      start >= tokens.length || tokens.length - start > 8) return false;
  const replacement = actual.trim();
  const group = tokens.slice(start);
  const first = group[0]!;
  const ink = group.map((token) => token.text).join('');
  if (!replacement || replacement === ink || group.some((t) => t.id !== first.id || Math.abs(t.baseline - first.baseline) > first.size * 0.3)) return false;
  const base = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '');
  const unknown = /^[\p{Co}\ufffd]+$/u.test(ink);
  if (!unknown && base(ink) !== base(replacement)) return false;
  const box = bounds(group);
  if (box.width <= 0 || box.width > 12 * first.size || replacement.length > Math.max(4, ink.length * 3)) return false;
  tokens.splice(start, group.length, { ...first, ...box, text: replacement });
  return true;
}

export async function readPage(page: PDFPageProxy, region?: Box, includeForms = false, signal = new AbortController().signal): Promise<Sheet> {
  const sheet = emptyPage(page);
  const { width, height } = sheet;
  const viewport = page.getViewport({ scale: 1 });
  // The text evaluator records the Form XObjects actually placed on the page.
  // The structure tree needs their separate parent indexes before it can match IDs.
  const content = page.getTextContent({ includeMarkedContent: true });
  const [text, tree, ops, { visible: annotations, areas }] = await Promise.all([
    content,
    region ? null : content.then(() => page.getStructTree()).catch(() => null),
    // Widget borders and comment appearances are separate from tables and diagrams in the page itself.
    page.getOperatorList({ annotationMode: AnnotationMode.DISABLE }).catch(() => null),
    pageAnnotations(page),
  ]);
  if (!region) {
    sheet.comments = pageComments(sheet.page, viewport, annotations);
    const language = languageTag(text.lang ?? undefined);
    // Typst defaults to English. Omit that implicit tag from ordinary reconstructions.
    if (sheet.page === 1 && language && language !== 'en' && language !== 'und') sheet.language = language;
  }
  if (!region && includeForms) sheet.answers = formAnswers(viewport, annotations);
  const links: (Box & { url?: string; jump?: Jump })[] = [];
  const destinations = new Map<string, string>();
  for (const link of annotations.slice(0, 500)) {
    if (link.subtype === 'Link' && typeof link.id === 'string' && typeof link.dest === 'string' && link.dest.length <= 256) {
      destinations.set('pdfjs_internal_id_' + link.id, link.dest);
    }
    const rect = link.rect;
    if (link.subtype !== 'Link' || !Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) continue;
    const box = rectangle(viewport.transform, rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]);
    const url = safeLink(link.url);
    if (url) links.push({ ...box, url });
    else if (!region) {
      const destination = link.dest;
      if (typeof destination === 'string' && destination.length <= 256) {
        (sheet.anchors ??= []).push({ ...box, destination });
        if (!/^(?:fn|_ftn|footnote-)(?:ref-?)?\d/i.test(destination)) links.push({ ...box, jump: { destination } });
      } else if (Array.isArray(destination) && destination.length <= 6) links.push({ ...box, jump: { destination } });
    }
  }
  const fonts = new Map<string, ReturnType<typeof styleOf>>();
  const stack: MarkedGroup[] = [];
  const operators = new Map<string, string>();
  let rotated = false, repaired = false;
  for (const item of text.items) {
    const group = stack.at(-1);
    if (!('str' in item)) {
      if (item.type === 'endMarkedContent') {
        const ended = stack.pop();
        if (ended && repairGlyphs(sheet.fragments, ended.start, ended.actual)) repaired = true;
      } else {
        const { tag, actualText } = item as { tag?: string; actualText?: string };
        if (tag === 'mo' && !group?.skip && item.id && actualText && /^[∫∬∭∮∏∑(){}[\]|⟨⟩]$/u.test(actualText) &&
          operators.size < 1024) operators.set(item.id, actualText);
        stack.push({ id: item.id ?? group?.id, skip: !!group?.skip || tag === 'Artifact',
          start: sheet.fragments.length, actual: tag === 'Span' ? actualText : undefined });
      }
      continue;
    }
    const str = item.str.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim() ||
      (group?.actual && /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(item.str) ? '\ufffd' : '');
    if (!str || group?.skip && !region) continue;
    const tr = Util.transform(viewport.transform, item.transform);
    const size = Math.hypot(tr[2]!, tr[3]!);
    if (!Number.isFinite(size) || size <= 0) continue;
    const vertical = Math.abs(tr[1]!) > Math.abs(tr[0]!);
    rotated ||= vertical || item.dir === 'ttb';
    const box: Box = { x: tr[4]!, y: tr[5]! - size * 0.82, width: item.width, height: size };
    if (vertical) {
      box.y = tr[5]! - (tr[1]! < 0 ? item.width : 0);
      box.height = item.width;
      box.width = size;
    }
    if (!finite(box) || right(box) < 0 || bottom(box) < 0 || box.x > width || box.y > height) continue;
    if (!fonts.has(item.fontName)) fonts.set(item.fontName, styleOf(page, item.fontName, text.styles[item.fontName]?.fontFamily ?? ''));
    sheet.fragments.push({ ...box, ...fonts.get(item.fontName), fontKey: item.fontName, size, text: str, id: group?.id, rtl: item.dir === 'rtl', vertical, baseline: tr[5]! });
    check(sheet.fragments.length <= MAX_FRAGMENTS, COMPLEX);
  }
  if (rotated) sheet.warnings.push('Check rotated or vertical text.');
  if (repaired) sheet.warnings.push('Some glyphs were recovered from PDF replacement text. Check the spelling and numbers.');
  const ref = page.ref;
  const prefix = ref ? `p${ref.num}R${ref.gen || ''}_mc` : sheet.fragments.find((t) => t.id)?.id?.replace(/\d+$/, '') ?? '';
  const paths: Drawing[] = [];
  const covers: Paint[] = [];
  const vectors = ops && graphics(sheet, ops, viewport.transform, prefix, paths, covers);
  if (ops) await visibleText(sheet, page, ops, covers, signal);
  if (areas.length) {
    sheet.fragments = sheet.fragments.filter((t) => !areas.some((area) => overlaps(t, area)));
    if (!region) sheet.redactions = areas;
  }
  const hidden = sheet.omitted;
  const safe = !hidden ? links : hidden.length > 512 ? [] : links.filter((link) => !hidden.some((box) => overlaps(box, link)));
  if (safe.length < links.length) destinations.clear();
  decorate(sheet, safe, ops);
  check(sheet.fragments.length <= MAX_FRAGMENTS, COMPLEX);
  if (region) {
    // A manually selected area can cut across tag boundaries, cover a diagram label,
    // or deliberately pick up a margin note. Infer from only the chosen glyphs.
    const area = { x: region.x * width, y: region.y * height, width: region.width * width, height: region.height * height };
    const inside = (b: Box) => b.x <= right(area) && right(b) >= area.x && b.y <= bottom(area) && bottom(b) >= area.y;
    sheet.fragments = selectedText(sheet.fragments, area, ops);
    sheet.rules = sheet.rules.filter(inside);
    sheet.verticals = sheet.verticals?.filter(inside);
    sheet.bullets = sheet.bullets?.filter(inside);
    sheet.tasks = sheet.tasks?.filter(inside);
    sheet.anchors = undefined;
    sheet.figures = [];
    return sheet;
  }
  if (tree && !areas.length) {
    const sources = new Map<Tag, unknown>();
    try { sheet.tree = structure(tree, sheet, destinations, sources); }
    catch { sheet.warnings.push('This page has unreadable tags. Check its inferred reading order.'); }
    if (sheet.tree && sources.size) {
      const { readPresentations } = await import('./presentation');
      await readPresentations(sources, signal, (id) => vectors?.get(id)?.length ? operators.get(id) : undefined);
    }
  }
  if (vectors) {
    vectorFigures(sheet, vectors);
    associateFigures(sheet);
    diagrams(sheet, paths);
  } else sheet.warnings.push('Some images or text styles could not be read.');
  return sheet;
}
