import { expect, test } from 'vitest';
import { evenFit } from '../linking/edges';
import fixture from '../linking/semantics.fixture.html?raw';
import { Linker } from './linker';

test('preempted books reuse completed pages and publish only current text', async () => {
  const keys = Array.from({ length: 60 }, (_, i) => String(i));
  const read: string[] = [];
  const linker = new Linker({
    pages: keys.map(() => ({ width: 500, height: 800 })),
    pageKey: async (i) => keys[i]!,
    semantics: async (i) => {
      read.push(keys[i]!);
      return fixture.split('</span>')[0]!.replace('Lists', 'Page ' + keys[i]) + '</span>';
    },
  });
  linker.setDocument([], evenFit, async () => []);
  expect(await linker.linked(async () => true)).toBeUndefined();
  expect(linker.textChanges()).toEqual([]);
  expect(read.length).toBeGreaterThan(0);
  keys[0] = 'revised';
  linker.setDocument([], evenFit, async () => []);
  const linked = await linker.linked(async () => false);
  expect(linked?.pages[0]?.runs[0]?.text).toBe('Page revised');
  expect(read).toHaveLength(61);
  expect(linker.textChanges()[0]?.runs[0]?.text).toBe('Page revised');
});

function document(size: number) {
  const keys = Array.from({ length: size }, (_, i) => String(i));
  const linker = new Linker({
    get pages() { return keys.map(() => ({ width: 500, height: 800 })); },
    pageKey: async (i) => keys[i]!,
    semantics: async (i) => fixture.split('</span>')[0]!.replace('Lists', 'Page ' + keys[i]) + '</span>',
  });
  const measured: string[] = [];
  const compile = async () => {
    linker.setDocument([{ from: 0, text: keys.map((k) => 'Page ' + k).join('\n') }],
      (run) => { measured.push(run.text); return evenFit(run); }, async () => []);
    await linker.linked();
  };
  const drain = () => {
    const sent: number[] = [];
    for (let batch = linker.textChanges(); batch.length; batch = linker.textChanges()) sent.push(...batch.map((p) => p.index));
    return sent;
  };
  return { linker, keys, measured, compile, drain };
}

test('spend the first measurement batch on visible pages and follow a scroll during the pass', async () => {
  const { linker, compile, measured, drain } = document(150);
  await compile();
  expect(measured).toHaveLength(0);
  linker.visible = { first: 70, last: 71 };
  const first = linker.textChanges();
  expect(first.slice(0, 2).map((page) => page.runs[0]?.text)).toEqual(['Page 70', 'Page 71']);
  expect(measured.length).toBeLessThan(10);
  linker.visible = { first: 143, last: 143 };
  const remaining = drain();
  expect(remaining[0]).toBe(143);
  const all = [...first.map((p) => p.index), ...remaining];
  expect(all).toHaveLength(150);
  expect(new Set(all).size).toBe(150);
  expect(measured).toHaveLength(7);
  // Page 20 was already searchable. Scrolling there should refine its text layer once.
  linker.visible = { first: 20, last: 20 };
  const updated = linker.textChanges();
  expect(updated.map((page) => page.index)).toEqual([20, 19, 21]);
  expect(updated.every((page) => !page.estimated)).toBe(true);
  linker.visible = { first: 70, last: 71 };
  expect(drain()).toEqual([]);
});

test('an edit during a batch sends the new page and every unsent page, then only differences', async () => {
  const { linker, keys, compile, measured, drain } = document(22);
  await compile();
  const first = linker.textChanges();
  keys[0] = 'new';
  await compile();
  const rest = drain();
  expect(rest[0]).toBe(0);
  expect(rest).toHaveLength(22 - first.length + 1);
  expect(measured).toEqual(['Page 0', 'Page 1', 'Page new']);
  await compile();
  expect(drain()).toEqual([]);
  keys[11] = 'edited';
  await compile();
  expect(drain()).toEqual([11]);
});

test('shrinking then expanding with the same page keys creates replacement text layers', async () => {
  const { compile, drain, keys } = document(3);
  await compile();
  expect(drain()).toEqual([0, 1, 2]);
  const removed = keys.pop()!;
  await compile();
  expect(drain()).toEqual([]);
  keys.push(removed);
  await compile();
  expect(drain()).toEqual([2]);
});

test('all small documents have measured layers, including after shortening a longer one', async () => {
  const { linker, keys, compile, drain } = document(32);
  await compile();
  drain();
  linker.visible = { first: 30, last: 31 };
  keys.length = 5;
  await compile();
  const updated = linker.textChanges();
  expect(updated.map((page) => page.index)).toEqual([2, 3, 4]);
  expect(updated.every((page) => !page.estimated)).toBe(true);
});
