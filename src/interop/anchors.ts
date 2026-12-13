import { fragment, Headings } from '../markdown/anchors';
import { type Block, type Inline, plain, type RichDocument, safeLink, visitInlines } from './rich';

export const CHECK_LINK = 'Some links could not be kept safely. Their visible text was preserved.';

export function headingsOf(doc: RichDocument) {
  const anchors = new Headings<Block>();
  for (const b of doc.blocks) if (b.kind === 'paragraph' && b.level) anchors.add(b, plain(b.content));
  return anchors;
}

/** Resolve local links before publishing. A generated ID avoids format-specific limits on bookmark names. */
export function linkTo(href: string | undefined, anchors: Headings<Block>, warnings: Set<string>, prefix: string) {
  const link = safeLink(href);
  if (!link?.startsWith('#')) return link;
  const target = anchors.find(link);
  if (!target) warnings.add(CHECK_LINK);
  else return '#' + prefix + target.number;
}

/** Rewrite incoming IDs after conversion, when headings have their final Markdown text and order. */
export class Bookmarks {
  readonly #targets = new Map<string, Block>();
  set(block: Block, name?: string) {
    if (!name || name.length > 4096) return;
    const id = name.normalize('NFC');
    if (!this.#targets.has(id)) this.#targets.set(id, block);
  }

  resolve(doc: RichDocument, warnings: Set<string>) {
    let anchors: Headings<Block> | undefined;
    const update = (runs: Inline[]) => {
      for (const item of runs) {
        const url = item.href;
        if (!url?.startsWith('#')) continue;
        anchors ??= headingsOf(doc);
        const id = fragment(url);
        const block = id && this.#targets.get(id);
        const target = block ? anchors.get(block) : anchors.find(url);
        if (!target) warnings.add(CHECK_LINK);
        item.href = target && '#' + target.slug;
      }
    };
    visitInlines(doc.blocks, update);
    for (const blocks of doc.notes.values()) visitInlines(blocks, update);
  }
}
