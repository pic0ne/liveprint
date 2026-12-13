import { documentLabels } from '../labels';
import type { ImagePath } from '../../images';
import type { Bytes } from '../../protocol';
import { EPUB } from '../detect';
import { htmlContent } from '../html/write';
import { check, encode, MAX_INPUT, MiB } from '../limits';
import type { Publication } from '../publish';
import { languageTag, plain, type RichDocument } from '../rich';
import { escape, MAX_HTML_NODES, MAX_HTML_TAGS, REOPEN_LARGE, withinNodeLimit } from '../tree';
import { archive } from '../zip';
import { CONTAINER, XHTML } from './package';

const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';
const OPF = 'application/oebps-package+xml';
const container = XML + `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="EPUB/package.opf" media-type="${OPF}"/></rootfiles></container>`;
const css = `body{margin:5%;line-height:1.55;overflow-wrap:break-word}
h1,h2,h3,h4,h5,h6{line-height:1.2;break-after:avoid}
img{max-width:100%;height:auto;vertical-align:middle}
pre{white-space:pre-wrap}pre,code{font-family:monospace}
li.task{list-style-type:none}li>p:first-child{margin-top:0}
table{width:100%;border-collapse:collapse;font-size:.95em}
th,td{padding:.35em;border-bottom:1px solid currentColor}
tr,figure{break-inside:avoid}
.equation{text-align:center;margin:1em auto}
a[role=doc-noteref]{text-decoration:none}
section[role=doc-endnotes]{border-top:1px solid currentColor}
`;

export interface BookDetails { title: string; language: string }

export function bookDetails(doc: RichDocument): BookDetails {
  const first = doc.blocks.find((block) => block.kind === 'paragraph' && block.level);
  const title = doc.title || (first?.kind === 'paragraph' && plain(first.content)) || 'Document';
  return { title: title.trim().replace(/\s+/g, ' ').slice(0, 240) || 'Document', language: doc.language || 'und' };
}

interface Item { label: string; href: string; level: number }
interface Branch extends Item { children: Branch[] }

/** Build actual nested navigation even if a writer skipped from a chapter heading to level three. */
function navigation(items: Item[], title: string) {
  const roots: Branch[] = [], stack: Branch[] = [];
  for (const item of items) {
    while (stack.length && stack.at(-1)!.level >= item.level) stack.pop();
    const branch = { ...item, children: [] };
    (stack.at(-1)?.children ?? roots).push(branch);
    stack.push(branch);
  }
  const list = (nodes: Branch[]): string => '<ol>' + nodes.map(({ label, href, children }) =>
    `<li><a href="${href}">${escape(label)}</a>${children.length ? list(children) : ''}</li>`).join('\n') + '</ol>';
  return `<nav epub:type="toc" role="doc-toc"><h1>${title}</h1>${list(roots)}</nav>`;
}

interface Chapter { path: string; title: string; parts: string[]; size: number }
const large = 'This book is too large to export. Split it into smaller volumes.';

