import { describe, expect, test } from 'vitest';
import { evenEdges, fitRuns } from './edges';
import type { Run } from './runs';
import { SourceIndex } from './sourceIndex';

// Pages are 100 pt square and runs 5 pt per character, so fractions read as pt / 100.
const run = (text: string, x: number, y: number): Run => ({ text, x, y, w: 5 * [...text].length, h: 10 });
const index = (runs: Run[], pieces: { from: number; text: string; aside?: true }[]) => SourceIndex.build([{ width: 100, height: 100, runs }], pieces);
const spot = (page: number, x: number, y: number, h: number, lineLeft: number, lineRight: number) => ({ kind: 'text', page, x, y, h, lineLeft, lineRight });

describe('SourceIndex', () => {
  test('folded ligatures can expand beyond the input buffer and astral offsets still count UTF-16', () => {
    const text = 'ﬃ'.repeat(60) + '𐐀' + '名';
    const linked = index([run(text, 0, 10)], [{ from: 0, text }]);
    expect(linked.sourceAt(0, 2.85, 0.1)).toBe(57);
    expect(linked.sourceAt(0, 3.05, 0.1)).toBe(62);
    expect(linked.spotOf(62)?.x).toBe(3.05);
  });
  test('measures only runs actually queried, sharing measurements between clicks and cursor moves', () => {
    const measured: string[] = [];
    const runs = [run('hello', 10, 10), run('world', 10, 25)];
    const page = SourceIndex.build([{ width: 100, height: 100, runs }], [{ from: 0, text: 'hello world' }], (item) => {
      measured.push(item.text);
      return evenEdges(item);
    });
    expect(measured).toEqual([]);
    expect(page.spotOf(7)).toEqual(spot(0, 0.15, 0.25, 0.1, 0.1, 0.35));
    expect(page.sourceAt(0, 0.15, 0.3)).toBe(7);
    expect(measured).toEqual(['world']);
    expect(page.sourceAt(0, 0.15, 0.15)).toBe(1);
    expect(measured).toEqual(['world', 'hello']);
  });
  test('a plain line', () => {
    const plain = index([run('hello world', 10, 10)], [{ from: 0, text: 'hello world' }]);
    expect(plain.sourceAt(0, 0.41, 0.15)).toBe(6);
    expect(plain.sourceAt(0, 0.99, 0.95)).toBe(11);
    expect(plain.spotOf(6)).toEqual(spot(0, 0.4, 0.1, 0.1, 0.1, 0.65));
    expect(plain.spotOf(11)).toEqual(spot(0, 0.65, 0.1, 0.1, 0.1, 0.65));
  });

  test('a line split by an emphasised word, which sits a hair lower', () => {
    // a *bc* d
    const split = index([run('a ', 10, 10), run('bc', 20, 10.2), run(' d', 30, 10)], [{ from: 0, text: 'a ' }, { from: 3, text: 'bc' }, { from: 6, text: ' d' }]);
    expect(split.spotOf(3)).toEqual(spot(0, 0.2, 0.1, 0.1, 0.1, 0.4));
    expect(split.spotOf(2)!.x).toBe(0.2);
    expect(split.spotOf(4)!.x).toBe(0.25);
    expect(split.spotOf(7)!.x).toBe(0.35);
    expect(split.sourceAt(0, 0.21, 0.15)).toBe(3);
    expect(split.sourceAt(0, 0.36, 0.15)).toBe(7);
  });

  test('a letter stays in its word when a line the Markdown lacks has the same letter', () => {
    // Front matter `author: [aa, Quist]` prints "aa and Quist", then a date the Markdown writes another way.
    const front = index(
      [run('aa and Quist', 0, 0), run('October', 0, 20), run('field', 0, 40)],
      [{ from: 0, text: 'aa' }, { from: 4, text: 'Quist' }, { from: 20, text: 'field' }],
    );
    expect(front.spotOf(8)).toEqual(spot(0, 0.55, 0, 0.1, 0, 0.6));
  });

  test('hyphenation across two lines', () => {
    const hyphenated = index([run('type-', 10, 10), run('setting is', 10, 24)], [{ from: 0, text: 'typesetting is' }]);
    expect(hyphenated.spotOf(4)).toEqual(spot(0, 0.1, 0.24, 0.1, 0.1, 0.6));
    expect(hyphenated.spotOf(3)).toEqual(spot(0, 0.25, 0.1, 0.1, 0.1, 0.35));
    expect(hyphenated.sourceAt(0, 0.16, 0.28)).toBe(5);
    expect(hyphenated.sourceAt(0, 0.31, 0.12)).toBe(4);
  });

  test('smart quotes take the place of the straight ones', () => {
    const quoted = index([run('say “hi”', 0, 0)], [{ from: 0, text: 'say "hi"' }]);
    expect(quoted.spotOf(5)!.x).toBe(0.25);
    expect(quoted.sourceAt(0, 0.2, 0.05)).toBe(4);
    expect(quoted.sourceAt(0, 0.4, 0.05)).toBe(8);
  });

  test('a table row is one line across its cells', () => {
    // | a | b |\n|---|---|\n| cc | dd |
    const table = index(
      [run('a', 10, 10), run('b', 50, 10), run('cc', 10, 25), run('dd', 50, 25)],
      [{ from: 2, text: 'a' }, { from: 6, text: 'b' }, { from: 22, text: 'cc' }, { from: 27, text: 'dd' }],
    );
    expect(table.spotOf(27)).toEqual(spot(0, 0.5, 0.25, 0.1, 0.1, 0.6));
    expect(table.sourceAt(0, 0.51, 0.3)).toBe(27);
    expect(table.sourceAt(0, 0.3, 0.3)).toBe(24);
  });

  test('a wide table split into column groups links repeated keys and cells printed out of source order', () => {
    const table = index(
      [run('Key', 10, 10), run('A', 50, 10), run('ID', 10, 25), run('xx', 50, 25),
        run('Key', 10, 50), run('B', 50, 50), run('ID', 10, 65), run('yy', 50, 65)],
      [{ from: 2, text: 'Key' }, { from: 8, text: 'A' }, { from: 30, text: 'ID' }, { from: 35, text: 'xx' },
        { from: 2, text: 'Key' }, { from: 12, text: 'B' }, { from: 30, text: 'ID' }, { from: 40, text: 'yy' }],
    );
    expect(table.spotOf(30)?.y).toBe(0.25);
    expect(table.spotOf(12)?.y).toBe(0.5);
    expect(table.spotOf(36)?.y).toBe(0.25);
    expect(table.spotOf(40)?.y).toBe(0.65);
    expect(table.sourceAt(0, 0.1, 0.67)).toBe(30);
    expect(table.sourceAt(0, 0.56, 0.67)).toBe(41);
  });

  test('math glyphs share out the formula between the words around it, and a raised one does not stretch the line', () => {
    // if $x^2$ then
    const math = index([run('if ', 0, 0), run('x', 15, 0), run('2', 20, -2), run(' then', 25, 0)], [{ from: 0, text: 'if ' }, { from: 8, text: ' then' }]);
    expect(math.spotOf(9)).toEqual(spot(0, 0.3, 0, 0.1, 0, 0.5));
    expect(math.spotOf(4)!.x).toBe(0.2);
    expect(math.sourceAt(0, 0.16, 0.05)).toBe(3);
    expect(math.sourceAt(0, 0.31, 0.05)).toBe(9);
  });

  test('enum numbers take the offsets of their markers', () => {
    // 1. first\n2. second
    const list = index(
      [run('1.', 0, 0), run('first', 15, 0), run('2.', 0, 14), run('second', 15, 14)],
      [{ from: 3, text: 'first' }, { from: 12, text: 'second' }],
    );
    expect(list.spotOf(12)).toEqual(spot(0, 0.15, 0.14, 0.1, 0, 0.45));
    expect(list.sourceAt(0, 0.01, 0.05)).toBe(0);
    expect(list.sourceAt(0, 0.04, 0.19)).toBe(10);
  });

  test('pages are searched by their own index; an empty index finds nothing', () => {
    const two = SourceIndex.build(
      [{ width: 100, height: 100, runs: [run('one', 0, 0)] }, { width: 100, height: 100, runs: [run('two', 0, 0)] }],
      [{ from: 0, text: 'one\n\ntwo' }],
    );
    expect(two.spotOf(5)).toEqual(spot(1, 0, 0, 0.1, 0, 0.15));
    expect(two.sourceAt(1, 0.06, 0.05)).toBe(6);
    expect(two.sourceAt(2, 0, 0)).toBe(null);
    expect(SourceIndex.build([], []).spotOf(0)).toBe(null);
  });

  test('round trip: every offset inside a word comes back to itself', () => {
    const markdown = 'The *quick* brown fox\njumps over the **lazy** dog.';
    const pieces = [
      { from: 0, text: 'The ' }, { from: 5, text: 'quick' }, { from: 11, text: ' brown fox\njumps over the ' },
      { from: 39, text: 'lazy' }, { from: 45, text: ' dog.' },
    ];
    const roundTrip = SourceIndex.build(
      [
        { width: 200, height: 100, runs: [run('The ', 10, 10), run('quick', 30, 10), run(' brown fox ', 55, 10)] },
        { width: 200, height: 100, runs: [run('jumps over the ', 10, 10), run('lazy', 85, 10), run(' dog.', 105, 10)] },
      ],
      pieces,
    );
    const missed: string[] = [];
    for (const word of markdown.matchAll(/\w+/g)) {
      for (let o = word.index; o < word.index + word[0].length; o++) {
        const at = roundTrip.spotOf(o)!;
        const back = roundTrip.sourceAt(at.page, at.x, at.y + at.h / 2);
        if (back !== o) missed.push(`${word[0]}@${o} -> ${back}`);
      }
    }
    expect(missed).toEqual([]);
  });
  test('a footnote prints at the foot of the page, after text the Markdown has later, and links to its definition', () => {
    // Body one[^1] body two.\n\n[^1]: Note text.
    const noted = index(
      [run('Body one1 body two.', 0, 10), run('1 Note text.', 0, 80)],
      [{ from: 0, text: 'Body one' }, { from: 30, text: 'Note text.', aside: true }, { from: 12, text: ' body two.' }],
    );
    expect(noted.sourceAt(0, 0.11, 0.85)).toBe(30);
    expect(noted.sourceAt(0, 0.51, 0.15)).toBe(13);
    expect(noted.spotOf(35)).toEqual(spot(0, 0.35, 0.8, 0.1, 0, 0.6));
    expect(noted.spotOf(13)).toEqual(spot(0, 0.5, 0.1, 0.1, 0, 0.95));
    expect(noted.spotOf(22)).toEqual(spot(0, 0.95, 0.1, 0.1, 0, 0.95));
    expect([0.29, 0.595, 0.02].map((fx) => noted.sourceAt(0, fx, 0.85))).toEqual([34, 40, 30]);
  });

  test('a heading in the table of contents links to the heading, which the cursor still marks in the text', () => {
    // [[toc]]\n\n# Alpha\n\nText.
    const contents = index(
      [run('Contents', 0, 0), run('Alpha 1', 0, 12), run('Alpha', 0, 40), run('Text.', 0, 55)],
      [{ from: 11, text: 'Alpha', aside: true }, { from: 11, text: 'Alpha' }, { from: 18, text: 'Text.' }],
    );
    expect(contents.sourceAt(0, 0.06, 0.15)).toBe(12);
    expect(contents.sourceAt(0, 0.06, 0.45)).toBe(12);
    expect(contents.spotOf(12)).toEqual(spot(0, 0.05, 0.4, 0.1, 0, 0.25));
    expect(contents.spotOf(16)).toEqual(spot(0, 0.25, 0.4, 0.1, 0, 0.25));
    expect(contents.sourceAt(0, 0.24, 0.15)).toBe(16);
  });
});

