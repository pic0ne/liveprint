import { EPUB } from '../detect';
import { check, decode, MiB } from '../limits';
import { child, content, type Element, first, named, parseXml } from '../tree';
import { type Archive, packagePath } from '../zip';

export const CONTAINER = 'META-INF/container.xml';
export const XHTML = 'application/xhtml+xml';
const invalid = 'This EPUB has no readable package or reading order.';
const locked = 'This EPUB contains protected content. Open an unencrypted copy.';

export interface Resource {
  path: string;
  type: string;
  navigation: boolean;
}

export interface Book {
  title: string;
  language?: string;
  spine: Resource[];
  resources: Map<string, Resource>;
  direction?: string;
  fixed: boolean;
  encrypted: Set<string>;
}

const part = async (zip: Archive, file: string) => parseXml(decode(await zip.read(file, 2 * MiB)), 24_000);
const trim = (s: string) => s.trim().replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').slice(0, 180);

async function protectedFiles(zip: Archive, resources: Map<string, Resource>) {
  const files = new Set<string>();
  if (!zip.has('META-INF/encryption.xml')) return files;
  const xml = await part(zip, 'META-INF/encryption.xml');
  // Reading systems can obfuscate embedded typefaces. Skip them wholesale. Never open encrypted content.
  const entries = named(xml, 'enc:EncryptedData');
  check(entries.length, locked);
  for (const entry of entries) {
    const path = packagePath('', first(entry, 'enc:CipherReference')?.attributes.URI ?? '');
    const type = path && resources.get(path)?.type;
    check(path && type && /^(font\/|application\/(?:vnd\.ms-opentype|x-font-|font-))/.test(type), locked);
    files.add(path);
  }
  return files;
}

/** The package, not the ZIP entry order or the file names, determines which chapters can be read. */
export async function readPackage(zip: Archive): Promise<Book> {
  check(zip.has('mimetype') && decode(await zip.read('mimetype', 128)) === EPUB, invalid);
  const container = await part(zip, CONTAINER);
  const root = named(child(container, 'ocf:rootfiles'), 'ocf:rootfile')
    .find((it) => it.attributes['media-type'] === 'application/oebps-package+xml');
  const opf = packagePath('', root?.attributes['full-path'] ?? '');
  check(container.name === 'ocf:container' && opf && zip.has(opf), invalid);
  const packageNode = await part(zip, opf);
  const metadata = child(packageNode, 'opf:metadata');
  const order = child(packageNode, 'opf:spine');
  check(packageNode.name === 'opf:package' && metadata && order, invalid);
  const items = new Map<string, Resource>(), resources = new Map<string, Resource>();
  const nav = named(child(packageNode, 'opf:guide'), 'opf:reference').find((ref) => ref.attributes.type === 'toc');
  const toc = packagePath(opf, nav?.attributes.href?.split('#')[0] ?? '');
  for (const item of named(child(packageNode, 'opf:manifest'), 'opf:item')) {
    const { id, href, properties } = item.attributes;
    const type = item.attributes['media-type']?.trim().toLowerCase();
    check(id && type && href && !items.has(id), invalid);
    const path = packagePath(opf, href);
    if (!path) continue;
    check(!resources.has(path), 'Several EPUB resources have the same location.');
    const resource = { path, type, navigation: path === toc || !!properties?.split(/\s+/).includes('nav') };
    resources.set(path, resource);
    items.set(id, resource);
  }
  const encrypted = await protectedFiles(zip, resources);
  const spine: Resource[] = [];
  const seen = new Set<Resource>();
  for (const ref of named(order, 'opf:itemref')) {
    if (ref.attributes.linear === 'no') continue;
    const item = items.get(ref.attributes.idref ?? '');
    check(item && zip.has(item.path) && !encrypted.has(item.path) && !seen.has(item), invalid);
    seen.add(item);
    spine.push(item);
  }
  check(spine.length && spine.length <= 2048, invalid);
  return {
    resources, spine, encrypted, direction: order.attributes['page-progression-direction'],
    title: trim(content(child(metadata, 'dc:title'))), language: trim(content(child(metadata, 'dc:language'))),
    fixed: named(metadata, 'opf:meta').some((n) => n.attributes.property === 'rendition:layout' && content(n).trim() === 'pre-paginated'),
  };
}

export function link(source: string, value: string) {
  const at = value.indexOf('#');
  const target = at === 0 ? source : packagePath(source, at < 0 ? value : value.slice(0, at));
  if (!target) return;
  try {
    const id = at < 0 ? '' : decodeURIComponent(value.slice(at + 1));
    if (id.length < 1024) return { target, id };
  } catch { /* malformed URI */ }
}

export function visit(node: Element, apply: (node: Element) => void): void {
  apply(node);
  for (const child of node.children) visit(child, apply);
}

export const hasType = (node: Element, type: string) => !!node.attributes['epub:type']?.split(/\s+/).includes(type);