export function writeEpub(pub: Publication, details: BookDetails, mathFont?: { bytes: Bytes; license: string }): Bytes {
  const { doc, pictures, warnings } = pub;
  const title = details.title.trim();
  const lang = languageTag(details.language);
  check(title && title.length <= 240 && lang, 'Choose a book title and a valid language tag.');
  const labels = documentLabels(lang);
  const rtl = /^(ar|he|fa|ur|yi|ps|dv|syr|ckb)(?:-|$)/.test(lang);
  const files = new Map<string, Bytes>([['mimetype', encode(EPUB)], [CONTAINER, encode(container)]]);
  const manifest: string[] = [], spine: string[] = [];
  function add(path: string, type: string, data: Bytes, properties = '') {
    check(files.size < 2047, large);
    const id = 'item' + (manifest.length + 1);
    files.set('EPUB/' + path, data);
    manifest.push(`<item id="${id}" href="${path}" media-type="${type}"${properties ? ' properties="' + properties + '"' : ''}/>`);
    return id;
  }
  const imagePaths = new Map<ImagePath, string>();
  for (const [image, picture] of pictures) {
    const suffix = picture.type === 'image/svg+xml' ? 'svg' : picture.type.split('/')[1]!;
    const path = `images/picture-${imagePaths.size + 1}.${suffix}`;
    add(path, picture.type, picture.bytes);
    imagePaths.set(image, path);
  }

  const xhtml = (label: string, body: string) => XML + `<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}" lang="${lang}"${rtl ? ' dir="rtl"' : ''}>
<head><title>${escape(label)}</title><link rel="stylesheet" href="book.css" type="text/css"/></head>
<body><main>${body}</main></body></html>`;
  const { headings, intro, sections, notes, cited } = htmlContent(pub, false, imagePaths, lang);
  check(sections.length || intro, 'There is no readable content to put in the book.');
  const items: Item[] = [], chapters: Chapter[] = [];
  const headingAt = new Map(headings.map((heading) => [heading.index, heading]));
  function chapter(label: string) {
    const part: Chapter = { path: `chapter-${chapters.length + 1}.xhtml`, title: label, parts: [], size: 0 };
    chapters.push(part);
    return part;
  }
  let current = chapter(title);
  if (intro) current.parts.push(intro);
  // Some readers only resolve a note inside the current XHTML file. Keep every reference to a shared note
  // together, while retaining individual chapter destinations in the navigation document.
  const ranges = new Map<number, number>();
  for (const { first, last } of cited.values()) ranges.set(first, Math.max(ranges.get(first) ?? first, last));
  const pages: Chapter[] = [];
  let through = -1;
  for (const [i, section] of sections.entries()) {
    const heading = headingAt.get(i);
    const label = heading?.label.trim() || title;
    if (i && i > through && (heading?.level === 1 || current.size > 200_000)) current = chapter(label);
    through = Math.max(through, ranges.get(i) ?? -1);
    pages.push(current);
    if (heading) items.push({ label, level: heading.level, href: current.path + '#' + heading.id });
    current.parts.push(section);
    current.size += section.length;
  }
  if (!items[0]?.href.startsWith(chapters[0]!.path + '#')) items.unshift({ href: chapters[0]!.path, level: 1, label: title });
  const endnotes = new Map<Chapter, string[]>();
  for (const [index, item] of notes.entries()) {
    const page = pages[cited.get(index + 1)?.first ?? 0] ?? current;
    if (!endnotes.has(page)) endnotes.set(page, []);
    endnotes.get(page)!.push(item);
  }
  for (const [page, list] of endnotes) {
    page.parts.push(`<section role="doc-endnotes" aria-label="${labels.notes}" epub:type="endnotes"><ol>${list.join('\n')}</ol></section>`);
  }
  // Fragment IDs were minted by the HTML writer. Resolve both directions after assigning chapters.
  const owner = new Map<string, string>();
  for (const { path, parts } of chapters) for (const part of parts) {
    for (const match of part.matchAll(/ id="([\w-]+)"/g)) owner.set(match[1]!, path);
  }
  let math = false, total = 0;
  for (const { path, title: label, parts } of chapters) {
    const body = parts.join('\n').replace(/ href="#([\w-]+)"/g, (original, id: string) => {
      const file = owner.get(id);
      return file && file !== path ? ` href="${file}#${id}"` : original;
    });
    const text = xhtml(label, body);
    const bytes = encode(text);
    total += bytes.length;
    check(bytes.length <= 12 * MiB && total <= 24 * MiB, large);
    if (!withinNodeLimit(text, MAX_HTML_NODES - 1, MAX_HTML_TAGS)) warnings.add(REOPEN_LARGE);
    const formula = body.includes('<math ');
    math ||= formula;
    const id = add(path, XHTML, bytes, formula ? 'mathml' : '');
    spine.push(`<itemref idref="${id}"/>`);
  }
  add('contents.xhtml', XHTML, encode(xhtml(labels.contents, navigation(items, labels.contents))), 'nav');
  let stylesheet = css;
  if (math && mathFont) {
    add('fonts/Math.woff2', 'font/woff2', mathFont.bytes);
    stylesheet += `/* ${mathFont.license.replaceAll('*/', '* /')} */
@font-face{font-family:LiveprintMath;src:url("fonts/Math.woff2") format("woff2")}
math{font-family:LiveprintMath,math}`;
  }
  add('book.css', 'text/css', encode(stylesheet));

  const modified = new Date().toISOString().slice(0, 19) + 'Z';
  const creators = (doc.authors ?? []).map((name) => `<dc:creator>${escape(name)}</dc:creator>`).join('\n');
  files.set('EPUB/package.opf', encode(XML + `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="book-id">urn:uuid:${crypto.randomUUID()}</dc:identifier>
<dc:title>${escape(title)}</dc:title>${creators}
<dc:language>${lang}</dc:language>
<meta property="dcterms:modified">${modified}</meta></metadata>
<manifest>${manifest.join('\n')}</manifest>
<spine${rtl ? ' page-progression-direction="rtl"' : ''}>${spine.join('\n')}</spine>
</package>`));
  const result = archive(files, 6);
  check(result.length <= MAX_INPUT, large);
  return result;
}
