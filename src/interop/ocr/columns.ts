import type { Bytes } from '../../protocol';
import type { Result } from './recognize';
import { boxes, type Word } from './words';
import { onRule, paper } from './rulings';

// Tesseract page segmentation modes. A second reading across a row often recovers isolated digits
// that automatic layout analysis skipped as noise in a mostly empty column.
export type Segmentation = 3 | 4 | 6 | 7 | 8;
const number = (word: Word) => /^[\p{Sc}()+−–-]*\p{N}[\p{N}.,%’'/):−-]*$/u.test(word.text);
const trusted = (word: Word) => word.confidence >= 70;
const words = (tsv: string) => [...boxes(tsv)].filter((box) => box.word);

/** Numbers can be aligned on either edge. Count at most one vote per printed line. */
function inColumn(word: Word, numbers: Word[], needed: number) {
  const ys: number[] = [];
  for (const other of numbers) {
    const delta = word.x - other.x;
    const size = Math.min(word.height, other.height);
    if (Math.abs(other.y - word.y) > size * 42 ||
      Math.min(Math.abs(delta), Math.abs(delta + word.width - other.width)) > size * 0.6 ||
      ys.some((y) => Math.abs(y - other.y) < size)) continue;
    ys.push(other.y);
    if (ys.length === needed) return true;
  }
  return false;
}

/** Require all legible names and amounts to agree in place, even when two rows repeat a value.
 * The unmatched numbers need explicit review, irrespective of individual confidence scores. */
export function extraNumbers(first: Word[], next: Word[]): Set<number> | undefined {
  if (next.length > first.length * 1.5 || next.filter((w) => !trusted(w)).length > first.filter((w) => !trusted(w)).length) return;
  const left = new Set(next.filter(trusted));
  for (const w of first) {
    if (!trusted(w)) continue;
    let match;
    for (const other of left) {
      if (w.text === other.text && Math.abs(w.x - other.x) < w.height && Math.abs(w.y - other.y) < w.height) {
        match = other;
        break;
      }
    }
    if (!match) return;
    left.delete(match);
  }
  if (left.size && [...left].every(number)) return new Set([...left].map((w) => w.row));
}

/** Try a small white-bordered crop in both line and single-word mode. No digit whitelist or
 * arithmetic guesses. Even a strong agreement stays flagged in the review pane. */
async function readCell(page: ImageBitmap, word: Word, read: (bytes: Bytes, mode: Segmentation) => Result) {
  const pad = 10;
  const canvas = new OffscreenCanvas(1, 1);
  try {
    const context = canvas.getContext('2d')!;
    let seen;
    const agreed = new Set<number>();
    // The ink boxes can be several times the trained character size. Try two normalized
    // sizes as well. A confident disagreement from either segmentation vetoes the change.
    for (const height of new Set([word.height, 32, 40])) {
      const width = Math.max(1, Math.round(word.width * height / word.height));
      canvas.width = width + 2 * pad;
      canvas.height = height + 2 * pad;
      context.fillStyle = 'white';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(page, word.x, word.y, word.width, word.height, pad, pad, width, height);
      const bytes = new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
      const line = read(bytes, 7), single = read(bytes, 8);
      for (const [mode, result] of [line, single].entries()) {
        if (result.confidence < 85) continue;
        if (!/^\p{N}{1,8}$/u.test(result.text) || seen && seen !== result.text) return;
        seen = result.text;
        agreed.add(mode);
      }
      if (agreed.size === 2) return seen;
    }
  } finally { canvas.width = 0; }
}

export async function readColumns(first: Result, bytes: Bytes, read: (bytes: Bytes, mode: Segmentation) => Result): Promise<Result> {
  if (first.confidence < 50 || first.tsv.length > 500_000 || !/\p{N}/u.test(first.text)) return first;
  const tokens = words(first.tsv);
  const numbers = tokens.filter((w) => trusted(w) && number(w));
  if (tokens.length > 4000 || !numbers.slice(0, 128).some((w) => inColumn(w, numbers, 3))) return first;
  const page = await createImageBitmap(new Blob([bytes]));
  try {
    const cleaned = await paper(page);
    const base = cleaned ? tokens.filter((w) => !/^[|¦]$/.test(w.text) || !onRule(cleaned.grids, w)) : tokens;
    let result = first;
    const across = read(cleaned?.bytes ?? bytes, 4);
    if (across.confidence >= first.confidence - 2 && across.tsv.length <= 500_000) {
      const added = extraNumbers(base, words(across.tsv));
      if (added) result = { ...across, added };
    }
    result.grids = cleaned?.grids;
    const candidates = words(result.tsv).filter((w) => !trusted(w) && /^\p{L}{1,4}$/u.test(w.text) && w.width <= w.height * 5 &&
      w.width < 512 && w.height < 192 && inColumn(w, numbers, 3)).slice(0, 12);
    for (const word of candidates) {
      const reading = await readCell(page, word, read);
      if (reading) (result.rechecked ??= new Map()).set(word.row, reading);
    }
    return result;
  } finally { page.close(); }
}
