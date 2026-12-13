import { check } from '../limits';
import { decodeXml, mainLimit, officeDocument, type Part, related, relatedLimit, relationships } from '../opc';
import { MAX_BODY_NODES, parseXml } from '../tree';
import type { Archive } from '../zip';

export const WORD_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.';
const INVALID = 'This is not a readable Word document. Open an unencrypted .docx file.';

export async function mainPart(zip: Archive, registered?: Awaited<ReturnType<typeof officeDocument>>): Promise<Part> {
  const { type, path, properties } = registered ?? await officeDocument(zip);
  check(type === WORD_TYPE + 'document.main+xml', INVALID);
  const root = parseXml(decodeXml(await zip.read(path, mainLimit)), MAX_BODY_NODES);
  check(root.name === 'w:document', INVALID);
  return { path, root, properties, rels: await relationships(zip, path) };
}

export async function relatedPart(zip: Archive, owner: Part, type: 'numbering' | 'styles' | 'footnotes' | 'endnotes' | 'comments'): Promise<Part | undefined> {
  const path = related(owner.rels, type);
  if (!path || !zip.has(path)) return;
  const root = parseXml(decodeXml(await zip.read(path, relatedLimit)));
  check(root.name === 'w:' + type, 'An unexpected Word document part was found.');
  return { path, root, rels: await relationships(zip, path) };
}
