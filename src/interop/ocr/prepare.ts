import type { Bytes } from '../../protocol';
import type { Language, Result } from './recognize';
import { analyse, rotation } from './scan';
import { scannedPictures } from './illustrations';
import { readColumns, type Segmentation } from './columns';

/** Recover pale ink relative to the local paper color. This temporary working image is never saved. */
function enhance(image: ImageBitmap, background: Uint8Array, w: number, h: number) {
  const { width, height } = image;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(image, 0, 0);
  const pixels = ctx.getImageData(0, 0, width, height);
  const data = pixels.data;
  for (let y = 0, i = 0; y < height; y++) {
    const row = Math.floor(y * h / height) * w;
    for (let x = 0; x < width; x++, i += 4) {
      const contrast = background[row + Math.floor(x * w / width)]! - data[i + 1]!;
      data[i] = data[i + 1] = data[i + 2] = 255 - 4.5 * (contrast - 6);
    }
  }
  ctx.putImageData(pixels, 0, 0);
  const enhanced = canvas.transferToImageBitmap();
  canvas.width = 0;
  return enhanced;
}

async function turn(image: ImageBitmap, angle: number, factor: number) {
  const transform = rotation(image.width * factor, image.height * factor, angle);
  const { width, height } = transform;
  const canvas = new OffscreenCanvas(width, height);
  try {
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, width, height);
    ctx.translate(width / 2, height / 2);
    ctx.rotate(angle * Math.PI / 180);
    ctx.scale(factor, factor);
    ctx.drawImage(image, -image.width / 2, -image.height / 2);
    const blob = await canvas.convertToBlob();
    return { bytes: new Uint8Array(await blob.arrayBuffer()), rotation: transform };
  } finally { canvas.width = 0; }
}

type Read = (image: Bytes, factor?: number, segmentation?: Segmentation) => Result;

/** Detect orientation independently of OCR. A sideways page can give high-confidence words but nonsense rows.
 * A line projection cannot distinguish up from down. Try the opposite direction only after a poor first read. */
export async function recognizeScan(bytes: Bytes, language: Language, read: Read, region = false): Promise<Result> {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return read(bytes);
  let image: ImageBitmap | undefined, first: Result | undefined;
  try {
    image = await createImageBitmap(new Blob([bytes]));
    const scale = Math.min(1, 960 / Math.max(image.width, image.height));
    const w = Math.max(1, Math.round(image.width * scale)), h = Math.max(1, Math.round(image.height * scale));
    const thumbnail = new OffscreenCanvas(w, h);
    const ctx = thumbnail.getContext('2d')!;
    ctx.drawImage(image, 0, 0, w, h);
    const { angle, background, text, lineHeight, lines } = analyse(ctx.getImageData(0, 0, w, h).data, w, h);
    const height = lineHeight ? lineHeight / scale : 0;
    // At poster sizes even a clear Korean or Chinese line can be mistaken for an illustration.
    // Keep fine strokes in connected scripts and accents on Latin letters at the original resolution.
    const cjk = language === 'kor' || language === 'jpn' || language === 'chi_sim';
    const factor = cjk && height > 54 ? Math.max(0.5, 37 / height) : 1;
    const block = cjk && !!lines && lines <= 6;
    if (background) {
      const corrected = enhance(image, background, w, h);
      image.close();
      image = corrected;
    }
    const at = async (degrees: number) => {
      const transformed = degrees || background || factor < 1 ? await turn(image!, degrees, factor) : { bytes, rotation: undefined };
      const base = read(transformed.bytes, factor, block ? 6 : undefined);
      const result = await readColumns(base, transformed.bytes, (data, mode) => read(data, factor, mode)).catch(() => base);
      return { ...result, rotation: transformed.rotation, enhanced: !!background };
    };
    first = await at(angle);
    if (text && (!first.text || first.confidence < 70)) {
      const other = await at(angle <= 0 ? angle + 180 : angle - 180);
      if (other.text && (!first.text || other.confidence > first.confidence + 8)) first = other;
    }
    if (!region && first.text && first.confidence >= 50) {
      first.figures = scannedPictures(thumbnail, first, image.width, image.height);
    }
    thumbnail.width = 0;
    return first;
  } catch {
    // Older engines may support a worker canvas but lack one of its bitmap or encoding operations.
    return first ?? read(bytes);
  } finally {
    image?.close();
  }
}
