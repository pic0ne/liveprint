import { pageLabel, type PagePart } from '../pageParts';
import type { Block } from '../rich';
import { type Group, isGroup } from './parse';

export const stationery = /^(header|footer)([lrf]?)$/;

/** First-page destinations can be inherited through sections with titlepg switched
 * off. Only top-level, active destinations are eligible, never groups in objects. */
export function pageParts(root: Group, read: (node: Group) => Promise<Block[]>): PagePart[] {
  const slots = new Map<string, Group>(), seen = new Set<Group>();
  const parts: PagePart[] = [];
  let facing = false, first = false, section = 1, hidden = false, deleted = false;
  function collect() {
    for (const kind of ['header', 'footer'] as const) {
      for (const suffix of ['f', '', 'r', 'l']) {
        const node = slots.get(kind + suffix);
        if (!node || seen.has(node)) continue;
        if (suffix === 'f' ? !first : !!suffix !== facing) continue;
        const variant = suffix === 'f' ? 'first' : suffix === 'l' ? 'even' : suffix === 'r' ? 'odd' : 'default';
        seen.add(node);
        parts.push({ label: pageLabel(kind, variant, section), footer: kind === 'footer', read: () => read(node) });
      }
    }
  }
  for (const token of root.items) {
    if (typeof token === 'string') continue;
    if (isGroup(token)) {
      if (!token.optional && !hidden && !deleted && stationery.test(token.kind)) slots.set(token.kind, token);
      continue;
    }
    const on = token.n !== 0;
    switch (token.word) {
      case 'facingp': facing = on; break;
      case 'titlepg': first = on; break;
      case 'sectd': first = false; break;
      case 'sect': collect(); section++; break;
      case 'v': hidden = on; break;
      case 'deleted': deleted = on; break;
      case 'plain': hidden = deleted = false; break;
    }
  }
  collect();
  return parts;
}
