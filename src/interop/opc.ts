import type { Bytes } from '../protocol';
import { check, decode, MiB } from './limits';
import { type Element, named, parseXml, R, REL } from './tree';
import { type Archive, packagePath } from './zip';

export const CONTENT_TYPES = '[Content_Types].xml';
export const mainLimit = 12 * MiB;
export const relatedLimit = 4 * MiB;
export const relationsLimit = 2 * MiB;
const STRICT = 'http://purl.oclc.org/ooxml/officeDocument/relationships/';
export const CORE_REL = REL + '/metadata/core-properties';
const INVALID = 'This is not a readable Office file. Open an unencrypted .docx or .xlsx file.';

interface Relationship {
  type: string;
  target: string;
  external: boolean;
}

export interface Part {
  path: string;
  properties?: string;
  root: Element;
  rels: Map<string, Relationship>;
}

export function decodeXml(bytes: Bytes): string {
  if (bytes[0] === 255 && bytes[1] === 254) return new TextDecoder('utf-16le', { fatal: true }).decode(bytes);
  if (bytes[0] === 254 && bytes[1] === 255) return new TextDecoder('utf-16be', { fatal: true }).decode(bytes);
  return decode(bytes);
}

export async function relationships(zip: Archive, owner: string): Promise<Map<string, Relationship>> {
  const slash = owner.lastIndexOf('/') + 1;
  const path = owner.slice(0, slash) + '_rels/' + owner.slice(slash) + '.rels';
  const rels = new Map<string, Relationship>();
  if (!zip.has(path)) return rels;
  const xml = parseXml(decodeXml(await zip.read(path, relationsLimit)));
  check(xml.name === 'rel:Relationships', INVALID);
  for (const { attributes } of named(xml, 'rel:Relationship')) {
    const { Id, Type, Target, TargetMode } = attributes;
    if (!Id || !Type || !Target) continue;
    const type = Type === CORE_REL ? 'metadata/core-properties' :
      Type.startsWith(R + '/') || Type.startsWith(STRICT) ? Type.slice(Type.lastIndexOf('/') + 1) : '';
    if (!type) continue;
    const external = TargetMode?.toLowerCase() === 'external';
    const target = external ? Target : packagePath(owner, Target);
    if (!target) continue;
    check(!rels.has(Id), 'This document contains duplicate relationship IDs.');
    rels.set(Id, { type, target, external });
  }
  return rels;
}

export function related(rels: Map<string, Relationship>, type: string) {
  return [...rels.values()].find((r) => r.type === type && !r.external)?.target;
}

/** Read the registered main document part. Deliberately never load templates, macros, custom XML, fields or OLE. */
export async function officeDocument(zip: Archive) {
  const types = parseXml(decodeXml(await zip.read(CONTENT_TYPES, MiB)));
  const rels = await relationships(zip, '');
  const roots = [...rels.values()].filter((r) => r.type === 'officeDocument');
  check(types.name === 'ct:Types' && roots.length === 1 && !roots[0]!.external, INVALID);
  const path = roots[0]!.target;
  const declarations = named(types, 'ct:Override').filter((n) => packagePath('', n.attributes.PartName ?? '') === path);
  check(declarations.length === 1, INVALID);
  const type = declarations[0]!.attributes.ContentType;
  check(!type?.toLowerCase().includes('macroenabled'), 'Open a macro-free .docx or .xlsx copy of this document.');
  check(type, INVALID);
  return { path, type, properties: related(rels, 'metadata/core-properties') };
}
