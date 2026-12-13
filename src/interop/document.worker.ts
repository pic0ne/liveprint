import type { Converted } from './convert';
import { readEncoded, readText } from './encoding/read';
import type { Job, Output, ReadRequest, Reply } from './jobs';
import { check, encode, inflate, MAX_INPUT } from './limits';
import type { Picture } from './publish';
import type { Sheet, Workbook } from './sheet/sheet';
import { Archive } from './zip';

declare const self: DedicatedWorkerGlobalScope;

async function read(request: ReadRequest): Promise<Converted> {
  if (request.kind === 'EPUB') return (await import('./epub/read')).readEpub(new Archive(request.bytes), request.range);
  if (request.kind === 'markdown') return (await import('./source')).readMarkdownArchive(new Archive(request.bytes), request.entry);
  if (request.kind === 'paste' && request.rtf) {
    const { html, rtf, options } = request;
    if (!html) return (await import('./rtf/read')).readRtf(rtf, options);
    // Word often supplies file:///… placeholders in HTML and the actual embedded pictures in RTF.
    // Use only visible pictures in the same paste, and only if there is an unambiguous one-to-one pairing.
    if (!options.files?.size && /<(?:img|v:imagedata)\b[^<>]{0,16384}\bsrc\s*=\s*['"]?(?:file|cid|blob|webkit-fake-url):/i.test(html)) {
      try {
        const copy = await (await import('./rtf/read')).readRtf(rtf, options);
        options.files = copy.images;
        options.placedPictures = true;
      } catch { /* The HTML may still be useful on its own. */ }
    }
  }
  const { readHtml, declaredCharset, readHtmlArchive } = await import('./html/read');
  if (request.kind === 'webpage') return readHtmlArchive(new Archive(request.bytes), request.entry);
  if (request.kind === 'paste') return readHtml(request.html, request.options);
  if (request.kind === 'HTML') {
    const { text, encoding } = await readEncoded(request.bytes, request.encoding, declaredCharset(request.bytes));
    return { ...await readHtml(text, request.options), encoding };
  }
  throw new Error('Unsupported document.');
}
function bitmap(picture: Picture): Promise<Picture> {
  const { port1, port2 } = new MessageChannel();
  return new Promise((resolve, reject) => {
    port1.onmessage = ({ data }: MessageEvent<Picture | null>) => {
      port1.close();
      if (data) resolve(data);
      else reject(new Error('Could not render the image.'));
    };
    self.postMessage({ bitmap: picture, port: port2 } satisfies Reply, [port2, picture.bytes.buffer]);
  });
}

async function output({ format, source, details }: Extract<Job, { kind: 'publish' }>): Promise<Output> {
  const { publish } = await import('./publish');
  const pub = await publish(source);
  const { settings } = source;
  let bytes: Output['bytes'], plain: string | undefined;
  if (format === 'docx') bytes = await (await import('./word/write')).writeWord(pub, settings, bitmap);
  else if (format === 'odt') bytes = (await import('./odt/write')).writeOdt(pub, settings);
  else if (format === 'epub') {
    check(details, 'Choose a book title and language.');
    const { writeEpub } = await import('./epub/write');
    bytes = writeEpub(pub, details, pub.math ? await (await import('./html/font')).mathFont() : undefined);
  } else if (format === 'html') {
    const { writeHtml } = await import('./html/write');
    bytes = writeHtml(pub, settings, pub.math ? await (await import('./html/font')).mathFont() : undefined);
  } else {
    const { htmlContent } = await import('./html/write');
    const { fragment } = htmlContent(pub, true);
    check(fragment.trim(), 'There is no formatted content to copy.');
    bytes = encode(fragment);
    check(bytes.length <= MAX_INPUT, 'This is too large to copy. Select a smaller section.');
    plain = (await import('./html/plain')).plainText(pub.doc);
  }
  return { bytes, warnings: [...pub.warnings], images: pub.pictures.size, plain };
}

let original: Extract<Job, { kind: 'office' }> | undefined;
let book: Workbook | undefined;
let tables: import('./sheet/export').SourceTable[] | undefined;
let current: { index: number; sheet: Sheet } | undefined;
// A dynamic worker chunk can import the entry module again in WebKit. Keep the listener that opened the
// workbook so subsequent range requests read the same in-memory sheet.
self.onmessage ??= async ({ data }: MessageEvent<Job>) => {
  try {
    switch (data.kind) {
      case 'office': {
        const office = await (await import('./office')).readOffice(data.file, data.bytes);
        if ('content' in office) {
          if (office.content.hasPageParts) original = data;
          self.postMessage({ value: office } satisfies Reply<typeof data>);
        } else {
          book = office;
          self.postMessage({ value: { format: office.format, names: office.names } } satisfies Reply<typeof data>);
        }
        break;
      }
      case 'pageParts': {
        check(original, 'Open the document again to read headers or footers.');
        const office = await (await import('./office')).readOffice(original.file, original.bytes, data.selection);
        check('content' in office, 'This file has no text document.');
        self.postMessage({ value: office.content } satisfies Reply<typeof data>);
        break;
      }
      case 'tables': {
        const result = (await import('./sheet/export')).exportTables(data.text, data.from, data.to);
        tables = result.tables;
        self.postMessage({ value: result.choices } satisfies Reply<typeof data>);
        break;
      }
      case 'xlsx': {
        const selected = data.indices.map((i) => {
          const table = tables?.[i];
          check(table, 'Select the tables again.');
          return table;
        });
        const value = (await import('./sheet/write')).writeWorkbook(selected, data.decimal, data.paper);
        self.postMessage({ value } satisfies Reply<typeof data>, [value.buffer]);
        break;
      }
      case 'sheet': {
        check(book, 'Open the workbook again.');
        const index = data.options.sheet;
        if (current?.index !== index) current = { index, sheet: await book.load(index) };
        self.postMessage({ value: current.sheet.preview(data.options) } satisfies Reply<typeof data>);
        break;
      }
      case 'book': {
        const value = await (await import('./epub/read')).bookSummary(new Archive(data.bytes));
        self.postMessage({ value } satisfies Reply<typeof data>);
        break;
      }
      case 'bookDetails': {
        const { readMarkdown } = await import('./markdown');
        const { bookDetails } = await import('./epub/write');
        self.postMessage({ value: bookDetails(readMarkdown(data.text)) } satisfies Reply<typeof data>);
        break;
      }
      case 'text': {
        self.postMessage({ value: await readText(data.bytes, data.encoding) } satisfies Reply<typeof data>);
        break;
      }
      case 'table': {
        const { readTable } = await import('./delimited');
        const decoded = await readEncoded(data.bytes, data.options.encoding);
        self.postMessage({ value: readTable(data.bytes, data.options, decoded) } satisfies Reply<typeof data>);
        break;
      }
      case 'publish': {
        const value = await output(data);
        self.postMessage({ value } satisfies Reply<typeof data>, [value.bytes.buffer]);
        break;
      }
      case 'paths': {
        const { convert } = await import('../convert/toTypst');
        const { editorText } = await import('../doc');
        self.postMessage({ value: convert(editorText(data.text)).images } satisfies Reply<typeof data>);
        break;
      }
      case 'pack': {
        const value = await (await import('./source')).pack(data.source);
        self.postMessage({ value } satisfies Reply<typeof data>, [value.buffer]);
        break;
      }
      case 'recover': {
        const bytes = data.flate ? await inflate(data.bytes, 'deflate', { max: MAX_INPUT }) : data.bytes;
        const value = data.legacy ? await (await import('./pdf/legacy')).legacySource(data.bytes, data.legacy) :
          await (await import('./source')).unpack(new Archive(bytes));
        self.postMessage({ value } satisfies Reply<typeof data>);
        break;
      }
      default: self.postMessage({ value: await read(data) } satisfies Reply<ReadRequest>);
    }
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Could not convert the document.' } satisfies Reply);
  }
};
