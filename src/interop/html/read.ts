import { parse, parseFragment, type DefaultTreeAdapterTypes as Html } from 'parse5';
import { imageFile, imagePath, type ImagePath, safePath } from '../../images';
import type { Bytes } from '../../protocol';
import { imageBase64 } from '../assets';
import { type Placement, visibleImage } from '../placement';
import { vml } from '../word/picture';
import {
  asInline, CHECK_LINK, CHECK_MATH, Conversion, type Converted, EXTERNAL_IMAGE, ListBuilder, MISSING_IMAGE, RUBY,
} from '../convert';
import { decodeAs } from '../encoding/read';
import { check, encode, MAX_IMAGE, MAX_IMAGES, MiB } from '../limits';
import { cleanTex, readOfficeMath } from '../math/read';
import { readAnnotatedMath } from '../math/annotation';
import { type Block, imageDescription, type Inline, languageTag, paragraph, plain, safeLink, type Style, taskMarker, trimInline, visitInlines } from '../rich';
import { child, COMPLEX, content, type Element, element, first, literal, MAX_HTML_NODES, MAX_HTML_TAGS, named } from '../tree';
import { type Archive, packagePath } from '../zip';
import { type LocalStyles, styles, stylesheet } from './styles';
import { htmlPlacement } from './picture';
import { readTable, removeHiddenColumns } from './tables';

const ignored = new Set(('script noscript style link head meta title base iframe frame object embed audio video source track svg canvas template ' +
  'button select textarea option dialog v:shapetype comment x:comment w:comment w:annotation office:annotation').split(' '));
const blockTags = new Set(('address article aside blockquote div dd dl dt figure figcaption footer h1 h2 h3 h4 h5 h6 header hr li main ol p pre ' +
  'section table ul center details summary fieldset form nav').split(' '));
const classes = (n: Element) => (n.attributes.class ?? '').toLowerCase().split(/\s+/);
const has = (n: Element, value: string) => classes(n).includes(value);
const isBlock = (n: Element) => blockTags.has(n.name) || n.name === 'm:oMathPara' || n.name === 'math' && n.attributes.display === 'block';
const collapsed = (text: string) => text.replace(/[\n\r\t\f \u00a0]+/g, ' ');

/** Writer's HTML can strip title styles while retaining the same title, author and
 * date in the visible opening paragraphs. Never import a value from the head alone. */
function titleBlock(doc: Html.Node, body: Element): void {
  const childTag = (node: Html.Node | undefined, tag: string) =>
    node && 'childNodes' in node ? node.childNodes.find((n): n is Html.Element => 'tagName' in n && n.tagName === tag) : undefined;
  const head = childTag(childTag(doc, 'html'), 'head');
  if (!head) return;
  const title = childTag(head, 'title')?.childNodes.find((n): n is Html.TextNode => 'value' in n)?.value;
  if (!title?.trim()) return;
  const hints = new Map<string, string>([['title', collapsed(title).trim()]]);
  for (const n of head.childNodes) {
    if (!('tagName' in n) || n.tagName !== 'meta') continue;
    const name = n.attrs.find((a) => a.name === 'name')?.value.toLowerCase();
    const value = n.attrs.find((a) => a.name === 'content')?.value;
    if ((name === 'author' || name === 'date') && value) hints.set(name, collapsed(value).trim());
  }
  for (const paragraph of body.children) {
    if (paragraph.name === '#text' && !paragraph.value?.trim()) continue;
    if (paragraph.name !== 'p' || (paragraph.attributes.align ?? styles(paragraph)['text-align'])?.toLowerCase() !== 'center' ||
        first(paragraph, 'img') || first(paragraph, 'a') || first(paragraph, 'math')) break;
    const text = collapsed(content(paragraph)).trim();
    if (!text) break;
    const role = hints.has('title') ? 'title' : text === hints.get('author') ? 'author' : 'date';
    if (hints.get(role) !== text) break;
    paragraph.attributes = { ...paragraph.attributes, class: (paragraph.attributes.class ?? '') + ' ' + role };
    hints.delete(role);
    if (!hints.size) break;
  }
}
function pageBreak(node: Element, when: 'before' | 'after'): boolean {
  const css = styles(node);
  return /^(always|page|left|right|recto|verso)$/.test(css['break-' + when] ?? css['page-break-' + when] ?? '');
}
const integer = (field: string | undefined, fallback = 1) => field && /^\d{1,9}$/.test(field) ? Number(field) : fallback;