describe('fitRuns', () => {
  const narrowI = { path: 'fonts/narrow-i.otf', advance: (t: string) => [...t].reduce((w, c) => w + (c === 'i' ? 0.25 : 0.5), 0) };
  const mono = { path: 'fonts/mono.ttf', advance: (t: string) => [...t].length * 0.6 };
  const fit = fitRuns([narrowI, mono]);

  test('measures in the face closest to the real width and gives justification slack to the spaces', () => {
    expect(fit({ text: 'mi i', x: 0, y: 0, w: 17, h: 10 })).toEqual({ face: 'fonts/narrow-i.otf', spacing: 2, scale: 1, edges: [0, 5, 7.5, 14.5, 17] });
  });

  test('scales a run without spaces', () => {
    expect(fit({ text: 'mi', x: 0, y: 0, w: 15, h: 10 })).toEqual({ face: 'fonts/mono.ttf', spacing: 0, scale: 1.25, edges: [0, 7.5, 15] });
  });

  test('prefers a face whose spaces stretch to one whose spaces would shrink, though its width is further off', () => {
    const regular = { path: 'fonts/regular.otf', advance: (t: string) => [...t].length * 0.5 };
    const bold = { path: 'fonts/bold.otf', advance: (t: string) => [...t].length * 0.6 };
    expect(fitRuns([bold, regular])({ text: 'aaaa aaaa', x: 0, y: 0, w: 50, h: 10 }).face).toBe('fonts/regular.otf');
  });

  test('measures a word whole, so its kerning counts, and shares that width among its characters', () => {
    const kerned = { path: 'fonts/kerned.otf', advance: (t: string) => (t === 'AV' ? 1.6 : [...t].length) };
    expect(fitRuns([kerned])({ text: 'AV A', x: 0, y: 0, w: 36, h: 10 }).edges).toEqual([0, 8, 16, 26, 36]);
  });

  test('gives a trailing space no width, since the run ends at its last letter', () => {
    const regular = { path: 'fonts/regular.otf', advance: (t: string) => [...t].length * 0.5 };
    expect(fitRuns([regular])({ text: 'ab c ', x: 0, y: 0, w: 20, h: 10 }).edges).toEqual([0, 5, 10, 15, 20, 20]);
  });

  test('stretches the trailing space of a run its line carries on from, like the spaces before it', () => {
    const regular = { path: 'fonts/regular.otf', advance: (t: string) => [...t].length * 0.5 };
    expect(fitRuns([regular])({ text: 'ab c ', x: 0, y: 0, w: 31, h: 10, continued: true }).edges).toEqual([0, 5, 10, 18, 23, 31]);
  });

  test('with no face to measure in, spreads the characters evenly in the monospace fallback', () => {
    expect(fitRuns([])({ text: 'ab', x: 4, y: 0, w: 10, h: 10 })).toEqual({ face: null, spacing: 0, scale: 10 / (2 * (1233 / 2048) * 10), edges: [4, 9, 14] });
  });
});
