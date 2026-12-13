import { expect, test } from 'vitest';
import { changedAreas, type Word, wordChanges } from '../src/interop/pdf/differences';

test('render differences group neighbouring strokes and bound the edges of a partial tile', () => {
  const width = 73, height = 50;
  const before = new Uint32Array(width * height).fill(0xff011233);
  const after = before.slice();
  expect(changedAreas(before, after, width, height)).toEqual([]);
  after[0] = 0xff011234;
  after[3 * width + 15] = 0xff011232;
  after[6 * width + 21] = 0;
  after[width * height - 1] = 0;
  const diff = changedAreas(before, after, width, height);
  expect(diff).toHaveLength(2);
  expect(diff[0]).toEqual({ x: 0, y: 0, width: 27 / width, height: 8 / height });
  expect(diff[1]!.x + diff[1]!.width).toBe(1);
  expect(diff[1]!.y + diff[1]!.height).toBe(1);
});

const ink = [{ x: 0, y: 0, width: 1, height: 1 }];
const words = (...texts: string[]): Word[] => texts.map((text, i) => ({
  text, box: { x: 0.1 * i, width: 0.08, y: 0.2, height: 0.025 },
}));

test('wording comparison preserves case, accents, ligatures, punctuation and repeated values', () => {
  const a = words('Oﬃce', 'Café', '18.50', 'of', '18.50', 'in', 'León', '.');
  const b = words('Office', 'Cafe\u0301', '28.90', 'of', '18.50', 'in', 'leon', '.');
  const diff = wordChanges(4, a, b, ink);
  expect(diff).toMatchObject([
    { page: 4, before: { text: '18.50', box: { x: 0.2 } }, after: { text: '28.90' } },
    { page: 4, before: { text: 'León' }, after: { text: 'leon' } },
  ]);
  expect(wordChanges(1, a, b, [{ ...ink[0]!, y: 0.6 }])).toEqual([]);
});

test('missing words point to surviving text and long runs do not manufacture a quotation', () => {
  const a = words('予約', '１２', '日は', '不可');
  const b = words('予約', '１２', '日は');
  const removed = wordChanges(2, a, b, ink)[0]!;
  expect(removed.before?.text).toBe('不可');
  expect(removed.after).toEqual({ anchor: true, box: b[2]!.box });
  const added = wordChanges(2, b, a, ink)[0]!;
  expect(added.after?.text).toBe('不可');
  expect(added.before).toEqual(removed.after);
  const huge = wordChanges(2, words('a'), words('w'.repeat(1000)), ink);
  expect(huge[0]?.after?.text).toBe('w'.repeat(128) + '…');
});

test('a whole changing graphic stays one area and noisy pages have bounded navigation', () => {
  const w = 720, h = 860;
  const a = new Uint32Array(w * h), b = a.slice();
  b.fill(0x12345678);
  expect(changedAreas(a, b, w, h)).toEqual(ink);
  b.fill(0);
  for (let x = 0; x < w; x += 32) for (let y = 0; y < h; y += 12) b[x + y * w] = 1;
  expect(changedAreas(a, b, w, h)).toEqual(ink);
});
