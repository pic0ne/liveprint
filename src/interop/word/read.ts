import type { ImagePath } from '../../images';
import { type PageSettings } from '../../settings';
import { Comments } from '../comments';
import { readDocumentLanguage } from '../language';
import { visibleImage } from '../placement';
import {
  alignment, asInline, CHECK_LINK, CHECK_MATH, Conversion, type Converted, EXTERNAL_IMAGE, Grid, ListBuilder, MISSING_IMAGE, RUBY,
} from '../convert';
import { check, MAX_IMAGE } from '../limits';
import { readOfficeMath } from '../math/read';
import { type Block, imageDescription, type Inline, paragraph, plain, safeLink, taskMarker, trimInline } from '../rich';
import { child, content, type Element, first, named } from '../tree';
import type { Archive } from '../zip';
import { Fields } from './fields';
import type { Part } from '../opc';
import { includeParts, inspectParts, pageCounter, type PageRequest } from '../pageParts';
import { hasPageField, pageParts } from './pageParts';
import { mainPart, relatedPart } from './package';
import { wordPlacement } from './picture';
import { type RunStyle, Styles, value } from './styles';

const REVISIONS = 'Visible edits were accepted. Comments, deleted text and revision history are not in the Markdown.';
const OBJECTS = 'Some drawings, charts or embedded objects could not be represented in Markdown.';
const MERGED = 'Merged cells were expanded into a rectangular table. Check the blank cells.';
const LAYOUT = 'Repeating headers and footers, floating positions and section layouts may change.';

/** A paragraph's sectPr ends its section. How the next section starts is recorded at
 * the end of that next section, including the final sectPr directly under body. */
function sectionStarts(body: Element): Set<Element> {
  const starts = new Set<Element>();
  let newPage = true;
  for (let i = body.children.length - 1; i >= 0; i--) {
    const node = body.children[i]!;
    const section = node.name === 'w:sectPr' ? node : node.name === 'w:p' ? child(child(node, 'w:pPr'), 'w:sectPr') : undefined;
    if (!section) continue;
    const next = body.children[i + 1];
    if (newPage && next && node !== section) starts.add(next);
    newPage = /^(nextPage|evenPage|oddPage)$/.test(value(section, 'type') ?? 'nextPage');
  }
  return starts;
}

function pageSettings(body: Element): PageSettings | undefined {
  const section = child(body, 'w:sectPr');
  const size = child(section, 'w:pgSz')?.attributes;
  if (!size) return;
  const w = Math.min(Number(size['w:w']), Number(size['w:h']));
  const margin = Number(child(section, 'w:pgMar')?.attributes['w:left']) / 1440 * 25.4;
  return { paper: Math.abs(w - 12_240) < 150 ? 'us-letter' : 'a4', margins: margin < 21 ? 'narrow' : margin > 30 ? 'wide' : 'normal', theme: 'book' };
}

const wrappers = new Set(['w:sdt', 'w:sdtContent', 'w:ins', 'w:moveTo', 'w:smartTag', 'w:customXml', 'w:dir', 'w:bdo']);
const changes = new Set(['w:ins', 'w:del', 'w:moveTo', 'w:moveFrom', 'w:commentReference', 'w:commentRangeStart']);

/** Comment bodies contribute visible text only. Never follow their relationships or read author metadata. */
function commentText(node: Element, styles: Styles): string {
  switch (node.name) {
    case 'w:t': return content(node);
    case 'w:br': case 'w:cr': case 'w:tab': return ' ';
    case 'w:r':
      if (styles.run(child(node, 'w:rPr'), {}).hidden) return '';
      break;
    case 'w:p':
      if (styles.paragraph(child(node, 'w:pPr')).style.hidden) return '';
      break;
    case 'w:ins': case 'w:hyperlink': break;
    default: return '';
  }
  return node.children.map((n) => commentText(n, styles)).join('');
}

