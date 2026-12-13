import { check, MiB } from '../limits';
import { decodeXml, type Part, related, relationships } from '../opc';
import { pageLabel, type PagePart } from '../pageParts';
import type { Block } from '../rich';
import { child, content, type Element, first, parseXml } from '../tree';
import type { Archive } from '../zip';

function enabled(setting?: Element): boolean {
  return !!setting && !/^(?:off|false|0)$/i.test(setting.attributes['w:val'] ?? '');
}

async function facingPages(zip: Archive, main: Part): Promise<boolean> {
  const path = related(main.rels, 'settings');
  if (path && zip.has(path)) {
    try {
      const root = parseXml(decodeXml(await zip.read(path, MiB)), 24_000);
      return root.name === 'w:settings' && enabled(child(root, 'w:evenAndOddHeaders'));
    } catch { /* An unreadable setting must never enable a dormant header. */ }
  }
  return false;
}

export function hasPageField(p: Element): boolean {
  const code = first(p, 'w:fldSimple')?.attributes['w:instr'] ?? content(first(p, 'w:instrText'));
  return /^\s*(?:PAGE|NUMPAGES|SECTIONPAGES)\b/i.test(code);
}

/** Only the sections in the current body govern what can print. Each of the six
 * slots is inherited separately, even across a section with that slot disabled. */
export async function pageParts(
  zip: Archive, main: Part, body: Element, blocks: (root: Element, owner: Part) => Promise<Block[]>,
): Promise<PagePart[]> {
  const parts: PagePart[] = [], seen = new Set<string>(), slots = new Map<string, string>();
  let even: boolean | undefined, section = 0;
  for (const n of body.children) {
    const props = n.name === 'w:p' ? child(child(n, 'w:pPr'), 'w:sectPr') : n.name === 'w:sectPr' ? n : undefined;
    if (!props) continue;
    section++;
    for (const kind of ['header', 'footer'] as const) {
      for (const entry of props.children) {
        if (entry.name !== 'w:' + kind + 'Reference') continue;
        const key = kind + ':' + entry.attributes['w:type'];
        const rel = main.rels.get(entry.attributes['r:id'] ?? '');
        if (rel?.type === kind && !rel.external && zip.has(rel.target)) slots.set(key, rel.target);
        else slots.delete(key);
      }
      for (const variant of ['first', 'default', 'even']) {
        const path = slots.get(kind + ':' + variant);
        if (!path || seen.has(path)) continue;
        if (variant === 'first' && !enabled(child(props, 'w:titlePg'))) continue;
        if (variant === 'even' && !(even ??= await facingPages(zip, main))) continue;
        seen.add(path);
        parts.push({
          label: pageLabel(kind, variant, section), footer: kind === 'footer',
          async read() {
            const root = parseXml(decodeXml(await zip.read(path, MiB)), 24_000);
            check(root.name === (kind === 'header' ? 'w:hdr' : 'w:ftr'), 'Unexpected Word header or footer.');
            return blocks(root, { root, path, rels: await relationships(zip, path) });
          },
        });
      }
    }
  }
  return parts;
}
