import type { Box } from '../pdf/geometry';
import type { Result } from './recognize';
import { paper } from './scan';
import { boxes } from './words';

/** Look for connected areas of ink outside the transcript. A recognizer can classify an invoice
 * grid as a picture, or miss parts of a multi-panel illustration. Never delete text based on this
 * estimate. The original, full-color page supplies the pixels for the final crop. */
export function illustrations(
  data: Uint8ClampedArray, width: number, height: number,
  result: Pick<Result, 'tsv' | 'grids'>, sourceWidth: number, sourceHeight: number,
): Box[] {
  const size = 7;
  const cols = Math.ceil(width / size), rows = Math.ceil(height / size);
  const sx = width / sourceWidth, sy = height / sourceHeight;
  const blocked = new Uint8Array(cols * rows);
  function omit(x: number, y: number, right: number, bottom: number) {
    const start = Math.max(0, Math.floor((x * sx - 1) / size));
    const end = Math.min(cols, Math.ceil((right * sx + 1) / size));
    for (let j = Math.max(0, Math.floor((y * sy - 1) / size)); j < Math.min(rows, Math.ceil((bottom * sy + 1) / size)); j++) {
      blocked.fill(1, j * cols + start, j * cols + end);
    }
  }
  for (const { x, y, width, height, word } of boxes(result.tsv)) if (word) omit(x, y, x + width, y + height);
  for (const { xs, ys } of result.grids ?? []) omit(xs[0]!, ys[0]!, xs.at(-1)!, ys.at(-1)!);

  const local = paper(data, width, height);
  const tiles = new Uint8Array(blocked.length);
  for (let y = 0, i = 0; y < height; y++) {
    const row = Math.floor(y / size) * cols;
    for (let x = 0; x < width; x++, i++) {
      const index = row + Math.floor(x / size);
      if (blocked[index]) continue;
      const r = data[i * 4]!, g = data[i * 4 + 1]!, b = data[i * 4 + 2]!;
      if (local[i]! - g > 38 || Math.max(r, g, b) - Math.min(r, g, b) > 56) tiles[index]!++;
    }
  }
  const figures: Box[] = [];
  const queue = new Int32Array(tiles.length);
  for (let start = 0; start < tiles.length; start++) {
    if (tiles[start]! < 3) continue;
    let x = cols, y = rows, right = 0, bottom = 0, total = 0, head = 0, count = 0;
    function add(i: number) {
      total += tiles[i]!;
      tiles[i] = 0;
      queue[count++] = i;
    }
    add(start);
    while (head < count) {
      const pos = queue[head++]!, col = pos % cols, row = Math.floor(pos / cols);
      x = Math.min(x, col);
      y = Math.min(y, row);
      right = Math.max(right, col + 1);
      bottom = Math.max(bottom, row + 1);
      // Bridge narrow gaps within a drawing. Leave captions and the gutters between figures alone.
      for (let j = Math.max(0, row - 2); j <= Math.min(row + 2, rows - 1); j++) {
        for (let k = Math.max(0, col - 2); k <= Math.min(col + 2, cols - 1); k++) {
          const i = j * cols + k;
          if (tiles[i]! >= 3) add(i);
        }
      }
    }
    const w = right - x, h = bottom - y;
    const area = w * h;
    if (w < Math.max(8, cols / 12) || h < Math.max(8, rows / 15) ||
      area < tiles.length * 0.008 || area > tiles.length * 0.84 ||
      count < area * 0.24 || total < area * 3.2) continue;
    let covered = 0;
    for (let j = y; j < bottom; j++) for (let k = x; k < right; k++) covered += blocked[j * cols + k]!;
    if (covered > area * 0.22) continue;
    const left = Math.max(0, x * size - size), top = Math.max(0, y * size - size);
    figures.push({
      x: left / sx, y: top / sy,
      width: (Math.min(width, right * size + size) - left) / sx,
      height: (Math.min(height, bottom * size + size) - top) / sy,
    });
  }
  return figures.sort((a, b) => a.y - b.y || a.x - b.x).slice(0, 12);
}

/** Work on the same upright coordinates as the returned words, even after an orientation retry. */
export function scannedPictures(thumbnail: OffscreenCanvas, result: Result, w: number, h: number): Box[] {
  const { width, height, angle } = result.rotation ?? { width: w, height: h, angle: 0 };
  const display = Math.min(1, 960 / Math.max(width, height));
  const view = new OffscreenCanvas(Math.max(1, Math.round(width * display)), Math.max(1, Math.round(height * display)));
  try {
    const ctx = view.getContext('2d')!;
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, view.width, view.height);
    ctx.translate(view.width / 2, view.height / 2);
    ctx.rotate(angle * Math.PI / 180);
    const sw = (result.rotation?.sourceWidth ?? w) * display, sh = (result.rotation?.sourceHeight ?? h) * display;
    ctx.drawImage(thumbnail, -sw / 2, -sh / 2, sw, sh);
    return illustrations(ctx.getImageData(0, 0, view.width, view.height).data, view.width, view.height, result, width, height);
  } finally { view.width = 0; }
}
