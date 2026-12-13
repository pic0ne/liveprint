import { check } from '../limits';
import type { Placement } from '../placement';
import type { Element } from '../tree';
import { styles } from './styles';

const invalid = 'Unsupported image crop.';
function length(value = ''): number | undefined {
  const match = /^(-?(?:\d+(?:\.\d+)?|\.\d+))\s*(px|pt|cm|mm|in)?$/i.exec(value.trim());
  if (match) return Number(match[1]) * ({ in: 72, pt: 1, cm: 72 / 2.54, mm: 72 / 25.4 }[match[2] ?? ''] ?? 0.75);
}

function position(value: string) {
  if (value === 'left' || value === 'top') return 0;
  if (value === 'right' || value === 'bottom') return 1;
  return /^-?[\d.]+%$/.test(value) ? parseFloat(value) / 100 : 0.5;
}

/** Infer only literal CSS measurements. Never set or evaluate an imported style in the browser. */
export function htmlPlacement(image: Element, parent?: Element): Placement {
  const css = styles(image), box = parent && styles(parent);
  const width = length(css.width ?? image.attributes.width), height = length(css.height ?? image.attributes.height);
  const frame: Placement = { width, height };
  if (css.transform) {
    const turn = /\brotate\(\s*(-?[\d.]+)(rad|deg|turn)\s*\)/.exec(css.transform);
    if (turn) frame.angle = Number(turn[1]) * (turn[2] === 'deg' ? Math.PI / 180 : turn[2] === 'turn' ? 2 * Math.PI : 1);
    frame.flipX = /scalex\(\s*-1\s*\)/.test(css.transform);
    frame.flipY = /scaley\(\s*-1\s*\)/.test(css.transform);
  }
  if (css['border-radius'] === '50%') frame.ellipse = true;
  const fit = css['object-fit'];
  if (width && height && (fit === 'cover' || fit === 'contain')) {
    const [x = '', y = ''] = (css['object-position'] ?? '').split(/\s+/);
    frame.fit = fit;
    frame.position = /^(top|bottom)$/.test(x) ? [position(y), position(x)] : [position(x), position(y)];
  }

  // Docs commonly copies a larger image, moved with negative margins inside an inline clipping frame.
  if (box && [box.overflow, box['overflow-x'], box['overflow-y']].some((v) => v === 'hidden' || v === 'clip')) {
    const margins = box && css.margin?.split(/\s+/);
    const left = length(css['margin-left'] ?? margins?.[3] ?? margins?.[1] ?? margins?.[0] ?? '0');
    const top = length(css['margin-top'] ?? margins?.[0] ?? '0');
    const w = length(box.width) ?? width, h = length(box.height) ?? height;
    if (left || top || width && w && width > w || height && h && height > h) {
      check(width && height && w && h && left !== undefined && top !== undefined && !frame.fit, invalid);
      frame.crop = [-left / width, -top / height, 1 - (w - left) / width, 1 - (h - top) / height];
      frame.width = w;
      frame.height = h;
    }
  }
  const clip = css.clip && css.clip !== 'auto' ? css.clip : css['clip-path'];
  if (clip && clip !== 'none') {
    const match = /^(inset|rect)\(([^)]+)\)$/.exec(clip);
    check(match && width && height && !frame.fit && !frame.crop, invalid);
    const parts = match[2]!.trim().split(/[,\s]+/);
    check(parts.length <= 4 && (match[1] === 'inset' || parts.length === 4), invalid);
    const fraction = (value: string, size: number) => value.endsWith('%') ? Number(value.slice(0, -1)) / 100 : (length(value) ?? NaN) / size;
    const top = fraction(parts[0]!, height), left = fraction(parts[3] ?? parts[1] ?? parts[0]!, width);
    const right = fraction(parts[1] ?? parts[0]!, width), bottom = fraction(parts[2] ?? parts[0]!, height);
    frame.crop = [left, top, match[1] === 'inset' ? right : 1 - right, match[1] === 'inset' ? bottom : 1 - bottom];
    frame.width = width * (1 - left - frame.crop[2]);
    frame.height = height * (1 - top - frame.crop[3]);
  }
  return frame;
}
