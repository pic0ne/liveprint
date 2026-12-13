/** A local image as the Markdown names it, relative to the document's folder: "cat.png", "figures/plot.svg". */
export type ImagePath = string & { readonly __brand: 'ImagePath' };

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Where the worker keeps the images liveprint adds itself, which no document can name. */
const OWN_FOLDER = '.liveprint';

/** Parses a Markdown image URL. Null for remote or data URLs, absolute paths, paths that leave the folder, and liveprint's own. */
export function imagePath(url: string): ImagePath | null {
  const bare = url.trim().replace(/^<(.*)>$/, '$1').replace(/[?#].*$/, '');
  if (/^[a-z][a-z0-9+.-]*:/i.test(bare) || bare.startsWith('/')) return null;
  const path = decoded(bare);
  if (/[\\:\0-\x1f\x7f]/.test(path)) return null;
  const segments = path
    .split('/')
    .filter((segment) => segment !== '.');
  if (segments.length === 0 || segments[0] === OWN_FOLDER || segments.some((segment) => segment === '' || segment === '..')) return null;
  return segments.join('/') as ImagePath;
}

/** The file name extensions of each image type liveprint inserts, the usual one first. */
const EXTENSIONS: Record<string, string[]> = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'image/svg+xml': ['svg'],
};

/** The types Typst and the renderer both read. Anything else is refused at insert with a message naming these. */
export const IMAGE_TYPES: ReadonlySet<string> = new Set(Object.keys(EXTENSIONS));

export const IMAGE_TYPE_NAMES = 'PNG, JPEG, GIF, WebP and SVG';

const imageExtensions = new Set(Object.values(EXTENSIONS).flat());
const reserved = /^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])(?:\.|$)/i;
const encoder = new TextEncoder();

/** Reading a granted folder must never turn e.g. ![](notes.md) into a file read. */
export function imageFile(path: ImagePath): boolean {
  const ext = /\.([a-z]+)$/i.exec(path)?.[1];
  return !!ext && imageExtensions.has(ext.toLowerCase());
}

/** Every component in an imported package should be usable on both Unix and Windows. */
export function safePath(path: unknown): path is ImagePath {
  if (typeof path !== 'string' || path.length > 512 || imagePath(path) !== path) return false;
  return path.split('/').every((part) =>
    encoder.encode(part).length <= 240 && !reserved.test(part) &&
    !/^[.]|[. ]$|[\\<>:"|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(part),
  );
}

export const fileKey = (name: string) => name.normalize('NFC').toLowerCase();

/** A file cannot also be a directory, even with different case or Unicode composition. */
export function conflictingFile(names: Iterable<string>): string | undefined {
  const files = new Set<string>(), folders = new Set<string>();
  for (const name of names) {
    const key = fileKey(name);
    if (files.has(key) || folders.has(key)) return name;
    for (let i = key.indexOf('/'); i >= 0; i = key.indexOf('/', i + 1)) {
      const folder = key.slice(0, i);
      if (files.has(folder)) return name;
      folders.add(folder);
    }
    files.add(key);
  }
}

/** The file name, with its type's extension added when it has another or none, since Typst goes by the extension. */
export function withExtension(name: string, type: string): string {
  const extensions = EXTENSIONS[type];
  const ext = /\.([^.]*)$/.exec(name)?.[1]?.toLowerCase();
  return !extensions || (ext !== undefined && extensions.includes(ext)) ? name : `${name}.${extensions[0]}`;
}

/** The custom theme's logo among the worker's images. The extension tells Typst its format. */
export const logoPath = (type: string) => `${OWN_FOLDER}/${withExtension('logo', type)}` as ImagePath;

export const isLogoPath = (path: ImagePath) => path.startsWith(`${OWN_FOLDER}/`);

/** A free name for an inserted image: its file name with spaces and unsafe characters made "-", then "-2", "-3"... Unicode letters stay. */
export function freeName(name: string, taken: (path: ImagePath) => boolean): ImagePath {
  const safe = (part: string) => part.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '');
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? safe(name.slice(dot + 1)) : '';
  let stem = safe(dot >= 0 ? name.slice(0, dot) : name) || 'image';
  if (reserved.test(stem)) stem = 'image-' + stem;
  // Leave room for an extension and suffix on filesystems that limit names by encoded byte count.
  if (encoder.encode(stem).length > 208) {
    const buffer = new Uint8Array(208);
    stem = stem.slice(0, encoder.encodeInto(stem, buffer).read);
  }
  for (let n = 1; ; n++) {
    const path = `${stem}${n === 1 ? '' : `-${n}`}${ext ? `.${ext}` : ''}` as ImagePath;
    if (!taken(path)) return path;
  }
}
