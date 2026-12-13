import { pickFiles, pickFolderFiles, readImages } from '../../files';
import { IMAGE_TYPES, type ImagePath } from '../../images';
import type { Bytes } from '../../protocol';
import type { Converted } from '../convert';
import { type DocumentDialog, LOCAL, preview } from '../dialog';
import { encodingPreview, encodingSample } from '../encoding/choose';
import { encodingName } from '../encoding/read';
import type { Copy } from '../import';
import { documentTask } from '../jobs';

const noMatch = 'No matching images were found. Choose the folder containing the page or its image folder.';

/** A flat file selection loses folder names. Never substitute one picture for
 * two different source paths, even when the last component matches both. */
export function selectedImages(paths: ImagePath[], files: File[]): Map<ImagePath, File> {
  const sources = new Map<string, ImagePath | null>();
  for (const path of paths) {
    const name = path.split('/').at(-1)!;
    sources.set(name, sources.has(name) ? null : path);
  }
  const supplied = new Map<string, File | null>();
  for (const file of files) supplied.set(file.name, supplied.has(file.name) ? null : file);
  const found = new Map<ImagePath, File>();
  for (const [name, path] of sources) {
    const file = supplied.get(name);
    if (path && file) found.set(path, file);
  }
  return found;
}

async function folderImages(paths: ImagePath[]): Promise<Map<ImagePath, File> | null> {
  if (!window.showDirectoryPicker) {
    const files = await pickFolderFiles();
    if (!files) return null;
    const full = new Map([...files.values()].map((file) => [file.webkitRelativePath, file]));
    const found = new Map<ImagePath, File>();
    for (const path of paths) {
      const file = files.get(path) ?? full.get(path);
      if (file) found.set(path, file);
    }
    return found;
  }
  const folder = await window.showDirectoryPicker({ mode: 'read' });
  const found = await readImages(folder, paths);
  const prefix = folder.name + '/';
  const nested = paths.filter((path) => !found.has(path) && path.startsWith(prefix));
  const relative = nested.map((path) => path.slice(prefix.length) as ImagePath);
  for (const [name, file] of await readImages(folder, relative)) found.set((prefix + name) as ImagePath, file);
  return found;
}

function wanted(paths: ImagePath[], text: string): HTMLElement {
  if (!paths.length) return preview(text);
  const body = document.createElement('div');
  const list = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = paths.length === 1 ? '1 local image missing' : `${paths.length} local images missing`;
  const items = document.createElement('ul');
  for (const path of paths) items.append(Object.assign(document.createElement('li'), { dir: 'auto', textContent: path }));
  list.append(summary, items);
  body.append(list, preview(text));
  return body;
}

/** HTML saved with a side folder. Resolve only the requested relative image paths, after a
 * deliberate selection. Never retain folder access or the other files in a local copy. */
export async function importPage(
  bytes: Bytes, file: File, images: ReadonlyMap<ImagePath, Blob>, dialog: DocumentDialog,
): Promise<Copy | null> {
  const files = new Map(images);
  const read = (bytes: Bytes, encoding?: string, signal = dialog.signal) =>
    documentTask({ kind: 'HTML', bytes, options: { files }, encoding }, signal);
  let result = await read(bytes);
  let message = '';
  while (!dialog.signal.aborted) {
    const pictures = !!result.missingImages?.length;
    const choices: ['open' | 'images' | 'folder', string][] = [['open', 'Open Markdown copy']];
    if (pictures) {
      choices.push(['images', 'Choose images…']);
      if (window.showDirectoryPicker || 'webkitdirectory' in document.createElement('input')) choices.push(['folder', 'Choose folder…']);
    }
    const charset = result.encoding && encodingPreview(result,
      async (encoding, signal) => read(new Uint8Array(await file.arrayBuffer()), encoding, signal),
      (copy: Converted) => {
        const detail = document.createElement('div');
        for (const note of copy.notes) detail.append(Object.assign(document.createElement('p'), { textContent: note }));
        detail.append(wanted(copy.missingImages ?? [], encodingSample(copy.text)));
        return detail;
      }, dialog);
    const action = await dialog.choose('Import HTML?', [
      LOCAL, 'Some formatting and layout may change.', ...(charset ? ['Check the text encoding in the preview.'] : result.notes),
      pictures ? message || 'Choose the missing images or the folder containing this page. Only referenced pictures are included.' : '',
    ], choices, charset ? charset.fields : wanted(result.missingImages ?? [], result.text));
    if (!action) return null;
    if (charset) result = charset.result();
    const paths = result.missingImages ?? [];
    if (pictures !== !!paths.length) continue;
    if (action === 'open') {
      const notes = result.encoding ? [`Read as ${encodingName(result.encoding)}.`, ...result.notes] : result.notes;
      return { text: result.text, images: result.images, original: { format: 'HTML', method: 'converted', notes } };
    }
    let found: Map<ImagePath, File> | null;
    try {
      if (action === 'folder') found = await folderImages(paths);
      else {
        const picked = await pickFiles([...IMAGE_TYPES].join(','));
        found = picked && selectedImages(paths, picked);
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) message = 'Could not read that folder. Try choosing the images instead.';
      continue;
    }
    if (!found) continue;
    if (!found.size) { message = noMatch; continue; }
    for (const [path, picture] of found) files.set(path, picture);
    dialog.progress('Checking local images…');
    result = await read(new Uint8Array(await file.arrayBuffer()), result.encoding);
    message = paths.length === result.missingImages?.length ? 'The matching images could not be used. Check their format and size.' : '';
  }
  return null;
}
