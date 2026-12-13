import { expect, test } from 'vitest';
import { matchPairs, matchRuns } from './diff';

const codes = (s: string) => [...s].map((c) => c.codePointAt(0)!);
const pairs = (a: string, b: string) => matchPairs(codes(a), codes(b));

test('equal, empty and disjoint sequences', () => {
  expect(pairs('abc', 'abc')).toEqual([0, 0, 1, 1, 2, 2]);
  expect(pairs('', 'abc')).toEqual([]);
  expect(pairs('abc', '')).toEqual([]);
  expect(pairs('abc', 'xyz')).toEqual([]);
});

test('insertions on either side keep the rest paired', () => {
  expect(pairs('ab12cd', 'abcd')).toEqual([0, 0, 1, 1, 4, 2, 5, 3]);
  expect(pairs('abcd', 'xabycdz')).toEqual([0, 1, 1, 2, 2, 4, 3, 5]);
});

test('one continuous match stays compact even on a full book', () => {
  const text = new Uint32Array(1_200_000).fill(42);
  expect(matchRuns(text, text)).toEqual([{ a: 0, b: 0, length: text.length }]);
});

test('unrelated layouts still pair shared paragraphs on both sides of long generated material', () => {
  const left = 'Well known words from a long chapter';
  const right = 'The next sentence in the book';
  const a = 'head' + '1'.repeat(2100) + left + '2'.repeat(2900) + right + '3'.repeat(4100) + 'tail';
  const b = 'head' + '4'.repeat(5800) + left + '5'.repeat(2500) + right + '6'.repeat(800) + 'tail';
  const matches = matchRuns(codes(a), codes(b));
  expect(matches.map((m) => a.slice(m.a, m.a + m.length))).toEqual(['head', left, right, 'tail']);
  expect(matches.map((m) => b.slice(m.b, m.b + m.length))).toEqual(['head', left, right, 'tail']);
});

test('many unrelated blocks and repeated page labels keep verified stretches in reading order', () => {
  const sections = Array.from({ length: 240 }, (_, i) => `Line at ${1000 + i} with more useful text here`);
  const a = sections.map((s, i) => s + 'AB'.repeat(i + 1)).join('');
  const b = sections.map((s, i) => s + 'CD'.repeat(i + 1)).join('');
  const matches = matchRuns(codes(a), codes(b));
  expect(matches.map((m) => a.slice(m.a, m.a + m.length))).toEqual(sections);
  expect(matches.map((m) => b.slice(m.b, m.b + m.length))).toEqual(sections);
});

test('a running title matching a later chapter does not skip the intervening pages', () => {
  const title = 'The rainy day in April';
  const body = Array.from({ length: 60 }, (_, i) => `Ch. ${1423 + i} A short abstract ${i}`).join('');
  const a = 'X'.repeat(2400) + body + '1'.repeat(5000) + title + '2'.repeat(2000);
  const b = title + '3'.repeat(2600) + body + '4'.repeat(7000);
  const matches = matchRuns(codes(a), codes(b));
  expect(matches.some((m) => a.slice(m.a, m.a + m.length) === body && b.slice(m.b, m.b + m.length) === body)).toBe(true);
});

function lcsLength(a: number[], b: number[]): number {
  let row = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    const next = [0];
    for (let j = 0; j < b.length; j++) next.push(x === b[j] ? row[j]! + 1 : Math.max(row[j + 1]!, next[j]!));
    row = next;
  }
  return row[b.length]!;
}

test('500 seeded random pairs: always a common subsequence, always a longest one', () => {
  let seed = 7;
  const random = (n: number) => Math.floor(((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * n);
  const failures: string[] = [];
  for (let t = 0; t < 500; t++) {
    const a = Array.from({ length: random(40) }, () => random(4));
    const b = random(2) ? Array.from({ length: random(40) }, () => random(4)) : a.filter(() => random(5) > 0).flatMap((x) => (random(6) ? [x] : [x, 9]));
    const out = matchPairs(a, b);
    const valid = out.every((v, i) => (i % 2 === 0 ? a[v] === b[out[i + 1]!] && (i === 0 || (v > out[i - 2]! && out[i + 1]! > out[i - 1]!)) : true));
    if (!valid || out.length / 2 !== lcsLength(a, b)) failures.push(`${JSON.stringify(a)} ${JSON.stringify(b)}`);
  }
  expect(failures).toEqual([]);
});
