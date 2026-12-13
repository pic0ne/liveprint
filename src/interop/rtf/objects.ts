import type { Bytes } from '../../protocol';
import { type Insets, visibleImage } from '../placement';
import { type Conversion, MISSING_IMAGE } from '../convert';
import { check, MAX_IMAGE } from '../limits';
import { readOfficeMath } from '../math/read';
import { imageDescription, type Inline } from '../rich';
import { type Element, element, literal } from '../tree';
import { control, type Group, groups, textOf } from './parse';

/** Word and Writer serialize the Office Math tree under mmath, often followed by two picture fallbacks. */
export function equation(root: Group): string {
  const convert = (group: Group): Element => {
    const name = 'm:' + group.kind.slice(1);
    const children = groups(group).filter((child) => child.kind.startsWith('m')).map(convert);
    const text = group.items.filter((item) => typeof item === 'string').join('');
    if (name === 'm:r') return element(name, [element('m:t', [literal(text)])]);
    if (name === 'm:t') return element(name, [literal(text)]);
    return element(name, children, { 'm:val': text.trim() });
  };
  const math = groups(root).find((item) => item.kind === 'moMath' || item.kind === 'moMathPara');
  return math ? readOfficeMath(convert(math)) : '';
}

function data(group: Group): Bytes {
  check(control(group, 'pngblip') || control(group, 'jpegblip'), MISSING_IMAGE);
  const bytes = control(group, 'bin')?.data;
  if (bytes) return bytes;
  const hex = group.items.filter((v) => typeof v === 'string').join('').replace(/\s/g, '');
  check(hex.length <= MAX_IMAGE * 2 && !(hex.length % 2) && /^[a-f\d]+$/i.test(hex), MISSING_IMAGE);
  const raw = new Uint8Array(hex.length / 2);
  for (let i = 0; i < raw.length; i++) raw[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return raw;
}

function properties(node: Group | undefined): Map<string, Group> {
  const result = new Map<string, Group>();
  for (const prop of node ? groups(node, 'sp') : []) {
    const name = groups(prop, 'sn')[0], value = groups(prop, 'sv')[0];
    if (name && value) result.set(textOf(name).trim().toLowerCase(), value);
  }
  return result;
}

/** Only a picture frame with its own PNG/JPEG. Never resolve a linked field or execute a drawing or object. */
export async function pictureFrame(group: Group, ctx: Conversion): Promise<Inline | undefined> {
  const shape = groups(group, 'shpinst')[0];
  if (!shape) return;
  const props = properties(shape);
  const type = props.get('shapetype'), pict = props.get('pib'), hidden = props.get('fhidden');
  if (!type || textOf(type) !== '75' || !pict || (hidden && textOf(hidden) !== '0')) return;
  const image = groups(pict, 'pict')[0];
  if (image) return picture(image, ctx, shape);
}

export async function picture(group: Group, ctx: Conversion, shape?: Group): Promise<Inline> {
  const props = new Map([...properties(groups(group, 'picprop')[0]), ...properties(shape)]);
  const value = (name: string) => props.has(name) ? textOf(props.get(name)!).trim() : '';
  const alt = imageDescription(value('wzdescription'));
  try {
    const bytes = data(group);
    const w = control(group, 'picwgoal')?.n ?? 0, h = control(group, 'pichgoal')?.n ?? 0;
    const [l, t, r, b] = ['l', 't', 'r', 'b'].map((side) => control(group, 'piccrop' + side)?.n ?? 0) as Insets;
    check((!l && !r || w > 0) && (!t && !b || h > 0), MISSING_IMAGE);
    const shapeCrop = ['left', 'top', 'right', 'bottom'].map((side) => Number(value('cropfrom' + side)) / 65536) as Insets;
    const cropped = shapeCrop.some((v) => v !== 0);
    check(!cropped || !l && !t && !r && !b, MISSING_IMAGE);
    const edge = (side: string) => shape ? control(shape, 'shp' + side)?.n ?? 0 : 0;
    const flipX = value('ffliph') === '1', flipY = value('fflipv') === '1';
    const angle = Number(value('rotation')) * Math.PI / (180 * 65536);
    const image = await ctx.assets.add('image-' + (ctx.assets.images.size + 1), await visibleImage(bytes, {
      width: shape ? (edge('right') - edge('left')) / 20 : (w - l - r) * (control(group, 'picscalex')?.n ?? 100) / 2000,
      height: shape ? (edge('bottom') - edge('top')) / 20 : (h - t - b) * (control(group, 'picscaley')?.n ?? 100) / 2000,
      crop: cropped ? shapeCrop : [w ? l / w : 0, h ? t / h : 0, w ? r / w : 0, h ? b / h : 0],
      flipX, flipY, angle: flipX === flipY ? angle : -angle,
    }));
    return { image, alt };
  } catch {
    ctx.warnings.add(MISSING_IMAGE);
    return { text: alt || '[Image unavailable]' };
  }
}
