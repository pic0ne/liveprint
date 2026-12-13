import type { Box } from '../pdf/geometry';

export interface Grid {
  /** Pixel coordinates in the upright working image, before mapping back to the original. */
  xs: number[];
  ys: number[];
}

interface Rule {
  at: number;
  first: number;
  last: number;
}

/** Follow long strokes through JPEG ringing and a little remaining skew. A three-pixel band
 * can bridge a faint rule, but a word space still interrupts the line. */
function strokes(ink: Uint8Array, width: number, height: number, vertical: boolean): Rule[] {
  const count = vertical ? width : height, length = vertical ? height : width;
  const stride = vertical ? width : 1, step = vertical ? 1 : width;
  const min = Math.max(48, length * (vertical ? 0.06 : 0.16));
  const bands: { start: number; end: number; first: number; last: number }[] = [];
  for (let at = 1; at < count - 1; at++) {
    let first = -1, last = -1;
    for (let i = 0, pos = at * step; i < length; i++, pos += stride) {
      if (ink[pos] || ink[pos - step] || ink[pos + step]) {
        if (first < 0) first = i;
        last = i;
      } else if (i - last <= 2 && i < length - 1) continue;
      if (first < 0 || last === i && i < length - 1) continue;
      if (last - first >= min) {
        const previous = bands.find((band) => band.end + 1 >= at &&
          Math.min(last, band.last) - Math.max(first, band.first) >= min * 0.65);
        if (previous) {
          previous.end = at;
          previous.first = Math.min(previous.first, first);
          previous.last = Math.max(previous.last, last);
        } else if (bands.length < 512) bands.push({ start: at, end: at, first, last });
        else return [];
      }
      first = last = -1;
    }
  }
  return bands.filter((b) => b.end - b.start <= 10)
    .map(({ start, end, first, last }) => ({ at: (start + end) / 2, first, last }));
}

/** Confirm a closed grid using both axes. Sparse labels, logos or a single underline are insufficient. */
export function detectGrids(pixels: Uint8ClampedArray, width: number, height: number, scale = 1): Grid[] {
  const ink = new Uint8Array(width * height);
  for (let i = 0; i < ink.length; i++) ink[i] = pixels[4 * i + 1]! < 205 ? 1 : 0;
  const hs = strokes(ink, width, height, false);
  if (hs.length < 3) return [];
  const vs = strokes(ink, width, height, true);
  const grids: Grid[] = [];
  const used = new Set<Rule>();
  for (const outside of vs) {
    if (used.has(outside)) continue;
    const columns = vs.filter((v) => Math.abs(v.first - outside.first) < 6 && Math.abs(v.last - outside.last) < 6);
    if (columns.length < 3 || columns.length > 65) continue;
    const left = columns[0]!.at, right = columns.at(-1)!.at;
    const rows = hs.filter((h) => Math.abs(h.first - left) < 6 && Math.abs(h.last - right) < 6 &&
      h.at >= outside.first - 4 && h.at <= outside.last + 4);
    if (rows.length < 3 || Math.abs(rows[0]!.at - outside.first) >= 6 || Math.abs(rows.at(-1)!.at - outside.last) >= 6) continue;
    if ([rows, columns].some((axis) => axis.some((v, i) => i > 0 && v.at - axis[i - 1]!.at < 6))) continue;
    for (const v of columns) used.add(v);
    const positions = (rules: Rule[]) => rules.map((r) => (r.at + 0.5) / scale);
    grids.push({ xs: positions(columns), ys: positions(rows) });
  }
  return grids;
}

export function onRule(grids: Grid[], word: Box) {
  const center = word.x + word.width / 2, y = word.y + word.height / 2;
  return grids.some(({ xs, ys }) => word.width <= 6 && y >= ys[0]! && y <= ys.at(-1)! && xs.some((x) => Math.abs(x - center) < 4));
}

/** Re-read a temporary copy with grid lines removed. Never modify the page used for review. */
export async function paper(page: ImageBitmap) {
  const scale = Math.min(1, 1440 / Math.max(page.width, page.height));
  const width = Math.round(page.width * scale), height = Math.round(page.height * scale);
  const canvas = new OffscreenCanvas(width, height);
  try {
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(page, 0, 0, width, height);
    const grids = detectGrids(ctx.getImageData(0, 0, width, height).data, width, height, scale);
    if (!grids.length) return;
    canvas.width = page.width;
    canvas.height = page.height;
    ctx.drawImage(page, 0, 0);
    ctx.fillStyle = 'white';
    const pad = Math.ceil(2 / scale);
    for (const { xs, ys } of grids) {
      const left = xs[0]! - pad, top = ys[0]! - pad;
      for (const x of xs) ctx.fillRect(x - pad, top, 2 * pad, ys.at(-1)! - top + pad);
      for (const y of ys) ctx.fillRect(left, y - pad, xs.at(-1)! - left + pad, 2 * pad);
    }
    return { grids, bytes: new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer()) };
  } finally { canvas.width = 0; }
}

export function gridRules(grids: Grid[], scale: number) {
  const rules: Box[] = [], verticals: Box[] = [];
  for (const grid of grids) {
    const xs = grid.xs.map((x) => x * scale), ys = grid.ys.map((y) => y * scale);
    for (const y of ys) rules.push({ x: xs[0]!, y, width: xs.at(-1)! - xs[0]!, height: 0 });
    for (const x of xs) verticals.push({ x, y: ys[0]!, width: 0, height: ys.at(-1)! - ys[0]! });
  }
  return { rules, verticals };
}
