import { convert } from '../convert/toTypst';
import { editorText } from '../doc';
import { conflictingFile, imageFile, type ImagePath, safePath } from '../images';
import type { Bytes } from '../protocol';
import { BUILT_IN_THEMES, MARGINS, PAPERS, type PageSettings } from '../settings';
import { checkedImage } from './assets';
import type { Converted } from './convert';
import { check, decode, encode, MAX_ASSETS, MAX_IMAGE, MAX_IMAGES, MAX_TEXT, sha256 } from './limits';
import { Archive, archive } from './zip';

export const MANIFEST = 'liveprint.json';
const DOCUMENT = 'document.md';
const INVALID = 'The liveprint source package is incomplete or damaged.';

export interface Source {
  /** As on disk, including the original line endings and any UTF-8 byte order mark. */
  text: string;
  images: ReadonlyMap<ImagePath, Blob>;
  settings: PageSettings;
}

export interface Recovered extends Source {
  missing: number;
}

interface Manifest {
  format: 'liveprint';
  version: 1;
  settings: PageSettings;
  markdown: string;
  images: { path: ImagePath; sha256: string }[];
}

/** A regular ZIP. The Markdown and its images also work together in other editors after extraction. */
export async function pack({ text, images, settings }: Source, signal?: AbortSignal): Promise<Bytes> {
  const paths = convert(editorText(text)).images.filter((path) => images.has(path));
  const markdown = encode(text);
  check(markdown.length <= MAX_TEXT && decode(markdown) === text, 'This Markdown cannot fit in a source package.');
  check(paths.length <= MAX_IMAGES, 'A source package can include up to 128 images.');
  const conflict = conflictingFile([DOCUMENT, MANIFEST, ...paths]);
  check(!conflict, `An image path conflicts with another file (“${conflict}”). Rename the image or folder before sharing.`);
  const manifest: Manifest = {
    format: 'liveprint',
    version: 1,
    settings: { paper: settings.paper, margins: settings.margins, theme: settings.theme === 'custom' ? 'book' : settings.theme },
    markdown: await sha256(markdown),
    images: [],
  };
  const entries = new Map<string, Bytes>([[DOCUMENT, markdown]]);
  let total = 0;
  for (const path of paths) {
    signal?.throwIfAborted();
    const blob = images.get(path)!;
    total += blob.size;
    check(blob.size <= MAX_IMAGE && total <= MAX_ASSETS, 'A source package can include up to 16 MB per image and 40 MB in total.');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    await checkedImage(bytes, path);
    entries.set(path, bytes);
    manifest.images.push({ path, sha256: await sha256(bytes) });
  }
  entries.set(MANIFEST, encode(JSON.stringify(manifest)));
  return archive(entries);
}

/** No file handles, preferences, custom templates or executable parts come from the sender. */
export async function unpack(zip: Archive): Promise<Recovered> {
  const value = JSON.parse(decode(await zip.read(MANIFEST, 256 * 1024))) as Partial<Manifest>;
  check(value?.format === 'liveprint', INVALID);
  check(value.version === 1, 'This liveprint source version is unsupported.');
  const s = value.settings;
  check(s && PAPERS.includes(s.paper) && MARGINS.includes(s.margins) && s.theme !== 'custom' && BUILT_IN_THEMES.includes(s.theme), 'The source has unsupported page settings.');
  const settings = { paper: s.paper, margins: s.margins, theme: s.theme };
  check(Array.isArray(value.images) && value.images.length <= MAX_IMAGES && zip.names.length === value.images.length + 2, INVALID);
  check(!conflictingFile(zip.names), 'This source package has conflicting file names.');
  const bytes = await zip.read(DOCUMENT, MAX_TEXT);
  check(await sha256(bytes) === value.markdown, INVALID);
  const text = decode(bytes);
  const referenced = new Set(convert(editorText(text)).images);
  const images = new Map<ImagePath, Blob>();
  let total = 0;
  for (const image of value.images) {
    check(safePath(image?.path) && referenced.delete(image.path), INVALID);
    const data = await zip.read(image.path, Math.min(MAX_ASSETS - total, MAX_IMAGE));
    total += data.length;
    check(await sha256(data) === image.sha256, INVALID);
    images.set(image.path, await checkedImage(data, image.path));
  }
  return { text, images, settings, missing: referenced.size };
}

/** A regular Markdown archive has no manifest, checksums or layout. Resolve only the chosen file's relative pictures. */
export async function readMarkdownArchive(zip: Archive, entry: string): Promise<Converted> {
  const folder = entry.slice(0, entry.lastIndexOf('/') + 1);
  const text = decode(await zip.read(entry, MAX_TEXT));
  check(!/[\0-\x08\x0e-\x1f]/.test(text), 'The selected file is not readable Markdown.');
  const paths = convert(editorText(text)).images;
  const images = new Map<ImagePath, Blob>();
  const notes: string[] = [];
  let total = 0, count = 0;
  for (const path of paths) {
    if (!safePath(path) || !imageFile(path) || !zip.has(folder + path)) continue;
    if (++count > MAX_IMAGES || total >= MAX_ASSETS) break;
    if (conflictingFile([MANIFEST, DOCUMENT, ...images.keys(), path])) continue;
    try {
      const data = await zip.read(folder + path, Math.min(MAX_ASSETS - total, MAX_IMAGE));
      total += data.length;
      images.set(path, await checkedImage(data, path));
    } catch { /* Leave broken pictures as visible missing references in the original Markdown. */ }
  }
  const missing = paths.length - images.size;
  if (missing) notes.push(`${missing} missing or unsupported image${missing === 1 ? '' : 's'}. Check the references before sharing.`);
  return { text, images, notes };
}
