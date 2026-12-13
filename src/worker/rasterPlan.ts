import type { PageSize, View } from '../protocol';

/** A page's size in points, as typst lays it out. */
export interface PagePt {
  width: number;
  height: number;
}

/** `key` is typst.ts's cache key for the bitmap the preview shows, undefined when it shows none at this resolution. */
type PageState = { status: 'clean'; key: string } | { status: 'dirty'; key: string | undefined } |
  { status: 'deferred'; key: undefined };

interface Page {
  pt: PagePt;
  state: PageState;
}

export interface RasterJob {
  index: number;
  pixelPerPt: number;
  size: PageSize;
  cacheKey: string | undefined;
}

const MAX_DPR = 2;
/** Pages beyond the visible ones that are drawn before the first message, so a short scroll finds them ready. */
const MARGIN = 1;
// A long book at double density can otherwise keep several gigabytes of canvas backing stores.
// The viewport and its immediate neighbours always win, even on a very large screen.
const CACHE_PIXELS = 16_000_000;
const CACHE_PAGES = 16;

function job({ pt, state }: Page, index: number, view: View): RasterJob {
  const pixelPerPt = (view.widthPx / pt.width) * Math.min(view.dpr, MAX_DPR);
  return {
    index,
    pixelPerPt,
    size: { width: Math.round(pt.width * pixelPerPt), height: Math.round(pt.height * pixelPerPt) },
    cacheKey: state.key,
  };
}

/**
 * Which pages need drawing, and in what order. After a compile every cached page is dirty: only typst.ts can tell
 * whether its content changed, by returning the same cache key. Dirty pages near the viewport go first as
 * one batch, then the rest one at a time, nearest first, so the caller can stop between any two.
 */
export class RasterPlan {
  #view: View | null = null;
  #pages: Page[] = [];

  setDocument(pages: PagePt[]): void {
    this.#pages = pages.map((pt, i) => ({ pt, state: { status: 'dirty', key: this.#pages[i]?.state.key } }));
    this.#window();
  }

  setView(view: View): void {
    const resized = this.#view?.widthPx !== view.widthPx || this.#view.dpr !== view.dpr;
    this.#view = view;
    if (resized) for (const page of this.#pages) page.state = { status: 'dirty', key: undefined };
    this.#window();
  }

  #window(): void {
    const view = this.#view, count = this.#pages.length;
    if (!view || !count) return;
    const cost = (i: number) => {
      const { width, height } = job(this.#pages[i]!, i, view).size;
      return width * height;
    };
    const first = Math.max(0, Math.min(view.visible.first, count - 1));
    const last = Math.max(first, Math.min(view.visible.last, count - 1));
    let start = Math.max(0, first - MARGIN), end = Math.min(count - 1, last + MARGIN);
    let remaining = CACHE_PIXELS;
    for (let i = start; i <= end; i++) remaining -= cost(i);
    // Prefetch equally on both sides, preferring forward motion. At either end keep the spare pages.
    while ((start || end < count - 1) && end - start + 1 < CACHE_PAGES) {
      const after = !start || end < count - 1 && end - last <= first - start;
      remaining -= cost(after ? end + 1 : start - 1);
      if (remaining < 0) break;
      if (after) end++;
      else start--;
    }
    for (const [i, page] of this.#pages.entries()) {
      if (i < start || i > end) {
        if (page.state.status !== 'deferred') page.state = { status: 'deferred', key: undefined };
      } else if (page.state.status === 'deferred') page.state = { status: 'dirty', key: undefined };
    }
  }

  get sizes(): PageSize[] {
    const view = this.#view;
    return view ? this.#pages.map((page, i) => {
      const size = job(page, i, view).size;
      if (page.state.status === 'deferred') size.deferred = true;
      return size;
    }) : [];
  }

  /** Nothing is left to draw until the next compile or view. Without a view nothing can be drawn. */
  get final(): boolean {
    return !this.#view || this.#pages.every((page) => page.state.status !== 'dirty');
  }

  /** The dirty pages within a page of the viewport, or else the single dirty page nearest to it, ties going to the later page. */
  nextBatch(): RasterJob[] {
    const view = this.#view;
    if (!view) return [];
    const { first, last } = view.visible;
    const dirty = this.#pages.flatMap((page, i) => (page.state.status === 'dirty' ? [job(page, i, view)] : []));
    const near = dirty.filter(({ index }) => index >= first - MARGIN && index <= last + MARGIN);
    if (near.length > 0) return near;
    const distance = ({ index }: RasterJob) => (index < first ? first - index : index - last);
    const nearest = dirty.reduce<RasterJob | undefined>((best, j) => (best && distance(best) < distance(j) ? best : j), undefined);
    return nearest ? [nearest] : [];
  }

  drawn(index: number, key: string): void {
    const page = this.#pages[index];
    if (page) page.state = { status: 'clean', key };
  }
}
