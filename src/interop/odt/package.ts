import type { ImagePath } from '../../images';
import { imageBase64 } from '../assets';
import { visibleImage } from '../placement';
import { CHECK_MATH, type Conversion, EXTERNAL_IMAGE, MISSING_IMAGE } from '../convert';
import { xmlPart } from '../odf';
import { MAX_IMAGE, MiB } from '../limits';
import { readAnnotatedMath } from '../math/annotation';
import { imageDescription, type Inline } from '../rich';
import { child, content, type Element, named } from '../tree';
import type { Archive } from '../zip';
import type { Styles } from './styles';

/** Resolve only package members. Reject external targets even when their basename matches a local file. */
function target(n: Element): string | undefined {
  try {
    const path = decodeURIComponent(n.attributes['xlink:href'] ?? '').replace(/^\.\//, '').replace(/\/$/, '');
    if (path && !/[\\?#:\x00-\x1f]/.test(path) && !path.split('/').some((s) => !s || s === '.' || s === '..')) return path;
  } catch { /* malformed URI */ }
}

/** A formula object commonly has a second draw:image as a preview. Prefer editable math and never run an object. */
export function frames(ctx: Conversion, styles: Styles, zip?: Archive) {
  const { warnings } = ctx;
  const images = new Map<string, ImagePath>();
  const formulas = new Map<string, string>();
  let total = 0;
  return async (frame: Element): Promise<Inline> => {
    const object = child(frame, 'draw:object');
    if (object) {
      try {
        const path = target(object);
        let tex = path && formulas.get(path);
        if (!tex) {
          const math = child(object, 'math') ?? (zip && path && zip.has(path + '/content.xml') ?
            await xmlPart(zip, path + '/content.xml', 512 * 1024) : undefined);
          if (math?.name === 'math') {
            tex = readAnnotatedMath(math);
            if (path) formulas.set(path, tex);
          }
        }
        if (tex && (total += tex.length) <= 2 * MiB) return { math: tex };
      } catch { /* Try the object's preview instead. */ }
      warnings.add(CHECK_MATH);
    }
    const alt = imageDescription(content(child(frame, 'svg:desc')) || content(child(frame, 'svg:title')));
    for (const n of named(frame, 'draw:image')) {
      const path = target(n);
      try {
        const placement = styles.placement(frame);
        const key = JSON.stringify([path, placement]);
        const known = path && images.get(key);
        if (known) return { image: known, alt };
        const embedded = child(n, 'office:binary-data');
        const raw = embedded ? imageBase64(content(embedded)) : path && zip?.has(path) ? await zip.read(path, MAX_IMAGE) : null;
        if (raw) {
          const name = path?.split('/').at(-1) ?? 'image-' + (ctx.assets.images.size + 1);
          const image = await ctx.assets.add(name, await visibleImage(raw, placement));
          if (path) images.set(key, image);
          return { image, alt };
        }
        if (n.attributes['xlink:href'] && !path) warnings.add(EXTERNAL_IMAGE);
      } catch { /* An alternate representation may still work. */ }
    }
    warnings.add(MISSING_IMAGE);
    return { text: alt || (object ? '[Formula unavailable]' : '[Image unavailable]') };
  };
}
