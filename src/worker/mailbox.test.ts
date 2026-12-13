import { expect, test } from 'vitest';
import type { ImagePath } from '../images';
import type { Bytes, Rev } from '../protocol';
import type { ThemeId } from '../settings';
import { Mailbox } from './mailbox';

const edit = (rev: number) => ({ kind: 'edit', rev: rev as Rev, markdown: `v${rev}` }) as const;
const pdf = (rev: number) => ({ kind: 'pdf', id: 1, rev: rev as Rev, settings: settings('book').settings }) as const;
const view = (widthPx: number) => ({ kind: 'view', widthPx, dpr: 1, visible: { first: 0, last: 0 } }) as const;
const locate = (id: number) => ({ kind: 'locate', id, offset: id }) as const;
const source = (id: number) => ({ kind: 'source', id, page: 0, fx: 0, fy: 0 }) as const;
const image = (path: string, size: number | null) =>
  ({ kind: 'image', path: path as ImagePath, bytes: size === null ? null : (new Uint8Array(size) as Bytes), drawn: null }) as const;
const settings = (theme: ThemeId) => ({ kind: 'settings', settings: { paper: 'a4', margins: 'normal', theme } }) as const;
const custom = (id: number, name: string | null) => ({ kind: 'custom', id, prelude: name === null ? null : { name, text: `// ${name}` } }) as const;

/** A mailbox whose compiles finish only when the test says so. */
function harness(interruptible = false) {
  const log: string[] = [];
  const running: (() => void)[] = [];
  const job = (name: string) => () =>
    new Promise<void>((resolve) => {
      log.push(name);
      running.push(resolve);
    });
  const raster = { batchesLeft: 0 };
  /** Themes whose settings the handler reports as changing the document. */
  const changes = new Set<ThemeId>(['paper', 'modern']);
  const mailbox = new Mailbox({
    settings: async (s) => {
      await job(`settings ${s.theme}`)();
      return changes.has(s.theme);
    },
    custom: async (c) => {
      await job(`custom ${c.id} ${c.prelude?.name ?? null}`)();
      return c.prelude !== null;
    },
    edit: (e) => job(`edit ${e.rev}`)(),
    view: (v) => log.push(`view ${v.widthPx}`),
    images: (updates) => log.push(`images ${updates.map(({ path, bytes }) => `${path}=${bytes?.length ?? null}`).join(' ')}`),
    pdf: ({ rev }) => job(`pdf ${rev}`)(),
    link: async (request, shouldDefer) => {
      await job(`${request.kind} ${request.id}`)();
      if (interruptible && await shouldDefer()) return 'defer';
    },
    raster: async () => {
      if (raster.batchesLeft === 0) return false;
      await job('raster')();
      raster.batchesLeft--;
      return true;
    },
    yieldToInbox: () => Promise.resolve(),
  });
  const settle = () => new Promise((r) => setTimeout(r));
  const finishCurrent = async () => {
    running.shift()?.();
    await settle();
  };
  return { mailbox, log, settle, finishCurrent, raster };
}

test('a book-length linking pass can yield to edits and exports without losing a click or resurrecting a stale cursor', async () => {
  const { mailbox, log, settle, finishCurrent } = harness(true);
  mailbox.receive(locate(1));
  mailbox.booted();
  await settle();
  mailbox.receive(edit(2));
  mailbox.receive(locate(2));
  mailbox.receive(source(3));
  await finishCurrent();
  await finishCurrent();
  mailbox.receive(pdf(2));
  await finishCurrent();
  await finishCurrent();
  mailbox.receive(view(280));
  await finishCurrent();
  await finishCurrent();
  expect(log).toEqual(['locate 1', 'edit 2', 'source 3', 'pdf 2', 'source 3', 'view 280', 'locate 2']);
  expect(mailbox.phase).toBe('idle');
});

