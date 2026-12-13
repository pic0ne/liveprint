import type { Box } from '../pdf/geometry';

const radians = (angle: number) => angle * Math.PI / 180;
const interval = (x: number) => Math.min(1, Math.max(0, x));

/** Only the working image is turned. OCR boxes refer to that larger, upright bitmap. */
export function rotation(sourceWidth: number, sourceHeight: number, angle: number) {
  const cos = Math.abs(Math.cos(radians(angle))), sin = Math.abs(Math.sin(radians(angle)));
  const width = Math.ceil(sourceWidth * cos + sourceHeight * sin - 1e-6);
  const height = Math.ceil(sourceHeight * cos + sourceWidth * sin - 1e-6);
  return { sourceWidth, sourceHeight, width, height, angle };
}

export type Rotation = ReturnType<typeof rotation>;

/** Map the axis-aligned union of a passage back to fractions of the unchanged source page. */
export function originalBox(box: Box, turn: Rotation): Box {
  const { angle, width, height, sourceWidth, sourceHeight } = turn;
  const c = Math.cos(radians(angle)), s = Math.sin(radians(angle));
  const dx = (box.x + box.width / 2 - 0.5) * width, dy = (box.y + box.height / 2 - 0.5) * height;
  const cx = c * dx + s * dy + sourceWidth / 2, cy = c * dy - s * dx + sourceHeight / 2;
  const rx = (Math.abs(c) * box.width * width + Math.abs(s) * box.height * height) / 2;
  const ry = (Math.abs(s) * box.width * width + Math.abs(c) * box.height * height) / 2;
  const x = interval((cx - rx) / sourceWidth), y = interval((cy - ry) / sourceHeight);
  return {
    x, y, width: interval((cx + rx) / sourceWidth) - x, height: interval((cy + ry) / sourceHeight) - y,
  };
}

/** A local paper estimate ignores gradual shadows and detects pale ink even on a grey background. */
export function paper(data: Uint8ClampedArray, width: number, height: number) {
  const stride = width + 1;
  const sum = new Uint32Array(stride * (height + 1));
  const light = new Uint8Array(width * height);
  for (let y = 0, i = 0; y < height; y++) {
    let line = 0;
    for (let x = 0; x < width; x++, i++) {
      const l = data[i * 4 + 1]!;
      line += l;
      sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1]! + line;
    }
  }
  const radius = Math.max(8, Math.round(Math.max(width, height) / 45));
  for (let y = 0, i = 0; y < height; y++) {
    const top = Math.max(0, y - radius), bottom = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x++, i++) {
      const left = Math.max(0, x - radius), right = Math.min(width, x + radius + 1);
      const value = sum[bottom * stride + right]! - sum[bottom * stride + left]! -
        sum[top * stride + right]! + sum[top * stride + left]!;
      light[i] = Math.round(value / ((right - left) * (bottom - top)));
    }
  }
  return light;
}

/** Find parallel text lines in a thumbnail. Score sharp peaks in the row projection at each angle.
 * Test both axes, then refine only the stronger peak. No orientation decision on a photo or blank page. */
export function analyse(data: Uint8ClampedArray, width: number, height: number) {
  const light = paper(data, width, height);
  const xs: number[] = [], ys: number[] = [];
  let strong = 0;
  const border = Math.floor(Math.min(width, height) * 0.02);
  for (let y = border; y < height - border; y++) {
    for (let x = border; x < width - border; x++) {
      const i = y * width + x;
      const dark = light[i]! - data[i * 4 + 1]!;
      if (dark < 17) continue;
      if (dark > 90) strong++;
      xs.push(x - width / 2);
      ys.push(y - height / 2);
    }
  }
  if (xs.length < 140 || xs.length > width * height * 0.23) return { angle: 0, text: false, faint: false };
  const diagonal = Math.ceil(Math.hypot(width, height)) + 6;
  const counts = new Float32Array(diagonal);
  const step = Math.max(1, Math.ceil(xs.length / 45_000));
  function score(angle: number) {
    counts.fill(0);
    const sn = Math.sin(radians(angle)), cs = Math.cos(radians(angle));
    for (let i = 0; i < xs.length; i += step) {
      const p = xs[i]! * sn + ys[i]! * cs + diagonal / 2, row = Math.floor(p);
      counts[row]! += row + 1 - p;
      counts[row + 1]! += p - row;
    }
    let energy = 0;
    for (let i = 3; i < diagonal; i++) energy += (counts[i]! - counts[i - 3]!) ** 2;
    return energy;
  }
  function peak(center: number) {
    let best = 0, angle = center;
    const scores = [];
    for (let i = -20; i <= 20; i++) {
      const a = center + i / 2, current = score(a);
      scores.push(current);
      if (current > best) { angle = a; best = current; }
    }
    const zero = scores[20]!;
    return { angle, best, zero, median: scores.sort((a, b) => a - b)[20]! };
  }
  const horizontal = peak(0), vertical = peak(-90);
  const sideways = vertical.best > 1.25 * horizontal.best && vertical.best > 1.4 * vertical.median;
  const winner = sideways ? vertical : horizontal;
  let angle = sideways ? -90 : 0;
  if (winner.best > 1.18 * winner.median && winner.best > 1.06 * winner.zero) {
    angle = winner.angle;
    let best = winner.best;
    for (let i = -4; i <= 4; i++) {
      const a = winner.angle + i / 10, current = score(a);
      if (current > best) { angle = a; best = current; }
    }
  }
  // Measure the occupied bands, not the physical page. Small type benefits from a high resolution,
  // but at very large sizes Tesseract can discard lines as pictures, even with high confidence.
  score(angle);
  const threshold = Math.max(2, Math.max(...counts) * 0.06);
  const heights: number[] = [];
  for (let i = 0, start = -1; i < counts.length; i++) {
    if (counts[i]! >= threshold) {
      if (start < 0) start = i;
    } else if (start >= 0 && (counts[i + 1] ?? 0) < threshold) {
      if (i - start >= 5) heights.push(i - start);
      start = -1;
    }
  }
  const lineHeight = heights.length >= 2 ? heights.sort((a, b) => a - b)[Math.floor((heights.length - 1) / 2)] : undefined;
  const faint = strong < xs.length * 0.08;
  return { angle, text: true, faint, lineHeight, lines: heights.length, background: faint ? light : undefined };
}

/** Straighten a color working copy for a crop. Leave the received page unchanged. */
export function straighten(source: HTMLCanvasElement, angle: number) {
  const { width, height } = rotation(source.width, source.height, angle);
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, width, height);
  ctx.translate(width / 2, height / 2);
  ctx.rotate(angle * Math.PI / 180);
  ctx.drawImage(source, -source.width / 2, -source.height / 2);
  return canvas;
}
