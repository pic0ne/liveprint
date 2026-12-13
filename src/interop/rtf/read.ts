import type { ImagePath } from '../../images';
import type { Bytes } from '../../protocol';
import { includeParts, inspectParts, pageCounter, type PageRequest } from '../pageParts';
import { pageParts, stationery } from './pageParts';
import { Comments } from '../comments';
import { CHECK_LINK, CHECK_MATH, Conversion, type Converted, Grid, ListBuilder } from '../convert';
import { check } from '../limits';
import { cleanTex } from '../math/read';
import { type Alignment, type Block, type Inline, paragraph, plain, safeLink, skipText, type Style, taskMarker, trimInline } from '../rich';
import { COMPLEX } from '../tree';
import { namedStyle } from '../word/styles';
import { equation, picture, pictureFrame } from './objects';
import { control, type Group, groups, isGroup, parseRtf, textOf } from './parse';

const skip = new Set(('fonttbl filetbl colortbl stylesheet revtbl rsidtbl info generator listtable listoverridetable ' +
  'themedata datastore xmlnstbl latentstyles pgptbl colorschememapping docvar private userprops template ' +
  'ftnsep ftnsepc ftncn aftnsep aftnsepc aftncn annotation atnauthor atnid atntime author comment ' +
  'bkmkstart bkmkend xe tc pn fldinst htmltag mhtmltag formfield datafield objdata objclass result ' +
  'shpinst shprslt nonshppict mmathPict picprop list leveltext levelnumbers').split(' '));
const optional = new Set('footnote shppict ud fldrslt'.split(' '));
const layout = 'Page headers, footers, floating objects and advanced layout may be missing.';
const revisions = 'Comments, deleted text and change history are not in the Markdown.';

/** Ignore all comment metadata, objects, field instructions and non-text destinations. */
function commentText(body: Group): string {
  let hidden = false, deleted = false;
  const parts: string[] = [];
  for (const token of body.items) {
    if (typeof token === 'string') {
      if (!hidden && !deleted) parts.push(token);
    } else if (isGroup(token)) {
      if (!hidden && !deleted && !token.optional && /^(?:|pard|plain|f|fs|b|i|ul|cf|s|lang|rtlch|ltrch|loch|hich|fldrslt)$/.test(token.kind)) {
        parts.push(commentText(token));
      }
    } else if (token.word === 'v' || token.word === 'webhidden') hidden = token.n !== 0;
    else if (token.word === 'deleted') deleted = token.n !== 0;
    else if (token.word === 'par' || token.word === 'line') parts.push(' ');
  }
  return parts.join('');
}

interface Paragraph {
  pageBefore?: boolean;
  name?: string;
  level?: number;
  indent?: number;
  align?: Alignment;
  list?: number;
  depth?: number;
  cell?: boolean;
}
interface Format {
  style: Style;
  p: Paragraph;
  hidden?: boolean;
  deleted?: boolean;
}

