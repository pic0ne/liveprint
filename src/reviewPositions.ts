import { invertedEffects } from '@codemirror/commands';
import { type ChangeSet, StateEffect, StateField } from '@codemirror/state';

/** A comparison can ask for a wording change, but a typeset run might be generated
 * or span inline markup. Only select a unique literal at the linked character. */
export function exactSelection(line: string, offset: number, phrase: string): number | undefined {
  if (!phrase || phrase.length > 130 || phrase.endsWith('…')) return;
  const first = Math.max(0, offset - phrase.length);
  const at = line.indexOf(phrase, first);
  if (at === -1 || at > offset || at + phrase.length < offset) return;
  const other = line.indexOf(phrase, at + 1);
  return other === -1 || other > offset ? at : undefined;
}

/** Only re-read the current line. If editing has changed its shape, keep the row
 * link and don't guess which cell now corresponds to the printed column. */
export function cellStarts(line: string, count: number): number[] | undefined {
  const starts: number[] = [];
  if (!line.startsWith('|') || !line.trimEnd().endsWith('|')) return;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') { i++; continue; }
    if (line[i] !== '|') continue;
    let start = i + 1;
    while (line[start] === ' ' || line[start] === '\t') start++;
    if (start === line.length) return starts.length === count ? starts : undefined;
    starts.push(start);
  }
}

export function positionIndex(offsets: Uint32Array, cursor: number): number {
  let lo = 0, hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! <= cursor) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - 1);
}

/** Move a block past paragraphs inserted before it. Replacing the block keeps the link at its start. */
function move(offsets: Uint32Array, changes: ChangeSet): Uint32Array {
  const starts = new Map<number, number>();
  changes.iterChanges((from, to, start, end, text) => starts.set(from, from === to && text.lines > 1 ? end : start));
  return offsets.map((position) => starts.get(position) ?? changes.mapPos(position, -1));
}

// Deleting a selection can collapse many links to a single offset. A reverse text change can't separate them
// again, so keep just those links in the editor's undo history. Ordinary insertions store no extra history.
const restore = StateEffect.define<{ index: number; offset: number }[]>({
  map: (links, change) => links.map(({ index, offset }) => ({ index, offset: change.mapPos(offset, -1) })),
});

export const originalPositions = StateField.define<Uint32Array>({
  create: () => new Uint32Array(),
  update(offsets, transaction) {
    if (!transaction.docChanged) return offsets;
    const next = move(offsets, transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(restore)) for (const { index, offset } of effect.value) next[index] = offset;
    }
    return next;
  },
});

const history = invertedEffects.of((transaction) => {
  if (!transaction.docChanged) return [];
  const offsets = transaction.startState.field(originalPositions);
  const touched = new Set<number>();
  transaction.changes.iterChangedRanges((from, to) => {
    if (from === to) return;
    for (let i = positionIndex(offsets, from - 1); i < offsets.length && offsets[i]! <= to; i++) {
      if (offsets[i]! >= from) touched.add(i);
    }
  });
  for (const effect of transaction.effects) {
    if (effect.is(restore)) for (const { index } of effect.value) touched.add(index);
  }
  return touched.size ? [restore.of([...touched].map((index) => ({ index, offset: offsets[index]! })))] : [];
});

/** Only local copies with linked passages or comments pay for the extra history. */
export const reviewPositions = (offsets?: Uint32Array) =>
  offsets?.length ? [originalPositions.init(() => offsets), history] : [];
