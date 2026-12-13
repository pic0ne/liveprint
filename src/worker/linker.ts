import type { TextPiece } from '../convert/toTypst';
import type { Fit, Fitter } from '../linking/edges';
import { type ImageBox, imageAt, imageOf } from '../linking/imageBoxes';
import { LAYER_ADVANCE, parseRuns, type Run } from '../linking/runs';
import { type PageRuns, SourceIndex, type Spot } from '../linking/sourceIndex';
import type { PageRange, TextPage } from '../protocol';
import type { PageRaster } from './raster';

type PageText = Pick<PageRaster, 'pages' | 'pageKey' | 'semantics'>;

export interface Linked {
  index: SourceIndex;
  pages: PageRuns[];
  images: ImageBox[];
}

/** The Markdown offset under a point on a page, in fractions: inside an image's `![`, or else from the text. */
export function sourceAt({ index, pages, images }: Linked, page: number, fx: number, fy: number): number | null {
  const size = pages[page];
  const image = size && imageAt(images, page, fx * size.width, fy * size.height);
  return image ? image.from + 2 : index.sourceAt(page, fx, fy);
}

/** Where a Markdown offset renders: the image whose Markdown holds it, or else its place in the text. */
export function spotOf({ index, pages, images }: Linked, offset: number): Spot | null {
  const image = imageOf(images, offset);
  const size = image && pages[image.page];
  if (!image || !size) return index.spotOf(offset);
  const { page, x, y, w, h } = image;
  return { kind: 'image', page, x: x / size.width, y: y / size.height, w: w / size.width, h: h / size.height };
}

/**
 * The source index of the document the raster holds, built when a linking request first needs it after a compile.
 * A page whose typst.ts cache key is unchanged keeps its runs and their fits, so typing on one page re-reads only
 * that page's text layer.
 */
export class Linker {
  readonly #raster: PageText;
  /** A run belongs to one page's cache key, and so to one theme, so it is fitted once. */
  readonly #fits = new WeakMap<Run, Fit>();
  #fitter: Fitter = () => ({ face: null, spacing: 0, scale: 1, edges: [] });
  #pieces: TextPiece[] = [];
  #images: () => Promise<ImageBox[]> = async () => [];
  #linked: Linked | null = null;
  #runs = new Map<string, Run[]>();
  /** Keys read during the last interrupted pass. Bound this to one attempt. */
  #partial = new Map<string, Run[]>();
  /** Each page's runs as the preview's text layer last got them. */
  #posted: { runs: Run[]; estimated: boolean }[] = [];
  readonly #pending = new Set<number>();
  #visible: PageRange = { first: 0, last: 0 };

  set visible(range: PageRange) {
    this.#visible = range;
    if (!this.#linked) return;
    for (let i = range.first - 1; i <= range.last + 1; i++) {
      if (this.#posted[i]?.estimated) this.#pending.add(i);
    }
  }

  constructor(raster: PageText) {
    this.#raster = raster;
  }

  /** The Markdown text of the document just merged into the raster, how to fit its runs, and where its images are. */
  setDocument(pieces: TextPiece[], fitter: Fitter, images: () => Promise<ImageBox[]>): void {
    this.#pieces = pieces;
    this.#images = images;
    this.#fitter = fitter;
    this.#linked = null;
    this.#pending.clear();
    this.#posted.length = Math.min(this.#posted.length, this.#raster.pages.length);
  }

  #fit(run: Run): Fit {
    let fit = this.#fits.get(run);
    if (!fit) this.#fits.set(run, (fit = this.#fitter(run)));
    return fit;
  }

  #layerFit(run: Run): Omit<Fit, 'edges'> {
    const { face, spacing, scale } = this.#fit(run);
    return { face, spacing, scale };
  }

  /** Fit the visible pages first, then yield to the mailbox between small batches.
   * Never mark a page as sent until this batch includes it. A new compile can interrupt a pass. */
  textChanges(): TextPage[] {
    const changed: TextPage[] = [];
    if (!this.#linked || !this.#pending.size) return changed;
    const { pages } = this.#linked;
    const { first, last } = this.#visible;
    const add = (index: number) => {
      if (!this.#pending.delete(index)) return;
      const { width, height, runs } = pages[index]!;
      // Outside the viewport a transparent line only needs to be searchable. Its
      // exact text and bounding box are already known. Fit individual characters
      // as it approaches the viewport. Clicks always use the precise fit.
      const estimated = pages.length > 16 && (index < first - 1 || index > last + 1);
      if (estimated && this.#posted[index]?.runs === runs) return;
      const layer = estimated ? runs.map((run) => ({
        ...run, face: null, spacing: 0, scale: run.w / (Math.max(1, run.text.length) * LAYER_ADVANCE * run.h),
      })) : runs.map((run) => ({ ...run, ...this.#layerFit(run) }));
      changed.push({ index, width, height, runs: layer, estimated });
      this.#posted[index] = { runs, estimated };
    };
    const until = performance.now() + 6;
    for (let i = first; i <= last && i < pages.length; i++) add(i);
    add(first - 1);
    add(last + 1);
    for (const index of this.#pending) {
      if (pages.length > 8 && (changed.length >= 16 || (changed.length && performance.now() >= until))) break;
      add(index);
    }
    return changed;
  }

  async linked(shouldDefer?: () => Promise<boolean>): Promise<Linked | undefined> {
    if (this.#linked) return this.#linked;
    const runs = new Map<string, Run[]>();
    const pages: PageRuns[] = [];
    const sizes = this.#raster.pages;
    let until = performance.now() + 12;
    for (const [i, { width, height }] of sizes.entries()) {
      const key = await this.#raster.pageKey(i);
      const pageRuns = runs.get(key) ?? this.#runs.get(key) ?? this.#partial.get(key) ?? parseRuns(await this.#raster.semantics(i));
      runs.set(key, pageRuns);
      pages.push({ width, height, runs: pageRuns });
      if (shouldDefer && sizes.length > 16 && (performance.now() >= until || i === sizes.length - 1)) {
        if (await shouldDefer()) {
          this.#partial = runs;
          return;
        }
        until = performance.now() + 12;
      }
    }
    this.#partial.clear();
    this.#runs = runs;
    const images = await this.#images().catch(() => []);
    const index = SourceIndex.build(pages, this.#pieces, (run) => this.#fit(run).edges);
    const { first, last } = this.#visible;
    for (let i = 0; i < pages.length; i++) {
      const posted = this.#posted[i];
      if (pages[i]!.runs !== posted?.runs || (posted.estimated && (pages.length <= 16 || i >= first - 1 && i <= last + 1))) this.#pending.add(i);
    }
    return (this.#linked = { index, pages, images });
  }
}
