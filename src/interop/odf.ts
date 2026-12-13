import type { Bytes } from '../protocol';
import { ODS, ODT } from './detect';
import { check, decode, MiB } from './limits';
import { child, first, MAX_BODY_NODES, named, parseXml } from './tree';
import type { Archive } from './zip';

const bad = 'This is not a readable OpenDocument text file or spreadsheet.';
export const xmlPart = async (zip: Archive, path: string, limit = 12 * MiB) =>
  parseXml(decode(await zip.read(path, limit)), path === 'content.xml' ? MAX_BODY_NODES : undefined);

export async function odfParts(source: Archive | Bytes) {
  // WebKit can load the entry module again through a dynamic worker chunk. Its Archive constructor has a
  // different identity there, so identify flat XML by its bytes instead.
  if (ArrayBuffer.isView(source)) {
    check(source.length <= 12 * MiB, 'Choose a smaller OpenDocument file.');
    const document = parseXml(decode(source), MAX_BODY_NODES);
    const type = document.attributes['office:mimetype'] ??
      (child(child(document, 'office:body'), 'office:spreadsheet') ? ODS : ODT);
    check(document.name === 'office:document' && (type === ODT || type === ODS), bad);
    return { type, document, styles: document, zip: undefined };
  }
  const zip = source;
  const manifest = await xmlPart(zip, 'META-INF/manifest.xml', MiB);
  const root = named(manifest, 'manifest:file-entry').filter((item) => item.attributes['manifest:full-path'] === '/');
  const type = root[0]?.attributes['manifest:media-type'];
  check(manifest.name === 'manifest:manifest' && root.length === 1 && (type === ODT || type === ODS), bad);
  if (zip.has('mimetype')) check(decode(await zip.read('mimetype', 256)) === type, bad);
  check(!first(manifest, 'manifest:encryption-data'), 'Open an unencrypted OpenDocument copy.');
  const document = await xmlPart(zip, 'content.xml');
  check(document.name === 'office:document-content', bad);
  const styles = zip.has('styles.xml') ? await xmlPart(zip, 'styles.xml') : undefined;
  return { type, document, styles, zip };
}

export type OdfParts = Awaited<ReturnType<typeof odfParts>>;
