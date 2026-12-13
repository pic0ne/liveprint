import { documentLabels } from '../labels';
import type { ImagePath } from '../../images';
import { rightToLeft } from '../../markdown/direction';
import type { Bytes } from '../../protocol';
import { MARGIN_MM, type PageSettings } from '../../settings';
import { ODT } from '../detect';
import { check, encode, MAX_INPUT, MiB } from '../limits';
import { htmlMath } from '../math/write';
import { MATH_FALLBACK, type Publication } from '../publish';
import { headingsOf, linkTo } from '../anchors';
import { type Block, type Inline, plain } from '../rich';
import { documentLocale } from '../language';
import { DC, escape, MAX_BODY_NODES, MAX_XML_NODES, REOPEN_LARGE, withinNodeLimit } from '../tree';
import { archive } from '../zip';
import { automatic, file, manifest, styles, XML } from './templates';

/** ODF folds ordinary spaces and newlines, even in preformatted styles. */
const text = (value: string) => escape(value).replace(/\t|\n| {2,}|^ | $/g, (s) =>
  s === '\t' ? '<text:tab/>' : s === '\n' ? '<text:line-break/>' : `<text:s text:c="${s.length}"/>`);
const paragraph = (role: string, value: string) => `<text:p text:style-name="${role}">${value}</text:p>`;
const target = (path: string) => `xlink:href="${path}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"`;
const pt = (n: number) => Math.max(0.1, n).toFixed(2) + 'pt';
const complexity = 'This document has too many elements to export as an editable OpenDocument.';

interface Context {
  role?: string;
  prefix?: string;
  note?: boolean;
  width: number;
}

