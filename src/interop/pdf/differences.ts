import { matchRuns } from '../../linking/diff';
import type { Box } from './geometry';
import { bounds, right, bottom } from './geometry';

export interface Focus {
  box: Box;
  /** A missing phrase points to the nearest surviving word. */
  anchor?: boolean;
  text?: string;
}
export interface Difference {
  page: number;
  before?: Focus;
  after?: Focus;
  note?: string;
}

const WHOLE = { x: 0, y: 0, width: 1, height: 1 };
export function pageDifference(page: number, before: boolean, after: boolean, note: string): Difference {
  return { page, before: before ? { box: WHOLE } : undefined, after: after ? { box: WHOLE } : undefined, note };
}

/** Compare every rendered pixel, grouping nearby marks into navigable regions.
 * Keep the working set proportional to page resolution, even for noisy photographs. */
export function changedAreas(a: Uint32Array, b: Uint32Array, width: number, height: number): Box[] {
  const dx = 9, dy = 4;
  const cols = Math.ceil(width / dx), rows = Math.ceil(height / dy);
  const grid = new Uint8Array(cols * rows);
  let count = 0;
  for (let y = 0; y < height; y++) {
    const row = Math.floor(y / dy) * cols;
    for (let x = 0, i = y * width; x < width; x++, i++) {
      if (a[i] !== b[i]) {
        grid[row + Math.floor(x / dx)] = 1;
        count++;
      }
    }
  }
  if (!count) return [];
  const todo = new Uint32Array(grid.length);
  const areas: Box[] = [];
  for (let i = 0; i < grid.length; i++) {
    if (!grid[i]) continue;
    let x1 = cols, x2 = 0, y1 = rows, y2 = 0;
    todo[0] = i;
    grid[i] = 0;
    for (let n = 1; n;) {
      const current = todo[--n]!;
      const cx = current % cols, cy = Math.floor(current / cols);
      x1 = Math.min(cx, x1);
      x2 = Math.max(cx, x2);
      y1 = Math.min(cy, y1);
      y2 = Math.max(cy, y2);
      for (let y = Math.max(0, cy - 1); y <= Math.min(rows - 1, cy + 1); y++) {
        for (let x = Math.max(0, cx - 2); x <= Math.min(cols - 1, cx + 2); x++) {
          const index = y * cols + x;
          if (!grid[index]) continue;
          grid[index] = 0;
          todo[n++] = index;
        }
      }
    }
    const x = x1 * dx / width, y = y1 * dy / height;
    areas.push({ x, y, width: Math.min(1, (x2 + 1) * dx / width) - x, height: Math.min(1, (y2 + 1) * dy / height) - y });
    if (areas.length > 64) return [WHOLE];
  }
  return areas;
}

export interface Word {
  text: string;
  box: Box;
}

function excerpt(words: Word[], start: number, end: number): Focus | undefined {
  if (start === end) {
    const nearby = words[start] ?? words[start - 1];
    if (!nearby) return;
    return { box: nearby.box, anchor: true };
  }
  const span = words.slice(start, end);
  const sample = span.slice(0, 40).map((word) => word.text).join(' ').replace(/\s+([,.;:!?，。])/gu, '$1');
  return {
    box: bounds(span.map((word) => word.box)),
    text: sample.length > 130 || span.length > 40 ? sample.slice(0, 128) + '…' : sample,
  };
}

/** Differences are in the inferred text of visibly changed pages. No raw HTML, metadata,
 * formulas from attachments or unprinted Markdown fields take part in the comparison. */
export function wordChanges(page: number, a: Word[], b: Word[], ink: Box[]): Difference[] {
  const vocabulary = new Map<string, number>();
  const sequence = (words: Word[]) => Uint32Array.from(words, ({ text }) => {
    const key = text.normalize('NFKC');
    if (!vocabulary.has(key)) vocabulary.set(key, vocabulary.size);
    return vocabulary.get(key)!;
  });
  const changed = (word: Word) => ink.some((area) => word.box.x < right(area) && right(word.box) > area.x &&
    word.box.y < bottom(area) && bottom(word.box) > area.y);
  const runs = matchRuns(sequence(a), sequence(b));
  const result: Difference[] = [];
  let i = 0, j = 0;
  for (const match of [...runs, { a: a.length, b: b.length, length: 0 }]) {
    if (i !== match.a || j !== match.b) {
      // A reordered text layer alone is not a visible change.
      if ((i === match.a || a.slice(i, match.a).some(changed)) && (j === match.b || b.slice(j, match.b).some(changed))) {
        result.push({ page, before: excerpt(a, i, match.a), after: excerpt(b, j, match.b) });
        if (result.length > 64) return [pageDifference(page, true, true, 'Many words changed on this page.')];
      }
    }
    i = match.a + match.length;
    j = match.b + match.length;
  }
  return result;
}
