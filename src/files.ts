import { type Doc, type DocFile, editorText } from './doc';
import { sameBytes } from './docImages';
import { conflictingFile, imageFile, IMAGE_TYPES, type ImagePath, imagePath } from './images';
import { canOpen, detect, EPUB, FLAT_ODS, FLAT_ODT, type Format, ODS, ODT, OPEN_TYPES, WORD, XLSX } from './interop/detect';

// The parts of the File System Access API that liveprint uses and TypeScript's DOM library lacks. Chromium only.
interface FilePickerType {
  description: string;
  accept: Record<string, string[]>;
}
type Permission = 'granted' | 'denied' | 'prompt';
type Mode = { mode: 'read' | 'readwrite' };
declare global {
  interface Window {
    showOpenFilePicker?(options: { types: FilePickerType[] }): Promise<FileSystemFileHandle[]>;
    showSaveFilePicker?(options: { suggestedName: string; types: FilePickerType[]; startIn?: FileSystemHandle }): Promise<FileSystemFileHandle>;
    showDirectoryPicker?(options: { mode: 'read' | 'readwrite'; startIn?: FileSystemHandle }): Promise<FileSystemDirectoryHandle>;
  }
  interface FileSystemHandle {
    queryPermission?(descriptor: Mode): Promise<Permission>;
    requestPermission?(descriptor: Mode): Promise<Permission>;
  }
  interface DataTransferItem {
    getAsFileSystemHandle?(): Promise<FileSystemHandle | null>;
  }
  // Chromium 129 and later.
  var FileSystemObserver: { new (callback: () => void): { observe(handle: FileSystemHandle): Promise<void>; disconnect(): void } } | undefined;
}

const MARKDOWN: FilePickerType[] = [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown'] } }];
const DOCUMENTS: FilePickerType[] = [{
  description: OPEN_TYPES,
  accept: { ...MARKDOWN[0]!.accept, 'text/plain': ['.txt'], 'application/pdf': ['.pdf'], [WORD]: ['.docx'], 'application/msword': ['.doc'],
    [ODT]: ['.odt'], [FLAT_ODT]: ['.fodt'], [EPUB]: ['.epub'], 'application/rtf': ['.rtf'], 'text/html': ['.html', '.htm'],
    [XLSX]: ['.xlsx'], 'application/vnd.ms-excel': ['.xls'], [ODS]: ['.ods'], [FLAT_ODS]: ['.fods'],
    'text/csv': ['.csv'], 'text/tab-separated-values': ['.tsv'], 'application/zip': ['.zip'],
    'image/jpeg': ['.jpg', '.jpeg'], 'image/png': ['.png'], 'image/webp': ['.webp'] },
}];

/** A cancelled picker rejects with AbortError. */
const cancelled = (error: unknown) => error instanceof DOMException && error.name === 'AbortError';

export function download(name: string, blob: Blob): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href));
}

const bytesOf = async (blob: Blob) => new Uint8Array(await new Response(blob.stream()).arrayBuffer());
const utf8 = async (file: File) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await bytesOf(file));

export interface ToImport {
  input: File;
  format: Exclude<Format, 'markdown'>;
  images: ReadonlyMap<ImagePath, Blob>;
}

/** Re-read only the bytes the user received. In particular, do not match an old HTML reference
 * against a new picture in the edited draft, or inherit any local filesystem handles. */
export async function importOriginal(input: File): Promise<ToImport> {
  const format = detect(input, await bytesOf(input.slice(0, 1024)));
  return { input, format: format === 'markdown' ? 'text' : format, images: new Map() };
}

/** Only text files are opened in place. A converted document never gets the original's write handle. */
async function readCopy(file: File, handle: FileSystemFileHandle | null, images = new Map<ImagePath, Blob>()): Promise<Doc | ToImport> {
  const format = detect(file, await bytesOf(file.slice(0, 1024)));
  if (format !== 'markdown') return { input: file, format, images };
  const raw = await bytesOf(file);
  let saved: string;
  try { saved = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw); }
  catch { return { input: file, format: 'text', images }; }
  if (saved.includes('\0')) throw new Error('This looks like a binary file. Open a Markdown or plain text document.');
  return { text: editorText(saved), file: { name: file.name, handle, saved, folder: null, savedImages: new Set(images.keys()) }, images };
}