export function writeOdt({ doc, pictures, warnings }: Publication, settings: PageSettings): Bytes {
  const anchors = headingsOf(doc);
  const members = new Map<string, Bytes>([['mimetype', encode(ODT)]]);
  const types = new Map([['/', ODT]]);
  function xml(name: string, value: string): void {
    const bytes = encode(value);
    if (!withinNodeLimit(value, name === 'content.xml' ? MAX_BODY_NODES : MAX_XML_NODES)) warnings.add(REOPEN_LARGE);
    check(bytes.length <= 12 * MiB && members.size < 2046, complexity);
    members.set(name, bytes);
    types.set(name, 'text/xml');
  }
  const media = new Map<ImagePath, string>();
  for (const [image, picture] of pictures) {
    const suffix = picture.type === 'image/svg+xml' ? 'svg' : picture.type.split('/')[1]!;
    const path = `Pictures/image${media.size + 1}.${suffix}`;
    members.set(path, picture.bytes);
    media.set(image, path);
    types.set(path, picture.type);
  }

  const notes = new Map<string, number>();
  const languages = new Map<string, string>();
  const runs = new Map<string, string>();
  const rtl = new Set<string>();
  const formulas = new Map<string, string>();
  const margin = 2 * MARGIN_MM[settings.margins] * 72 / 25.4;
  const width = (settings.paper === 'a4' ? 595.28 : 612) - margin;
  const height = (settings.paper === 'a4' ? 841.89 : 792) - margin;
  let frames = 0, tables = 0, tocs = 0, objectBytes = 0;

  function formula(tex: string, display: boolean): string {
    const key = Number(display) + tex;
    let path = formulas.get(key);
    if (!path) {
      const markup = htmlMath(tex, display);
      if (!markup) {
        warnings.add(MATH_FALLBACK);
        const mark = display ? '$$' : '$';
        return `<text:span text:style-name="Verbatim">${text(mark + tex + mark)}</text:span>`;
      }
      check((objectBytes += markup.length) <= 16 * MiB, complexity);
      path = 'Formula' + (formulas.size + 1);
      formulas.set(key, path);
      types.set(path + '/', 'application/vnd.oasis.opendocument.formula');
      xml(path + '/content.xml', XML + markup);
    }
    return `<draw:frame draw:style-name="Inline" draw:name="Formula${++frames}" text:anchor-type="as-char"><draw:object ${target('./' + path)}/></draw:frame>`;
  }

  function run(item: Inline, ctx: Context): string {
    if ('br' in item) return '<text:line-break/>';
    if ('note' in item) {
      const body = doc.notes.get(item.note);
      if (ctx.note || !body) return text('[^' + item.note + ']');
      const known = notes.get(item.note);
      if (known) return `<text:note-ref text:ref-name="fn${known}" text:reference-format="text" text:note-class="footnote">${known}</text:note-ref>`;
      const n = notes.size + 1;
      notes.set(item.note, n);
      return `<text:note text:id="fn${n}" text:note-class="footnote"><text:note-citation>${n}</text:note-citation><text:note-body>${blocks(body, { note: true, role: 'Footnote', prefix: '<text:s/>', width })}</text:note-body></text:note>`;
    }
    let body: string;
    if ('image' in item) {
      const pic = pictures.get(item.image), path = media.get(item.image);
      if (!pic || !path) return text(item.alt || '[Image unavailable]');
      const ratio = (pic.height || 150) / (pic.width || 300);
      const w = Math.min(pic.points || 225, ctx.width, height * 0.9 / ratio);
      body = `<draw:frame draw:style-name="Inline" draw:name="Picture${++frames}" text:anchor-type="as-char" svg:width="${pt(w)}" svg:height="${pt(w * ratio)}"><draw:image ${target(path)}/><svg:desc>${escape(item.alt)}</svg:desc></draw:frame>`;
    } else if ('math' in item) body = formula(item.math, false);
    else body = text(item.text);

    const props = [
      item.bold && 'fo:font-weight="bold" style:font-weight-complex="bold" style:font-weight-asian="bold"',
      item.italic && 'fo:font-style="italic" style:font-style-complex="italic" style:font-style-asian="italic"',
      item.strike && 'style:text-line-through-style="solid"',
      item.underline && 'style:text-underline-style="solid" style:text-underline-type="single"',
      item.highlight && 'fo:background-color="#ffff00"',
      item.script && `style:text-position="${item.script === 'sup' ? 'super' : 'sub'} 66%"`,
    ].filter(Boolean).join(' ');
    if (item.code) body = `<text:span text:style-name="Verbatim">${body}</text:span>`;
    if (props) {
      if (!runs.has(props)) runs.set(props, 'T' + (runs.size + 1));
      body = `<text:span text:style-name="${runs.get(props)}">${body}</text:span>`;
    }
    const link = linkTo(item.href, anchors, warnings, 'LPHeading');
    return link ? `<text:a text:style-name="Link" xlink:type="simple" xlink:href="${escape(link)}">${body}</text:a>` : body;
  }
  const inline = (items: Inline[], ctx: Context) => items.map((item) => run(item, ctx)).join('');
  const blocks = (items: Block[], ctx: Context): string => items.map((b, i) => write(b, i ? { ...ctx, prefix: '' } : ctx)).join('');
  function write(b: Block, ctx: Context): string {
    const prefix = ctx.prefix ?? '';
    switch (b.kind) {
      case 'pagebreak': return paragraph('PageBreak', '');
      case 'paragraph': {
        const loneImage = b.content.length === 1 && 'image' in b.content[0]!;
        let role = b.level ? 'Heading' + b.level : ctx.role ?? (loneImage ? 'Figure' : 'Standard');
        if (rightToLeft(plain(b.content))) {
          rtl.add(role);
          role += 'RTL';
        }
        const anchor = anchors.get(b);
        const bookmark = anchor ? `<text:bookmark text:name="LPHeading${anchor.number}"/>` : '';
        const body = prefix + bookmark + inline(b.content, ctx);
        if (b.level) return `<text:h text:style-name="${role}" text:outline-level="${b.level}">${body}</text:h>`;
        return paragraph(role, body);
      }
      case 'rule': return paragraph('HorizontalRule', prefix);
      case 'quote': return blocks(b.blocks, { ...ctx, role: 'Quote', width: Math.max(30, ctx.width - 30) });
      case 'code': {
        const lang = b.language?.replace(/[^\w.+-]/g, '').slice(0, 48);
        if (lang && !languages.has(lang)) languages.set(lang, 'Code' + (languages.size + 1));
        return paragraph(lang ? languages.get(lang)! : 'Code', prefix + text(b.text));
      }
      case 'math': return paragraph('Equation', prefix + formula(b.tex, true));
      case 'list': {
        const items = b.entries.map((entry, i) => {
          const start = i === 0 && b.start !== undefined && b.start !== 1 ? ` text:start-value="${b.start}"` : '';
          const marker = entry.checked === undefined ? '' : entry.checked ? '[x] ' : '[ ] ';
          const content = blocks(entry.blocks, { ...ctx, role: ctx.role === 'Quote' ? 'Quote' : 'List',
            prefix: (i ? '' : prefix) + marker, width: Math.max(40, ctx.width - 18) });
          return `<text:list-item${start}>${content || paragraph('List', marker)}</text:list-item>`;
        });
        return `<text:list text:style-name="${b.start === undefined ? 'Bullets' : 'Numbered'}">${items.join('')}</text:list>`;
      }
      case 'table': {
        const cols = b.rows.reduce((max, row) => Math.max(max, row.length), 0);
        const col = `<table:table-column table:style-name="Column" table:number-columns-repeated="${cols}"/>`;
        const rows = b.rows.map((row, i) => {
          const role = i ? 'Cell' : 'Header';
          const cells = Array.from({ length: cols }, (_, j) => {
            const value = inline(row[j] ?? [], { ...ctx, width: Math.max(10, ctx.width / cols - 8) });
            return `<table:table-cell table:style-name="${role}" office:value-type="string">${paragraph(role + (b.align?.[j] ?? 'left'), value)}</table:table-cell>`;
          });
          return `<table:table-row>${cells.join('')}</table:table-row>`;
        });
        const head = `<table:table-header-rows>${rows.shift() ?? ''}</table:table-header-rows>`;
        return `<table:table table:name="Table${++tables}" table:style-name="Table">${col}${head}${rows.join('')}</table:table>`;
      }
      case 'toc': {
        const entries = doc.blocks.flatMap((block) => block.kind === 'paragraph' && block.level && block.level <= 3 ?
          [paragraph('Standard', text('   '.repeat(block.level - 1) + plain(block.content)))] : []);
        return `<text:table-of-content text:name="Contents${++tocs}"><text:table-of-content-source text:outline-level="3"/><text:index-body>${paragraph('Contents', documentLabels(doc.language).contents)}${entries.join('')}</text:index-body></text:table-of-content>`;
      }
    }
  }

  const title = [
    doc.title ? paragraph('Title', text(doc.title)) : '',
    ...(doc.authors ?? []).map((name) => paragraph('Author', text(name))),
    doc.date ? paragraph('Date', text(doc.date)) : '',
  ].join('');
  const body = blocks(doc.blocks, { width });
  const spans = [...runs].map(([props, name]) =>
    `<style:style style:name="${name}" style:family="text"><style:text-properties ${props}/></style:style>`);
  const directions = [...rtl].map((name) => `<style:style style:name="${name}RTL" style:parent-style-name="${name}" style:family="paragraph"><style:paragraph-properties style:writing-mode="rl-tb"/></style:style>`);
  const auto = `<office:automatic-styles>${automatic}${spans.join('')}${directions.join('')}</office:automatic-styles>`;
  xml('content.xml', file('content', auto + `<office:body><office:text>${title}${body}</office:text></office:body>`));
  const locale = documentLocale(doc.language);
  if (locale) xml('meta.xml', file('meta', `<office:meta xmlns:dc="${DC}"><dc:language>${locale.language}</dc:language></office:meta>`));
  xml('styles.xml', styles(settings, languages, locale));
  members.set('META-INF/manifest.xml', encode(manifest(types)));
  const bytes = archive(members, 6);
  check(bytes.length <= MAX_INPUT, complexity);
  return bytes;
}
