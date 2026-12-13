/** Stable Markdown fragments for heading text. Keep the letters, marks and digits of every script. */
const key = (s: string) => s.normalize('NFC').trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');

export interface Anchor {
  number: number;
  slug: string;
}

export function fragment(url: string): string | undefined {
  if (!url.startsWith('#') || url.length > 4096) return;
  try {
    const name = decodeURIComponent(url.slice(1)).normalize('NFC');
    if (name && !/[\p{Cc}]/u.test(name)) return name;
  } catch { /* malformed percent escape */ }
}

/** Count collisions once, even for thousands of repeated headings or headings already ending in “-1”. */
export class Headings<T> {
  readonly #next = new Map<string, number>();
  readonly #byName = new Map<string, Anchor>();
  readonly #byNode = new Map<T, Anchor>();

  add(node: T, label: string): Anchor {
    const number = this.#byNode.size + 1;
    const base = key(label).slice(0, 1000) || 'section-' + number;
    let slug = base, n = this.#next.get(base) ?? 1;
    while (this.#byName.has(slug)) slug = base + '-' + n++;
    this.#next.set(base, n);
    const anchor = { number, slug };
    this.#byName.set(slug, anchor);
    this.#byNode.set(node, anchor);
    return anchor;
  }

  get(node: T): Anchor | undefined {
    return this.#byNode.get(node);
  }

  find(url: string): Anchor | undefined {
    const id = fragment(url);
    if (id) return this.#byName.get(id) ?? this.#byName.get(key(id));
  }
}
