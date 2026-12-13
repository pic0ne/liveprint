import { documentLabels } from '../labels';
import type { ImagePath } from '../../images';
import { rightToLeft } from '../../markdown/direction';
import type { Bytes } from '../../protocol';
import { MARGIN_MM, type PageSettings } from '../../settings';
import { documentLocale } from '../language';
import { check, encode, MAX_ASSETS, MAX_IMAGE, MAX_INPUT, MiB } from '../limits';
import { officeMath } from '../math/write';
import { IMAGE_FALLBACK, MATH_FALLBACK, type Picture, type Publication } from '../publish';
import { headingsOf, linkTo } from '../anchors';
import { type Block, type Inline, plain, type Style } from '../rich';
import { A, CORE, DC, escape, M, MAX_BODY_NODES, MAX_XML_NODES, PIC, R, REL, REOPEN_LARGE, TYPES, W, withinNodeLimit, WP } from '../tree';
import { archive } from '../zip';
import { CONTENT_TYPES, CORE_REL, mainLimit, relatedLimit, relationsLimit } from '../opc';
import { WORD_TYPE } from './package';
import { numbering, styles, XML } from './templates';

class Relationships {
  readonly #links = new Map<string, string>();

  add(type: string, target: string, external = false): string {
    const uri = type === 'core-properties' ? CORE_REL : R + '/' + type;
    const attrs = `Type="${uri}" Target="${escape(target)}"${external ? ' TargetMode="External"' : ''}`;
    const known = this.#links.get(attrs);
    if (known) return known;
    const id = 'rId' + (this.#links.size + 1);
    this.#links.set(attrs, id);
    return id;
  }

  xml(): string {
    const rels = [...this.#links].map(([attrs, id]) => `<Relationship Id="${id}" ${attrs}/>`);
    return XML + `<Relationships xmlns="${REL}">${rels.join('')}</Relationships>`;
  }
}

const namespaces = `xmlns:w="${W}" xmlns:r="${R}" xmlns:m="${M}" xmlns:a="${A}" xmlns:wp="${WP}" xmlns:pic="${PIC}"` +
  ' xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14"';
const tag = (name: string, content: string) => `<w:${name}>${content}</w:${name}>`;
const prop = (name: string, value: string | number) => `<w:${name} w:val="${escape(String(value))}"/>`;
const p = (content: string, style?: string, props = '') => tag('p', (props || style ? tag('pPr', (style ? prop('pStyle', style) : '') + props) : '') + content);
const noteMark = (body: string) => tag('r', tag('rPr', prop('rStyle', 'FootnoteReference')) + body);

function text(value: string, style: Style = {}): string {
  let props = style.code ? prop('rStyle', 'VerbatimChar') : style.href ? prop('rStyle', 'Hyperlink') : '';
  if (style.bold) props += '<w:b/><w:bCs/>';
  if (style.italic) props += '<w:i/><w:iCs/>';
  if (style.strike) props += '<w:strike/>';
  if (style.highlight) props += prop('highlight', 'yellow');
  if (style.underline) props += prop('u', 'single');
  if (style.script) props += prop('vertAlign', style.script === 'sup' ? 'superscript' : 'subscript');
  const content = value.split(/([\t\n])/).filter(Boolean).map((part) => part === '\n' ? '<w:br/>' : part === '\t' ? '<w:tab/>' :
    `<w:t xml:space="preserve">${escape(part)}</w:t>`).join('');
  return tag('r', (props ? tag('rPr', props) : '') + content);
}

interface Media {
  path: string;
  width: number;
  height: number;
  points: number;
}

function drawing(id: number, ref: string, pic: Media, alt: string, maxWidth: number, maxHeight: number): string {
  const width = Math.min(maxWidth, maxHeight * pic.width / pic.height, pic.points);
  const x = Math.max(1, Math.round(12700 * width)), y = Math.max(1, Math.round(12700 * width * pic.height / pic.width));
  const size = `cx="${x}" cy="${y}"`;
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent ${size}/>
<wp:docPr id="${id}" name="Picture ${id}" descr="${escape(alt)}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>
<a:graphic><a:graphicData uri="${PIC}"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="Picture ${id}"/><pic:cNvPicPr/></pic:nvPicPr>
<pic:blipFill><a:blip r:embed="${ref}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${size}/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

interface Context {
  rels: Relationships;
  style?: string;
  level?: number;
  note?: boolean;
  prefix?: string;
  width: number;
}

export async function writeWord(
  { doc, pictures, warnings }: Publication, settings: PageSettings,
  toBitmap?: (picture: Picture) => Promise<Picture>,
): Promise<Bytes> {
  const anchors = headingsOf(doc);
  const files = new Map<string, Bytes>();
  const add = (path: string, xml: string) => {
    const bytes = encode(xml);
    const body = path === 'word/document.xml';
    const limit = body ? mainLimit : path.endsWith('.rels') ? relationsLimit : path === CONTENT_TYPES ? MiB : relatedLimit;
    if (bytes.length > limit || !withinNodeLimit(xml, body ? MAX_BODY_NODES : MAX_XML_NODES)) warnings.add(REOPEN_LARGE);
    check(bytes.length <= 32 * MiB, 'This Word document is too large to export. Try a smaller section.');
    files.set(path, bytes);
  };
  const root = new Relationships(), rels = new Relationships(), footRels = new Relationships();
  root.add('officeDocument', 'word/document.xml');
  rels.add('styles', 'styles.xml');
  const media = new Map<ImagePath, Media>();
  const defaults = new Map([['rels', 'application/vnd.openxmlformats-package.relationships+xml'], ['xml', 'application/xml']]);
  const overrides = new Map([['document', 'document.main'], ['styles', 'styles']]);
  let total = 0;
  for (const [image, original] of pictures) {
    let pic = original;
    if (pic.type === 'image/svg+xml' || pic.type === 'image/webp') {
      try { pic = await (toBitmap ?? (await import('./bitmap')).bitmap)(pic); }
      catch { warnings.add(IMAGE_FALLBACK); continue; }
    }
    const ext = pic.type === 'image/jpeg' ? 'jpg' : pic.type === 'image/gif' ? 'gif' : 'png';
    const path = `media/image${media.size + 1}.${ext}`;
    total += pic.bytes.length;
    if (pic.bytes.length > MAX_IMAGE) warnings.add(REOPEN_LARGE);
    check(total <= MAX_ASSETS, 'The Word document would contain more than 40 MB of images.');
    files.set('word/' + path, pic.bytes);
    media.set(image, { path, width: pic.width, height: pic.height, points: pic.points });
    defaults.set(ext, pic.type);
  }

  const page = settings.paper === 'a4' ? [11906, 16838] as const : [12240, 15840] as const;
  const margin = Math.round(MARGIN_MM[settings.margins] * 1440 / 25.4);
  const width = (page[0] - 2 * margin) / 20, height = (page[1] - 2 * margin) / 20;
  const section = `<w:sectPr><w:pgSz w:w="${page[0]}" w:h="${page[1]}"/><w:pgMar w:top="${margin}" w:right="${margin}" w:bottom="${margin}" w:left="${margin}" w:header="600" w:footer="600" w:gutter="0"/></w:sectPr>`;
  const instances: string[] = [];
  let continued = 0;
  const marker = (id: number, depth: number) => tag('numPr', prop('ilvl', depth) + prop('numId', id));
  function continuation(depth: number) {
    if (!continued) {
      continued = instances.length + 1;
      instances.push(`<w:num w:numId="${continued}">${prop('abstractNumId', 2)}</w:num>`);
    }
    return marker(continued, depth);
  }
  const languages = new Map<string, string>();
  const notes = new Map<string, number>();
  let drawId = 0;
  let taskId = 0;
  // Word requires exactly one character inside the control. Readers without checkbox support still show [x] or [ ].
  function task(checked: boolean): string {
    const state = `<w14:checkbox><w14:checked w14:val="${Number(checked)}"/>` +
      '<w14:checkedState w14:val="0078" w14:font="Courier New"/><w14:uncheckedState w14:val="00A0" w14:font="Courier New"/></w14:checkbox>';
    const props = tag('sdtPr', prop('alias', 'Task') + prop('id', ++taskId) + state);
    return text('[') + tag('sdt', props + tag('sdtContent', text(checked ? 'x' : '\u00a0'))) + text('] ');
  }
  function formula(tex: string, display: boolean): string {
    const math = officeMath(tex, display);
    if (math) return math;
    warnings.add(MATH_FALLBACK);
    const mark = display ? '$$' : '$';
    return text(mark + tex + mark, { code: true });
  }
  function run(item: Inline, ctx: Context): string {
    if ('br' in item) return '<w:r><w:br/></w:r>';
    if ('note' in item) {
      if (ctx.note || !doc.notes.has(item.note)) return text('[^' + item.note + ']');
      const known = notes.get(item.note);
      if (known) return `<w:fldSimple w:instr=" NOTEREF LPNote${known} \\h " >${noteMark(tag('t', String(known)))}</w:fldSimple>`;
      const n = notes.size + 1;
      notes.set(item.note, n);
      return `<w:bookmarkStart w:id="${n}" w:name="LPNote${n}"/>${noteMark(`<w:footnoteReference w:id="${n}"/>`)}<w:bookmarkEnd w:id="${n}"/>`;
    }
    let body: string;
    if ('image' in item) {
      const pic = media.get(item.image);
      if (!pic) return text(item.alt || '[Image unavailable]');
      const ref = ctx.rels.add('image', pic.path);
      body = drawing(++drawId, ref, pic, item.alt, ctx.width, height * 0.93);
    } else if ('math' in item) body = formula(item.math, false);
    else body = text(item.text, item);
    const url = linkTo(item.href, anchors, warnings, 'LPHeading');
    if (!url) return body;
    const target = url.startsWith('#') ? `w:anchor="${escape(url.slice(1))}"` : `r:id="${ctx.rels.add('hyperlink', url, true)}"`;
    return `<w:hyperlink ${target}>${body}</w:hyperlink>`;
  }
  const inline = (items: Inline[], ctx: Context) => items.map((item) => run(item, ctx)).join('');
  function blocks(items: Block[], ctx: Context): string {
    return items.map((block, i) => write(block, i ? { ...ctx, prefix: undefined } : ctx)).join('');
  }
  function write(block: Block, ctx: Context, props = ''): string {
    const prefix = ctx.prefix ?? '';
    switch (block.kind) {
      case 'pagebreak': return p('<w:r><w:br w:type="page"/></w:r>');
      case 'paragraph': {
        const loneImage = block.content.length === 1 && 'image' in block.content[0]!;
        if (rightToLeft(plain(block.content))) props += '<w:bidi/>';
        if (loneImage && !ctx.style && !block.level) props += '<w:spacing w:before="120" w:after="120"/>';
        let body = prefix + inline(block.content, ctx);
        const anchor = anchors.get(block);
        if (anchor) {
          const id = doc.notes.size + anchor.number;
          body = `<w:bookmarkStart w:id="${id}" w:name="LPHeading${anchor.number}"/>${body}<w:bookmarkEnd w:id="${id}"/>`;
        }
        return p(body, block.level ? 'Heading' + block.level : ctx.style, props + (loneImage ? prop('jc', 'center') : ''));
      }
      case 'code': {
        const lang = block.language?.replace(/[^\w.+-]/g, '').slice(0, 48);
        if (lang && !languages.has(lang)) languages.set(lang, 'SourceCode' + (languages.size + 1));
        return p(prefix + text(block.text), lang ? languages.get(lang) : 'SourceCode', props);
      }
      case 'math': return p(prefix + formula(block.tex, true), ctx.style, props + prop('jc', 'center'));
      case 'rule': return p(prefix, 'HorizontalRule', props);
      case 'quote': return block.blocks.map((b, i) => write(b,
        { ...ctx, prefix: i ? undefined : prefix, style: 'Quote', width: Math.max(60, ctx.width - 30) },
        !i ? props : ctx.level ? continuation(ctx.level - 1) : '',
      )).join('');
      case 'list': {
        const depth = Math.min(ctx.level ?? 0, 8);
        const id = instances.length + 1;
        const override = block.start === undefined ? '' : `<w:lvlOverride w:ilvl="${depth}">${prop('startOverride', block.start)}</w:lvlOverride>`;
        instances.push(`<w:num w:numId="${id}">${prop('abstractNumId', block.start === undefined ? 0 : 1)}${override}</w:num>`);
        const num = marker(id, depth);
        return block.entries.map(({ blocks: entry, checked }, i) => {
          const marker = checked === undefined ? '' : task(checked);
          const format = checked !== undefined && block.start === undefined ? `<w:ind w:left="${depth * 400}"/>` : num;
          const item = { ...ctx, style: ctx.style === 'Quote' ? 'Quote' : 'ListParagraph',
            level: depth + 1, prefix: (i ? '' : prefix) + marker, width: Math.max(60, ctx.width - 20) };
          return entry.map((b, j) => write(b, j ? { ...item, prefix: undefined } : item,
            j ? b.kind === 'list' ? '' : continuation(depth) : format)).join('');
        }).join('');
      }
      case 'table': {
        const columns = Math.max(1, block.rows[0]?.length ?? 0);
        const size = Math.floor(ctx.width * 20 / columns);
        const border = (edge: string, weight: number) => `<w:${edge} w:val="single" w:sz="${weight}" w:color="647382"/>`;
        const table = `<w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${border('top', 8)}${border('bottom', 8)}${border('insideH', 3)}</w:tblBorders></w:tblPr>`;
        const grid = tag('tblGrid', `<w:gridCol w:w="${size}"/>`.repeat(columns));
        const rows = block.rows.map((row, i) => {
          const cells = row.map((cell, j) => {
            const props = tag('tcPr', `<w:tcW w:w="${size}" w:type="dxa"/>` + (i ? '' : '<w:shd w:val="clear" w:fill="EEF1F4"/>'));
            return tag('tc', props + p(inline(cell, { ...ctx, width: Math.max(20, size / 20 - 12) }), i ? 'TableText' : 'TableHeading', prop('jc', block.align?.[j] ?? 'left')));
          });
          return tag('tr', (i ? '' : '<w:trPr><w:tblHeader/></w:trPr>') + cells.join(''));
        });
        return tag('tbl', table + grid + rows.join(''));
      }
      case 'toc': {
        // Cached headings are readable before Word updates the field. No network fields or external templates.
        const items = doc.blocks.flatMap((b) => b.kind === 'paragraph' && b.level && b.level <= 3 ? [plain(b.content)] : []);
        return p(`<w:fldSimple w:instr=" TOC \\o &quot;1-3&quot; \\h " w:dirty="true">${text(items.join('\n') || documentLabels(doc.language).contents)}</w:fldSimple>`, 'TOCHeading');
      }
    }
  }

  const title = [
    doc.title ? p(text(doc.title), 'Title') : '',
    ...(doc.authors ?? []).map((name) => p(text(name), 'Author')),
    doc.date ? p(text(doc.date), 'Date') : '',
  ].join('');
  const body = title + blocks(doc.blocks, { rels, width });
  add('word/document.xml', XML + `<w:document ${namespaces}><w:body>${body}${section}</w:body></w:document>`);
  if (notes.size) {
    rels.add('footnotes', 'footnotes.xml');
    overrides.set('footnotes', 'footnotes');
    const separators = ['separator', 'continuationSeparator'].map((type, i) =>
      `<w:footnote w:type="${type}" w:id="${i - 1}"><w:p><w:r><w:${type}/></w:r></w:p></w:footnote>`);
    const entries = [...notes].map(([key, n]) => {
      const body = blocks(doc.notes.get(key)!, { rels: footRels, width, note: true, style: 'FootnoteText', prefix: noteMark('<w:footnoteRef/>') + text(' ') });
      return `<w:footnote w:id="${n}">${body}</w:footnote>`;
    });
    add('word/footnotes.xml', XML + `<w:footnotes ${namespaces}>${separators.join('')}${entries.join('')}</w:footnotes>`);
    add('word/_rels/footnotes.xml.rels', footRels.xml());
  }
  if (instances.length) {
    rels.add('numbering', 'numbering.xml');
    overrides.set('numbering', 'numbering');
    add('word/numbering.xml', numbering(instances, !!continued));
  }
  const locale = documentLocale(doc.language);
  if (locale) {
    root.add('core-properties', 'docProps/core.xml');
    add('docProps/core.xml', XML + `<cp:coreProperties xmlns:cp="${CORE}" xmlns:dc="${DC}"><dc:language>${locale.language}</dc:language></cp:coreProperties>`);
  }
  add('word/styles.xml', styles(settings, languages, locale));
  add('_rels/.rels', root.xml());
  add('word/_rels/document.xml.rels', rels.xml());
  const types = [...defaults].map(([ext, type]) => `<Default Extension="${ext}" ContentType="${type}"/>`);
  const parts = [...overrides].map(([path, type]) => `<Override PartName="/word/${path}.xml" ContentType="${WORD_TYPE}${type}+xml"/>`);
  if (locale) parts.push('<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>');
  add(CONTENT_TYPES, XML + `<Types xmlns="${TYPES}">${types.join('')}${parts.join('')}</Types>`);
  const bytes = archive(files, 6);
  check(bytes.length <= MAX_INPUT, 'This Word document is too large to download.');
  return bytes;
}
