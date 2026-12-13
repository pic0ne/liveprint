import { pageLabel, type PagePart } from '../pageParts';
import type { Block } from '../rich';
import { child, type Element, named } from '../tree';

/** The first master is the default only if the opening paragraph or table does
 * not select a different one. Do not expose unused stationery from a template. */
export function pageParts(
  styles: Element | undefined, used: ReadonlySet<string>, read: (node: Element) => Promise<Block[]>,
): PagePart[] {
  const masters = named(child(styles, 'office:master-styles'), 'style:master-page');
  const byName = new Map(masters.map((n) => [n.attributes['style:name'], n]));
  const parts: PagePart[] = [], seen = new Set<Element>();
  for (const selection of used) {
    let master = selection ? byName.get(selection) : masters[0];
    while (master && !seen.has(master)) {
      seen.add(master);
      for (const kind of ['header', 'footer'] as const) {
        for (const variant of ['first', 'default', 'even']) {
          const suffix = variant === 'first' ? '-first' : variant === 'even' ? '-left' : '';
          const item = child(master, 'style:' + kind + suffix);
          if (!item || /^(?:false|0)$/i.test(item.attributes['style:display'] ?? '')) continue;
          parts.push({ label: pageLabel(kind, variant, seen.size), footer: kind === 'footer', read: () => read(item) });
        }
      }
      const next = master.attributes['style:next-style-name'];
      master = next ? byName.get(next) : undefined;
    }
  }
  return parts;
}