/** Asks for a supported document. Null when the user cancels. */
export async function openFile(): Promise<Doc | ToImport | null> {
  if (window.showOpenFilePicker) {
    try {
      const [handle] = await window.showOpenFilePicker({ types: DOCUMENTS });
      return handle ? await readCopy(await handle.getFile(), handle) : null;
    } catch (error) {
      if (cancelled(error)) return null;
      throw error;
    }
  }
  const file = await pickFile(Object.entries(DOCUMENTS[0]!.accept).flatMap(([mime, extensions]) => [...extensions, mime]).join(','));
  return file ? readCopy(file, null) : null;
}

/** Asks for one file through a file input, of the types `accept` lists. Null when the user cancels. */
export async function pickFile(accept: string): Promise<File | null> {
  return (await pickFiles(accept, false))?.[0] ?? null;
}

export function pickFiles(accept: string, multiple = true): Promise<File[] | null> {
  const input = Object.assign(document.createElement('input'), { type: 'file', accept, multiple });
  return new Promise((resolve) => {
    input.addEventListener('change', () => resolve([...(input.files ?? [])]));
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

const allowed = async (handle: FileSystemHandle, mode: Mode['mode']) => !handle.queryPermission || (await handle.queryPermission({ mode })) === 'granted';

/** Asks for write access when it is not granted yet. The ask needs the click or key that started the save. */
async function mayWrite(handle: FileSystemHandle): Promise<boolean> {
  if (await allowed(handle, 'readwrite')) return true;
  return (await handle.requestPermission?.({ mode: 'readwrite' })) === 'granted';
}

async function writeFile(handle: FileSystemFileHandle, data: string | Blob): Promise<void> {
  const writable = await handle.createWritable();
  try {
    await writable.write(data);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

const notFound = (error: unknown) => error instanceof DOMException && (error.name === 'NotFoundError' || error.name === 'TypeMismatchError');

/** The folder that holds `path`, made when `create`. */
async function folderOf(folder: FileSystemDirectoryHandle, path: ImagePath, create: boolean): Promise<{ dir: FileSystemDirectoryHandle; name: string }> {
  const segments = path.split('/');
  const name = segments.pop()!;
  let dir = folder;
  for (const segment of segments) dir = await dir.getDirectoryHandle(segment, { create });
  return { dir, name };
}

/** The images at `paths` under `folder` that are there. */
export async function readImages(folder: FileSystemDirectoryHandle, paths: readonly ImagePath[]): Promise<Map<ImagePath, File>> {
  const found = new Map<ImagePath, File>();
  for (const path of paths) {
    if (!imageFile(path)) continue;
    try {
      const { dir, name } = await folderOf(folder, path, false);
      found.set(path, await (await dir.getFileHandle(name)).getFile());
    } catch (error) {
      if (!notFound(error)) throw error;
    }
  }
  return found;
}

/** Like readImages, but finds nothing unless reading the folder is allowed already, since it never asks. */
export async function imagesAllowed(folder: FileSystemDirectoryHandle, paths: readonly ImagePath[]): Promise<Map<ImagePath, File>> {
  return (await allowed(folder, 'read')) ? readImages(folder, paths) : new Map();
}

/** Check the entire set before changing anything. An imported file may call its first picture "image1.png" too. */
async function writeImages(folder: FileSystemDirectoryHandle, paths: readonly ImagePath[], images: ReadonlyMap<ImagePath, Blob>): Promise<void> {
  const conflict = (name: string) => new Error(`A different file already uses “${name}”. Save in a separate folder or export Markdown & images as a ZIP.`);
  const used = conflictingFile(paths);
  if (used) throw new Error(`Two image paths conflict at “${used}”. Rename one of them before saving.`);
  if (paths.some((path) => !imageFile(path))) throw new Error('Save images with a supported file extension.');
  const found = await readImages(folder, paths);
  for (const path of paths) {
    const previous = found.get(path);
    if (previous && !await sameBytes(previous, images.get(path)!)) throw conflict(path);
  }
  for (const path of paths) {
    if (found.has(path)) continue;
    const { dir, name } = await folderOf(folder, path, true);
    const handle = await dir.getFileHandle(name, { create: true });
    const current = await handle.getFile();
    if (current.size && !await sameBytes(current, images.get(path)!)) throw conflict(path);
    if (!current.size) await writeFile(handle, images.get(path)!);
  }
}

/** Asks for the folder that holds `file`, or with no file, any folder. Null when the user cancels. */
async function pickFolder(file: DocFile): Promise<FileSystemDirectoryHandle | null> {
  try {
    const folder = await window.showDirectoryPicker!({ mode: 'readwrite', ...(file.handle && { startIn: file.handle }) });
    if (file.handle && (await folder.resolve(file.handle))?.length !== 1) throw new Error(`Choose the folder that contains ${file.name}`);
    return folder;
  } catch (error) {
    if (cancelled(error)) return null;
    throw error;
  }
}

/** The document's images that have bytes and are not beside its file yet, in the order the Markdown names them. */
const unsavedImages = (file: DocFile, images: ReadonlyMap<ImagePath, Blob>, referenced: readonly ImagePath[]) =>
  referenced.filter((path) => images.has(path) && !file.savedImages.has(path));

const withSaved = (file: DocFile, paths: Iterable<ImagePath>): DocFile => ({ ...file, savedImages: new Set([...file.savedImages, ...paths]) });

/**
 * The folder to write unsaved images into: the file's own, when liveprint has it, or the one the user chooses now.
 * Asking for the folder takes the click or key of the save, so it comes before any other ask: one grant on the
 * folder covers the file too. Null when there is nothing to write or no folder to write to.
 */
async function folderToWrite(file: DocFile, unsaved: readonly ImagePath[]): Promise<FileSystemDirectoryHandle | null> {
  if (unsaved.length === 0) return null;
  if (file.folder) return (await mayWrite(file.folder)) ? file.folder : null;
  return window.showDirectoryPicker ? pickFolder(file) : null;
}

/** The file's text on disk, or null when liveprint cannot read it without asking: no handle, no grant yet, or no file. */
export async function diskText(file: DocFile): Promise<string | null> {
  if (!file.handle || !(await allowed(file.handle, 'read'))) return null;
  try {
    return await utf8(await file.handle.getFile());
  } catch (error) {
    if (notFound(error)) return null;
    throw error;
  }
}

/** Calls `changed` when the browser reports a change to the file, where it can. Returns how to stop. */
export function watchFile(handle: FileSystemFileHandle, changed: () => void): () => void {
  if (typeof FileSystemObserver === 'undefined') return () => {};
  const observer = new FileSystemObserver(changed);
  observer.observe(handle).catch(() => {});
  return () => observer.disconnect();
}

/**
 * Writes `text` back to the file it came from, and the referenced images not yet beside it into its folder. If the
 * file changed on disk since it was opened or saved, writes only when `overwrite` agrees. Without a writable handle,
 * or with `as`, asks where to save it first; without the API, downloads it and those images under their names.
 * Returns where it now lives, or null when the user cancels.
 */
export async function saveFile(
  text: string,
  file: DocFile,
  images: ReadonlyMap<ImagePath, Blob>,
  paths: () => Promise<readonly ImagePath[]>,
  as: boolean,
  overwrite: () => boolean,
): Promise<DocFile | null> {
  if (!as && file.handle) {
    const unsaved = unsavedImages(file, images, await paths());
    const folder = await folderToWrite(file, unsaved);
    if (await mayWrite(file.handle)) {
      const disk = await diskText(file);
      if (disk !== null && disk !== file.saved && !overwrite()) return null;
      if (folder) await writeImages(folder, unsaved, images);
      await writeFile(file.handle, text);
      return withSaved({ ...file, saved: text, folder: folder ?? file.folder }, folder ? unsaved : []);
    }
  }
  if (!window.showSaveFilePicker) {
    const unsaved = unsavedImages(file, images, await paths());
    download(file.name, new Blob([text], { type: 'text/markdown' }));
    for (const path of unsaved) download(path.split('/').pop()!, images.get(path)!);
    return withSaved({ ...file, saved: text }, unsaved);
  }
  let handle: FileSystemFileHandle;
  try {
    handle = await window.showSaveFilePicker({ suggestedName: file.name, types: MARKDOWN, ...(file.handle && { startIn: file.handle }) });
  } catch (error) {
    if (cancelled(error)) return null;
    throw error;
  }
  if (/\.(?:pdf|zip|docx?|html?|epub|f?od[ts]|xls[xm]?|rtf|csv|tsv|png|jpe?g|gif|webp|svg)$/i.test(handle.name)) {
    throw new Error('Save Markdown with a .md extension so it cannot replace a different kind of document.');
  }
  // The picker took the click, so the folder is kept only if the new file is right in it and writing it is allowed.
  const folder = file.folder && (await file.folder.resolve(handle))?.length === 1 ? file.folder : null;
  const saved: DocFile = { name: handle.name, handle, saved: text, folder, savedImages: folder ? file.savedImages : new Set() };
  const toWrite = folder && await allowed(folder, 'readwrite') ? unsavedImages(saved, images, await paths()) : [];
  if (folder) await writeImages(folder, toWrite, images);
  await writeFile(handle, text);
  return withSaved(saved, toWrite);
}

/** Without the API: every file in a folder the user chooses, by its path inside that folder. Null when cancelled. */
export function pickFolderFiles(): Promise<Map<string, File> | null> {
  const input = Object.assign(document.createElement('input'), { type: 'file', webkitdirectory: true });
  return new Promise((resolve) => {
    input.addEventListener('change', () =>
      resolve(new Map([...(input.files ?? [])].map((f) => [f.webkitRelativePath.split('/').slice(1).join('/'), f]))),
    );
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

export interface Chosen {
  file: DocFile;
  images: ReadonlyMap<ImagePath, Blob>;
}

/**
 * Asks for the folder of the file, reads the referenced images the document lacks from it, and writes the ones not
 * yet beside the file into it. A folder chosen before that lost its grant after a reload is asked for again instead
 * of picked. Without the API, the folder is read through a file input, and nothing is written. Null when cancelled.
 */
export async function chooseFolder(file: DocFile, images: ReadonlyMap<ImagePath, Blob>, paths: () => Promise<readonly ImagePath[]>): Promise<Chosen | null> {
  if (!window.showDirectoryPicker) {
    const files = await pickFolderFiles();
    if (!files) return null;
    const lacking = (await paths()).filter((path) => !images.has(path));
    const found = new Map(lacking.flatMap((path) => (imageFile(path) && files.has(path) ? [[path, files.get(path)!] as const] : [])));
    return { file: withSaved(file, found.keys()), images: new Map([...images, ...found]) };
  }
  const folder = file.folder && (await mayWrite(file.folder)) ? file.folder : await pickFolder(file);
  if (!folder) return null;
  const referenced = await paths();
  const lacking = referenced.filter((path) => !images.has(path));
  const found = await readImages(folder, lacking);
  // An untitled document is not in the folder yet, so its images are written only when it is saved there.
  const unsaved = file.handle ? unsavedImages(file, images, referenced) : [];
  await writeImages(folder, unsaved, images);
  return { file: withSaved({ ...file, folder }, [...found.keys(), ...unsaved]), images: new Map([...images, ...found]) };
}

/**
 * The first document in a drop, read through a file handle when the browser gives one, so that saving Markdown writes
 * back to it, with the images dropped beside it as its images. Null when the drop has no such file. Call it during
 * the drop event: its items are gone once that ends. Images on their own still insert at the
 * cursor. Only the Open picker treats an image as a scanned document.
 */
export function droppedFile(data: DataTransfer): Promise<Doc | ToImport> | null {
  const item = [...data.items].find((it) => {
    const file = it.kind === 'file' ? it.getAsFile() : null;
    return file !== null && canOpen(file);
  });
  if (!item) return null;
  const file = item.getAsFile()!;
  const handle = item.getAsFileSystemHandle?.();
  const images = new Map<ImagePath, Blob>();
  for (const image of data.files) {
    const path = IMAGE_TYPES.has(image.type) ? imagePath(image.name) : null;
    if (path) images.set(path, image);
  }
  return (async () => {
    const h = await handle?.catch(() => null);
    return h?.kind === 'file' ? readCopy(await (h as FileSystemFileHandle).getFile(), h as FileSystemFileHandle, images) : readCopy(file, null, images);
  })();
}
