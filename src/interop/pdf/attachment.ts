import { CompileFormatEnum, type TypstCompiler } from '@myriaddreamin/typst.ts/compiler';
import type { Bytes } from '../../protocol';
import { check, encode, MAX_INPUT, sha256 } from '../limits';

export const ATTACHMENT = 'liveprint.zip';
const FILE = '/' + ATTACHMENT;
const EXPORT_PATH = '/editable.typ';
const ATTACH = '#pdf.attach("liveprint.zip", mime-type: "application/zip", relationship: "source", description: "Liveprint editable source (Markdown, page settings and images)")';

/**
 * Typst stores application/zip attachments verbatim. Record the byte range so reopening never asks a PDF reader to
 * inflate an unbounded stream. A comment before startxref leaves every cross-reference offset intact. Its checksum
 * covers the complete output including the range, with 64 zeroes in the digest field. This detects a later edit or
 * optimization. It does not authenticate a sender. Always validate the archive separately.
 */
const ZERO = '0'.repeat(64);
const ascii = (bytes: Uint8Array) => new TextDecoder('latin1').decode(bytes);
const MARKER = /\n%liveprint 1 (\d{1,9}) (\d{1,9}) ([a-f0-9]{64})\nstartxref\n\d+\n%%EOF/;

async function indexed(pdf: Bytes, zip: Bytes): Promise<Bytes> {
  const end = ascii(pdf.subarray(-80)).match(/\nstartxref\n\d+\n%%EOF$/)?.[0];
  check(end, 'Cannot locate the PDF trailer.');
  let offset = -1;
  while ((offset = pdf.indexOf(0x50, offset + 1)) !== -1) {
    if (pdf[offset + 1] === 0x4b && pdf[offset - 1] === 10 && zip.every((byte, i) => byte === pdf[offset + i])) break;
  }
  check(offset > 0, 'Typst did not include the source package.');
  const comment = encode(`\n%liveprint 1 ${offset} ${zip.length} ${ZERO}`);
  const bytes = new Uint8Array(pdf.length + comment.length);
  check(bytes.length <= MAX_INPUT, 'This editable PDF exceeds 64 MB. Download a Markdown ZIP instead.');
  const at = pdf.length - end.length;
  bytes.set(pdf.subarray(0, at));
  bytes.set(comment, at);
  bytes.set(pdf.subarray(at), at + comment.length);
  bytes.set(encode(await sha256(bytes)), at + comment.length - ZERO.length);
  return bytes;
}

/** Never modify the main source used by the preview, linking or the ordinary, one-click PDF export. */
export async function editablePdf(compiler: TypstCompiler, source: string, zip: Bytes): Promise<Bytes> {
  compiler.mapShadow(FILE, zip);
  try {
    compiler.addSource(EXPORT_PATH, `${source}\n${ATTACH}\n`);
    const { result, diagnostics = [] } = await compiler.compile({ mainFilePath: EXPORT_PATH, format: CompileFormatEnum.pdf, diagnostics: 'unix' });
    if (!result) throw new Error(diagnostics[0] ?? 'Could not create an editable PDF.');
    return await indexed(result as Bytes, zip);
  } finally {
    compiler.unmapShadow(FILE);
    compiler.addSource(EXPORT_PATH, '');
  }
}

export interface StreamRange {
  from: number;
  length: number;
  flate: boolean;
  decrypted?: Bytes;
}

/** Rewriters can discard comments, change offsets, encrypt or compress the package. Always use the current
 * catalog stream if provided, even when an older intact copy and its marker are still in the file. */
export async function attachedSource(
  pdf: Bytes, current?: StreamRange | null,
): Promise<{ bytes: Bytes; changed: boolean; flate?: boolean }> {
  if (current === undefined) return indexedSource(pdf);
  check(current, 'The embedded source uses an unsupported PDF encoding.');
  const { from, length, flate, decrypted } = current;
  check(Number.isSafeInteger(from) && Number.isSafeInteger(length) && from > 7 && length > 0 &&
    from + length <= pdf.length && length <= MAX_INPUT, 'Invalid source attachment range.');
  const bytes = decrypted ?? pdf.subarray(from, from + length);
  check(bytes.length && bytes.length <= length, 'Invalid source attachment length.');
  if (!flate && !decrypted) {
    const indexed = await indexedSource(pdf).catch(() => undefined);
    if (indexed && indexed.bytes.byteOffset === bytes.byteOffset && indexed.bytes.length === bytes.length) return indexed;
  }
  return { bytes, flate, changed: true };
}

async function indexedSource(pdf: Bytes): Promise<{ bytes: Bytes; changed: boolean }> {
  const tail = Math.max(0, pdf.length - 65536);
  const match = MARKER.exec(ascii(pdf.subarray(tail)));
  check(match, 'The source index is missing. You can also open a liveprint.zip extracted by your PDF reader.');
  const from = Number(match[1]);
  const to = from + Number(match[2]);
  const marker = tail + match.index;
  check(from > 7 && to <= marker && ascii(pdf.subarray(from - 7, from)) === 'stream\n' && ascii(pdf.subarray(to, to + 10)) === '\nendstream',
    'The source index is damaged.');
  const copy = new Uint8Array(pdf);
  copy.set(encode(ZERO), marker + match[0].indexOf(match[3]!));
  return { bytes: pdf.subarray(from, to), changed: marker + match[0].length !== pdf.length || await sha256(copy) !== match[3] };
}
