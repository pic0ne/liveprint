import { SaxesParser } from 'saxes';
import { check } from './limits';

/** A small inert tree shared by XML and HTML readers. Never instantiate document elements or attach incoming markup. */
export interface Element {
  name: string;
  attributes: Readonly<Record<string, string>>;
  children: Element[];
  value?: string;
}
const empty: Readonly<Record<string, string>> = Object.freeze(Object.create(null));
export const element = (name: string, children: Element[] = [], attributes = empty): Element => ({ name, children, attributes });
export const literal = (value: string): Element => ({ ...element('#text'), value });
export const child = (n: Element | undefined, name: string) => n?.children.find((item) => item.name === name);
export const named = (n: Element | undefined, name: string) => n?.children.filter((item) => item.name === name) ?? [];
export const content = (n?: Element): string => n?.value ?? n?.children.map(content).join('') ?? '';
export function first(n: Element | undefined, name: string): Element | undefined {
  if (n?.name === name) return n;
  for (const item of n?.children ?? []) {
    const found = first(item, name);
    if (found) return found;
  }
}

export const escape = (text: string) => text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

export const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
export const X = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
export const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const M = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
export const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
export const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
export const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
export const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
export const CORE = 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties';
export const DC = 'http://purl.org/dc/elements/1.1/';
export const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
export const MATHML = 'http://www.w3.org/1998/Math/MathML';
const odf = (name: string) => 'urn:oasis:names:tc:opendocument:xmlns:' + name + ':1.0';
export const ODF = {
  office: odf('office'), text: odf('text'), style: odf('style'), draw: odf('drawing'), table: odf('table'),
  fo: odf('xsl-fo-compatible'), svg: odf('svg-compatible'), manifest: odf('manifest'), xlink: 'http://www.w3.org/1999/xlink',
};
const strict = 'http://purl.oclc.org/ooxml/';
const prefix = new Map([
  ['urn:oasis:names:tc:opendocument:xmlns:container', 'ocf:'], ['http://www.idpf.org/2007/opf', 'opf:'],
  [DC, 'dc:'], [CORE, 'cp:'], [strict + 'package/metadata/core-properties', 'cp:'],
  ['http://www.w3.org/2001/04/xmlenc#', 'enc:'],
  ...Object.entries(ODF).map(([name, uri]) => [uri, name + ':'] as const),
  ['urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0', 'loext:'],
  [W, 'w:'], [R, 'r:'], [M, 'm:'], [A, 'a:'], [WP, 'wp:'], [PIC, 'pic:'], [REL, 'rel:'], [TYPES, 'ct:'], [MATHML, ''],
  [X, 'x:'], [strict + 'spreadsheetml/main', 'x:'],
  [strict + 'wordprocessingml/main', 'w:'], [strict + 'officeDocument/relationships', 'r:'], [strict + 'officeDocument/math', 'm:'],
  [strict + 'drawingml/main', 'a:'], [strict + 'drawingml/wordprocessingDrawing', 'wp:'], [strict + 'drawingml/picture', 'pic:'],
  [strict + 'package/relationships', 'rel:'], ['urn:schemas-microsoft-com:vml', 'v:'],
  ['http://schemas.openxmlformats.org/markup-compatibility/2006', 'mc:'],
  ['http://schemas.microsoft.com/office/word/2010/wordml', 'w14:'],
  ['http://schemas.microsoft.com/office/drawing/2016/SVG/main', 'asvg:'],
  ['http://www.w3.org/XML/1998/namespace', 'xml:'], ['', ''],
]);
const canonical = ({ uri, local }: { uri: string; local: string }) => (prefix.get(uri) ?? 'other:') + local;
export const COMPLEX = 'This document is too complex to convert. Try a smaller section.';
export const MAX_XML_NODES = 180_000;
export const MAX_BODY_NODES = 420_000;
export const MAX_HTML_NODES = 180_000;
export const MAX_HTML_TAGS = 200_000;
export const REOPEN_LARGE = 'This copy may be too complex for liveprint to reopen. Keep a Markdown ZIP for further edits.';

/** Count elements and text in our own escaped markup without allocating a second tree. Never parse an input this way. */
export function withinNodeLimit(markup: string, limit: number, tagLimit = Infinity): boolean {
  let at = 0, count = 0, tags = 0;
  for (;;) {
    const tag = markup.indexOf('<', at);
    if (tag < 0) return true;
    if (++tags >= tagLimit) return false;
    if (tag > at) count++;
    if (!'/!?'.includes(markup[tag + 1]!)) count++;
    if (count > limit) return false;
    at = markup.indexOf('>', tag) + 1;
    if (!at) return false;
  }
}

/** Normalize namespaces (including strict OOXML) regardless of the prefixes used by a particular writer. */
export function parseXml(xml: string, maxNodes = MAX_XML_NODES): Element {
  const parser = new SaxesParser({ xmlns: true });
  const doc = element('#document');
  const stack = [doc];
  // Every word processor repeats the same handful of attributes on thousands of runs and cells.
  // Share only short, identical sets within a single XML part. XML cannot contain a NUL delimiter.
  const attributes = new Map<string, Element['attributes']>();
  const names = new Map<string, string>();
  function append(item: Element) {
    const parent = stack.at(-1)!;
    if (!parent.children.length) parent.children = [item];
    else parent.children.push(item);
  }
  let count = 0;
  parser.on('doctype', () => { throw new Error('Document type declarations are not allowed in document XML.'); });
  parser.on('error', () => { throw new Error('Part of this document contains invalid XML.'); });
  parser.on('opentag', (tag) => {
    const fields = Object.values(tag.attributes);
    check(++count <= maxNodes && stack.length < 100 && fields.length <= 128, COMPLEX);
    const key = canonical(tag);
    const name = names.get(key) ?? key;
    if (names.size < 512) names.set(key, name);
    let attrs = empty;
    if (fields.length) {
      const signature = fields.length <= 2 && fields.every((attr) => attr.value.length < 64 && attr.local.length < 64 && attr.prefix !== 'xmlns')
        ? fields.map((attr) => canonical(attr) + '\0' + attr.value).join('\0') : '';
      const known = signature && attributes.get(signature);
      if (known) attrs = known;
      else {
        const values = Object.create(null) as Record<string, string>;
        for (const attr of fields) if (attr.prefix !== 'xmlns') values[canonical(attr)] = attr.value;
        attrs = values;
        if (signature && attributes.size < 512) attributes.set(signature, attrs);
      }
    }
    const node = element(name, [], attrs);
    append(node);
    stack.push(node);
  });
  const add = (value: string) => {
    if (stack.length <= 1) return;
    check(++count <= maxNodes, COMPLEX);
    append(literal(value));
  };
  parser.on('text', add);
  parser.on('cdata', add);
  parser.on('closetag', () => {
    const node = stack.pop()!;
    if (node.children.length > 1 && node.children.length < 16) node.children = node.children.slice();
  });
  parser.write(xml).close();
  check(doc.children.length === 1, 'Expected one document in the XML.');
  return doc.children[0]!;
}