test('opening a new document never compiles old text with the incoming layout or pictures', async () => {
  const { mailbox, log, settle, finishCurrent, raster } = harness();
  mailbox.booted();
  mailbox.receive(edit(1));
  await settle();
  mailbox.receive(edit(2));
  mailbox.receive(source(1));
  mailbox.receive({ kind: 'opening' });
  mailbox.receive(settings('paper'));
  mailbox.receive(image('old.png', null));
  raster.batchesLeft = 1;
  await finishCurrent();
  await finishCurrent();
  mailbox.receive(image('new.png', 100));
  await settle();
  mailbox.receive(image('chart.png', 200));
  mailbox.receive(locate(2));
  await settle();
  expect(log).toEqual(['edit 1', 'images old.png=null', 'settings paper', 'images new.png=100', 'images chart.png=200']);
  expect(mailbox.phase).toBe('idle');
  mailbox.receive(edit(4));
  await settle();
  await finishCurrent();
  await finishCurrent();
  await finishCurrent();
  mailbox.receive(image('chart.png', 300));
  await settle();
  expect(log.slice(5)).toEqual(['edit 4', 'locate 2', 'raster', 'images chart.png=300', 'edit 4']);
});

test('a link calculation paused during a document switch stays with its own document', async () => {
  const { mailbox, log, settle, finishCurrent } = harness(true);
  mailbox.booted();
  mailbox.receive(source(1));
  await settle();
  mailbox.receive({ kind: 'opening' });
  mailbox.receive(edit(2));
  await finishCurrent();
  await finishCurrent();
  expect(log).toEqual(['source 1', 'edit 2']);
  expect(mailbox.phase).toBe('idle');
});

test('edits sent while booting coalesce to the newest', async () => {
  const { mailbox, log, settle } = harness();
  mailbox.receive(edit(1));
  mailbox.receive(edit(2));
  mailbox.receive(edit(3));
  await settle();
  expect(log).toEqual([]);
  mailbox.booted();
  await settle();
  expect(log).toEqual(['edit 3']);
});

test('edits arriving during a compile replace each other; stale ones never compile', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.booted();
  mailbox.receive(edit(1));
  await settle();
  for (const rev of [2, 3, 4]) mailbox.receive(edit(rev));
  await finishCurrent();
  await finishCurrent();
  expect(log).toEqual(['edit 1', 'edit 4']);
  expect(mailbox.phase).toBe('idle');
});

test('a PDF request waits for the pending edit so it prints the newest text', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.booted();
  mailbox.receive(edit(1));
  await settle();
  mailbox.receive(pdf(1));
  mailbox.receive(edit(2));
  await finishCurrent();
  await finishCurrent();
  await finishCurrent();
  expect(log).toEqual(['edit 1', 'edit 2', 'pdf 1']);
});

test('views coalesce to the newest and apply before the job they arrived ahead of', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.receive(view(300));
  mailbox.booted();
  mailbox.receive(edit(1));
  await settle();
  mailbox.receive(view(400));
  mailbox.receive(view(500));
  mailbox.receive(edit(2));
  await finishCurrent();
  await finishCurrent();
  expect(log).toEqual(['view 300', 'edit 1', 'view 500', 'edit 2']);
});

test('dirty pages are drawn one batch per job, after edits and PDFs, and an edit arriving mid-raster goes next', async () => {
  const { mailbox, log, settle, finishCurrent, raster } = harness();
  mailbox.booted();
  raster.batchesLeft = 3;
  mailbox.receive(edit(1));
  mailbox.receive(pdf(1));
  await settle();
  await finishCurrent();
  await finishCurrent();
  mailbox.receive(edit(2));
  for (let i = 0; i < 4; i++) await finishCurrent();
  expect(log).toEqual(['edit 1', 'pdf 1', 'raster', 'edit 2', 'raster', 'raster']);
  expect(mailbox.phase).toBe('idle');
});

test('linking waits for the edit, a click goes before a cursor move, and only the newest cursor move is answered', async () => {
  const { mailbox, log, settle, finishCurrent, raster } = harness();
  mailbox.booted();
  raster.batchesLeft = 1;
  mailbox.receive(edit(1));
  await settle();
  mailbox.receive(locate(1));
  mailbox.receive(edit(2));
  mailbox.receive(locate(2));
  mailbox.receive(source(3));
  for (let i = 0; i < 5; i++) await finishCurrent();
  expect(log).toEqual(['edit 1', 'edit 2', 'source 3', 'locate 2', 'raster']);
  expect(mailbox.phase).toBe('idle');
});

test('settings sent while booting coalesce to the newest and run before the first edit', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.receive(settings('paper'));
  mailbox.receive(edit(1));
  mailbox.receive(settings('modern'));
  mailbox.booted();
  await settle();
  await finishCurrent();
  await finishCurrent();
  expect(log).toEqual(['settings modern', 'edit 1']);
  expect(mailbox.phase).toBe('idle');
});

