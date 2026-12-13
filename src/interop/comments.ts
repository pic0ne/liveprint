import type { Converted } from './convert';
import { type Inline, markdown, type RichDocument, visitInlines } from './rich';

const limit = 300;
const anchors = Symbol('comment links');
type Target = Inline & { [anchors]?: number[] };

interface Reference {
  index: number;
  message?: string;
  referenced?: boolean;
  invalid?: boolean;
  started?: boolean;
}

/** Only an explicit reference in visible content can bring a comment into local review.
 * In particular, never enumerate all the content of a comments part into the editor. */
export class Comments {
  readonly #refs = new Map<string, Reference>();
  readonly #waiting = new Set<number>();
  #overflow = false;

  #ref(id?: string): Reference | undefined {
    if (!id || id.length > 256) return;
    let item = this.#refs.get(id);
    if (!item) {
      if (this.#refs.size >= limit) { this.#overflow = true; return; }
      item = { index: this.#refs.size };
      this.#refs.set(id, item);
    }
    return item;
  }

  start(id?: string): void {
    const item = this.#ref(id);
    if (!item) return;
    if (item.started) item.invalid = true;
    item.started = true;
    this.#waiting.add(item.index);
  }

  end(id?: string): void {
    const item = id && this.#refs.get(id);
    if (item) this.#waiting.delete(item.index);
  }

  reference(id?: string): void {
    const item = this.#ref(id);
    if (item) item.referenced = true;
  }

  get size(): number { return this.#refs.size; }
  wants(id?: string): boolean { return !!id && !!this.#refs.get(id)?.referenced; }

  message(id: string | undefined, value: string): void {
    const item = id ? this.#refs.get(id) : undefined;
    if (!item?.referenced) return;
    if (item.message !== undefined) item.invalid = true;
    const message = value.slice(0, 2000).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim();
    item.message = message && (value.length > 2000 ? message + '…' : message);
  }

  /** Store only ordinal numbers on the first visible run. Spread copies made by trimInline keep them. */
  track(run: Target): void {
    if (!this.#waiting.size || !('text' in run) || !run.text.trim()) return;
    run[anchors] = [...this.#waiting];
    this.#waiting.clear();
  }

  finish(doc: RichDocument, copy: Converted): Converted {
    if (this.#overflow) copy.notes.push(`Review is limited to ${limit} comments. Check the original for more.`);
    const entries = [...this.#refs.values()].filter((item) => item.referenced && !item.invalid && item.message);
    if (!entries.length) return copy;
    const positions = offsets(doc, copy.text);
    copy.comments = entries.map(({ message, index }) => ({ message: message!, offset: positions.get(index) }))
      .sort((a, b) => (a.offset ?? Infinity) - (b.offset ?? Infinity));
    return copy;
  }
}

/** Instrument a second, private render so repeated phrases, escaping, nested lists and tables
 * get exact UTF-16 offsets. Never splice reviewer data into Markdown. Accept links only when
 * removing the position markers gives the uninstrumented publication byte for byte. */
function offsets(doc: RichDocument, text: string): Map<number, number> {
  const links = new Map<number, number>();
  const marker = /\ue000(\d{1,3})\ue001/g;
  if (marker.test(text)) return links;
  const originals = new Map<Inline & { text: string }, string>();
  let marked: string;
  try {
    visitInlines(doc.blocks, (runs) => {
      for (const run of runs as Target[]) {
        const ids = run[anchors];
        if (!ids || !('text' in run) || originals.has(run)) continue;
        originals.set(run, run.text);
        const point = ids.map((id) => '\ue000' + id + '\ue001').join('');
        run.text = run.text.replace(/\S/, point + '$&');
      }
    });
    if (!originals.size) return links;
    marked = markdown(doc);
  } finally { for (const [run, original] of originals) run.text = original; }

  let added = 0;
  const duplicates = new Set<number>();
  const plain = marked.replace(marker, (match, id, index) => {
    const key = Number(id);
    if (links.has(key)) duplicates.add(key);
    links.set(key, index - added);
    added += match.length;
    return '';
  });
  for (const key of duplicates) links.delete(key);
  if (plain !== text) links.clear();
  return links;
}
