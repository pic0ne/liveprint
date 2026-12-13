import { bottom, bounds, type Box, clip, type Fragment, right, type Sheet } from './geometry';

/** In an untagged diagram each node may be an image, connectors paths, and labels ordinary text objects. */
export interface Drawing extends Box {
  complex: boolean;
}

const caption = /^(?:(?:fig(?:ure|ura)?\.?|abb(?:ildung)?\.?|grafico|gráfico|schéma|рис\.?|図|图|그림)\s*\d+(?:[.-]\d+)*)(?=[.\s:—–-]|$)/iu;
const inside = (box: Box, x: number, y: number) => box.x <= x && x <= right(box) && box.y <= y && y <= bottom(box);

function captionWidth(sheet: Sheet, label: Fragment, paths: Drawing[]): Box | undefined {
  // Many publishers draw a rule above each caption. It gives the exact column (or full-page) width.
  const rule = sheet.rules.filter((line) => Math.abs(line.x - label.x) < label.size && line.width >= label.size * 10 &&
    line.y < label.y + label.size * 0.4 && label.y - line.y < label.size * 1.8).sort((a, b) => b.y - a.y)[0];
  if (rule) return rule;
  // A caption with no rule must start its own line, with enough text to establish its extent.
  const line = sheet.fragments.filter((t) => Math.abs(t.baseline - label.baseline) < label.size * 0.35).sort((a, b) => a.x - b.x);
  const i = line.indexOf(label);
  if (i < 0 || i > 0 && label.x - right(line[i - 1]!) < label.size * 2) return;
  let end = right(label);
  for (const t of line.slice(i + 1)) {
    if (t.x - end > label.size * 2) break;
    end = right(t);
  }
  // A short, centered caption can be much narrower than a multi-panel
  // diagram. Use its enclosing print frame when their centers agree.
  const frame = paths.filter((p) => p.complex && p.x < label.x && right(p) > end &&
    p.height > label.size * 3 && p.y > label.y - sheet.height * 0.65 &&
    bottom(p) <= label.y && label.y - bottom(p) < label.size * 4 &&
    Math.abs(p.x + right(p) - label.x - end) < label.size * 3).sort((a, b) => bottom(b) - bottom(a))[0];
  if (frame) return { x: frame.x, y: label.y - 1, width: frame.width, height: 0 };
  if (end - label.x > label.size * 12) return { x: label.x, y: label.y - 1, width: end - label.x, height: 0 };
}

/** Keep an illustrated figure together only when a caption and a nearby, isolated cluster agree. Leave captions,
 * surrounding prose, adjacent columns, individual photos, text listings and ordinary ruled tables editable. */
export function diagrams(sheet: Sheet, paths: Drawing[]): void {
  if (sheet.tree || paths.length < 5 && sheet.figures.length < 2) return;
  const labels = sheet.fragments.filter((token) => caption.test(token.text)).sort((a, b) => a.y - b.y);
  if (labels.length > 32) return;
  for (const label of labels) {
    const line = captionWidth(sheet, label, paths);
    if (!line) continue;
    const size = label.size;
    const left = line.x - size, end = right(line) + size;
    const inColumn = (b: Box) => b.x >= left && right(b) <= end;
    let top = Math.max(0, line.y - sheet.height * 0.65);
    const limit = line.y - 1;
    for (const t of sheet.fragments) {
      if (t.y < top || bottom(t) > limit || t.x >= end || right(t) <= left) continue;
      if (t.size >= size * 0.84 && (t.width > line.width * 0.56 && t.text.length >= 14 ||
        t.text.length > 28 && /\s/.test(t.text) || caption.test(t.text))) top = bottom(t);
    }
    const candidate = (b: Box) => inColumn(b) && b.y >= top - 1 && bottom(b) <= limit + 0.5;
    const images = sheet.figures.filter(candidate);
    const strokes = paths.filter(candidate);
    if (images.length < 2 && strokes.filter((p) => p.complex).length < 5) continue;
    const shapes = [...images, ...strokes].sort((a, b) => bottom(b) - bottom(a));
    let upper = limit;
    const cluster: Box[] = [];
    for (const shape of shapes) {
      if (upper - bottom(shape) > size * (cluster.length ? 3.5 : 6)) break;
      upper = Math.min(upper, shape.y);
      cluster.push(shape);
    }
    const ink = bounds(cluster);
    if (cluster.length < 2 || ink.width < 5 * size || ink.height < 3 * size) continue;
    if (images.filter((image) => cluster.includes(image)).length < 2 && cluster.filter((item) => 'complex' in item && item.complex).length < 5) continue;
    // The top margin added around the ink must not take a section heading
    // out of the editable text, even when the heading is short.
    for (const t of sheet.fragments) {
      if (t.bold && !t.vertical && t.size >= size && t.text.length >= 5 && bottom(t) <= ink.y + size * 0.14 &&
        t.x < end && right(t) > left) top = Math.max(top, bottom(t));
    }
    const area = clip({
      x: Math.min(ink.x - 3, line.x), y: Math.max(top, ink.y - size),
      width: Math.max(right(ink) + 3, right(line)) - Math.min(ink.x - 3, line.x),
      height: limit - Math.max(top, ink.y - size),
    }, sheet);
    // Keep editors' data tables editable even if the table has a shaded header or alternating row colors.
    const within = (box: Box) => inside(area, box.x + box.width / 2, box.y + box.height / 2);
    const long = (box: Box) => within(box) && box.width >= area.width * 0.8;
    if (sheet.rules.filter(long).length >= 3 && (sheet.verticals?.filter((b) => within(b) && b.height > area.height * 0.76).length ?? 0) >= 3) continue;
    const words = sheet.fragments.filter(within);
    if (words.some((t) => t.code && t.text.length >= 20) || words.filter((t) => /^\d+([.,]\d+)?$/.test(t.text)).length > 100) continue;
    sheet.fragments = sheet.fragments.filter((item) => !within(item));
    sheet.figures = sheet.figures.filter((item) => !cluster.includes(item));
    sheet.figures.push({ ...area, diagram: true, alt: caption.exec(label.text)![0] });
    sheet.rules = sheet.rules.filter((item) => !within(item));
    sheet.verticals = sheet.verticals?.filter((item) => !within(item));
  }
}