function definitions(root: Group) {
  const raw = new Map<number, { name: string; base?: number; page?: boolean; outline?: number }>();
  const fonts = new Set<number>(), characters = new Map<number, string>();
  const styles = groups(root, 'stylesheet')[0], table = groups(root, 'fonttbl')[0];
  if (styles) for (const style of groups(styles)) {
    const name = textOf(style).split(';')[0]!.trim().slice(0, 256);
    const id = control(style, 's')?.n, char = control(style, 'cs')?.n;
    const before = control(style, 'pagebb');
    if (id !== undefined) raw.set(id, {
      name, base: control(style, 'sbasedon')?.n, page: before && before.n !== 0, outline: control(style, 'outlinelevel')?.n,
    });
    if (char !== undefined) characters.set(char, name);
  }
  const resolved = new Map<number, Paragraph>();
  function paragraphStyle(id: number): Paragraph {
    const known = resolved.get(id);
    if (known) return known;
    const result: Paragraph = {};
    for (let item = raw.get(id), depth = 0; item && depth < 24; depth++) {
      result.pageBefore ??= item.page;
      if (item.outline !== undefined) result.level ??= item.outline >= 0 && item.outline < 9 ? Math.min(6, item.outline + 1) : 0;
      const { level, quote, role } = namedStyle(item.name);
      if (level || quote || role) result.name ??= item.name;
      if (item.base === undefined || item.base === id) break;
      item = raw.get(item.base);
    }
    if (raw.has(id)) resolved.set(id, result);
    return result;
  }
  if (table) for (const font of groups(table)) {
    const id = control(font, 'f')?.n;
    if (id !== undefined && (control(font, 'fmodern') || /\b(?:Courier|Consolas|Menlo|Mono)\b/i.test(textOf(font)))) fonts.add(id);
  }

  const lists = new Map<number, (number | undefined)[]>(), overrides = new Map<number, number>();
  const listTable = groups(root, 'listtable')[0], override = groups(root, 'listoverridetable')[0];
  if (listTable) for (const group of groups(listTable, 'list')) {
    const id = control(group, 'listid')?.n;
    if (id === undefined) continue;
    lists.set(id, groups(group, 'listlevel').map((level) => {
      const mode = control(level, 'levelnfc')?.n;
      return mode === 23 || mode === 255 ? undefined : control(level, 'levelstartat')?.n ?? 1;
    }));
  }
  if (override) for (const group of groups(override, 'listoverride')) {
    const id = control(group, 'listid')?.n, ls = control(group, 'ls')?.n;
    if (id !== undefined && ls !== undefined) overrides.set(ls, id);
  }
  const start = (id: number, depth: number) => lists.get(overrides.get(id) ?? id)?.[depth];
  return { fonts, characters, start, paragraphStyle };
}

export interface RtfOptions {
  used?: ReadonlyMap<ImagePath, Blob>;
  reservedNotes?: ReadonlySet<string>;
  clipboard?: boolean;
  pageParts?: PageRequest;
}

