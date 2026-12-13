import { check } from '../limits';
import type { Insets, Placement } from '../placement';
import { child, type Element, first } from '../tree';

function insets(node: Element | undefined): Insets | undefined {
  if (!node) return;
  const value = (side: string) => {
    const raw = node.attributes[side] ?? '0';
    return raw.endsWith('%') ? Number(raw.slice(0, -1)) / 100 : Number(raw) / 100_000;
  };
  return [value('l'), value('t'), value('r'), value('b')];
}

export function vml(drawing: Element, image: Element): Placement {
  const shape = first(drawing, 'v:shape') ?? first(drawing, 'v:rect');
  const css = shape?.attributes.style ?? '';
  const size = (property: string) => {
    const match = new RegExp(`(?:^|;)\\s*${property}:\\s*([\\d.]+)(pt|px|in|cm|mm)\\b`, 'i').exec(css);
    const unit = { pt: 1, px: 0.75, in: 72, cm: 72 / 2.54, mm: 72 / 25.4 };
    if (match) return Number(match[1]) * unit[match[2]!.toLowerCase() as keyof typeof unit];
  };
  const crop = (side: string) => {
    const raw = image.attributes['crop' + side] ?? '0';
    if (raw.endsWith('f')) return Number(raw.slice(0, -1)) / 65536;
    if (raw.endsWith('%')) return Number(raw.slice(0, -1)) / 100;
    return Number(raw);
  };
  const flip = /(?:^|;)\s*flip:\s*([xy ]+)/i.exec(css)?.[1]?.toLowerCase();
  return {
    width: size('width'), height: size('height'),
    crop: [crop('left'), crop('top'), crop('right'), crop('bottom')],
    angle: Number(/(?:^|;)\s*rotation:\s*([-\d.]+)/i.exec(css)?.[1] ?? 0) * Math.PI / 180,
    flipX: flip?.includes('x'), flipY: flip?.includes('y'),
  };
}

/** DrawingML source offsets are thousandths of a percent. A shape's angle is in 1/60000 degrees. */
export function wordPlacement(drawing: Element): Placement {
  const v = first(drawing, 'v:imagedata');
  if (v && !first(drawing, 'a:blip')) return vml(drawing, v);
  const props = first(drawing, 'pic:spPr');
  const transform = child(props, 'a:xfrm');
  const extent = child(transform, 'a:ext') ?? first(drawing, 'wp:extent');
  const shape = child(props, 'a:prstGeom')?.attributes.prst;
  check(!child(props, 'a:custGeom') && (!shape || ['rect', 'ellipse'].includes(shape)), 'Unsupported picture mask.');
  return {
    width: Number(extent?.attributes.cx) / 12700,
    height: Number(extent?.attributes.cy) / 12700,
    crop: insets(first(drawing, 'a:srcRect')), fill: insets(first(drawing, 'a:fillRect')),
    angle: Number(transform?.attributes.rot ?? 0) * Math.PI / 10_800_000,
    flipX: /^(1|true|on)$/.test(transform?.attributes.flipH ?? ''),
    flipY: /^(1|true|on)$/.test(transform?.attributes.flipV ?? ''),
    ellipse: shape === 'ellipse',
  };
}
