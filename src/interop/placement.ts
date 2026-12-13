import type { Bytes } from '../protocol';
import { inspectImage, printSize, printWidth } from './assets';
import { check } from './limits';
import { uprightBitmap } from './raster';

/** Insets on the left, top, right and bottom. Positive insets crop, negative ones add padding. */
export type Insets = [number, number, number, number];
export interface Placement {
  width?: number;
  height?: number;
  crop?: Insets;
  cropInPoints?: boolean;
  fill?: Insets;
  fit?: 'cover' | 'contain';
  position?: [number, number];
  angle?: number;
  flipX?: boolean;
  flipY?: boolean;
  ellipse?: boolean;
}

const invalid = 'This picture has an invalid crop or size.';
const none: Insets = [0, 0, 0, 0];

function interval(size: number, before: number, after: number, start: number, end: number) {
  const part = 1 - before - after, area = 1 - start - end;
  check(part > 0 && area > 0 && part <= 32 && area <= 32, invalid);
  // Clip twice. Only the portion inside both the source image and its frame can be shared.
  const source = (position: number) => before + part * (position - start) / area;
  const target = (pixel: number) => start + (pixel / size - before) / part * area;
  // Writer rounds ODF and RTF physical lengths. Tolerate subpixel error at integer boundaries.
  const from = Math.max(0, Math.ceil(Math.max(before, source(0)) * size - 0.1));
  const to = Math.min(size, Math.floor(Math.min(1 - after, source(1)) * size + 0.1));
  check(to > from, invalid);
  return { from, size: to - from, start: target(from), fraction: target(to) - target(from), extent: size * part / area };
}

export function placement(width: number, height: number, points: number, frame: Placement) {
  const crop = frame.crop ?? none;
  let fill = frame.fill ?? none;
  if (frame.fit && frame.width && frame.height) {
    const [x, y] = frame.position ?? [0.5, 0.5];
    const fit = frame.fit === 'cover' ? Math.max : Math.min;
    const scale = fit(frame.width / width, frame.height / height);
    const dx = 1 - width * scale / frame.width, dy = 1 - height * scale / frame.height;
    fill = [x * dx, y * dy, (1 - x) * dx, (1 - y) * dy];
  }
  const across = frame.cropInPoints ? points : 1;
  const down = frame.cropInPoints ? points * height / width : 1;
  const x = interval(width, crop[0] / across, crop[2] / across, fill[0], fill[2]);
  const y = interval(height, crop[1] / down, crop[3] / down, fill[1], fill[3]);
  const w = frame.width && frame.width > 0 ? frame.width : points * x.extent / width;
  const h = frame.height && frame.height > 0 ? frame.height : w * y.extent / x.extent;
  const angle = frame.angle ?? 0;
  check(Number.isFinite(w + h + angle) && w > 0 && h > 0, invalid);
  const c = Math.abs(Math.cos(angle)), s = Math.abs(Math.sin(angle));
  const outW = w * c + h * s, outH = h * c + w * s;
  const scale = Math.min(Math.max(x.extent / w, y.extent / h), 4096 / Math.max(outW, outH), Math.sqrt(9_000_000 / (outW * outH)));
  check(Number.isFinite(scale) && scale > 0, invalid);
  return {
    x, y, angle, width: w * scale, height: h * scale, points: outW,
    pixelsX: Math.max(1, Math.round(outW * scale)), pixelsY: Math.max(1, Math.round(outH * scale)),
  };
}

/**
 * Office files frequently reuse the SAME underlying image for differently cropped pictures.
 * Physically discard hidden pixels before resampling and encoding a fresh, metadata-free bitmap.
 * On failure callers keep only the alternative text. Never fall back to the full photograph.
 */
export async function visibleImage(bytes: Bytes, frame: Placement): Promise<Bytes> {
  const inset = (a: Insets | undefined) => a?.some((n) => n !== 0);
  const draw = inset(frame.crop) || inset(frame.fill) || !!frame.angle || frame.ellipse || frame.flipX || frame.flipY || frame.fit;
  if (!draw && !(frame.width && frame.height)) return frame.width ? printWidth(bytes, frame.width) : bytes;
  const { type, width, height, orientation } = inspectImage(bytes);
  if (!draw && (!width || !height || Math.abs(frame.width! / frame.height! * height / width - 1) < 0.015)) {
    return frame.width ? printWidth(bytes, frame.width) : bytes;
  }
  check(width && height && Number.isFinite(frame.angle ?? 0), invalid);
  const plan = placement(width, height, printSize(bytes, type, width), frame);
  const { x, y } = plan;
  // Apply EXIF orientation before cropping. Decoders differ on whether crop arguments precede it.
  const decoded = await uprightBitmap(bytes, type, orientation);
  let image: ImageBitmap;
  try {
    check(decoded.width === width && decoded.height === height, invalid);
    image = await createImageBitmap(decoded, x.from, y.from, x.size, y.size);
  } finally { decoded.close(); }
  try {
    check(image.width === x.size && image.height === y.size, invalid);
    const canvas = new OffscreenCanvas(plan.pixelsX, plan.pixelsY);
    const ctx = canvas.getContext('2d');
    check(ctx, invalid);
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(plan.angle);
    ctx.scale(frame.flipX ? -1 : 1, frame.flipY ? -1 : 1);
    if (frame.ellipse) {
      ctx.ellipse(0, 0, plan.width / 2, plan.height / 2, 0, 0, 2 * Math.PI);
      ctx.clip();
    }
    ctx.drawImage(image, (x.start - 0.5) * plan.width, (y.start - 0.5) * plan.height,
      x.fraction * plan.width, y.fraction * plan.height);
    return printWidth(new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer()), plan.points);
  } finally { image.close(); }
}
