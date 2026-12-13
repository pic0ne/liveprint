import { SaxesParser } from 'saxes';
import { fileKey, freeName, type ImagePath, safePath, withExtension } from '../images';
import { isJpeg, jpeg } from '../jpeg';
import type { Bytes } from '../protocol';
import { check, decode, MAX_ASSETS, MAX_IMAGE, MAX_IMAGES, MAX_PIXELS, MiB } from './limits';
import { dimensions, raster } from './raster';
import { crc32 } from './zip';

const INVALID = 'An image has an unsupported format or is damaged.';
const SVG_ERROR = 'Only self-contained, static SVG images can be included.';

export function imageBase64(value: string): Bytes {
  const raw = value.replace(/[\t\n\r ]+/g, '');
  check(raw.length <= Math.ceil(MAX_IMAGE * 4 / 3) + 32, 'An image in this document is too large.');
  const binary = atob(raw);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** An imported SVG is never inserted into the page. Also keep active content out of the user's saved files. */
function staticSvg(bytes: Bytes): { width: number; height: number } {
  check(bytes.length <= 2 * MiB, 'This SVG is too large to import.');
  const parser = new SaxesParser({ xmlns: true });
  const reject = () => { throw new Error(SVG_ERROR); };
  parser.on('doctype', reject);
  parser.on('processinginstruction', reject);
  let count = 0;
  let depth = 0;
  let width = 0, height = 0;
  let style: string[] | undefined;
  const css = (value: string) => {
    // Restrict paint resources to fragment IDs. image-set() and @font-face can use bare strings as URLs.
    if (/@|\\|\/\*|(?:image(?:-set)?|cross-fade|src|var|attr|expression)\s*\(/i.test(value)) reject();
    const remaining = value.replace(/url\(\s*(["']?)#[\w.:-]+\1\s*\)/gi, '');
    if (/url\s*\(/i.test(remaining)) reject();
  };
  parser.on('opentag', (tag) => {
    const local = tag.local.toLowerCase();
    if (++count === 1 && local !== 'svg') reject();
    if (count === 1) {
      const pixels = (value: string | undefined) => {
        const m = /^(\d+(?:\.\d+)?)(px|pt|cm|mm|in)?$/.exec(value ?? '');
        return m ? Number(m[1]) * ({ in: 96, pt: 96 / 72, cm: 96 / 2.54, mm: 96 / 25.4 }[m[2] ?? ''] ?? 1) : 0;
      };
      width = pixels(tag.attributes.width?.value);
      height = pixels(tag.attributes.height?.value);
      const box = tag.attributes.viewBox?.value.trim().split(/[\s,]+/).map(Number);
      if (box?.length === 4 && box[2]! > 0 && box[3]! > 0) {
        width ||= height ? height * box[2]! / box[3]! : box[2]!;
        height ||= width * box[3]! / box[2]!;
      }
      if (!Number.isFinite(width + height) || width > 32768 || height > 32768 || width * height > MAX_PIXELS) reject();
    }
    if (++depth > 64 || count > 40_000 || tag.uri !== 'http://www.w3.org/2000/svg') reject();
    if (/^(script|foreignobject|iframe|object|embed|audio|video|set|animate.*|discard|handler|listener)$/.test(local)) reject();
    if (style) reject();
    if (local === 'style') style = [];
    for (const attr of Object.values(tag.attributes)) {
      if (/^(on|src$|base$)/i.test(attr.local)) reject();
      if (/^href$/i.test(attr.local) && !/^#[\w.:-]+$/.test(attr.value)) reject();
      if (attr.prefix !== 'xmlns' && !/^(?:aria-|data-|id$|class$)/.test(attr.local)) css(attr.value);
    }
  });
  parser.on('closetag', () => {
    if (style) {
      // XML comments and CDATA boundaries do not split the CSS value seen by a renderer.
      css(style.join(''));
      style = undefined;
    }
    depth--;
  });
  parser.on('text', (value) => style?.push(value));
  parser.on('cdata', (value) => style?.push(value));
  parser.write(decode(bytes)).close();
  return { width, height };
}

export interface ImageInfo {
  type: string;
  width: number;
  height: number;
  orientation: number;
  bytes: Bytes;
  ppi?: number;
  animated?: boolean;
}

export function inspectImage(bytes: Bytes, clean = false): ImageInfo {
  check(bytes.length >= 12 && bytes.length <= MAX_IMAGE, INVALID);
  if (isJpeg(bytes)) {
    const image = jpeg(bytes, clean);
    dimensions(image.width, image.height);
    return { type: 'image/jpeg', ...image };
  }
  const image = raster(bytes, clean);
  if (image) {
    if (image.orientation >= 5) [image.width, image.height] = [image.height, image.width];
    return image;
  }
  check(/^\s*</.test(new TextDecoder().decode(bytes.subarray(0, 256))), INVALID);
  return { type: 'image/svg+xml', ...staticSvg(bytes), bytes, orientation: 1 };
}

/** Read dimensions before asking either native decoders or Typst to allocate a bitmap. */
export function imageInfo(bytes: Bytes): Pick<ImageInfo, 'type' | 'width' | 'height'> {
  const { type, width, height } = inspectImage(bytes);
  return { type, width, height };
}

export async function checkedPicture(bytes: Bytes, path?: ImagePath, clean = false) {
  const picture = inspectImage(bytes, clean);
  const { type } = picture;
  if (path) check(safePath(path) && withExtension(path, type) === path, 'An image has an unsafe name or the wrong extension.');
  const blob = new Blob([picture.bytes], { type });
  if (type !== 'image/svg+xml' && typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    bitmap.close();
  }
  return { picture, blob };
}

export async function checkedImage(bytes: Bytes, path?: ImagePath): Promise<Blob> {
  return (await checkedPicture(bytes, path)).blob;
}

/** Honor an explicit resolution. Crops in foreign documents default to CSS pixels,
 * while Typst lays out a density-free bitmap at one point per pixel. */
export function printSize(data: Bytes, type: string, width: number, fallbackPpi = 96): number {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (type === 'image/png') {
    for (let at = 33; at + 21 <= data.length; at += 12 + view.getUint32(at)) {
      if (view.getUint32(at + 4) === 0x49444154) break;
      if (view.getUint32(at + 4) === 0x70485973 && data[at + 16] === 1 && view.getUint32(at + 8)) return width * 72 / (view.getUint32(at + 8) * 0.0254);
    }
  }
  if (type === 'image/jpeg') {
    const { ppi } = jpeg(data);
    if (ppi) return width * 72 / ppi;
  }
  return width * 72 / fallbackPpi;
}

/** PNG pHYs and JPEG JFIF resolution give Typst the original print width without discarding sharp pixels. */
export function printWidth(bytes: Bytes, points: number): Bytes {
  const { type, width } = imageInfo(bytes);
  if (!(points > 0) || !width) return bytes;
  const ppi = Math.min(65535, Math.max(1, width * 72 / points));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === 'image/jpeg') return jpeg(bytes, true, ppi).bytes;
  if (type !== 'image/png') return bytes;
  let at = 33; // signature and IHDR
  while (at + 12 <= bytes.length) {
    const size = view.getUint32(at);
    const id = view.getUint32(at + 4);
    if (id === 0x70485973 || id === 0x49444154) {
      // Do not add a rounded pHYs chunk to a PNG already at its natural Typst size.
      if (id === 0x49444154 && Math.abs(width - points) < 0.001) return bytes;
      if (id === 0x70485973 && size !== 9) return bytes;
      const data = new Uint8Array(bytes.length + (id === 0x70485973 ? 0 : 21));
      data.set(bytes.subarray(0, at));
      const chunk = new DataView(data.buffer, at);
      chunk.setUint32(0, 9);
      chunk.setUint32(4, 0x70485973);
      chunk.setUint32(8, Math.round(ppi / 0.0254));
      chunk.setUint32(12, Math.round(ppi / 0.0254));
      chunk.setUint8(16, 1);
      chunk.setUint32(17, crc32(data.subarray(at + 4, at + 17)));
      data.set(bytes.subarray(at + (id === 0x70485973 ? 21 : 0)), at + 21);
      return data;
    }
    at += size + 12;
  }
  return bytes;
}

/** Images collected while importing a document or pasting into an existing one. Never replace a file with the same name. */
export class Assets {
  readonly images = new Map<ImagePath, Blob>();
  readonly #used = new Set<string>();
  #size = 0;

  constructor(used: ReadonlyMap<ImagePath, Blob> = new Map()) {
    for (const path of used.keys()) this.#used.add(fileKey(path.split('/')[0]!));
  }

  async add(name: string, bytes: Bytes): Promise<ImagePath> {
    check(this.images.size < MAX_IMAGES && this.#size + bytes.length <= MAX_ASSETS, 'Too many images to import.');
    const blob = await checkedImage(bytes);
    const path = freeName(withExtension(name.slice(0, 150), blob.type), (p) => this.#used.has(fileKey(p)));
    check(safePath(path), 'An image has an unsafe file name.');
    this.#size += bytes.length;
    this.#used.add(fileKey(path));
    this.images.set(path, blob);
    return path;
  }
}