/** Word's web export can still be UTF-16 or a declared legacy code page. Do not silently replace invalid UTF-8. */
export function declaredCharset(bytes: Bytes): string | undefined {
  const head = new TextDecoder().decode(bytes.subarray(0, 2048));
  return /<meta\s[^>]*?charset\s*=\s*["']?([\w-]+)/i.exec(head.replace(/<!--[\s\S]*?(?:-->|$)/g, ''))?.[1];
}

export function decodeHtml(bytes: Bytes): string {
  try { return decodeAs(bytes, declaredCharset(bytes)).text; }
  catch { throw new Error('This HTML uses an unreadable character encoding. Save it as UTF-8 and try again.'); }
}

/** CF_HTML can supply the whole document for context. Keep only the selected fragment and its structural ancestors. */
function fragment(doc: Html.Node): WeakSet<Html.Node> | undefined {
  const selected = new WeakSet<Html.Node>();
  let state: 'before' | 'inside' | 'after' = 'before';
  function visit(n: Html.Node): boolean {
    if ('data' in n && n.nodeName === '#comment') {
      if (state === 'before' && n.data.trim() === 'StartFragment') state = 'inside';
      if (state === 'inside' && n.data.trim() === 'EndFragment') state = 'after';
      return false;
    }
    let keep = state === 'inside';
    if ('childNodes' in n) for (const item of n.childNodes) if (visit(item)) keep = true;
    if (keep) selected.add(n);
    return keep;
  }
  visit(doc);
  return String(state) === 'after' ? selected : undefined;
}

// HTML tokenization lowercases element names, unlike XML in a DOCX.
const mathTags = new Map('oMathPara oMath sSub sSup sSubSup sPre fName limLow limUpp groupChr begChr endChr sepChr eqArr'.split(' ')
  .flatMap((local) => ['m:' + local, 'm:' + local + 'Pr']).concat(['m:rPr', 'm:dPr', 'm:fPr', 'm:accPr', 'm:barPr', 'm:naryPr'])
  .map((name) => [name.toLowerCase(), name]));

/** parse5 builds a tree of plain objects. Even a pixel, stylesheet, frame or CSS URL cannot start a request. */
export async function htmlTree(input: string, clipboard: boolean, load?: LocalStyles): Promise<Element> {
  check(input.length <= 64 * MiB && (input.match(/</g)?.length ?? 0) < MAX_HTML_TAGS, COMPLEX);
  const html = input.replace(/^\uFEFF/, '').replace(/^Version:\s*\d[^<]{0,2048}(?=<)/i, '');
  const doc = /<html\b|<!doctype\s+html\b|<body\b/i.test(html) ? parse(html) : parseFragment(html);
  const apply = await stylesheet(doc, load);
  const selected = clipboard && html.includes('StartFragment') ? fragment(doc) : undefined;
  const hidden = new WeakSet<Element>();
  let count = 0;
  function convert(n: Html.Node, depth: number, preserve = false): Element | undefined {
    if (selected && !selected.has(n)) return;
    check(depth < 100 && ++count < MAX_HTML_NODES, COMPLEX);
    if ('value' in n) {
      if (!preserve || !n.value.includes('\n')) return literal(n.value);
      const lines = n.value.split('\n');
      check((count += lines.length * 2) < MAX_HTML_NODES, COMPLEX);
      return element('span', lines.flatMap((line, i) => i ? [element('br'), literal(line)] : [literal(line)]));
    }
    if (!('childNodes' in n)) return;
    const name = 'tagName' in n ? n.tagName.toLowerCase() : '#document';
    if (ignored.has(name)) return;
    const attrs: Record<string, string> = Object.create(null);
    if ('attrs' in n) for (const attr of n.attrs) attrs[attr.name.toLowerCase()] = attr.value;
    const result = element(mathTags.get(name) ?? name, [], attrs);
    const style = apply(result);
    // Office clipboard fragments can omit the stylesheet that normally hides reviewer notes.
    // Preserve the words a comment is attached to. Skip only the marker and the comment body.
    if (/^comment(?:-list)?$/.test(style['mso-element'] ?? '') || style['mso-special-character'] === 'comment' ||
      /(?:^|\s)(?:MsoComment(?:Reference|Text|Subject)|MsoDeletion|comment-indicator)(?:\s|$)/i.test(attrs.class ?? '') ||
      name === 'a' && /^#_?(?:mso)?com_?\d+$/i.test(attrs.href ?? '')) return;
    if ('hidden' in attrs || attrs['aria-hidden']?.toLowerCase() === 'true' || style.display === 'none' || style.visibility === 'hidden' ||
      style.visibility === 'collapse' || /^0+(?:\.0+)?%?$/.test(style.opacity ?? '') || style['mso-hide'] === 'all' ||
      attrs.role === 'doc-backlink' || name === 'a' &&
      /^#(?:fnref|_ftnref|_ednref|ftnt_ref|sd(?:foot|end)note\d+anc|footnote-ref-)/i.test(attrs.href ?? '')) {
      if (name !== 'col' && name !== 'colgroup' && name !== 'td' && name !== 'th') return;
      hidden.add(result);
      if (name !== 'colgroup') return result;
    }
    const spaces = style['white-space'];
    const breaks = spaces ? /^(pre|pre-line|pre-wrap|break-spaces)$/.test(spaces) : preserve;
    for (const node of n.childNodes) {
      const item = convert(node, depth + 1, breaks);
      if (item) result.children.push(item);
    }
    if (name === 'table') removeHiddenColumns(result, hidden);
    return result;
  }
  const root = convert(doc, 0) ?? element('#document');
  const body = first(root, 'body') ?? root;
  if (!clipboard) titleBlock(doc, body);
  const lang = first(root, 'html')?.attributes.lang;
  if (!clipboard && lang && !body.attributes.lang) body.attributes = { ...body.attributes, lang };
  return body;
}

function styled(n: Element, inherited: Style): Style {
  const style = styles(n);
  const next = { ...inherited };
  if (n.name === 'strong' || n.name === 'b') next.bold = true;
  if (n.name === 'em' || n.name === 'i') next.italic = true;
  if (n.name === 'u' || (style['text-decoration'] ?? style['text-decoration-line'])?.includes('underline')) next.underline = true;
  const fill = style['background-color'] ?? style.background ?? '';
  if (n.name === 'mark' || style['mso-highlight'] && style['mso-highlight'] !== 'none' ||
    n.name === 'span' && /^(?:yellow|#ff0|#ffff00|rgb\(255,255,0\))$/.test(fill.replace(/\s+/g, ''))) next.highlight = true;
  if (['s', 'strike', 'del'].includes(n.name) || (style['text-decoration'] ?? style['text-decoration-line'])?.includes('line-through')) next.strike = true;
  const face = style['font-family'] ?? n.attributes.face ?? '';
  if (['code', 'kbd', 'samp', 'tt'].includes(n.name) || has(n, 'msocode') || has(n, 'verbatimchar') ||
    n.name !== 'body' && /^['"]?(?:consolas|courier(?: new)?|monospace|menlo|source code pro|liberation mono)['"]?(?:,|$)/i.test(face)) next.code = true;
  if (style['font-weight']) next.bold = !/^(?:h[1-6]|th)$/.test(n.name) && /bold|[6-9]00/.test(style['font-weight']);
  if (style['font-style']) next.italic = /italic|oblique/.test(style['font-style']);
  if (n.name === 'sub' || style['vertical-align'] === 'sub') next.script = 'sub';
  if (n.name === 'sup' || style['vertical-align'] === 'super') next.script = 'sup';
  return next;
}

function decodedImage(src: string): Bytes | undefined {
  const head = /^data:image\/(?:jpeg|png|gif|webp|svg\+xml)(?:;charset=[\w-]+)?(;base64)?,/i.exec(src);
  if (!head) return;
  const raw = src.slice(head[0].length);
  if (!head[1]) return encode(decodeURIComponent(raw));
  return imageBase64(raw);
}

export interface HtmlOptions {
  files?: ReadonlyMap<ImagePath, Blob>;
  used?: ReadonlyMap<ImagePath, Blob>;
  clipboard?: boolean;
  placedPictures?: boolean;
  spacing?: string;
  reservedNotes?: ReadonlySet<string>;
  signal?: AbortSignal;
}

export function noteTarget(n: Element): string | undefined {
  if (n.name === 'sup' && /^fn\d+$/i.test(n.attributes['aria-describedby'] ?? '')) return n.attributes['aria-describedby'];
  if (n.name !== 'a') return;
  const target = n.attributes.href?.replace(/^#/, '');
  if (/^#sd(?:foot|end)note\d+sym$/i.test(n.attributes.href ?? '')) return target!.slice(0, -3);
  const ref = n.attributes.role === 'doc-noteref' || has(n, 'footnote-ref') || /^(?:_ftn|_edn|ftnt|footnote-)\d+$/i.test(target ?? '') ||
    /^fn[-:]?\d+$/i.test(target ?? '') && !!child(n, 'sup');
  return ref && n.attributes.href?.startsWith('#') ? target : undefined;
}

function mathOf(n: Element): string | undefined {
  if (n.name === 'm:oMath' || n.name === 'm:oMathPara') return readOfficeMath(n);
  if (n.name === 'math') return readAnnotatedMath(n);
  if (has(n, 'katex')) {
    const math = first(n, 'math');
    return math ? readAnnotatedMath(math) : undefined;
  }
  if (has(n, 'math') && !first(n, 'math')) {
    const text = content(n).trim();
    if (/^\\[([]/.test(text)) return cleanTex(text.slice(2, -2));
  }
}

/** Real line breaks survive, while layout whitespace introduced by an HTML pretty-printer does not. */
function collapse(runs: Inline[]): Inline[] {
  const result: Inline[] = [];
  let space = true;
  for (const run of runs) {
    if ('text' in run && !run.code) {
      let text = collapsed(run.text);
      if (space && text.startsWith(' ')) text = text.slice(1);
      if (!text) continue;
      space = text.endsWith(' ');
      result.push({ ...run, text });
    } else {
      space = 'br' in run;
      result.push(run);
    }
  }
  return trimInline(result);
}

/** Safari can omit spaces between styled Word spans. Use the plain clipboard
 * flavor solely to restore spaces at run boundaries, never to supply letters,
 * hidden text or additional lines. Leave partial matches alone. */
function restoreSpaces(blocks: Block[], text: string) {
  const lines = text.split(/\r\n?|\n/).map((s) => s.trim()).filter(Boolean);
  const groups: Inline[][] = [];
  visitInlines(blocks, (runs) => { if (runs.length) groups.push(runs); });
  if (lines.length !== groups.length) return;
  for (const [i, runs] of groups.entries()) {
    if (runs.length < 2 || runs.some((r) => !('text' in r || 'image' in r) || r.code)) continue;
    const source = plain(runs).replace(/\s/g, '');
    let line = lines[i]!;
    if (line.replace(/\s/g, '') !== source) {
      line = line.replace(/^(?:[•·▪◦⁃]|\d+[.)]|[a-zA-Z][.)])\s+/, '');
      if (line.replace(/\s/g, '') !== source) continue;
    }
    let pos = 0;
    for (const [j, run] of runs.entries()) {
      if (!('text' in run || 'image' in run)) continue;
      const prev = runs[j - 1];
      if (prev && 'text' in prev && 'text' in run && /\s/.test(line.charAt(pos)) && !/\s$/.test(prev.text) && !/^\s/.test(run.text)) {
        run.text = ' ' + run.text;
      }
      const piece = 'text' in run ? run.text : run.alt;
      for (let k = 0; k < piece.length; k++) {
        if (/\s/.test(piece[k]!)) continue;
        while (/\s/.test(line.charAt(pos))) pos++;
        pos++;
      }
    }
  }
}

/** Google Docs Web Page downloads include one HTML document and its relative pictures. Open only referenced parts. */
export async function readHtmlArchive(zip: Archive, entry?: string): Promise<Converted> {
  const pages = zip.names.filter((name) => /\.html?$/i.test(name) && !name.startsWith('__MACOSX/'));
  check(entry ? pages.includes(entry) : pages.length === 1, 'Choose a ZIP containing a single HTML page and its images.');
  const page = entry ?? pages[0]!;
  const folder = page.slice(0, page.lastIndexOf('/') + 1);
  const html = decodeHtml(await zip.read(page, 16 * MiB));
  const root = await htmlTree(html, false, async (href) => {
    const path = packagePath(page, href);
    if (path && /\.css$/i.test(path) && zip.has(path)) return decodeHtml(await zip.read(path, MiB));
  });
  return readHtmlTree(root, {}, (path) => zip.has(folder + path) ? zip.read(folder + path, MAX_IMAGE) : undefined);
}

export async function readHtml(
  html: string, options: HtmlOptions = {}, readLocal?: (path: ImagePath) => Promise<Bytes> | undefined,
): Promise<Converted> {
  return readHtmlTree(await htmlTree(html, !!options.clipboard), options, readLocal);
}

export async function readHtmlTree(
  root: Element, options: HtmlOptions, readLocal?: (path: ImagePath) => Promise<Bytes> | undefined,
): Promise<Converted> {
  const ctx = new Conversion(options.used, options.reservedNotes);
  const { doc, warnings } = ctx;
  if (!options.clipboard) doc.language = languageTag(root.attributes.lang);
  const paths = new WeakMap<Element, ImagePath>();
  const variants = new Map<string | Blob, Map<string, ImagePath>>();
  const files = options.files ?? new Map<ImagePath, Blob>();
  const targets = new Map<string, Element>(), refs = new Set<string>();
  const images: { image: Element; parent?: Element }[] = [];
  const frames = new Map<Element, Placement>();
  function index(n: Element, parent?: Element): void {
    // Some Word clipboards contain only a VML image and an RTF payload.
    // Only read a direct picture in a visible shape. Ignore embedded objects.
    if (n.name === 'v:shape' || n.name === 'v:rect') {
      const pic = child(n, 'v:imagedata');
      if (pic?.attributes.src && !first(n, 'img')) {
        frames.set(n, vml(n, pic));
        n.name = 'img';
        n.attributes = { ...n.attributes, src: pic.attributes.src, alt: n.attributes.alt ?? pic.attributes['o:title'] ?? '' };
        n.children = [];
      }
    }
    const id = n.attributes.id ?? n.attributes.name;
    if (id && (!targets.has(id) || n.attributes.id)) targets.set(id, n);
    const ref = noteTarget(n);
    if (ref) refs.add(ref);
    if (n.name === 'img') images.push({ image: n, parent });
    for (const kid of n.children) index(kid, n);
  }
  index(root);
  const missing = new Set<ImagePath>();
  const unique = new Map<string, ImagePath | null>();
  const locations = images.map(({ image }) => {
    const local = imagePath(image.attributes.src ?? '');
    if (local) {
      const base = local.split('/').at(-1)!;
      unique.set(base, !unique.has(base) || unique.get(base) === local ? local : null);
    }
    return local;
  });
  const external = images.filter(({ image }) => !/^data:/i.test(image.attributes.src?.trim() ?? ''));
  const fallback = new Map<Element, Blob>();
  if (options.clipboard && files.size && files.size === external.length) {
    const blobs = [...files.values()];
    external.forEach(({ image }, i) => fallback.set(image, blobs[i]!));
  }
  for (const [i, { image, parent }] of images.entries()) {
    options.signal?.throwIfAborted();
    const src = image.attributes.src?.trim() ?? '';
    const local = locations[i];
    const base = local?.split('/').at(-1) as ImagePath | undefined;
    const file = (local ? files.get(local) ?? (base && unique.get(base) === local ? files.get(base) : undefined) : undefined) ??
      fallback.get(image);
    try {
      const frame = frames.get(image);
      // The RTF reader has already applied the native picture's rotation and
      // dimensions. Always respect explicit clipping on the HTML side too.
      const placement = frame && file && options.placedPictures && !frame.crop?.some(Boolean)
        ? {} : frame ?? htmlPlacement(image, parent);
      const key = JSON.stringify(placement);
      const cache = variants.get(file ?? src) ?? new Map<string, ImagePath>();
      const known = cache.get(key);
      if (known) { paths.set(image, known); continue; }
      if (file) check(file.size <= MAX_IMAGE, MISSING_IMAGE);
      const data = file ? new Uint8Array(await file.arrayBuffer()) : local && readLocal ? await readLocal(local) : decodedImage(src);
      if (data) {
        const name = local?.split('/').at(-1) || 'image-' + (i + 1);
        const path = await ctx.assets.add(name, await visibleImage(data, placement));
        paths.set(image, path);
        cache.set(key, path);
        variants.set(file ?? src, cache);
      } else warnings.add(/^https?:|^\/\//i.test(src) ? EXTERNAL_IMAGE : MISSING_IMAGE);
    } catch { warnings.add(MISSING_IMAGE); }
    if (!paths.has(image) && !options.clipboard && !readLocal && safePath(local) && imageFile(local) && missing.size < MAX_IMAGES) {
      missing.add(local);
    }
  }

  function inline(n: Element, inherited: Style = {}): Inline[] {
    if (n.name === '#text') return [{ text: n.value!, ...inherited }];
    if (n.name === 'br') return pageBreak(n, 'before') || pageBreak(n, 'after') ? [{ br: true, page: true }] : [{ br: true }];
    if (n.name === 'rp') return [];
    if (n.name === 'rt') {
      const guide = content(n).trim();
      if (!guide) return [];
      warnings.add(RUBY);
      return [{ text: '（' + guide + '）', ...inherited }];
    }
    if (n.name === 'input' || styles(n)['mso-list'] === 'ignore') return [];
    if (n.name === 'img') {
      const path = paths.get(n);
      const alt = imageDescription(n.attributes.alt ?? n.attributes.title);
      return path ? [{ image: path, alt, ...inherited }] : [{ text: alt || '[Image unavailable]', ...inherited }];
    }
    const math = mathOf(n);
    if (math) return [{ math, ...inherited }];
    if (n.name === 'math' || n.name === 'm:oMath' || n.name === 'm:oMathPara') {
      warnings.add(CHECK_MATH);
      return [{ text: '[Formula]', code: true }];
    }
    const style = styled(n, inherited);
    const target = noteTarget(n);
    if (target && targets.has(target)) return [{ note: ctx.note(target) }];
    if (n.name === 'a' && n.attributes.href) {
      style.href = safeLink(n.attributes.href);
      if (!style.href) warnings.add(CHECK_LINK);
    }
    return n.children.flatMap((item) => inline(item, style));
  }

  function metadata(n: Element, runs: Inline[]): boolean {
    if (options.clipboard) return false;
    const text = plain(runs).trim();
    if ((has(n, 'title') || has(n, 'msotitle')) && !doc.title) doc.title = text;
    else if (has(n, 'author') || has(n, 'msoauthor')) (doc.authors ??= []).push(text);
    else if (has(n, 'date') || has(n, 'msodate')) doc.date = text;
    else return false;
    return true;
  }

  function blocks(nodes: Element[], style: Style = {}, top = false): Block[] {
    const out = new ListBuilder();
    const para = (runs: Inline[], level?: number) => {
      const clean = collapse(runs);
      if (clean.length) out.add(paragraph(clean, level));
    };
    let pending: Inline[] = [];
    const flush = () => { para(pending); pending = []; };
    function list(node: Element, inherited: Style, parent = out.blocks): void {
      // Some producers close the outer list before a deeper level. Writer emits <ul><ul>…</ul></ul>
      // between two ordered lists, and Docs can put each level in a separate, numbered CSS class.
      const items = named(node, 'li').filter((li) => !refs.has(li.attributes.id ?? ''));
      const depth = Number(/\blst-kix_[\w-]+-(\d+)\b/.exec(node.attributes.class ?? '')?.[1] ?? 0);
      for (let i = 0; i < depth; i++) {
        const outer = parent.at(-1);
        if (outer?.kind !== 'list' || !outer.entries.length) break;
        parent = outer.entries.at(-1)!.blocks;
      }
      const start = node.name === 'ol' ? integer(node.attributes.start ?? items[0]?.attributes.value) : undefined;
      const previous = parent.at(-1);
      const continuation = start && previous?.kind === 'list' && previous.start !== undefined && start === previous.start + previous.entries.length;
      const block: Extract<Block, { kind: 'list' }> = continuation ? previous : { kind: 'list', entries: [], start };
      for (const item of node.children) {
        if (item.name === 'ul' || item.name === 'ol') {
          const last = items.length ? block : previous;
          const at = last?.kind === 'list' ? last.entries.at(-1)?.blocks : undefined;
          list(item, styled(item, inherited), at ?? parent);
          continue;
        }
        if (item.name !== 'li' || refs.has(item.attributes.id ?? '')) continue;
        const body = blocks(item.children, styled(item, inherited));
        if (!body.length) continue;
        const box = child(item, 'input') ?? child(child(item, 'p'), 'input');
        let checked = box?.attributes.type === 'checkbox' ? 'checked' in box.attributes : undefined;
        if (checked === undefined && body[0]?.kind === 'paragraph') {
          const marker = taskMarker(body[0].content);
          if (marker) {
            checked = marker.checked;
            if (!marker.body.length && body.length > 1) body.shift();
            else body[0].content = marker.body;
          }
        }
        block.entries.push({ blocks: body, checked });
      }
      if (block.entries.length && !continuation) {
        if (parent === out.blocks) out.add(block);
        else parent.push(block);
      }
    }
    for (const node of nodes) {
      const { name, attributes: attrs, children } = node;
      if (attrs.role === 'doc-endnotes' || has(node, 'footnotes') || /^(?:footnote|endnote)/i.test(styles(node)['mso-element'] ?? '')) continue;
      if (attrs.id && refs.has(attrs.id)) continue;
      const inherited = styled(node, style);
      if (!isBlock(node) && !children.some(isBlock)) {
        pending.push(...inline(node, style));
        continue;
      }
      flush();
      if (top && pageBreak(node, 'before')) out.add({ kind: 'pagebreak' });
      switch (name) {
        case 'hr': out.add({ kind: 'rule' }); break;
        case 'nav':
          if (attrs.role === 'doc-toc') out.add({ kind: 'toc' });
          break;
        case 'pre': {
          const code = child(node, 'code') ?? node;
          const language = /(?:language-|lang-|sourceCode\s+)([\w.+-]+)/i.exec(code.attributes.class ?? attrs.class ?? '')?.[1];
          const text = (e: Element): string => e.name === 'br' ? '\n' : e.value ?? e.children.map(text).join('');
          out.add({ kind: 'code', text: text(code).replace(/\n$/, ''), language });
          break;
        }
        case 'table': {
          const caption = child(node, 'caption');
          if (caption) para(inline(caption, inherited));
          const result = readTable(node, warnings, (cell) => asInline(blocks(cell.children, styled(cell, {})), true));
          for (const block of result) out.add(block);
          break;
        }
        case 'ol': case 'ul': list(node, inherited); break;
        case 'blockquote': out.add({ kind: 'quote', blocks: blocks(children, inherited) }); break;
        default: {
          const display = name === 'math' || name === 'm:oMathPara' ? node :
            children.find((c) => c.name === 'm:oMathPara' || c.name === 'math' && c.attributes.display === 'block');
          if (display && (display === node || children.every((c) => c === display || !content(c).trim()))) {
            const tex = mathOf(display);
            if (tex) { out.add({ kind: 'math', tex }); break; }
          }
          if (children.some(isBlock)) {
            const nested = blocks(children, inherited, top);
            const first = nested[0];
            if (first?.kind === 'paragraph' && first.level) ctx.bookmarks.set(first, attrs.id ?? attrs.name);
            for (const block of nested) out.add(block);
            break;
          }
          const runs = collapse(inline(node, style));
          if (!runs.length || metadata(node, runs)) break;
          const heading = /^h([1-6])$/.exec(name) ?? /msoheading([1-6])/i.exec(attrs.class ?? '') ??
            /^([1-6])$/.exec(styles(node)['mso-outline-level'] ?? '');
          const list = styles(node)['mso-list']?.match(/(l\d+)\s+level(\d+)\s+(lfo\d+)/);
          if (list || /msolistparagraph/i.test(attrs.class ?? '')) {
            const mark = content(node).trim().match(/^(\d+)[.)]|^[a-zA-Z][.)]/);
            const first = runs[0];
            if (first && 'text' in first) first.text = first.text.replace(/^(?:[•·▪◦⁃]|\d+[.)]|[a-zA-Z][.)])\s+/, '');
            out.item(paragraph(trimInline(runs)), list?.[3] ?? 'word', Number(list?.[2] ?? 1) - 1, mark ? Number(mark[1] ?? 1) : undefined);
          } else if (has(node, 'msoquote') || has(node, 'msointensequote') || has(node, 'block-text')) out.add({ kind: 'quote', blocks: [paragraph(runs)] });
          else if (has(node, 'msocode')) out.add({ kind: 'code', text: content(node) });
          else {
            const block = paragraph(runs, heading ? Number(heading[1]) : undefined);
            if (heading) {
              ctx.bookmarks.set(block, attrs.id);
              for (const child of children) if (child.name === 'a') ctx.bookmarks.set(block, child.attributes.id ?? child.attributes.name);
            }
            out.add(block);
          }
        }
      }
      if (top && pageBreak(node, 'after')) out.add({ kind: 'pagebreak' });
    }
    flush();
    return out.blocks;
  }
  doc.blocks = blocks(root.children, {}, true);
  if (options.clipboard && options.spacing) restoreSpaces(doc.blocks, options.spacing);
  for (const id of refs) {
    const target = targets.get(id);
    if (!target) continue;
    const note = blocks(target.children);
    if (note.length) doc.notes.set(ctx.note(id), note);
  }
  const copy = ctx.finish();
  if (missing.size) copy.missingImages = [...missing];
  return copy;
}
