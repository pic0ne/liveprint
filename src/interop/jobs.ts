import type { ImagePath } from '../images';
import type { Paper } from '../settings';
import type { Decimal, TableChoice } from './sheet/export';
import type { Bytes } from '../protocol';
import type { Converted } from './convert';
import type { TableCopy, TableOptions } from './delimited';
import type { Decoded } from './encoding/read';
import type { BookSummary } from './epub/read';
import type { BookDetails } from './epub/write';
import type { HtmlOptions } from './html/read';
import type { PageRequest } from './pageParts';
import type { OfficeChoice, OfficeFile } from './office';
import type { Picture } from './publish';
import type { Selection, TablePreview } from './sheet/sheet';
import type { Recovered, Source } from './source';

export type ReadRequest =
  | { kind: 'webpage' | 'markdown'; bytes: Bytes; entry: string }
  | { kind: 'EPUB'; bytes: Bytes; range?: { first: number; last: number } }
  | { kind: 'HTML'; bytes: Bytes; encoding?: string; options: Omit<HtmlOptions, 'signal'> }
  | { kind: 'paste'; html: string; rtf?: string; options: Omit<HtmlOptions, 'signal'> };

export type Job = ReadRequest
  | { kind: 'pageParts'; selection: PageRequest }
  | { kind: 'office'; file: OfficeFile; bytes: Bytes }
  | { kind: 'tables'; text: string; from: number; to: number }
  | { kind: 'xlsx'; indices: number[]; decimal: Decimal; paper: Paper }
  | { kind: 'sheet'; options: Selection }
  | { kind: 'book'; bytes: Bytes }
  | { kind: 'bookDetails'; text: string }
  | { kind: 'table'; bytes: Bytes; options: TableOptions }
  | { kind: 'text'; bytes: Bytes; encoding?: string }
  | { kind: 'recover'; bytes: Bytes; legacy?: string[]; flate?: boolean }
  | { kind: 'paths'; text: string }
  | { kind: 'pack'; source: Source }
  | { kind: 'publish'; format: 'html' | 'odt' | 'docx' | 'epub' | 'clipboard'; source: Source; details?: BookDetails };

export interface Output {
  bytes: Bytes;
  warnings: string[];
  images: number;
  plain?: string;
}

type Result<T> = T extends ReadRequest | { kind: 'pageParts' } ? Converted :
  T extends { kind: 'office' } ? OfficeChoice :
  T extends { kind: 'tables' } ? TableChoice[] :
  T extends { kind: 'xlsx' } ? Bytes :
  T extends { kind: 'sheet' } ? TablePreview :
  T extends { kind: 'book' } ? BookSummary :
  T extends { kind: 'bookDetails' } ? BookDetails :
  T extends { kind: 'table' } ? TableCopy :
  T extends { kind: 'text' } ? Decoded :
  T extends { kind: 'recover' } ? Recovered :
  T extends { kind: 'paths' } ? ImagePath[] :
  T extends { kind: 'pack' } ? Bytes : Output;

export type Reply<T = Job> = { value: Result<T> } | { error: string } | { bitmap: Picture; port: MessagePort };

/** SVG rasterization needs the browser's image decoder. Pass only already validated pictures through this port. */
async function rasterize(picture: Picture, port: MessagePort): Promise<void> {
  try {
    const png = await (await import('./word/bitmap')).bitmap(picture);
    port.postMessage(png, [png.bytes.buffer]);
  } catch { port.postMessage(null); }
  finally { port.close(); }
}

const stopped = new WeakMap<Worker, Error>();

async function run<T extends Job>(worker: Worker, request: T, signal?: AbortSignal): Promise<Result<T>> {
  signal?.throwIfAborted();
  const reason = stopped.get(worker);
  if (reason) throw reason;
  let cancel: () => void = () => {};
  let timeout = 0;
  try {
    return await new Promise<Result<T>>((resolve, reject) => {
      cancel = () => reject(signal?.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      const stop = (error: Error) => {
        stopped.set(worker, error);
        worker.terminate();
        reject(error);
      };
      timeout = window.setTimeout(() => stop(new Error('This conversion took too long. Reopen the file and try a smaller section.')), 60_000);
      worker.onmessage = ({ data }: MessageEvent<Reply<T>>) => {
        if ('bitmap' in data) void rasterize(data.bitmap, data.port);
        else if ('error' in data) reject(new Error(data.error));
        else resolve(data.value);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        stop(new Error('Could not start the document converter. Reload liveprint and try again.'));
      };
      worker.onmessageerror = () => stop(new Error('The converter could not return this document. Try a smaller selection.'));
      worker.postMessage(request, 'bytes' in request ? [request.bytes.buffer] : []);
    });
  } finally {
    signal?.removeEventListener('abort', cancel);
    clearTimeout(timeout);
  }
}

export type Convert = <T extends Job>(request: T) => Promise<Result<T>>;

/** Reuse the worker for sequential previews of one file. Cancel interrupts synchronous work, and closing
 * the dialog discards the workbook, decompressed parts and all syntax trees. */
export async function withConverter<R>(use: (convert: Convert) => Promise<R>, signal?: AbortSignal): Promise<R> {
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./document.worker.ts', import.meta.url), { type: 'module', name: 'liveprint-document' });
  try { return await use((request) => run(worker, request, signal)); }
  finally { worker.terminate(); }
}

export function documentTask<T extends Job>(request: T, signal?: AbortSignal): Promise<Result<T>> {
  return withConverter((convert) => convert(request), signal);
}
