import { check } from '../limits';
import { COMPLEX } from '../tree';

export { column, COLUMNS, nameOf, type Range, rangeOf, ROWS } from './address';

export function lowerBound(values: number[], value: number) {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Fold overlapping bands once. Large hidden runs must never cause a range-sized allocation. */
export class Hidden {
  #bands: [number, number][] = [];
  #starts: number[] = [];
  #ends: number[] = [];

  add(from: number, to: number) {
    check(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from > 0 && to >= from, COMPLEX);
    this.#bands.push([from, to]);
  }

  #prepare() {
    if (!this.#bands.length) return;
    this.#bands.sort(([a], [b]) => a - b);
    for (const [a, b] of this.#bands) {
      const i = this.#ends.length - 1;
      if (i >= 0 && a <= this.#ends[i]! + 1) this.#ends[i] = Math.max(this.#ends[i]!, b);
      else { this.#starts.push(a); this.#ends.push(b); }
    }
    this.#bands = [];
  }

  first(at: number) {
    this.#prepare();
    const i = lowerBound(this.#ends, at);
    return this.#starts[i]! <= at ? this.#ends[i]! + 1 : at;
  }

  last(at: number) {
    this.#prepare();
    const i = lowerBound(this.#ends, at);
    return this.#starts[i]! <= at ? this.#starts[i]! - 1 : at;
  }

  visible(start: number, end: number, limit: number) {
    const values: number[] = [];
    for (let at = this.first(start); at <= end; at = this.first(at + 1)) {
      check(values.length < limit, LARGE);
      values.push(at);
    }
    return values;
  }
}

export const LARGE = 'Choose a smaller range with at most 10,000 rows, 256 columns and 100,000 cells.';
