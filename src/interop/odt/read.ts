import type { Bytes } from '../../protocol';
import { asInline, CHECK_LINK, CHECK_MATH, Conversion, type Converted, Grid, RUBY } from '../convert';
import { check, MAX_TEXT } from '../limits';
import { readAnnotatedMath } from '../math/annotation';
import { type Block, type Inline, paragraph, plain, safeLink, type Style, taskMarker, trimInline } from '../rich';
import { child, COMPLEX, type Element, first, named } from '../tree';
import type { Archive } from '../zip';
import { type OdfParts, odfParts } from '../odf';
import { Comments } from '../comments';
import { readDocumentLanguage } from '../language';
import { ODT } from '../detect';
import { includeParts, inspectParts, pageCounter, type PageRequest } from '../pageParts';
import { pageParts } from './pageParts';
import { frames } from './package';
import { pageSettings, start, Styles } from './styles';

const changes = 'Comments, deleted text and change history are not in the Markdown.';
const layout = 'Check page headers, footers, floating drawings and layout against the original.';
const fields = new Set(('text:span text:a loext:content-control text:ruby-base text:date text:time text:author-name text:sequence text:title text:subject text:placeholder ' +
  'text:bookmark-ref text:reference-ref text:sequence-ref text:variable-get text:user-field-get text:database-display text:page-number text:page-count').split(' '));
function count(value: string | undefined, max: number): number {
  const size = value === undefined ? 1 : Number(value);
  check(Number.isSafeInteger(size) && size >= 1 && size <= max, COMPLEX);
  return size;
}

