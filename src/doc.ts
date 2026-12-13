import type { ImagePath } from './images';
import type { PageSettings } from './settings';

export interface PageArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Fractions of the displayed page. Offsets in the editor move as the user corrects the import. */
export interface PageMark extends PageArea {
  recognized?: boolean;
  /** Uncertain readings in the passage, as fractions of the original page. */
  uncertain?: PageArea[];
  /** The same region before mapping a straightened scan back to the original page. */
  upright?: PageArea & { angle: number };
  page: number;
  /** One check per table on a page. Its rows have their own moving offsets and share this check. */
  table?: number;
  row?: { number: number; cells?: PrintedCell[] };
  issue?: string;
  /** Reviewer feedback lives only with the original. Never copy it into Markdown. */
  comment?: 'quote' | 'nearby' | 'unlinked';
  scan?: ImagePath;
}

/** A single printed value can span adjacent columns with no visible internal border. */
export interface PrintedCell extends PageArea {
  span?: { first: number; last: number };
}

function distanceTo(box: PageArea, x: number, y: number): number {
  const dx = Math.max(box.x - x, 0, x - box.x - box.width);
  const dy = Math.max(box.y - y, 0, y - box.y - box.height);
  return dx * dx + dy * dy;
}

export function closestColumn(mark: PageMark | undefined, x: number, y: number): number {
  const cells = mark?.row?.cells;
  if (!cells) return -1;
  let best = Infinity, at = -1;
  for (const [i, cell] of cells.entries()) {
    const distance = distanceTo(cell, x, y);
    if (distance < best) { best = distance; at = i; }
  }
  return cells[at]?.span?.first ?? at;
}

/** Closest printed passage in either column. Comments only intercept clicks on their own boxes. */
export function closestMark(marks: PageMark[], page: number, x: number, y: number): number {
  let best = Infinity, at = -1;
  for (const [i, mark] of marks.entries()) {
    if (mark.page !== page) continue;
    let d = distanceTo(mark, x, y);
    if (mark.comment && d > 0.003 ** 2) continue;
    // A tilted scan has overlapping axis-aligned row boxes. Prefer the actual cell under the pointer.
    if (mark.upright && mark.row?.cells && !d) d = distanceTo(mark.row.cells[closestColumn(mark, x, y)]!, x, y);
    const distance = d + mark.width * mark.height * 0.000001 - (mark.comment ? 0.0001 : 0);
    if (distance < best) { best = distance; at = i; }
  }
  return at;
}

export interface Original {
  input: File;
  format: 'PDF' | 'ZIP' | 'DOCX' | 'HTML' | 'ODT' | 'FODT' | 'RTF' | 'EPUB' | 'CSV' | 'TSV' | 'XLSX' | 'ODS' | 'FODS' | 'Image' | 'Text';
  method: 'source' | 'unverified' | 'inferred' | 'converted';
  notes: string[];
  pages?: number;
  /** Reopening the original requires a password. The Markdown draft can be opened on its own. */
  locked?: boolean;
  marks?: PageMark[];
  /** Opt-in word processor comments, in reading order. Never part of an export. */
  feedback?: { issue: string; comment: 'text' | 'unlinked' }[];
}

/** Where the document in the editor lives. */
export interface DocFile {
  /** Shown in the bar, e.g. "notes.md". "Untitled.md" until the first save. */
  name: string;
  /** Null when never saved, or opened/saved without the File System Access API. */
  handle: FileSystemFileHandle | null;
  /** The text as last opened or saved. Unsaved changes = editor text !== saved, so undoing back shows clean. */
  saved: string;
  /** The folder that holds the file, once the user chose it: images are read from and written to it. Chromium only. */
  folder: FileSystemDirectoryHandle | null;
  /** Images the user has beside the file: read from its folder or a drop, written there, or downloaded with it. */
  savedImages: ReadonlySet<ImagePath>;
}

/** A document and where it lives, as opened, dropped or restored. */
export interface Doc {
  text: string;
  file: DocFile;
  /** Every image the document can show, by the path its Markdown writes. */
  images: ReadonlyMap<ImagePath, Blob>;
  /** Only a copy imported from another format has an original. Save always targets a separate Markdown file. */
  original?: Original;
  layout?: PageSettings;
  /** Current Markdown offsets, one per PDF mark or imported comment. */
  positions?: Uint32Array;
  /** Review progress is part of the local draft, never the source package. */
  checked?: Uint8Array;
  reviewing?: boolean;
}

export const untitled = (text: string): Doc => ({
  text,
  file: { name: 'Untitled.md', handle: null, saved: text, folder: null, savedImages: new Set() },
  images: new Map(),
});

/** CodeMirror and the compiler use LF offsets. Preserve the exact UTF-8 source, including a BOM, on an unchanged export. */
export const editorText = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

export function sourceText(text: string, file: DocFile): string {
  if (!isEdited(text, file)) return file.saved;
  const newline = /\r\n?|\n/.exec(file.saved)?.[0] ?? '\n';
  return (file.saved.startsWith('\uFEFF') ? '\uFEFF' : '') + (newline === '\n' ? text : text.replaceAll('\n', newline));
}

export const isEdited = (text: string, file: DocFile) => text !== file.saved && text !== editorText(file.saved);

/** Referenced images the preview has no bytes for, and ones not yet saved beside a file whose folder liveprint cannot write. */
export interface ImageNotice {
  missing: number;
  unsaved: number;
}

/**
 * What the bar says about the images `referenced` by the Markdown. "Unsaved" counts only for a file saved with the
 * File System Access API whose folder liveprint cannot write; an untitled or downloaded document shows Edited instead.
 */
export function imageNotice(referenced: readonly ImagePath[], images: ReadonlyMap<ImagePath, Blob>, file: DocFile): ImageNotice {
  const shown = referenced.filter((path) => images.has(path));
  return {
    missing: referenced.length - shown.length,
    unsaved: file.handle && !file.folder ? shown.filter((path) => !file.savedImages.has(path)).length : 0,
  };
}

const images = (n: number) => `${n} ${n === 1 ? 'image' : 'images'}`;

/** "2 images not found", "1 image not saved beside notes.md", both joined, or '' when there is nothing to say. */
export function noticeText({ missing, unsaved }: ImageNotice, name: string): string {
  const parts = [missing && `${images(missing)} not found`, unsaved && `${missing ? unsaved : images(unsaved)} not saved beside ${name}`];
  return parts.filter(Boolean).join(', ');
}

export const documentTitle = (name: string, edited: boolean) => `${edited ? '• ' : ''}${name} · liveprint`;

/** The PDF of `notes.md` is `notes.pdf`. */
export const pdfName = (name: string) => `${name.replace(/\.(md|markdown|txt)$/i, '') || 'Untitled'}.pdf`;

const TEXT_TYPES = new Set(['text/markdown', 'text/x-markdown', 'text/plain']);

/** Whether a file is one liveprint opens: Markdown or plain text, by its extension or, when it has none of those, its type. */
export function isMarkdown(file: { name: string; type: string }): boolean {
  return /\.(md|markdown|txt)$/i.test(file.name) || TEXT_TYPES.has(file.type);
}
