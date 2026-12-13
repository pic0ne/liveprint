import type { Bytes } from '../protocol';
import type { Converted } from './convert';
import { ODS, XLSX } from './detect';
import type { PageRequest } from './pageParts';
import { odfParts } from './odf';
import { officeDocument } from './opc';
import type { Workbook } from './sheet/sheet';
import { Archive } from './zip';

export type OfficeFile = 'opc' | 'odf' | 'flat' | 'rtf';
type Document = { format: 'DOCX' | 'ODT' | 'FODT' | 'RTF'; content: Converted };
export type OfficeChoice = Document | Pick<Workbook, 'format' | 'names'>;

/** Detect from the registered package part. Never use a filename to choose which XML to interpret. */
export async function readOffice(kind: OfficeFile, bytes: Bytes, request?: PageRequest): Promise<Document | Workbook> {
  if (kind === 'rtf') return { format: 'RTF', content: await (await import('./rtf/read')).readRtf(bytes, { pageParts: request }) };
  if (kind === 'opc') {
    const zip = new Archive(bytes);
    const registered = await officeDocument(zip);
    if (registered.type === XLSX + '.main+xml') return (await import('./sheet/xlsx')).xlsx(zip, registered);
    const { mainPart } = await import('./word/package');
    const main = await mainPart(zip, registered);
    return { format: 'DOCX', content: await (await import('./word/read')).readWord(zip, undefined, main, request) };
  }
  const parts = await odfParts(kind === 'flat' ? bytes : new Archive(bytes));
  if (parts.type === ODS) return (await import('./sheet/ods')).ods(parts);
  return { format: parts.zip ? 'ODT' : 'FODT', content: await (await import('./odt/read')).readOdt(parts, request) };
}