export async function readOdt(source: Archive | Bytes | OdfParts, request?: PageRequest): Promise<Converted> {
  const { type, document, styles, zip } = 'document' in source ? source : await odfParts(source);
  check(type === ODT, 'Choose an OpenDocument text file.');
  const body = child(child(document, 'office:body'), 'office:text');
  check(body, 'This OpenDocument has no text body.');
  let style = new Styles(styles, document);
  const masters = new Set<string>();
  function useMaster(name?: string) {
    if (name || !masters.size) masters.add(name ?? '');
  }
  const ctx = new Conversion();
  const comments = new Comments();
  const { doc, warnings } = ctx;
  doc.language = zip ? await readDocumentLanguage(zip, 'meta.xml', true) : await readDocumentLanguage(document);
  let frame = frames(ctx, style, zip);
  const counts = new Map<string, number>();
  let expanded = 0, noteId = 0;
  if (first(body, 'office:annotation') || first(body, 'text:tracked-changes')) warnings.add(changes);

  function commentText(n: Element): string {
    switch (n.name) {
      case '#text': return n.value ?? '';
      case 'text:line-break': case 'text:s': case 'text:tab': return ' ';
      case 'text:p': if (style.resolve(n).hidden) return ''; break;
      case 'text:span': case 'text:a': if (style.resolve(n, 'text').hidden) return ''; break;
      default: return '';
    }
    return n.children.map(commentText).join('');
  }

  async function runs(parent: Element, inherited: Style = {}, note = false): Promise<Inline[]> {
    const out: Inline[] = [];
    for (const n of parent.children) {
      const a = n.attributes;
      switch (n.name) {
        case '#text': {
          const run = { text: n.value!.replace(/[\t\r\n ]+/g, ' '), ...inherited };
          if (!note) comments.track(run);
          out.push(run);
          break;
        }
        case 'office:annotation': {
          if (note || /^(true|1)$/.test(a['loext:resolved'] ?? '')) break;
          const id = a['office:name'] ?? '#' + comments.size;
          comments.reference(id);
          comments.message(id, named(n, 'text:p').map(commentText).join('\n'));
          if (a['office:name']) comments.start(id);
          break;
        }
        case 'office:annotation-end': if (!note) comments.end(a['office:name']); break;
        case 'text:line-break': out.push({ br: true }); break;
        case 'text:tab': out.push({ text: '\t', ...inherited }); break;
        case 'text:s': {
          const size = count(a['text:c'], 4096);
          check((expanded += size) <= MAX_TEXT, COMPLEX);
          out.push({ text: ' '.repeat(size), ...inherited });
          break;
        }
        case 'text:note': {
          const target = child(n, 'text:note-body');
          if (note || !target) break;
          const id = ctx.note(a['text:id'] ?? '@' + ++noteId);
          const content = await blocks(target, { note: true });
          if (content.length) {
            doc.notes.set(id, content);
            out.push({ note: id });
          }
          break;
        }
        case 'text:note-ref': {
          const ref = a['text:ref-name'];
          if (ref && !note) out.push({ note: ctx.note(ref) });
          break;
        }
        case 'text:ruby': {
          const base = child(n, 'text:ruby-base');
          if (base) out.push(...await runs(base, inherited, note));
          const ruby = child(n, 'text:ruby-text');
          const guide = ruby && plain(await runs(ruby, inherited, note)).trim();
          if (guide) {
            warnings.add(RUBY);
            out.push({ text: '（' + guide + '）', ...inherited });
          }
          break;
        }
        case 'math': {
          const math = readAnnotatedMath(n);
          if (math) out.push({ math });
          else warnings.add(CHECK_MATH);
          break;
        }
        case 'draw:frame': {
          const box = child(n, 'draw:text-box');
          if (box) out.push(...asInline(await blocks(box, { note })));
          else out.push(await frame(n));
          break;
        }
        default: {
          if (!fields.has(n.name)) break;
          const applied = style.resolve(n, 'text');
          if (applied.hidden) break;
          const next = { ...inherited, ...applied.inline };
          if (n.name === 'text:a') {
            next.href = safeLink(a['xlink:href']);
            if (!next.href) warnings.add(CHECK_LINK);
          }
          out.push(...await runs(n, next, note));
        }
      }
    }
    return out;
  }

  async function table(parent: Element, note: boolean): Promise<Block | undefined> {
    const grid = new Grid(warnings);
    async function rows(container: Element): Promise<void> {
      for (const row of container.children) {
        if (['table:table-header-rows', 'table:table-row-group', 'table:table-rows'].includes(row.name)) {
          await rows(row);
          continue;
        }
        if (row.name !== 'table:table-row' || row.attributes['table:visibility'] === 'collapse') continue;
        const repeats = count(row.attributes['table:number-rows-repeated'], 10_000);
        const cells = [];
        for (const cell of named(row, 'table:table-cell')) {
          const a = cell.attributes;
          const content = asInline(await blocks(cell, { note }), true);
          if (!content.length && a['office:string-value']) content.push({ text: a['office:string-value'] });
          const p = child(cell, 'text:p');
          const align = p && style.resolve(p).align;
          const copies = count(a['table:number-columns-repeated'], 256);
          const across = count(a['table:number-columns-spanned'], 256);
          const down = count(a['table:number-rows-spanned'], 10_000);
          check((expanded += (plain(content).length + content.length + 1) * copies * repeats) <= MAX_TEXT, COMPLEX);
          cells.push({ content, align, copies, across, down });
        }
        for (let r = 0; r < repeats; r++) {
          grid.row();
          for (const cell of cells) {
            for (let i = 0; i < cell.copies; i++) grid.add(cell.content, cell.align, cell.across, cell.down);
          }
        }
      }
    }
    await rows(parent);
    return grid.block();
  }

  interface Context { pagePart?: boolean; top?: boolean; note?: boolean; list?: string; depth?: number; quoted?: boolean }
  async function list(n: Element, out: Block[], context: Context): Promise<void> {
    const a = n.attributes, depth = (context.depth ?? 0) + 1;
    const id = a['text:style-name'] ?? context.list ?? '';
    const items = named(n, 'text:list-item');
    const resume = a['text:continue-list'] ?? (a['text:continue-numbering'] === 'true' ? 'style:' + id : undefined);
    const continued = resume ? counts.get(resume) : undefined;
    const numbering = style.numbering(id, depth);
    const first = numbering === null ? undefined : start(items[0]?.attributes['text:start-value']) ?? continued ?? numbering;
    const previous = out.at(-1);
    // Word documents saved by Writer may close a numbered list, wrap a level-two bullet list in an empty item,
    // then continue the numbered list by id. Join these pieces when they are actually adjacent.
    const result: Extract<Block, { kind: 'list' }> = previous?.kind === 'list' && continued !== undefined && previous.start !== undefined &&
      previous.start + previous.entries.length === first ? previous : { kind: 'list', entries: [], start: first };
    for (const item of items) {
      const content = await blocks(item, { note: context.note, quoted: context.quoted, list: id, depth });
      const lead = content[0];
      if (!lead) continue;
      if (lead.kind === 'list' && previous?.kind === 'list' && previous.entries.length && result !== previous && !result.entries.length) {
        previous.entries.at(-1)!.blocks.push(...content);
        continue;
      }
      const task = lead.kind === 'paragraph' ? taskMarker(lead.content) : undefined;
      if (task) content[0] = paragraph(task.body);
      result.entries.push({ blocks: content, checked: task?.checked });
    }
    if (result.start !== undefined) {
      const next = result.start + result.entries.length;
      counts.set('style:' + id, next);
      if (a['xml:id']) counts.set(a['xml:id'], next);
      if (resume) counts.set(resume, next);
    }
    if (result !== previous && result.entries.length) out.push(result);
  }

  async function blocks(parent: Element, context: Context = {}): Promise<Block[]> {
    const out: Block[] = [];
    for (const n of parent.children) {
      const a = n.attributes;
      let after = false;
      switch (n.name) {
        case 'text:h': case 'text:p': {
          const applied = style.resolve(n);
          if (applied.hidden) break;
          if (context.top) useMaster(applied.master);
          if (context.top && applied.pageBefore) out.push({ kind: 'pagebreak' });
          after = !!(context.top && applied.pageAfter);
          const level = start(a['text:outline-level']) ?? applied.level ?? (n.name === 'text:h' ? 1 : undefined);
          const { role, language } = applied;
          const raw = await runs(n, level || role || !context.top ? {} : applied.inline, context.note);
          const prev = out.at(-1);
          if (role === 'code') {
            if (prev?.kind === 'code' && prev.language === language) prev.text += '\n' + plain(raw);
            else out.push({ kind: 'code', language, text: plain(raw) });
            break;
          }
          if (role === 'rule') { out.push({ kind: 'rule' }); break; }
          const content = trimInline(raw);
          if (!content.length) break;
          if (context.pagePart && content.every((i) => 'text' in i || 'br' in i) &&
              (first(n, 'text:page-number') || first(n, 'text:page-count')) && pageCounter(plain(content))) break;
          const only = content.length === 1 ? content[0] : undefined;
          if (only && 'math' in only) { out.push({ kind: 'math', tex: only.math }); break; }
          const task = !context.list && (first(n, 'loext:content-control') || /^[☑☐☒]/.test(plain(content))) ? taskMarker(content) : undefined;
          if (task) {
            const entry = { blocks: [paragraph(task.body)], checked: task.checked };
            if (prev?.kind === 'list' && prev.start === undefined) prev.entries.push(entry);
            else out.push({ kind: 'list', entries: [entry] });
            break;
          }
          if (context.top && !out.length && role && content.every((run) => 'text' in run || 'br' in run)) {
            if (role === 'title' && !doc.title) { doc.title = plain(content); break; }
            if (role === 'author') { (doc.authors ??= []).push(plain(content)); break; }
            if (role === 'date' && !doc.date) { doc.date = plain(content); break; }
          }
          const block = paragraph(content, level);
          if (level) for (const item of n.children) {
            if (item.name === 'text:bookmark' || item.name === 'text:bookmark-start') ctx.bookmarks.set(block, item.attributes['text:name']);
          }
          if (role === 'quote' && !context.quoted) {
            if (prev?.kind === 'quote') prev.blocks.push(block);
            else out.push({ kind: 'quote', blocks: [block] });
          } else out.push(block);
          break;
        }
        case 'text:list': {
          const items = named(n, 'text:list-item');
          const quoted = !context.quoted && items.length && items.every((item) => {
            const p = child(item, 'text:p');
            return p && style.resolve(p).role === 'quote';
          });
          if (!quoted) await list(n, out, context);
          else {
            const group: Block[] = [];
            await list(n, group, { ...context, quoted: true });
            const prev = out.at(-1);
            if (prev?.kind === 'quote') prev.blocks.push(...group);
            else if (group.length) out.push({ kind: 'quote', blocks: group });
          }
          break;
        }
        case 'text:table-of-content': if (context.top) useMaster(); out.push({ kind: 'toc' }); break;
        case 'table:table': {
          if (context.top) useMaster(style.resolve(n, 'table').master);
          const grid = await table(n, !!context.note);
          if (grid) out.push(grid);
          break;
        }
        case 'text:section': case 'text:numbered-paragraph':
          if (a['text:display'] !== 'none') out.push(...await blocks(n, { ...context, top: false }));
          break;
        case 'draw:frame': out.push(paragraph([await frame(n)])); break;
        case 'draw:g': case 'draw:custom-shape': warnings.add(layout); break;
      }
      if (after) out.push({ kind: 'pagebreak' });
    }
    return out;
  }

  doc.blocks = await blocks(body, { top: true });
  if (!masters.size) useMaster();
  const parts = pageParts(styles, masters, (item) => blocks(item, { note: true, pagePart: true }));
  if (parts.length) warnings.add(layout);
  if (request) {
    // Automatic style names in styles.xml have their own scope, separate from content.xml.
    if (styles && styles !== document) {
      style = new Styles(styles, styles);
      frame = frames(ctx, style, zip);
    }
    if (request === 'inspect') return inspectParts(ctx, parts);
    await includeParts(ctx, parts, request);
  }
  const result = comments.finish(doc, ctx.finish(pageSettings(styles)));
  if (parts.length) result.hasPageParts = true;
  return result;
}
