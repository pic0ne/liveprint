import { getDocument, GlobalWorkerOptions, OPS, PasswordResponses, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?worker&url';
import type { Bytes } from '../../protocol';
import { DocumentDialog } from '../dialog';
import { check, MAX_PIXELS, MiB } from '../limits';
import { Archive } from '../zip';
import { paintMasks, redactions } from './annotations';

const dataRoot = () => new URL('pdf-data/', new URL(import.meta.env.BASE_URL, document.baseURI)).href;

async function localData(name: string): Promise<Bytes> {
  const response = await fetch(dataRoot() + name);
  check(response.ok, 'The offline PDF reader is missing a resource. Reload liveprint while connected.');
  return new Uint8Array(await response.arrayBuffer());
}

let maps: Promise<Archive> | undefined;
class LocalData {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Bytes> {
    if (kind === 'cMapUrl') {
      maps ??= localData('cmaps.zip').then((bytes) => new Archive(bytes)).catch((error) => { maps = undefined; throw error; });
      return (await maps).read(filename, MiB);
    }
    check(['FoxitDingbats.pfb', 'FoxitSymbol.pfb', 'openjpeg.wasm', 'jbig2.wasm'].includes(filename), 'Unknown PDF resource.');
    return localData(filename);
  }
}

// A successful password can reopen this one File for review. It never goes into a draft, log, URL or export.
const passwords = new WeakMap<File, string>();
export const isProtected = (file: File) => passwords.has(file);

async function passwordPrompt(file: File, signal: AbortSignal, retry: boolean, importing?: DocumentDialog): Promise<string | null> {
  if (signal.aborted) return null;
  const dialog = importing ?? new DocumentDialog('Open original PDF', file.name);
  const close = () => dialog.close();
  if (!importing) signal.addEventListener('abort', close, { once: true });
  const label = document.createElement('label');
  const input = Object.assign(document.createElement('input'), {
    type: 'password', required: true, autocomplete: 'off', spellcheck: false, maxLength: 1024, autofocus: true,
  });
  label.append('PDF password', input);
  try {
    const result = await dialog.choose('Password required', [
      retry ? 'That password did not unlock the PDF. Try again.' : '',
      'The password stays in memory while this copy is open. The original PDF stays encrypted.',
      importing ? 'If you import, this browser will keep the Markdown copy and its images without encryption. Exports will also be unencrypted.' : '',
    ], [['unlock', 'Unlock PDF']], label);
    if (!result) return null;
    if (importing) dialog.progress('Opening the PDF…');
    return input.value;
  } finally {
    input.value = '';
    if (!importing) {
      signal.removeEventListener('abort', close);
      dialog.close();
    }
  }
}

/** PDF.js transfers the input to its worker. Retain the original for the source checks and for review. */
export async function readPdf(bytes: Bytes, signal: AbortSignal, file: File, importing?: DocumentDialog): Promise<PDFDocumentProxy> {
  signal.throwIfAborted();
  GlobalWorkerOptions.workerSrc = workerUrl;
  const root = dataRoot();
  let password = passwords.get(file);
  let cancelled = false;
  const task = getDocument({
    data: bytes.slice(),
    password,
    useWorkerFetch: false,
    BinaryDataFactory: LocalData,
    wasmUrl: root,
    iccUrl: root,
    maxImageSize: MAX_PIXELS,
    canvasMaxAreaInBytes: 32 * MiB,
    useSystemFonts: true,
    fontExtraProperties: true,
    enableXfa: false,
    verbosity: 0,
  });
  const destroy = () => void task.destroy().catch(() => {});
  signal.addEventListener('abort', destroy, { once: true });
  task.onPassword = (reply: (value: string | Error) => void, reason: number) => {
    void passwordPrompt(file, signal, reason === PasswordResponses.INCORRECT_PASSWORD, importing).then((value) => {
      if (value === null) {
        cancelled = true;
        reply(new Error('Cancelled'));
      } else {
        password = value;
        reply(value);
      }
    }, () => reply(new Error('Could not request the password.')));
  };
  try {
    const pdf = await task.promise;
    if (password) passwords.set(file, password);
    return pdf;
  } catch (error) {
    signal.removeEventListener('abort', destroy);
    destroy();
    signal.throwIfAborted();
    if (cancelled) throw new Error('The original is locked. Choose Original to unlock it.');
    if (error instanceof Error && error.name === 'PasswordException') throw new Error('Open a copy of the PDF without password protection.');
    throw new Error('This PDF could not be read. Check that the download finished and the file opens in a PDF reader.');
  }
}

/** Render a bounded preview, never a PDF viewer, links, forms, scripts or embedded files. */
export async function drawPage(page: PDFPageProxy, width: number, signal: AbortSignal, omit?: Set<number>): Promise<HTMLCanvasElement> {
  signal.throwIfAborted();
  const size = page.getViewport({ scale: 1 });
  const areas = await redactions(page);
  signal.throwIfAborted();
  check(size.width > 0 && size.height > 0 && Number.isFinite(size.width * size.height), 'Invalid PDF page size.');
  const scale = Math.min(width / size.width, 4096 / size.height, Math.sqrt(6_000_000 / (size.width * size.height)));
  const viewport = page.getViewport({ scale });
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.ceil(viewport.width), height: Math.ceil(viewport.height) });
  // PDF.js combines repeated paths and images in its rendering queue. The
  // absolute indexes from getOperatorList can shift by hundreds of operations.
  // Match the text operations in order, ignoring intervening graphics.
  let ordinal = 0;
  const render = page.render({
    canvas, viewport,
    operationsFilter: omit ? (i, ops) => ops.fnArray[i] !== OPS.showText || !omit.has(ordinal++) : undefined,
  });
  const cancel = () => render.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await render.promise;
    paintMasks(canvas, size, scale, areas);
    return canvas;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