export async function readRtf(input: Bytes | string, options: RtfOptions = {}): Promise<Converted> {
  const ctx = new Conversion(options.used, options.reservedNotes);
  const { doc, warnings } = ctx;
  const root = parseRtf(input, warnings);
  const comments = new Comments();
  const defs = definitions(root);
  let notes = 0, runs = 0;

  async function blocks(root: Group, note = false): Promise<Block[]> {
    const out = new ListBuilder();
    const pagePart = stationery.test(root.kind);
    let counter = false;
    let line: Inline[] = [], cell: Inline[] = [], grid: Grid | undefined, row = false;
    let align: Alignment | undefined, mark = '', current: Paragraph = {};
    function add(item: Inline, fmt: Format): void {
      if (fmt.hidden || fmt.deleted) return;
      check(++runs < 140_000, COMPLEX);
      if (!note) comments.track(item);
      current = fmt.p;
      line.push(item);
    }
    function table(): void {
      const block = grid?.block();
      if (block) out.add(block);
      grid = undefined;
    }
    function endCell(): void {
      grid ??= new Grid(warnings);
      if (!row) grid.row();
      grid.add(trimInline(cell), align);
      cell = [];
      align = undefined;
      row = true;
    }
    function endLine(inCell = false): void {
      let body = trimInline(line);
      const p = current, marker = mark;
      if (counter && body.every((i) => 'text' in i || 'br' in i) && pageCounter(plain(body))) body = [];
      counter = false;
      mark = '';
      line = [];
      if (inCell || p.cell) {
        if (body.length && cell.length) cell.push({ br: true });
        cell.push(...body);
        align ??= p.align;
        return;
      }
      if (!body.length) return;
      table();
      if (p.pageBefore && !note) out.add({ kind: 'pagebreak' });
      const { level: named, role, quote, language } = namedStyle(p.name ?? '');
      const level = (p.level ?? named) || undefined;
      const text = plain(body).trim();
      if (!note && !options.clipboard && text) {
        if (role === 'title' && !doc.title) { doc.title = text; return; }
        if (role === 'author') { (doc.authors ??= []).push(text); return; }
        if (role === 'date' && !doc.date) { doc.date = text; return; }
      }
      if (role === 'code') {
        const last = out.blocks.at(-1);
        if (last?.kind === 'code' && last.language === language) last.text += '\n' + text;
        else out.add({ kind: 'code', text, language });
        return;
      }
      if (body.length === 1 && 'math' in body[0]!) { out.add({ kind: 'math', tex: body[0]!.math }); return; }
      if (level && body.every((item) => item.bold)) body = body.map((item) => ({ ...item, bold: false }));
      // Some producers leave complex display math as literal delimited TeX.
      if (text.startsWith('$$') && text.endsWith('$$') && text.includes('\\') && body.every((item) => 'text' in item && !item.code)) {
        const tex = cleanTex(text.slice(2, -2));
        if (tex) { out.add({ kind: 'math', tex }); return; }
      }
      const direct = p.indent && 'text' in body[0]! ? /^(\d+[.)]|[•⁃·▪◦–-])\t\s*/.exec(text) : null;
      if (direct) body = skipText(body, direct[0].length);
      const task = taskMarker(body);
      if (p.list || marker || direct || task) {
        const depth = p.depth ?? Math.max(0, Math.round((p.indent ?? 0) / 360) - 1);
        const label = marker || direct?.[1] || '';
        const number = /^(\d{1,9})[.)]?/.exec(label)?.[1];
        const start = number ? Number(number) : p.list ? defs.start(p.list, depth) : undefined;
        out.item(paragraph(task?.body ?? trimInline(body)), String(p.list ?? 'text'), depth, start, task?.checked);
      } else if (quote) out.add({ kind: 'quote', blocks: [paragraph(body)] });
      else out.add(paragraph(body, level));
    }

    async function walk(group: Group, parent: Format): Promise<void> {
      const fmt: Format = { ...parent, p: { ...parent.p }, style: { ...parent.style } };
      for (const token of group.items) {
        if (typeof token === 'string') {
          add({ text: token, ...fmt.style }, fmt);
          continue;
        }
        if (isGroup(token)) {
          const key = token.kind;
          if (stationery.test(key) || key === 'object') { warnings.add(layout); continue; }
          if (key === 'annotation') warnings.add(revisions);
          if (!note && !fmt.hidden && !fmt.deleted && !options.clipboard) {
            if (key === 'atrfstart') comments.start(textOf(token).trim());
            if (key === 'atrfend') comments.end(textOf(token).trim());
            if (key === 'annotation') {
              const reference = groups(token, 'atnref')[0];
              const id = reference ? textOf(reference).trim() : '#' + comments.size;
              comments.reference(id);
              comments.message(id, commentText(token));
            }
          }
          if (key === 'atrfstart' || key === 'atrfend') continue;
          if (skip.has(key) || token.optional && !optional.has(key) || fmt.hidden || fmt.deleted) continue;
          switch (key) {
            case 'upr': {
              const selected = groups(token, 'ud')[0] ?? groups(token)[0];
              if (selected) await walk(selected, fmt);
              break;
            }
            case 'listtext': case 'pntext': mark = textOf(token).trim(); break;
            case 'pict': add(await picture(token, ctx), fmt); break;
            case 'shp': {
              const found = await pictureFrame(token, ctx);
              if (found) add(found, fmt);
              warnings.add(layout);
              break;
            }
            case 'mmath': {
              const math = equation(token);
              if (math) add({ math }, fmt);
              else {
                warnings.add(CHECK_MATH);
                const fallback = groups(token, 'mmathPict')[0];
                if (fallback) await walk(fallback, fmt);
                else add({ text: '[Formula]' }, fmt);
              }
              break;
            }
            case 'footnote': {
              if (note) break;
              const id = ctx.note(String(++notes));
              const body = await blocks(token, true);
              if (body.length) { doc.notes.set(id, body); add({ note: id }, fmt); }
              break;
            }
            case 'field': {
              const field = groups(token, 'fldinst')[0], result = groups(token, 'fldrslt')[0];
              const code = field ? textOf(field).trim() : '';
              if (pagePart && /^(?:PAGE|NUMPAGES|SECTIONPAGES)\b/i.test(code)) counter = true;
              if (/^TOC\b/i.test(code)) { endLine(); table(); out.add({ kind: 'toc' }); break; }
              const link = /^HYPERLINK\s+(?:"([^"]+)"|(\S+))/i.exec(code);
              const href = link && safeLink(link[1] ?? link[2]);
              if (link && !href) warnings.add(CHECK_LINK);
              if (result) await walk(result, href ? { ...fmt, style: { ...fmt.style, href } } : fmt);
              break;
            }
            default: await walk(token, fmt);
          }
          continue;
        }
        const { word, n } = token, on = n !== 0;
        switch (word) {
          case 'pard': fmt.p = {}; break;
          case 'plain': fmt.style = fmt.style.href ? { href: fmt.style.href } : {}; fmt.hidden = false; break;
          case 'b': fmt.style.bold = on; break;
          case 'i': fmt.style.italic = on; break;
          case 'strike': case 'striked': fmt.style.strike = on; break;
          case 'ul': case 'uld': case 'uldb': case 'ulw': case 'uldash': case 'ulwave': fmt.style.underline = on; break;
          case 'ulnone': fmt.style.underline = false; break;
          case 'highlight': fmt.style.highlight = (n ?? 0) > 0; break;
          case 'super': case 'sub': fmt.style.script = on ? word === 'sub' ? 'sub' : 'sup' : undefined; break;
          case 'nosupersub': fmt.style.script = undefined; break;
          case 'v': case 'webhidden': fmt.hidden = on; break;
          case 'deleted': warnings.add(revisions); fmt.deleted = on; break;
          case 'f': fmt.style.code = defs.fonts.has(n ?? -1); break;
          case 'cs': if (/^(?:Verbatim Char|Code|HTML Code|Source Code)$/i.test(defs.characters.get(n ?? -1) ?? '')) fmt.style.code = true; break;
          case 's': {
            const { name, level, pageBefore } = defs.paragraphStyle(n ?? -1);
            Object.assign(fmt.p, { name, level, pageBefore });
            break;
          }
          case 'pagebb': fmt.p.pageBefore = on; break;
          case 'outlinelevel': fmt.p.level = n !== undefined && n >= 0 && n < 9 ? Math.min(6, n + 1) : 0; break;
          case 'ls': fmt.p.list = n; break;
          case 'ilvl': fmt.p.depth = n; break;
          case 'li': fmt.p.indent = n; break;
          case 'qc': fmt.p.align = 'center'; break;
          case 'qr': fmt.p.align = 'right'; break;
          case 'ql': fmt.p.align = 'left'; break;
          case 'intbl': fmt.p.cell = on; break;
          case 'cell': case 'nestcell': endLine(true); endCell(); break;
          case 'row': case 'nestrow': if (line.length || cell.length) { endLine(true); endCell(); } row = false; break;
          case 'page':
            if (!fmt.hidden && !fmt.deleted && !note && !fmt.p.cell) {
              endLine();
              table();
              out.add({ kind: 'pagebreak' });
            }
            break;
          case 'par': case 'sect': case '\r': case '\n': endLine(); break;
          case 'line': add({ br: true }, fmt); break;
        }
      }
    }
    await walk(root, { style: {}, p: {} });
    endLine();
    if (cell.length) endCell();
    table();
    return out.blocks;
  }
  const parts = options.clipboard ? [] : pageParts(root, (item) => blocks(item, true));
  if (options.pageParts === 'inspect') return inspectParts(ctx, parts);
  doc.blocks = await blocks(root);
  if (options.pageParts) await includeParts(ctx, parts, options.pageParts);
  const width = control(root, 'paperw')?.n, margin = control(root, 'margl')?.n;
  const result = comments.finish(doc, ctx.finish(!options.clipboard && width && (Math.abs(width - 11906) < 140 || Math.abs(width - 12240) < 140)
    ? { theme: 'book', paper: width > 12000 ? 'us-letter' : 'a4', margins: margin && margin < 1190 ? 'narrow' : margin && margin > 1700 ? 'wide' : 'normal' }
    : undefined));
  if (parts.length) result.hasPageParts = true;
  return result;
}