test('a settings change and an edit in the same burst compile once, with both', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.booted();
  mailbox.receive(edit(1));
  await settle();
  mailbox.receive(edit(2));
  mailbox.receive(settings('paper'));
  for (let i = 0; i < 3; i++) await finishCurrent();
  expect(log).toEqual(['edit 1', 'settings paper', 'edit 2']);
  expect(mailbox.phase).toBe('idle');
});

test('a settings change on its own compiles the last edit again, and one that changes nothing does not', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.booted();
  mailbox.receive(edit(1));
  await settle();
  await finishCurrent();
  mailbox.receive(settings('modern'));
  await settle();
  await finishCurrent();
  await finishCurrent();
  mailbox.receive(settings('book'));
  await settle();
  await finishCurrent();
  expect(log).toEqual(['edit 1', 'settings modern', 'edit 1', 'settings book']);
  expect(mailbox.phase).toBe('idle');
});

test('settings go before a PDF request and linking, so both answer from the new document', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.booted();
  mailbox.receive(edit(1));
  await settle();
  mailbox.receive(locate(2));
  mailbox.receive(pdf(1));
  mailbox.receive(settings('paper'));
  for (let i = 0; i < 5; i++) await finishCurrent();
  expect(log).toEqual(['edit 1', 'settings paper', 'edit 1', 'pdf 1', 'locate 2']);
  expect(mailbox.phase).toBe('idle');
});

test('images coalesce per path to the newest bytes and apply before settings and the edit of the same burst, which compiles once', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.booted();
  mailbox.receive(edit(1));
  await settle();
  mailbox.receive(image('a.png', 3));
  mailbox.receive(image('b.png', 5));
  mailbox.receive(settings('paper'));
  mailbox.receive(image('a.png', 4));
  mailbox.receive(image('b.png', null));
  mailbox.receive(edit(2));
  for (let i = 0; i < 3; i++) await finishCurrent();
  expect(log).toEqual(['edit 1', 'images a.png=4 b.png=null', 'settings paper', 'edit 2']);
  expect(mailbox.phase).toBe('idle');
});

test('an image on its own compiles the last edit again', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.booted();
  mailbox.receive(edit(1));
  await settle();
  await finishCurrent();
  mailbox.receive(image('plot.png', 7));
  await settle();
  await finishCurrent();
  expect(log).toEqual(['edit 1', 'images plot.png=7', 'edit 1']);
  expect(mailbox.phase).toBe('idle');
});

test('images sent while booting apply before the first edit, which compiles once', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.receive(image('cat.png', 2));
  mailbox.receive(edit(1));
  mailbox.booted();
  await settle();
  await finishCurrent();
  expect(log).toEqual(['images cat.png=2', 'edit 1']);
  expect(mailbox.phase).toBe('idle');
});

test('the custom prelude coalesces to the newest and runs before the settings and the edit of the same burst', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.receive(custom(1, 'a.typ'));
  mailbox.receive(edit(1));
  mailbox.booted();
  await settle();
  await finishCurrent();
  await finishCurrent();
  mailbox.receive(settings('custom'));
  mailbox.receive(custom(2, 'b.typ'));
  mailbox.receive(custom(3, 'c.typ'));
  mailbox.receive(edit(2));
  await settle();
  for (let i = 0; i < 3; i++) await finishCurrent();
  expect(log).toEqual(['custom 1 a.typ', 'edit 1', 'custom 3 c.typ', 'settings custom', 'edit 2']);
  expect(mailbox.phase).toBe('idle');
});

test('a custom prelude on its own compiles the last edit again when the handler says it shows', async () => {
  const { mailbox, log, settle, finishCurrent } = harness();
  mailbox.booted();
  mailbox.receive(edit(1));
  await settle();
  await finishCurrent();
  mailbox.receive(custom(1, 'a.typ'));
  await settle();
  await finishCurrent();
  await finishCurrent();
  mailbox.receive(custom(2, null));
  await settle();
  await finishCurrent();
  expect(log).toEqual(['edit 1', 'custom 1 a.typ', 'edit 1', 'custom 2 null']);
  expect(mailbox.phase).toBe('idle');
});
