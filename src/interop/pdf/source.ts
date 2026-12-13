import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Bytes } from '../../protocol';
import { documentTask } from '../jobs';
import { check } from '../limits';
import type { Recovered } from '../source';
import { ATTACHMENT, attachedSource, type StreamRange } from './attachment';

export interface Candidate {
  source?: Recovered;
  changed?: boolean;
  note?: string;
}

export async function inspectSource(pdf: PDFDocumentProxy, bytes: Bytes, signal?: AbortSignal): Promise<Candidate> {
  try {
    const files = await pdf.getAttachments();
    const entries = [...(files?.values() ?? [])];
    const names = entries.map((file) => file.rawFilename);
    if (names.includes(ATTACHMENT)) {
      check(names.filter((name) => name === ATTACHMENT).length === 1, 'Multiple source packages were found.');
      const current = entries[names.indexOf(ATTACHMENT)] as { liveprint?: StreamRange | null };
      const { bytes: data, changed, flate } = await attachedSource(bytes, current.liveprint);
      const source = await documentTask({ kind: 'recover', bytes: data.slice(), flate }, signal);
      return { source, changed, note: changed ? 'The PDF has changed since export. The source may describe an earlier version.' : undefined };
    }
    if (names.includes('source.md') && names.includes('settings.json')) {
      const source = await documentTask({ kind: 'recover', bytes: bytes.slice(), legacy: names }, signal);
      return { source, changed: true, note: 'This older source has no checksums. Its contents may differ from the printed pages.' };
    }
    if (new TextDecoder().decode(bytes.subarray(-512)).includes('%liveprint ')) return { note: 'The source attachment is missing.' };
    return {};
  } catch (error) {
    return { note: `Could not use the embedded source. ${error instanceof Error ? error.message : ''}`.trim() };
  }
}
