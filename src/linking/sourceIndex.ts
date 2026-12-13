import type { TextPiece } from '../convert/toTypst';
import { matchRuns } from './diff';
import { type Edges, evenEdges } from './edges';
import type { Run } from './runs';

export interface PageRuns {
  /** In pt. */
  width: number;
  height: number;
  runs: Run[];
}

/**
 * Where a Markdown offset renders, in fractions of the page's width and height: a caret at `x` on a line of text, or
 * the whole box of the image whose Markdown holds the offset.
 */
export type Spot =
  | { kind: 'text'; page: number; x: number; y: number; h: number; lineLeft: number; lineRight: number }
  | { kind: 'image'; page: number; x: number; y: number; w: number; h: number };

interface Line {
  page: number;
  /** Everything on the line, a radical's tall stroke included. */
  top: number;
  bottom: number;
  /** The line's longest run, which the spot covers, so one tall glyph does not stretch it. */
  body: Run;
  left: number;
  right: number;
  runs: Placed[];
}

interface LaidOut {
  width: number;
  height: number;
  lines: Line[];
}

interface Placed {
  run: Run;
  line: Line;
  edges?: number[];
  /** Index of the run's first character among all rendered characters. */
  first: number;
}

const FOLDED = new Map<string, string>();
/** Letters and digits only, case-folded and without accents, so quotes, dashes, hyphens and ligatures never differ. */
function fold(char: string): string {
  let out = FOLDED.get(char);
  if (out === undefined) FOLDED.set(char, (out = char.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')));
  return out;
}

/**
 * A run continues the line when it overlaps it at all and does not step back left. A radical or a superscript sits
 * well above its neighbours, and a styled word a hair lower; reading order always starts a new line back at the left.
 */
function continues(line: Line, run: Run): boolean {
  const previous = line.runs[line.runs.length - 1]!.run;
  return Math.min(line.bottom, run.y + run.h) > Math.max(line.top, run.y) && run.x >= previous.x + previous.w - 1;
}

/**
 * Gives each unpaired character on a line the aside offset of the paired character before it on that line, or
 * else of the one after it, when that one is an aside's: the spaces, punctuation and number of a footnote then
 * click through to its definition too.
 */
function spreadAsides(pages: LaidOut[], paired: Uint8Array, asides: Int32Array): void {
  for (const { lines } of pages) {
    for (const { runs } of lines) {
      const last = runs[runs.length - 1]!;
      const [from, to] = [runs[0]!.first, last.first + [...last.run.text].length];
      let previous = -1;
      for (let char = from; char < to; char++) {
        if (paired[char] || asides[char]! >= 0) {
          previous = char;
          continue;
        }
        if (previous >= 0) {
          if (asides[previous]! >= 0) asides[char] = asides[previous]! + 1;
          previous = char;
          continue;
        }
        let next = char + 1;
        while (next < to && !paired[next] && asides[next]! < 0) next++;
        if (next < to && asides[next]! >= 0 && !paired[next]) asides.fill(asides[next]!, char, next);
        char = next - 1;
      }
    }
  }
}

/** Folded letters and digits with their original positions. Preallocate for the
 * text length. Compatibility characters such as ﬃ can take more than one slot. */
class Units {
  #codes: Uint32Array;
  offsets: Uint32Array;
  #length = 0;

  constructor(capacity: number) {
    this.#codes = new Uint32Array(capacity);
    this.offsets = new Uint32Array(capacity);
  }

  get codes(): Uint32Array {
    return this.#codes.subarray(0, this.#length);
  }

  #add(code: number, at: number): void {
    if (this.#length === this.#codes.length) {
      const capacity = this.#length * 2 + 16;
      const codes = new Uint32Array(capacity);
      const offsets = new Uint32Array(capacity);
      codes.set(this.#codes);
      offsets.set(this.offsets);
      this.#codes = codes;
      this.offsets = offsets;
    }
    this.#codes[this.#length] = code;
    this.offsets[this.#length++] = at;
  }

  /** Source positions count UTF-16 code units, preview edges count code points. */
  append(text: string, start: number, source: boolean): number {
    let at = start;
    for (let i = 0; i < text.length; i++, at++) {
      const code = text.codePointAt(i)!;
      if (code < 128) {
        if (code >= 48 && code <= 57) this.#add(code, at);
        else if ((code | 32) >= 97 && (code | 32) <= 122) this.#add(code | 32, at);
      } else {
        for (const unit of fold(String.fromCodePoint(code))) this.#add(unit.codePointAt(0)!, at);
        if (code > 0xffff) {
          i++;
          if (source) at++;
        }
      }
    }
    return at;
  }
}

function units(pieces: TextPiece[]): [Uint32Array, Uint32Array] {
  const buffer = new Units(pieces.reduce((sum, p) => sum + p.text.length, 0));
  for (const { from, text } of pieces) buffer.append(text, from, true);
  return [buffer.codes, buffer.offsets];
}

const gap = (from: number, to: number, at: number) => (at < from ? from - at : at > to ? at - to : 0);

/** Index of the item nearest by `distance`, the last on a tie: where one run ends and the next begins, the next one's first character is the real offset. */
function nearest<T>(items: T[], distance: (item: T) => number): number {
  let best = 0;
  for (let i = 1; i < items.length; i++) if (distance(items[i]!) <= distance(items[best]!)) best = i;
  return best;
}

/**
 * Maps between Markdown offsets and page positions by aligning the rendered text with the Markdown text the
 * converter showed. Both sides fold to letters and digits and a diff pairs them up; every rendered character then
 * has an offset. One the diff left unpaired (a math glyph, a list number, a space) takes its share of the Markdown
 * between its paired neighbours, which is the offset just after the previous one when nothing lies between.
 *
 * Aside pieces print out of the Markdown's order: a footnote at the foot of its page, a heading again in the table of
 * contents. They stay out of that diff, which needs both sides in order. A second diff pairs them with the rendered
 * characters the first left unpaired, and a click on one of those goes to its aside offset.
 */
export class SourceIndex {
  readonly #pages: LaidOut[];
  /** Per rendered character in reading order. */
  readonly #offsets: Int32Array;
  /** Only needed when print order differs from source order, e.g. a wide table in column groups. */
  readonly #sourceOrder?: Uint32Array;
  readonly #paired: Uint8Array;
  /** Per rendered character, the offset of the aside piece it prints, or -1. */
  readonly #asides: Int32Array;
  /** The first rendered character of each aside offset. */
  readonly #asideAt: Map<number, number>;
  readonly #placed: Placed[];
  readonly #measure: Edges;

  private constructor(pages: LaidOut[], offsets: Int32Array, paired: Uint8Array, asides: Int32Array, placed: Placed[], measure: Edges) {
    this.#measure = measure;
    this.#pages = pages;
    this.#offsets = offsets;
    for (let i = 1; i < offsets.length; i++) {
      if (offsets[i]! >= offsets[i - 1]!) continue;
      this.#sourceOrder = Uint32Array.from(offsets, (_, char) => char).sort((a, b) => offsets[a]! - offsets[b]!);
      break;
    }
    this.#paired = paired;
    this.#asides = asides;
    this.#asideAt = new Map();
    for (let char = 0; char < asides.length; char++) {
      const offset = asides[char]!;
      if (offset >= 0 && !this.#asideAt.has(offset)) this.#asideAt.set(offset, char);
    }
    this.#placed = placed;
  }

  static build(pages: PageRuns[], pieces: TextPiece[], edges: Edges = evenEdges): SourceIndex {
    const placedRuns: Placed[] = [];
    let capacity = 0;
    for (const page of pages) for (const run of page.runs) capacity += run.text.length;
    const buffer = new Units(capacity);
    let count = 0;
    const laidOut = pages.map(({ width, height, runs }, page) => {
      const lines: Line[] = [];
      for (const run of runs) {
        let line = lines[lines.length - 1];
        if (line && continues(line, run)) {
          Object.assign(line, {
            top: Math.min(line.top, run.y),
            bottom: Math.max(line.bottom, run.y + run.h),
            left: Math.min(line.left, run.x),
            right: Math.max(line.right, run.x + run.w),
            body: run.text.length > line.body.text.length ? run : line.body,
          });
        } else {
          line = { page, top: run.y, bottom: run.y + run.h, left: run.x, right: run.x + run.w, body: run, runs: [] };
          lines.push(line);
        }
        const placed: Placed = { run, line, first: count };
        line.runs.push(placed);
        placedRuns.push(placed);
        count = buffer.append(run.text, count, false);
      }
      return { width, height, lines };
    });

    const { codes: rendered, offsets: renderedChar } = buffer;
    const [source, sourceOffset] = units(pieces.filter((p) => !p.aside));
    const offsets = new Int32Array(count).fill(-1);
    const paired = new Uint8Array(count);
    for (const { a, b, length } of matchRuns(rendered, source)) {
      for (let i = 0; i < length; i++) {
        const char = renderedChar[a + i]!;
        if (paired[char]) continue;
        paired[char] = 1;
        offsets[char] = sourceOffset[b + i]!;
      }
    }

    const [aside, asideOffset] = units(pieces.filter((p) => p.aside));
    const asides = new Int32Array(aside.length ? count : 0).fill(-1);
    if (aside.length > 0) {
      const left: number[] = [];
      for (let unit = 0; unit < rendered.length; unit++) if (!paired[renderedChar[unit]!]) left.push(unit);
      for (const { a, b, length } of matchRuns(left.map((unit) => rendered[unit]!), aside)) {
        for (let i = 0; i < length; i++) {
          const char = renderedChar[left[a + i]!]!;
          if (asides[char]! < 0) asides[char] = asideOffset[b + i]!;
        }
      }
      spreadAsides(laidOut, paired, asides);
    }
    let previous = -1;
    for (let char = 0; char <= offsets.length; char++) {
      if (char < offsets.length && !paired[char]) continue;
      const start = previous < 0 ? 0 : offsets[previous]! + 1;
      const room = char < offsets.length ? Math.max(0, offsets[char]! - start) : 0;
      const count = char - previous - 1;
      for (let j = 0; j < count; j++) offsets[previous + 1 + j] = start + Math.floor((j * room) / count);
      previous = char;
    }
    return new SourceIndex(laidOut, offsets, paired, asides, placedRuns, edges);
  }

  /** Markdown offset under a point on a page (fractions). Nearest run on the nearest line if the point is between runs. */
  sourceAt(page: number, fx: number, fy: number): number | null {
    const laidOut = this.#pages[page];
    if (!laidOut || laidOut.lines.length === 0) return null;
    const [x, y] = [fx * laidOut.width, fy * laidOut.height];
    const below = Math.min(...laidOut.lines.map((l) => gap(l.top, l.bottom, y)));
    const runs = laidOut.lines.filter((l) => gap(l.top, l.bottom, y) === below).flatMap((l) => l.runs);
    const placed = runs[nearest(runs, ({ run }) => gap(run.x, run.x + run.w, x))]!;
    // Choosing the line and run only needs their boxes. Defer font measurement until
    // we actually need a character boundary in this run, even on a book-length copy.
    const edges = placed.edges ??= this.#measure(placed.run);
    const boundary = nearest(edges, (edge) => Math.abs(edge - x));
    const count = edges.length - 1;
    return boundary < count ? this.#offsetOf(placed.first + boundary) : this.#offsetOf(placed.first + count - 1) + 1;
  }

  #offsetOf(char: number): number {
    const aside = this.#asides[char]!;
    return aside >= 0 ? aside : this.#offsets[char]!;
  }

  /** Where a Markdown offset renders: before the first character at or after it, or right after the one before it. */
  spotOf(offset: number): Spot | null {
    const offsets = this.#offsets;
    if (offsets.length === 0) return null;
    const at = (index: number) => this.#sourceOrder?.[index] ?? index;
    let lo = 0;
    let hi = offsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[at(mid)]! < offset) lo = mid + 1;
      else hi = mid;
    }
    // Of the characters at exactly this offset, a paired one is where it prints: a hyphen the line break added takes the offset of the letter after it.
    for (let i = lo; i < offsets.length && offsets[at(i)] === offset; i++) {
      const char = at(i);
      if (this.#paired[char]) return this.#spot(char, false);
    }
    // Characters an aside prints are not where the text is: the cursor marks them only for Markdown that only an
    // aside prints, such as a footnote's text.
    const asides = this.#asides;
    let before = lo - 1;
    while (before >= 0 && asides[at(before)]! >= 0) before--;
    let after = lo;
    while (after < offsets.length && asides[at(after)]! >= 0) after++;
    if (before >= 0 && offset === offsets[at(before)]! + 1 && (after === offsets.length || offsets[at(after)]! > offset)) {
      return this.#spot(at(before), true);
    }
    const aside = this.#asideAt.get(offset);
    if (aside !== undefined) return this.#spot(aside, false);
    const afterAside = this.#asideAt.get(offset - 1);
    if (afterAside !== undefined) return this.#spot(afterAside, true);
    if (after < offsets.length) return this.#spot(at(after), false);
    return this.#spot(at(before >= 0 ? before : offsets.length - 1), true);
  }

  #spot(char: number, after: boolean): Spot {
    let lo = 0;
    let hi = this.#placed.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (this.#placed[mid]!.first <= char) lo = mid;
      else hi = mid;
    }
    const placed = this.#placed[lo]!;
    const { line, first } = placed;
    const edges = placed.edges ??= this.#measure(placed.run);
    const { width, height } = this.#pages[line.page]!;
    return {
      kind: 'text',
      page: line.page,
      x: edges[char - first + (after ? 1 : 0)]! / width,
      y: line.body.y / height,
      h: line.body.h / height,
      lineLeft: line.left / width,
      lineRight: line.right / width,
    };
  }
}
