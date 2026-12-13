import { isMarkdown } from '../doc';

export const WORD = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const ODS = 'application/vnd.oasis.opendocument.spreadsheet';
export const FLAT_ODS = 'application/vnd.oasis.opendocument.spreadsheet-flat-xml';
export const ODT = 'application/vnd.oasis.opendocument.text';
export const EPUB = 'application/epub+zip';
export const FLAT_ODT = 'application/vnd.oasis.opendocument.text-flat-xml';
export type Format = 'pdf' | 'archive' | 'html' | 'markdown' | 'text' | 'fodt' | 'rtf' | 'csv' | 'tsv' | 'image';
export const OPEN_TYPES = 'Markdown, PDF, DOCX, ODT, RTF, HTML, EPUB, XLSX, ODS, CSV, TSV, ZIP or a scanned image';
export const isRtf = (text: string) => /^\s*\{\\rtf1(?!\d)/.test(text);
const WORD_LEGACY = 'application/msword';
const EXCEL_LEGACY = 'application/vnd.ms-excel';

export const canOpen = (file: Pick<File, 'name' | 'type'>) =>
  isMarkdown(file) || /\.(pdf|docx?|html?|zip|epub|rtf|f?od[ts]|xls[xm]?|csv|tsv)$/i.test(file.name) ||
  [WORD, WORD_LEGACY, ODT, XLSX, EXCEL_LEGACY, ODS, EPUB, FLAT_ODT, FLAT_ODS, 'application/pdf', 'application/zip', 'text/html', 'application/rtf', 'text/rtf', 'text/csv', 'text/tab-separated-values'].includes(file.type);

/** Never grant a binary file a Markdown write handle, even if a browser reports text/plain. */
export function detect(file: Pick<File, 'name' | 'type'>, first: Uint8Array): Format {
  const name = file.name.toLowerCase();
  const utf16 = first[0] === 255 && first[1] === 254 ? 'utf-16le' : first[0] === 254 && first[1] === 255 ? 'utf-16be' : undefined;
  const head = new TextDecoder(utf16).decode(first);
  if (/^[\s\0]*%PDF-\d\.\d/.test(head)) return 'pdf';
  if (/^PK(?:\x03\x04|\x05\x06|\x07\x08)/.test(head)) return 'archive';
  if (first[0] === 255 && first[1] === 216 || first[0] === 137 && head.slice(1, 4) === 'PNG' ||
    head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image';
  if (/\.(?:png|jpe?g|webp)$/.test(name)) throw new Error('Open a still JPEG, PNG or WebP scan. Check that the download finished.');
  if (isRtf(head)) return 'rtf';
  const html = /\.html?$/.test(name) || file.type === 'text/html';
  if (html && utf16) return 'html';
  // Some reporting tools use Word or Excel extensions for HTML exports. Check
  // the markup first, without mistaking a CSV associated with Excel for a workbook.
  const bare = !/\.\w+$/.test(name);
  const workbook = /\.xls[xm]?$/.test(name) || file.type === XLSX || bare && file.type === EXCEL_LEGACY;
  const doc = /\.doc$/.test(name) || bare && file.type === WORD_LEGACY;
  if ((workbook || doc) && /^\s*(?:<\?xml[^>]*>\s*)?(?:<!doctype\s+html\b|<html\b|<body\b|<table\b)/i.test(head)) return 'html';
  if (workbook) {
    throw new Error('Save this workbook as an unencrypted .xlsx or .ods file first.');
  }
  if (first[0] === 0xd0 && first[1] === 0xcf && first[2] === 0x11 && first[3] === 0xe0 || doc) {
    throw new Error('Save this older or protected Word file as an unencrypted .docx first.');
  }
  if (/^\s*\{\\rtf/i.test(head) || /\.rtf$/i.test(name) || /^(text|application)\/rtf$/i.test(file.type)) throw new Error('This RTF file is damaged or incomplete.');
  if (/\.fod[ts]$/.test(name) || file.type === FLAT_ODT || file.type === FLAT_ODS || /<(?:[\w-]+:)?document\s[^>]*urn:oasis:names:tc:opendocument:/.test(head)) return 'fodt';
  if (/\.(pdf|docx|od[ts]|epub|zip)$/.test(name) || ['application/pdf', WORD, ODT, ODS, EPUB, 'application/zip'].includes(file.type)) {
    throw new Error('The contents do not match the file type. Check that the download finished.');
  }
  if (name.endsWith('.tsv') || file.type === 'text/tab-separated-values') return 'tsv';
  if (name.endsWith('.csv') || file.type === 'text/csv') return 'csv';
  if (/[\0-\x08\x0e-\x1f]/.test(head)) throw new Error(`This looks like a binary file. Open ${OPEN_TYPES} instead.`);
  if (/\.(md|markdown|txt)$/.test(name)) return utf16 ? 'text' : 'markdown';
  if (html || /^\s*(?:<!doctype\s+html\b|<html\b|<body\b)/i.test(head)) return 'html';
  if (isMarkdown(file) || !/\.\w+$/.test(name)) return utf16 ? 'text' : 'markdown';
  throw new Error(`Open ${OPEN_TYPES}.`);
}

/** Leave plain editor, terminal and code pastes to CodeMirror. Look for actual document structure or styles. */
export function formatted(html: string): boolean {
  if (!html || /(?:class=["'][^"']*\bcm-(?:content|line)\b|data-vscode-editor)/i.test(html)) return false;
  return /<(?:h[1-6]|a|strong|em|s|strike|del|sub|sup|u|mark|code|pre|ul|ol|li|table|blockquote|math|m:oMath(?:Para)?|img|v:imagedata|b|i)(?:\s|>)/i.test(html) ||
    /\b(?:Mso\w+|docs-internal-guid-|font-weight\s*:\s*(?:bold|[6-9]00)|font-style\s*:\s*italic|text-decoration[^:;]*:\s*(?:line-through|underline)|vertical-align\s*:\s*su[bp])/i.test(html);
}