/** WordprocessingML has a separate relationship scope for each part, including notes. */
export async function readWord(zip: Archive, signal?: AbortSignal, prepared?: Part, request?: PageRequest): Promise<Converted> {
  const main = prepared ?? await mainPart(zip);
  const body = child(main.root, 'w:body');
  check(body, 'This Word document has no body.');
  const styles = new Styles((await relatedPart(zip, main, 'styles'))?.root, (await relatedPart(zip, main, 'numbering'))?.root);
  const ctx = new Conversion();
  const starts = sectionStarts(body);
  const comments = new Comments();
  const { doc, warnings } = ctx;
  if (main.properties) doc.language = await readDocumentLanguage(zip, main.properties);
  const fields = new Fields(warnings);
  const used = new Map<string, ImagePath>();
  const notes = new Map<string, string>();
  let toc = false;
  const note = (kind: string, id: string): Inline => {
    const key = kind + ':' + id;
    const label = ctx.note(key);
    notes.set(key, label);
    return { note: label };
  };

  async function picture(drawing: Element, owner: Part): Promise<Inline[]> {
    const props = first(drawing, 'wp:docPr') ?? first(drawing, 'pic:cNvPr');
    const alt = imageDescription(props?.attributes.descr ?? props?.attributes.title ?? first(drawing, 'v:shape')?.attributes.alt);
    const image = first(drawing, 'a:blip')?.attributes;
    const id = image?.['r:embed'] ?? first(drawing, 'v:imagedata')?.attributes['r:id'];
    const rel = owner.rels.get(id ?? '');
    if (rel?.external || !id && image?.['r:link']) warnings.add(EXTERNAL_IMAGE);
    else if (rel?.type === 'image' && zip.has(rel.target)) {
      try {
        const frame = wordPlacement(drawing);
        const key = JSON.stringify([rel.target, frame]);
        const known = used.get(key);
        if (known) return [{ image: known, alt }];
        const bytes = await zip.read(rel.target, MAX_IMAGE);
        const file = rel.target.split('/').at(-1)!;
        const path = await ctx.assets.add(file, await visibleImage(bytes, frame));
        used.set(key, path);
        return [{ image: path, alt }];
      } catch { warnings.add(MISSING_IMAGE); }
    } else {
      const box = first(drawing, 'w:txbxContent');
      if (box) return asInline(await blocks(box, owner));
      warnings.add(OBJECTS);
    }
    return [{ text: alt || '[Image unavailable]' }];
  }

  async function runs(parent: Element, owner: Part, style: RunStyle = {}): Promise<Inline[]> {
    const result: Inline[] = [];
    for (const n of parent.children) {
      const field = fields.display.get(n);
      if (field?.omit) continue;
      if (field?.note) {
        if (owner === main) result.push(note('footnote', field.note));
        continue;
      }
      const text = (value: string) => {
        if (!value) return;
        const run = { text: value, ...style, href: field?.href ?? style.href };
        if (owner === main) comments.track(run);
        result.push(run);
      };
      if (changes.has(n.name)) warnings.add(REVISIONS);
      switch (n.name) {
        case 'w:commentRangeStart': if (owner === main) comments.start(n.attributes['w:id']); break;
        case 'w:commentRangeEnd': if (owner === main) comments.end(n.attributes['w:id']); break;
        case 'w:commentReference': if (owner === main) comments.reference(n.attributes['w:id']); break;
        case 'w:r': {
          const attrs = styles.run(child(n, 'w:rPr'), style);
          if (!attrs.hidden) result.push(...await runs(n, owner, attrs));
          break;
        }
        case 'w:t': text(content(n)); break;
        case 'w:ruby': {
          const base = child(n, 'w:rubyBase'), ruby = child(n, 'w:rt');
          if (base) result.push(...await runs(base, owner, style));
          const guide = ruby && plain(await runs(ruby, owner, style)).trim();
          if (guide) {
            warnings.add(RUBY);
            text('（' + guide + '）');
          }
          break;
        }
        case 'w:tab': text('\t'); break;
        case 'w:noBreakHyphen': text('‑'); break;
        case 'w:softHyphen': text('\u00ad'); break;
        case 'w:br': case 'w:cr':
          result.push(n.attributes['w:type'] === 'page' ? { br: true, page: true } : { br: true });
          break;
        case 'w:hyperlink': {
          const rel = owner.rels.get(n.attributes['r:id'] ?? '');
          const anchor = n.attributes['w:anchor'];
          const href = rel?.type === 'hyperlink' && rel.external ? safeLink(rel.target) : anchor ? safeLink('#' + anchor) : undefined;
          if (!href) warnings.add(CHECK_LINK);
          result.push(...await runs(n, owner, { ...style, href }));
          break;
        }
        case 'w:fldSimple': result.push(...await runs(n, owner, style)); break;
        case 'w:footnoteReference': case 'w:endnoteReference': {
          const id = n.attributes['w:id'];
          if (id && owner === main) result.push(note(n.name === 'w:footnoteReference' ? 'footnote' : 'endnote', id));
          break;
        }
        case 'm:oMath': case 'm:oMathPara': {
          const math = readOfficeMath(n);
          if (math) result.push({ math });
          else {
            warnings.add(CHECK_MATH);
            result.push({ text: '[Formula]', code: true });
          }
          break;
        }
        case 'w:drawing': case 'w:pict': {
          for (const item of await picture(n, owner)) result.push({ ...item, href: field?.href ?? style.href });
          break;
        }
        case 'w:object': warnings.add(OBJECTS); text('[Embedded object]'); break;
        case 'mc:AlternateContent': {
          const choice = child(n, 'mc:Choice');
          const preferred = first(choice, 'a:blip') || first(choice, 'w:txbxContent') || first(choice, 'm:oMath') ? choice :
            child(n, 'mc:Fallback') ?? choice;
          if (preferred) result.push(...await runs(preferred, owner, style));
          break;
        }
        default: if (wrappers.has(n.name)) result.push(...await runs(n, owner, style));
      }
    }
    return result;
  }

  async function table(n: Element, owner: Part): Promise<Block | undefined> {
    const grid = new Grid(warnings);
    for (const row of named(n, 'w:tr')) {
      if (child(child(row, 'w:trPr'), 'w:del')) { warnings.add(REVISIONS); continue; }
      grid.row();
      const before = Number(value(child(row, 'w:trPr'), 'gridBefore') ?? 0);
      if (before) grid.add([], undefined, before);
      for (const cell of named(row, 'w:tc')) {
        const props = child(cell, 'w:tcPr');
        const p = child(cell, 'w:p');
        const align = alignment(value(child(p, 'w:pPr'), 'jc'));
        const across = Number(value(props, 'gridSpan') ?? 1);
        if (child(props, 'w:vMerge')) warnings.add(MERGED);
        const body = asInline(await blocks(cell, owner), true);
        grid.add(body, align, across);
      }
    }
    return grid.block();
  }

  async function blocks(parent: Element, owner: Part): Promise<Block[]> {
    fields.index(parent);
    const out = new ListBuilder();
    let quoted: ListBuilder | undefined;
    const taskIndents: number[] = [];
    function taskLevel(indent: number) {
      while (taskIndents.length && indent < taskIndents.at(-1)! - 40) taskIndents.pop();
      if ((!taskIndents.length || indent > taskIndents.at(-1)! + 40) && taskIndents.length < 9) taskIndents.push(indent);
      return taskIndents.length - 1;
    }
    const addToc = () => {
      if (!toc) out.add({ kind: 'toc' });
      toc = true;
    };
    for (const n of parent.children) {
      signal?.throwIfAborted();
      if (starts.has(n)) out.add({ kind: 'pagebreak' });
      if (changes.has(n.name)) warnings.add(REVISIONS);
      if (wrappers.has(n.name)) {
        const gallery = first(child(n, 'w:sdtPr'), 'w:docPartGallery');
        if (/table of contents/i.test(gallery?.attributes['w:val'] ?? '')) addToc();
        else for (const b of await blocks(n, owner)) out.add(b);
      } else if (n.name === 'w:tbl') {
        const result = await table(n, owner);
        if (result) out.add(result);
      } else if (n.name === 'w:altChunk') warnings.add(OBJECTS);
      else if (n.name === 'w:p') {
        const props = child(n, 'w:pPr');
        const { level, quote, role, list, style, language, indent, pageBefore } = styles.paragraph(props);
        if (pageBefore && parent === body) out.add({ kind: 'pagebreak' });
        if (child(props, 'w:sectPr')) warnings.add(LAYOUT);
        if (role === 'toc' || fields.contents.has(n)) addToc();
        if (role === 'toc') continue;
        const all = await runs(n, owner, style);
        const items = trimInline(all);
        if (owner !== main && (owner.root.name === 'w:hdr' || owner.root.name === 'w:ftr') &&
            items.every((i) => 'text' in i || 'br' in i) && hasPageField(n) && pageCounter(plain(items))) continue;
        const previous = out.blocks.at(-1);
        if (role === 'code') {
          const text = plain(all);
          if (previous?.kind === 'code' && previous.language === language) previous.text += '\n' + text;
          else if (list?.continuation) out.continue({ kind: 'code', text, language }, list.depth);
          else out.add({ kind: 'code', text, language });
          continue;
        }
        if (role === 'rule' || !items.length && child(child(props, 'w:pBdr'), 'bottom')) {
          out.add({ kind: 'rule' });
          continue;
        }
        if (!items.length) continue;
        const text = plain(items);
        if (parent === body && !out.blocks.length) {
          if (role === 'title' && !doc.title) { doc.title = text; continue; }
          if (role === 'author') { (doc.authors ??= []).push(text); continue; }
          if (role === 'date' && !doc.date) { doc.date = text; continue; }
        }
        if (role === 'caption' && previous?.kind === 'paragraph' && previous.content.length === 1 &&
          'image' in previous.content[0]! && previous.content[0].alt === text) continue;
        if (items.length === 1 && 'math' in items[0]! && child(n, 'm:oMathPara')) {
          const block = { kind: 'math' as const, tex: items[0].math };
          if (list?.continuation) out.continue(block, list.depth);
          else out.add(block);
          continue;
        }
        const checkbox = first(n, 'w14:checkbox');
        const box = taskMarker(items);
        if (list?.continuation && !level) {
          const block = paragraph(items);
          out.continue(quote ? { kind: 'quote', blocks: [block] } : block, list.depth);
          continue;
        }
        let target = out;
        if (quote) {
          if (!quoted || previous?.kind !== 'quote' || quoted.blocks !== previous.blocks) {
            quoted = new ListBuilder();
            out.add({ kind: 'quote', blocks: quoted.blocks });
          }
          target = quoted;
        }
        if (checkbox || box || list?.checked !== undefined) {
          const done = checkbox ? /^(?:true|1|on)$/i.test(child(checkbox, 'w14:checked')?.attributes['w14:val'] ?? '') : box?.checked ?? list?.checked;
          target.item(paragraph(box?.body ?? items), list?.id ?? 'tasks', list?.depth ?? taskLevel(indent ?? 0), list?.start, done, list);
        } else if (list && !level) target.item(paragraph(items), list.id, list.depth, list.start, undefined, list);
        else {
          taskIndents.length = 0;
          const block = paragraph(items, level);
          if (level) for (const mark of named(n, 'w:bookmarkStart')) ctx.bookmarks.set(block, mark.attributes['w:name']);
          target.add(block);
        }
      }
    }
    return out.blocks;
  }
  const parts = await pageParts(zip, main, body, blocks);
  if (request === 'inspect') return inspectParts(ctx, parts);
  doc.blocks = await blocks(body, main);
  for (const kind of ['footnote', 'endnote'] as const) {
    if (![...notes.keys()].some((key) => key.startsWith(kind + ':'))) continue;
    const part = await relatedPart(zip, main, kind === 'footnote' ? 'footnotes' : 'endnotes');
    if (!part) continue;
    for (const item of named(part.root, 'w:' + kind)) {
      const label = notes.get(kind + ':' + item.attributes['w:id']);
      if (label && !doc.notes.has(label)) doc.notes.set(label, await blocks(item, part));
    }
  }
  if (doc.notes.size < notes.size) warnings.add('Some note definitions were missing. Check the references.');
  if (request) await includeParts(ctx, parts, request);
  if (parts.length || first(body, 'wp:anchor')) warnings.add(LAYOUT);
  if (comments.size) {
    try {
      const part = await relatedPart(zip, main, 'comments');
      if (!part) warnings.add('The original comments could not be found.');
      for (const comment of named(part?.root, 'w:comment')) {
        const id = comment.attributes['w:id'];
        if (comments.wants(id)) comments.message(id, named(comment, 'w:p').map((p) => commentText(p, styles)).join('\n'));
      }
    } catch { warnings.add('The original comments could not be read.'); }
  }
  const result = comments.finish(doc, ctx.finish(pageSettings(body)));
  if (parts.length) result.hasPageParts = true;
  return result;
}
