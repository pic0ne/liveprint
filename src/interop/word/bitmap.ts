import { check } from '../limits';
import { IMAGE_FALLBACK, type Picture } from '../publish';

/** Older Word readers need a bitmap for WebP and SVG. Convert only locally validated static images. */
export async function bitmap(pic: Picture): Promise<Picture> {
  const img = new Image();
  img.src = URL.createObjectURL(new Blob([pic.bytes], { type: pic.type }));
  try {
    await img.decode();
    const w = img.naturalWidth || 300, h = img.naturalHeight || 150;
    const scale = Math.min(pic.type === 'image/svg+xml' ? 3 : 1, 3000 / Math.max(w, h));
    const canvas = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) });
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
    check(png, IMAGE_FALLBACK);
    return { type: 'image/png', bytes: new Uint8Array(await png.arrayBuffer()), width: canvas.width, height: canvas.height, points: pic.points || w * 0.75 };
  } finally { URL.revokeObjectURL(img.src); }
}
