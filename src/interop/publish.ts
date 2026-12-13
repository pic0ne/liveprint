import type { ImagePath } from '../images';
import type { Bytes } from '../protocol';
import { checkedPicture, type ImageInfo, printSize, printWidth } from './assets';
import { check, MAX_ASSETS, MAX_IMAGE, MAX_IMAGES } from './limits';
import { readMarkdown } from './markdown';
import { uprightBitmap } from './raster';
import { type Block, type Inline, type RichDocument } from './rich';
import type { Source } from './source';
import { REOPEN_LARGE } from './tree';

export interface Picture {
  bytes: Bytes;
  type: string;
  width: number;
  height: number;
  points: number;
}
export interface Publication {
  doc: RichDocument;
  pictures: Map<ImagePath, Picture>;
  warnings: Set<string>;
  math: number;
}

export const MATH_FALLBACK = 'Some formulas could not be typeset. Their TeX is included as visible code.';
export const IMAGE_FALLBACK = 'Some images were missing or unsupported. The copy shows their descriptions instead.';

/** Keep animated images intact. Bake the orientation of a still into its pixels for older office readers. */
async function photo({ bytes, type, width, height, ppi, orientation, animated }: ImageInfo): Promise<Picture> {
  const points = type === 'image/jpeg' ? width * 72 / (ppi || 72)
    : printSize(bytes, type, width, type === 'image/svg+xml' ? 96 : 72);
  if (orientation === 1 || animated) return { bytes, type, width, height, points };
  const image = await uprightBitmap(bytes, type, orientation);
  try {
    check(image.width === width && image.height === height, IMAGE_FALLBACK);
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    check(ctx, IMAGE_FALLBACK);
    ctx.drawImage(image, 0, 0);
    // Keep small diagrams lossless. Bound large camera pictures without a many-megabyte PNG intermediate.
    const compact = type === 'image/jpeg' && width * height > 2_000_000;
    const blob = await canvas.convertToBlob(compact ? { type: 'image/jpeg', quality: 0.96 } : {});
    check(blob.size <= MAX_IMAGE, IMAGE_FALLBACK);
    return { type: blob.type, bytes: printWidth(new Uint8Array(await blob.arrayBuffer()), points), width, height, points };
  } finally { image.close(); }
}

/** Only traverse the semantic document. Unused images and unprinted source are never published. */
export async function publish({ text, images }: Source, signal?: AbortSignal): Promise<Publication> {
  const doc = readMarkdown(text);
  const pictures = new Map<ImagePath, Picture>();
  const warnings = new Set<string>();
  const paths = new Set<ImagePath>();
  let count = 0;
  const inline = (runs: Inline[]) => {
    for (const run of runs) {
      if ('image' in run) paths.add(run.image);
      if ('math' in run) count++;
    }
  };
  function visit(blocks: Block[]) {
    for (const block of blocks) {
      switch (block.kind) {
        case 'paragraph': inline(block.content); break;
        case 'table':
          if (block.rows.length > 10_000 || block.rows.some((row) => row.length > 256)) warnings.add(REOPEN_LARGE);
          for (const row of block.rows) row.forEach(inline);
          break;
        case 'quote': visit(block.blocks); break;
        case 'list': for (const entry of block.entries) visit(entry.blocks); break;
        case 'math': count++; break;
      }
    }
  }
  visit(doc.blocks);
  for (const note of doc.notes.values()) visit(note);
  check(paths.size <= MAX_IMAGES && count <= 4000, 'This document has too many images or formulas to export.');
  let total = 0, size = 0;
  for (const path of paths) {
    signal?.throwIfAborted();
    const blob = images.get(path);
    if (!blob) { warnings.add(IMAGE_FALLBACK); continue; }
    total += blob.size;
    check(blob.size <= MAX_IMAGE && total <= MAX_ASSETS, 'A copy can include up to 16 MB per image and 40 MB in total.');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    try {
      const { picture } = await checkedPicture(bytes, path, true);
      pictures.set(path, await photo(picture));
    } catch { warnings.add(IMAGE_FALLBACK); }
    size += pictures.get(path)?.bytes.length ?? 0;
    check(size <= MAX_ASSETS, 'This copy would contain more than 40 MB of images.');
  }
  return { doc, pictures, warnings, math: count };
}
