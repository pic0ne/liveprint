import { history, isolateHistory, redo, undo } from '@codemirror/commands';
import { type ChangeSpec, EditorState, type Transaction } from '@codemirror/state';
import { expect, test } from 'vitest';
import { cellStarts, exactSelection, originalPositions, positionIndex, reviewPositions } from '../src/reviewPositions';

test('only select literal wording when it contains the linked character and is unambiguous', () => {
  expect(exactSelection('Costs **49.95** euros', 9, '49.95')).toBe(8);
  expect(exactSelection('Café 1, Café 2', 10, 'Café')).toBe(8);
  expect(exactSelection('Café 1, Café 2', 6, 'Café')).toBeUndefined();
  expect(exactSelection('wh*ite*', 3, 'white')).toBeUndefined();
  expect(exactSelection('33', 1, '3')).toBeUndefined();
  expect(exactSelection('content…', 4, 'content…')).toBeUndefined();
});

test('cell jumps follow current text, including escaped bars, blanks and trailing whitespace', () => {
  const line = '| A \\| B |  | café \\\\ | *9* | ';
  const starts = cellStarts(line, 4);
  expect(starts).toEqual([line.indexOf('A'), line.indexOf('| café'), line.indexOf('café'), line.indexOf('*9*')]);
  expect(cellStarts(line, 3)).toBeUndefined();
  expect(cellStarts('| no closing pipe', 1)).toBeUndefined();
  expect(cellStarts('| escaped \\|', 1)).toBeUndefined();
});

function draft(text: string, offsets: number[]) {
  const view = {
    state: EditorState.create({ doc: text, extensions: [history(), reviewPositions(Uint32Array.from(offsets))] }),
    dispatch: (tr: Transaction) => { view.state = tr.state; },
    edit: (changes: ChangeSpec, join = false) => view.dispatch(view.state.update({
      changes, userEvent: 'input.type', annotations: join ? [] : isolateHistory.of('full'),
    })),
    positions: () => [...view.state.field(originalPositions)],
  };
  return view;
}

test('deleting everything, replacing a single passage, and undo/redo never lose the original positions', () => {
  const view = draft('First\n\nSecond\n\nThird', [0, 7, 15]);
  view.edit({ from: 0, insert: 'Start\n\n' });
  expect(view.positions()).toEqual([7, 14, 22]);
  view.edit({ from: 14, to: 20, insert: 'Two' });
  expect(view.positions()).toEqual([7, 14, 19]);
  view.edit({ from: 0, to: view.state.doc.length, insert: 'Overwrite' });
  expect(view.positions()).toEqual([0, 0, 0]);
  expect(undo(view)).toBe(true);
  expect(view.positions()).toEqual([7, 14, 19]);
  expect(redo(view)).toBe(true);
  expect(view.positions()).toEqual([0, 0, 0]);
  for (let i = 0; i < 3; i++) expect(undo(view)).toBe(true);
  expect(view.positions()).toEqual([0, 7, 15]);
});

test('one undo restores exact links after a replacement and joined typing', () => {
  const view = draft('First\n\nSecond\n\nThird', [0, 7, 15]);
  view.edit({ from: 3, to: 17, insert: 'x' }, true);
  view.edit({ from: 4, insert: 'y' }, true);
  view.edit({ from: 5, insert: 'z' }, true);
  const moved = view.positions();
  expect(undo(view)).toBe(true);
  expect(view.positions()).toEqual([0, 7, 15]);
  expect(redo(view)).toBe(true);
  expect(view.positions()).toEqual(moved);
});

test('undo and redo multi-range edits with arbitrary overlapping boundaries and repeated offsets', () => {
  let seed = 1270384;
  const random = (limit: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % limit);
  const inserts = ['', '\n\n', 'Ω', 'word ', 'Needle\nAnd thread'];
  const offsets = Array.from({ length: 51 }, (_, i) => i * 2);
  for (let i = 0; i < 16; i++) {
    const view = draft('a'.repeat(100), offsets);
    const states = [view.positions()];
    for (let i = 0; i < 20; i++) {
      const points = Array.from({ length: 4 }, () => random(view.state.doc.length + 1)).sort((a, b) => a - b);
      view.edit([0, 2].map((j) => ({ from: points[j]!, to: points[j + 1]!, insert: inserts[random(inserts.length)]! || (j ? '' : 'b') })));
      const snapshot = view.positions();
      expect(snapshot).toEqual([...snapshot].sort((a, b) => a - b));
      expect(snapshot.at(-1)).toBeLessThanOrEqual(view.state.doc.length);
      states.push(snapshot);
    }
    for (let i = states.length - 2; i >= 0; i--) {
      expect(undo(view)).toBe(true);
      expect(view.positions()).toEqual(states[i]);
    }
    for (let i = 1; i < states.length; i++) {
      expect(redo(view)).toBe(true);
      expect(view.positions()).toEqual(states[i]);
    }
  }
});

test('ordinary drafts allocate no review state and shared boundaries prefer the surviving passage', () => {
  expect(EditorState.create({ extensions: reviewPositions() }).field(originalPositions, false)).toBeUndefined();
  expect(positionIndex(new Uint32Array([0, 2, 2, 3]), 2)).toBe(2);
});
