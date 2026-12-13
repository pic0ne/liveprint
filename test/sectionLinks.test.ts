import { expect, test } from 'vitest';
import { convert } from '../src/convert/toTypst';
import { readEpub } from '../src/interop/epub/read';
import { bookDetails, writeEpub } from '../src/interop/epub/write';
import { readHtml } from '../src/interop/html/read';
import { writeHtml } from '../src/interop/html/write';
import { decode, MiB } from '../src/interop/limits';
import { readOdt } from '../src/interop/odt/read';
import { writeOdt } from '../src/interop/odt/write';
import { type Passage, type Sheet } from '../src/interop/pdf/geometry';
import { connectSections } from '../src/interop/pdf/links';
import { publish } from '../src/interop/publish';
import { readWord } from '../src/interop/word/read';
import { writeWord } from '../src/interop/word/write';
import { Archive } from '../src/interop/zip';
import { Headings } from '../src/markdown/anchors';

const settings = { paper: 'a4', margins: 'normal', theme: 'book' } as const;
const source = [
  '# Intro', 'Visit [here](#caf%C3%A9-en-m%C3%A1laga) and [there](#café-en-málaga-1).',
  'See [details](#deep-3) or [a reference][link].', '[link]: #café-en-málaga-1',
  '# Café en **Málaga**', '#### Deep `3`', '[Back to start](#intro).',
  '# Café en Málaga', 'One more [link](#intro).',
].join('\n\n');

test('only documents containing section links add PDF targets, including the reference syntax', () => {
  const typst = convert(source).typst;
  expect(typst).toContain('#link(<liveprint-heading-2>)[here]');
  expect(typst).toContain('#link(<liveprint-heading-4>)[there]');
  expect(typst).toContain('#link(<liveprint-heading-3>)[details]');
  expect(typst).toContain('#link(<liveprint-heading-4>)[a reference]');
  expect(typst).toContain('#link(<liveprint-heading-1>)[Back to start]');
  expect(typst).not.toContain('#link("#');
  expect(convert('[Go][target]\n\nX &amp; Y\n---\n\n[target]: #x-y').typst).toContain('#link(<liveprint-heading-1>)[Go]');
  expect(convert('[Go](#later)\n\n# Earlier').typst).not.toContain('#link(');
  expect(convert('[Go](https://example.net/#intro)\n\n# Intro').typst).not.toContain('<liveprint-heading-');
  const list = new Headings<number>();
  expect(['A', 'A-1', 'A', 'A', 'नमस्ते', 'こんにちは'].map((h, i) => list.add(i, h).slug))
    .toEqual(['a', 'a-1', 'a-2', 'a-3', 'नमस्ते', 'こんにちは']);
});

test('native Office bookmarks, HTML fragments and cross-chapter EPUB destinations round-trip as local Markdown links', async () => {
  const pub = await publish({ text: source, images: new Map(), settings });
  const docx = new Archive(await writeWord(pub, settings));
  const odt = new Archive(writeOdt(pub, settings));
  const html = decode(writeHtml(pub, settings));
  const book = new Archive(writeEpub(pub, bookDetails(pub.doc)));
  const word = decode(await docx.read('word/document.xml', MiB));
  expect(word).toContain('w:anchor="LPHeading4"');
  expect(word).toContain('w:name="LPHeading4"');
  const open = decode(await odt.read('content.xml', MiB));
  expect(open).toContain('xlink:href="#LPHeading4"');
  expect(open).toContain('text:bookmark text:name="LPHeading4"');
  expect(html).toContain('href="#section-4"');
  expect(decode(await book.read('EPUB/chapter-1.xhtml', MiB))).toContain('href="chapter-3.xhtml#section-4"');
  const expected = source.replace('caf%C3%A9-en-m%C3%A1laga', 'café-en-málaga')
    .replace('[link].\n\n[link]: #café-en-málaga-1', '(#café-en-málaga-1).') + '\n';
  for (const result of [await readWord(docx), await readOdt(odt), await readHtml(html), await readEpub(book)]) {
    expect(result.notes).toEqual([]);
    expect(result.text).toBe(expected);
  }
  expect(pub.warnings.size).toBe(0);
});

test('HTML links to a section wrapper or a named anchor resolve to visible heading text, broken links keep their label', async () => {
  const copy = await readHtml(`<p>Jump to <a href="#p103">here</a> and <a href="#p104">here</a> and <a href="#no">there</a>.</p>
    <section id="p103"><h2>分野 一</h2></section><h2><a name="p104"></a>分野 一</h2>`);
  expect(copy.text).toContain('Jump to [here](#分野-一) and [here](#分野-一-1) and there.');
  expect(copy.notes.join(' ')).toMatch(/links/);
});

test('PDF section linking requires a unique nearby destination on a selected page', () => {
  const sheet: Sheet = { page: 1, width: 500, height: 800, rules: [], warnings: [], figures: [], fragments: [] };
  const heading = (x: number): Passage => ({
    heading: 'Start', text: '# Start', mark: { page: 1, x: x / sheet.width, y: 0.1, width: 0.15, height: 0.025 },
  });
  const pages = new Map([[sheet, [heading(50), heading(320)]]]);
  for (const point of [{ x: 320, page: 1, y: 72 }, { page: 1, y: 72 }, { x: 50, page: 3, y: 80 }, { x: 50, page: 1, y: 110 }]) {
    sheet.fragments.push({ text: 'a', size: 12, x: 20, y: 30, width: 5, height: 11, baseline: 41, jump: { destination: 'a', point } });
  }
  expect(connectSections(pages).has(sheet)).toBe(true);
  expect(sheet.fragments.map((f) => f.href)).toEqual(['#start-1', undefined, undefined, undefined]);
});
