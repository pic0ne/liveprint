import { createHash } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { CompileFormatEnum, type TypstCompiler } from '@myriaddreamin/typst.ts/compiler';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { beforeAll, expect, test, vi } from 'vitest';
import { nodeCompiler, repoFile, repoText } from '../bench/typst-node';
import { privatePhoto, privateRaster } from '../bench/document-fixtures.mjs';
import { convert } from '../src/convert/toTypst';
import { editorText } from '../src/doc';
import type { ImagePath } from '../src/images';
import { printWidth } from '../src/interop/assets';
import { readTable } from '../src/interop/delimited';
import { encode } from '../src/interop/limits';
import { ATTACHMENT, attachedSource, editablePdf } from '../src/interop/pdf/attachment';
import { legacySource } from '../src/interop/pdf/legacy';
import { reconstruct } from '../src/interop/pdf/reconstruct';
import { inspectSource } from '../src/interop/pdf/source';
import { publish } from '../src/interop/publish';
import type { ImageMark } from '../src/linking/imageBoxes';
import { pack, unpack, type Source } from '../src/interop/source';
import { Archive } from '../src/interop/zip';
import type { Bytes } from '../src/protocol';
import { MAIN_PATH, mainSource } from '../src/typst/compiler';
import { preludeFor } from '../src/typst/themes';
import { printImage } from '../src/jpeg';

let compiler: TypstCompiler;
vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
beforeAll(async () => { compiler = await nodeCompiler(); });

const icon = 'figures/mark.png' as ImagePath;
const image = new Blob([repoFile('public/icon-192.png')], { type: 'image/png' });

async function compile(doc: Source, editable: boolean) {
  for (const [path, blob] of doc.images) compiler.mapShadow(`/images/${path}`, printImage(new Uint8Array(await blob.arrayBuffer())));
  const body = convert(editorText(doc.text), new Set(doc.images.keys()));
  const source = mainSource(preludeFor(doc.settings, body.frontMatter), body.typst);
  compiler.addSource(MAIN_PATH, source);
  if (editable) return editablePdf(compiler, source, await pack(doc));
  const result = await compiler.compile({ mainFilePath: MAIN_PATH, format: CompileFormatEnum.pdf, diagnostics: 'unix' });
  expect(result.result, JSON.stringify(result.diagnostics)).toBeDefined();
  return result.result as Bytes;
}

test('office and web pictures use the physical widths measured by the pinned typesetter', async () => {
  const pictures: [string, Bytes][] = [
    ['natural.png', repoFile('public/icon-192.png')],
    ['sized.png', printWidth(repoFile('public/icon-192.png'), 96)],
    ['natural.jpg', new Uint8Array(createCanvas(120, 80).encodeSync('jpeg'))],
    ['sized.jpg', privatePhoto(1)],
    ['natural.webp', privateRaster('webp', 1)],
    ['natural.gif', privateRaster('gif', 1)],
    ['drawn.svg', encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><circle r="20"/></svg>')],
  ];
  const doc: Source = {
    settings: { theme: 'book', paper: 'a4', margins: 'normal' },
    images: new Map(pictures.map(([name, data]) => [name as ImagePath, new Blob([data])])),
    text: pictures.map(([name]) => `![Picture](${name})`).join('\n\n'),
  };
  await compile(doc, false);
  const marks = await compiler.runWithWorld({ mainFilePath: MAIN_PATH }, async (world) => {
    await world.compile();
    return world.query<ImageMark[]>({ selector: '<liveprint-image>', field: 'value' });
  });
  const widths = marks.flatMap((m) => 'size' in m ? [parseFloat(m.size.width)] : []);
  const shared = await publish(doc);
  expect(widths).toHaveLength(pictures.length);
  for (const [i, [name]] of pictures.entries()) {
    expect(shared.pictures.get(name as ImagePath)?.points, name).toBeCloseTo(widths[i]!, 1);
  }
});

/** An independent PDF reader must see the same attachment bytes and the same pixels as the shareable PDF. */
async function inspect(data: Bytes) {
  const task = getDocument({ data: data.slice(), useSystemFonts: false });
  try {
    const doc = await task.promise;
    const attachments = await doc.getAttachments();
    const files = new Map<string, Uint8Array>();
    for (const [id, file] of attachments ?? []) files.set(file.filename, file.content ?? (await doc.getAttachmentContent(id))!);
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
      pages.push(createHash('sha256').update(canvas.data()).digest('hex'));
    }
    return { files, pages };
  } finally {
    await task.destroy();
  }
}

const example = [
  '---', 'title: Café in Málaga', 'author: Zoë', 'other: unpublished', '---', '', '# A receipt', '',
  'Three coffees for €6 give $6 / 3 = 2$ euros each.[^1]', '',
  '| Item | Qty | Total |', '| --- | ---: | ---: |', '| Coffee | 3 | €6 |', '',
  '![Mark](figures/mark.png)', '', '[^1]: Includes **tax**.', '', '<!-- Private draft -->', '',
].join('\r\n');

test('upgrade a loose Typst experiment to one source package without changing the source or print', async () => {
  const path = 'mark.png' as ImagePath;
  const text = example.replace(icon, path);
  const settings = { theme: 'book', paper: 'a4', margins: 'normal' } as const;
  const picture = repoFile('public/icon-192.png');
  const body = convert(editorText(text), new Set([path]));
  const source = mainSource(preludeFor(settings, body.frontMatter), body.typst);
  const names = ['source.md', 'settings.json', path];
  const refs = names.map((name) => `#pdf.attach("${name}")`).join('\n');
  const old = async (theme: string) => {
    compiler.mapShadow('/settings.json', encode(JSON.stringify({ ...settings, theme })));
    compiler.addSource(MAIN_PATH, source + '\n' + refs);
    const pdf = await compiler.compile({ mainFilePath: MAIN_PATH, format: CompileFormatEnum.pdf });
    expect(pdf.result).toBeDefined();
    return pdf.result as Bytes;
  };
  compiler.mapShadow('/images/mark.png', picture);
  compiler.mapShadow('/mark.png', picture);
  compiler.mapShadow('/source.md', encode(text));
  try {
    const bytes = await old('book');
    const printed = await inspect(bytes);
    expect([...printed.files.keys()].sort()).toEqual([...names].sort());
    const doc = await legacySource(bytes, [...printed.files.keys()]);
    expect(doc).toMatchObject({ text, settings, missing: 0 });
    expect(new Uint8Array(await doc.images.get(path)!.arrayBuffer())).toEqual(picture);
    const upgraded = await inspect(await compile(doc, true));
    expect(upgraded.pages).toEqual(printed.pages);
    expect([...upgraded.files.keys()]).toEqual([ATTACHMENT]);
    const reopened = await unpack(new Archive(new Uint8Array(upgraded.files.get(ATTACHMENT)!)));
    expect(reopened.text).toBe(text);
    expect((await inspect(await compile(reopened, false))).files.size).toBe(0);
    await expect(legacySource(bytes, [...names, 'source.md'])).rejects.toThrow();
    await expect(legacySource(await old('custom'), names)).rejects.toThrow();
  } finally {
    for (const name of [...names, 'images/mark.png']) compiler.unmapShadow('/' + name);
  }
});

test('ordinary PDF pictures, tasks, math and notes stay in their paragraphs, lists and table cells', async () => {
  const text = [
    '# Checklist', '', 'Before ![Badge](figures/mark.png) after.', '',
    '- [x] Expensive $\\frac{1}{2}$ and done.',
    '- ![List image](figures/mark.png) in the list',
    '- [ ] Integrate $\\int_0^1 x^2 \\,dx$ here.', '', '## Units', '',
    '| Logo | Description | Cost |', '| --- | --- | ---: |',
    '| ![Logo](figures/mark.png) | Coffee $\\frac{1}{2}$ | 37.08 |',
    '| ![Offer](figures/mark.png) | $\\sum_{i=1}^{n} x_i$ | 13.00 |',
    '| | Total [^1] | 50.08 |', '', '[^1]: Includes ![Note](figures/mark.png)',
  ].join('\n');
  const settings = { theme: 'book', paper: 'a4', margins: 'normal' } as const;
  const data = await compile({ text, settings, images: new Map([[icon, image]]) }, false);
  const task = getDocument({ data, useSystemFonts: false, fontExtraProperties: true });
  try {
    const printed = await task.promise;
    vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) });
    const copy = await reconstruct(printed, { first: 1, last: printed.numPages, signal: new AbortController().signal, progress() {} });
    const md = copy.text.replace(/page-\d+-figure-\d+\.png/g, 'image.png');
    expect(md.match(/!\[/g)).toHaveLength(5);
    expect(md).toContain('Before ![Badge](image.png) after.');
    expect(md).toContain('- [x] Expensive $\\frac{1}{2}$ and done.\n- ![List image](image.png) in the list');
    expect(md).toContain('- [ ] Integrate $\\int');
    expect(md).toContain('| ![Logo](image.png) | Coffee $\\frac{1}{2}$ | 37.08 |');
    expect(md).toContain('| ![Offer](image.png) | $\\sum');
    expect(md).toMatch(/\[\^p\d+-1\]: Includes !\[Note\]\(image\.png\)/);
    expect(convert(copy.text).images).toHaveLength(5);
    expect((await compile(copy, false)).length).toBeGreaterThan(1000);
  } finally { vi.unstubAllGlobals(); await task.destroy(); }
});

const headings = 'Product;Price;Location;Order ID;Received;Quantity;Remaining;Total;Tax;Delivery;Manufacturer;Notes;Company;Country;Unit;Reorder';
const product = 'Café con leche;€1,25;Málaga;2026LT0123475;2026-03-16;30;20;€250,70;€7;next Tuesday;Compañía de Alimentos;Store in a cool, dry place.;The Shop LLC;España;ML;December';

test.each(['book', 'paper', 'modern'] as const)('wide orders keep amounts inside the page in %s, with all columns readable in the PDF', async (theme) => {
  const orders = [8, 10, 12, 16].map((n) => {
    const csv = [headings, product].map((row) => row.split(';').slice(0, n).join(';')).join('\n');
    return '## Order ' + n + '\n\n' + readTable(encode(csv), { hint: 'csv' }).text;
  }).join('\n');
  // Token length alone predicts the wrong column widths here. Include a long unbroken URL as well.
  const difficult = [
    headings.split(';').slice(0, 10).join(';'),
    ['W'.repeat(10), 'W'.repeat(8), 'AVM'.repeat(4), 'M'.repeat(11), '88888888',
      'W'.repeat(9), 'L'.repeat(9), '9876543210', '20000.333', '1000.00000'].join(';'),
    Array.from({ length: 10 }, () => 'i'.repeat(18)).join(';'),
    'https://example.net/' + 'q'.repeat(150) + ';' + 'foo'.repeat(19) + ';4.35 EUR;only',
  ].join('\n');
  const text = orders + '\n## Stress test\n\n' + readTable(encode(difficult), { hint: 'csv' }).text;
  const doc = { text, settings: { theme, paper: 'a4', margins: 'normal' } as const, images: new Map() };
  const data = await compile(doc, true);
  expect((await unpack(new Archive((await attachedSource(data)).bytes))).text).toBe(text);
  const task = getDocument({ data, useSystemFonts: false, fontExtraProperties: true });
  try {
    const printed = await task.promise;
    for (let i = 1; i <= printed.numPages; i++) {
      const page = await printed.getPage(i);
      const { width } = page.getViewport({ scale: 1 });
      const runs = (await page.getTextContent({ includeMarkedContent: true })).items.filter((t) => 'str' in t && t.str.trim());
      for (const run of runs) {
        if (!('str' in run)) continue;
        const x = run.transform[4]!, y = run.transform[5]!;
        expect(x + run.width, run.str).toBeLessThan(width - 68);
        const collision = runs.find((other) => 'str' in other && other.transform[4]! > x + 0.1 &&
          other.transform[4]! < x + run.width - 0.8 && Math.abs(other.transform[5]! - y) < 1.5);
        expect(collision, run.str).toBeUndefined();
      }
    }
    const copy = await reconstruct(printed, { first: 1, last: printed.numPages, signal: new AbortController().signal, progress() {} });
    expect(copy.text.match(/\| Café con leche \| €1,25 \| Málaga \| 2026LT0123475 \| 2026-03-16 \| 30 \| 20 \|/g)).toHaveLength(4);
    expect(copy.text.match(/\| €250,70 \|/g)).toHaveLength(4);
    expect(copy.text).toContain('| next Tuesday | Compañía de Alimentos | Store in a cool, dry place. | The Shop LLC | España | ML | December |');
    expect(copy.text.replace(/\s+/g, '')).toContain('q'.repeat(150));
  } finally { await task.destroy(); }
});

test('one longer order number keeps the same table sizing and survives an ordinary multi-page PDF', async () => {
  const cells = (s: string) => s.split(';').slice(0, 8).join(';');
  const ids = Array.from({ length: 120 }, (_, i) => '2026LT' + (1213400 + i));
  const csv = [cells(headings), ...ids.map((id) => cells(product).replace('2026LT0123475', id))].join('\n');
  const original = readTable(encode(csv), { hint: 'csv' }).text;
  const text = original.replace(ids[43]!, '2026LT78322597');
  ids[43] = '2026LT78322597';
  const edited = convert(text).typst;
  expect(edited.split('\n')[0]).toBe(convert(original).typst.split('\n')[0]);
  expect(edited.match(/#fit-table/g)).toHaveLength(1);
  expect(edited).toContain('#fit-outlier[2026LT78322597]');
  const data = await compile({ text, settings: { theme: 'book', paper: 'a4', margins: 'normal' }, images: new Map() }, false);
  const task = getDocument({ data, useSystemFonts: false, fontExtraProperties: true });
  try {
    const printed = await task.promise;
    expect(printed.numPages).toBeGreaterThan(2);
    const copy = await reconstruct(printed, { first: 1, last: printed.numPages, signal: new AbortController().signal, progress() {} });
    expect(copy.text.match(/2026LT\d+/g)).toEqual(ids);
    expect(copy.text.match(/Order ID/g)).toHaveLength(1);
    expect(copy.text).toContain('| Málaga | 2026LT78322597 | 2026-03-16 |');
    const options = { first: 1, last: printed.numPages, signal: new AbortController().signal, progress() {}, keepPages: true };
    const separated = await reconstruct(printed, options);
    expect(separated.text.match(/2026LT\d+/g)).toEqual(ids);
    expect(separated.text.match(/Order ID/g)).toHaveLength(printed.numPages);
    expect(separated.text.split('[[pagebreak]]')).toHaveLength(printed.numPages);
    for (const [i, mark] of separated.original.marks!.entries()) {
      expect(separated.text.slice(0, separated.positions[i]).split('[[pagebreak]]')).toHaveLength(mark.page);
    }
    const middle = await reconstruct(printed, { ...options, first: 2, last: 2 });
    expect(middle.text).toMatch(/^\|(?:  \|){8}\n\|[ :|-]+\n\|/);
    expect(middle.text.match(/2026LT\d+/g)).toEqual(separated.text.split('[[pagebreak]]')[1]!.match(/2026LT\d+/g));
  } finally { await task.destroy(); }
});

test('ordinary JPEG sharing removes private markers and preserves the exact printed appearance', async () => {
  const settings = { paper: 'a4', margins: 'normal', theme: 'book' } as const;
  const path = 'photo.jpg' as ImagePath;
  const photo = privatePhoto(6);
  const text = '![Trip](photo.jpg)';
  const doc = { text, settings, images: new Map([[path, new Blob([photo], { type: 'image/jpeg' })]]) };
  const body = convert(text, new Set(doc.images.keys()));
  compiler.mapShadow('/images/photo.jpg', photo);
  compiler.addSource(MAIN_PATH, mainSource(preludeFor(settings, body.frontMatter), body.typst));
  const raw = await compiler.compile({ mainFilePath: MAIN_PATH, format: CompileFormatEnum.pdf });
  const original = raw.result as Bytes;
  expect(Buffer.from(original).includes('unpublished')).toBe(true);
  const plain = await compile(doc, false);
  expect(Buffer.from(plain).includes('unpublished')).toBe(false);
  expect((await inspect(plain)).pages).toEqual((await inspect(original)).pages);
  const editable = await compile(doc, true);
  const recovered = await unpack(new Archive((await attachedSource(editable)).bytes));
  expect(photo.equals(new Uint8Array(await recovered.images.get(path)!.arrayBuffer()))).toBe(true);
  expect((await inspect(editable)).pages).toEqual((await inspect(plain)).pages);
});

test.each([['short', '\uFEFF' + example], ['sample', repoText('src/sample.md')]])('ordinary → editable → open → ordinary, same pixels on every page of %s', async (name, text) => {
  const settings = { paper: 'a4', margins: 'normal', theme: 'book' } as const;
  const doc = { text, settings, images: new Map([[icon, image]]) };
  const shared = await compile(doc, false);
  const ordinary = await inspect(shared);
  const pdf = await compile(doc, true);
  const editable = await inspect(pdf);
  const read = await attachedSource(pdf);
  expect(read.changed).toBe(false);
  const current = { from: read.bytes.byteOffset - pdf.byteOffset, length: read.bytes.length, flate: false };
  expect((await attachedSource(pdf, current)).changed).toBe(false);
  const moved = new Uint8Array([...pdf, 5, 6, 7]);
  const replacement = await attachedSource(moved, { from: pdf.length, length: 3, flate: false });
  expect([...replacement.bytes]).toEqual([5, 6, 7]);
  expect(replacement.changed).toBe(true);
  await expect(attachedSource(pdf, null)).rejects.toThrow('unsupported PDF encoding');
  await expect(attachedSource(pdf, { ...current, length: pdf.length })).rejects.toThrow('range');
  expect([...editable.files.keys()]).toEqual([ATTACHMENT]);
  expect(editable.files.get(ATTACHMENT)).toEqual(read.bytes);
  const recovered = await unpack(new Archive(read.bytes));
  expect(recovered.text).toBe(text);
  expect(recovered.settings).toEqual(settings);
  expect(recovered.images.size).toBe(name === 'short' ? 1 : 0);
  if (name === 'short') expect(await recovered.images.get(icon)!.arrayBuffer()).toEqual(await image.arrayBuffer());
  const again = await inspect(await compile(recovered, false));
  expect(ordinary.files.size + again.files.size).toBe(0);
  expect(editable.pages).toEqual(ordinary.pages);
  expect(again.pages).toEqual(ordinary.pages);
  expect(again.pages.length).toBeGreaterThanOrEqual(name === 'short' ? 1 : 5);
  // Infer from the printed pages only. Include real fonts, marked content, operators, structure and raster crops.
  const task = getDocument({ data: shared.slice(), useSystemFonts: false, fontExtraProperties: true });
  try {
    const printed = await task.promise;
    expect(await inspectSource(printed, shared)).toEqual({});
    vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) });
    const copy = await reconstruct(printed, { first: 1, last: printed.numPages, signal: new AbortController().signal, progress() {} });
    expect(copy.original.method).toBe('inferred');
    expect(copy.original.marks).toHaveLength(copy.positions.length);
    expect(copy.original.marks!.every((m) => m.page > 0 && m.width > 0 && m.height > 0 && m.x >= 0 && m.x + m.width <= 1.001)).toBe(true);
    expect(copy.text).not.toMatch(/unpublished|Private draft|<!--/);
    if (name === 'short') {
      expect(convert(copy.text).frontMatter).toEqual({ title: 'Café in Málaga', authors: ['Zoë'], date: null });
      expect(copy.text).toContain('euros each.[^p1-1]');
      expect(copy.text).toContain('[^p1-1]: Includes **tax**.');
      expect(copy.text).toMatch(/\$6\s*\/\s*3\s*=\s*2\$/);
      expect(copy.text).toContain('| Coffee | 3 | €6 |');
      expect(copy.text).toContain('![Mark](page-1-figure-1.png)');
      expect(copy.images.size).toBe(1);
    } else {
      expect(copy.text.match(/^#+ .+/gm)).toEqual(text.match(/^#+ .+/gm));
      expect(copy.text.match(/^- \[[ x]\] .+/gm)).toEqual(text.match(/^- \[[ x]\] .+/gm));
      expect(copy.text).toContain('| 15.4 pt | 17.6 pt |\n| 12 pt | 14.4 pt | 16.8 pt | 19.2 pt |');
      expect(copy.text).toContain('fn badness(natural: f64, target: f64, stretch: f64, shrink: f64)');
      expect(copy.text).toContain('\\frac{W - w}{y}');
      expect(copy.text).toMatch(/!\[Equation on page \d+\]\(page-\d+-figure-\d+\.png\)/);
      expect(copy.original.marks?.filter((m) => m.issue?.includes('Complex formula')).length).toBeGreaterThanOrEqual(2);
    }
    // Missing attachments or hard formulas should never make the resulting Markdown unprintable.
    const inferred = await compile(copy, false);
    expect(inferred.length).toBeGreaterThan(1000);
  } finally {
    vi.unstubAllGlobals();
    await task.destroy();
  }
  if (name === 'short') {
    const edited = { ...recovered, text: recovered.text.replace('Málaga', 'Barcelona') };
    const next = await compile(edited, true);
    expect((await inspect(next)).pages).not.toEqual(ordinary.pages);
    expect((await unpack(new Archive((await attachedSource(next)).bytes))).text).toBe(edited.text);
    const changed = pdf.slice();
    changed[12] = changed[12]! ^ 1;
    expect((await attachedSource(changed)).changed).toBe(true);
    expect((await attachedSource(new Uint8Array([...pdf, 10, 32]))).changed).toBe(true);
    await expect(attachedSource(pdf.subarray(0, -80))).rejects.toThrow('index');
  }
});

test('printed links keep their labels without transferring local paths or embedded credentials', async () => {
  const text = [
    '[Web](https://example.test/) [Email](mailto:hello@example.test) [Call](tel:+123)',
    '[Local](file:///Users/Example/private-local-name.docx) [Folder](../private/local.pdf)',
    '[Private](https://who@intranet.example.test/doc) [Other](attachment:test.zip) [Data](data:text/plain,private-output)',
  ].join('\n\n');
  const doc = { text, settings: { theme: 'book', paper: 'a4', margins: 'normal' } as const, images: new Map() };
  const task = getDocument({ data: await compile(doc, false) });
  try {
    const page = await (await task.promise).getPage(1);
    const links = (await page.getAnnotations()).filter((a) => a.subtype === 'Link');
    expect(links.map((a) => a.unsafeUrl).sort()).toEqual(['https://example.test/', 'mailto:hello@example.test', 'tel:+123']);
    const content = (await page.getTextContent()).items.map((item) => 'str' in item ? item.str : '').join('');
    for (const word of ['Local', 'Folder', 'Private', 'Other', 'Data']) expect(content).toContain(word);
  } finally { await task.destroy(); }
  expect((await unpack(new Archive(await pack(doc)))).text).toBe(text);
});

test('ordinary PDF section links point to real headings and reconstruct across pages without source', async () => {
  const text = [
    '# Intro', 'Visit [the first](#caf%C3%A9) then [the other](#café-1).',
    '# Café', '[Back](#intro).', 'More about the subject of numbers. '.repeat(225), '# Café', 'Return to [the beginning](#intro).',
  ].join('\n\n');
  const data = await compile({ text, settings: { theme: 'book', paper: 'a4', margins: 'normal' }, images: new Map() }, false);
  const task = getDocument({ data, useSystemFonts: false, fontExtraProperties: true });
  try {
    const pdf = await task.promise;
    expect(pdf.numPages).toBeGreaterThan(1);
    const page = await pdf.getPage(1);
    const links = (await page.getAnnotations()).filter((a) => a.subtype === 'Link');
    expect(links.map((a) => a.dest)).toContain('liveprint-heading-3');
    const destination = await pdf.getDestination('liveprint-heading-3');
    expect(await pdf.getPageIndex(destination![0])).toBe(pdf.numPages - 1);
    const options = { signal: new AbortController().signal, progress() {}, first: 1 };
    const copy = await reconstruct(pdf, { ...options, last: pdf.numPages });
    expect(copy.text).toContain('Visit [the first](#café) then [the other](#café-1).');
    expect(copy.text).toContain('Return to [the beginning](#intro).');
    const part = await reconstruct(pdf, { ...options, last: 1 });
    expect(part.text).toContain('Visit [the first](#café) then the other.');
  } finally { await task.destroy(); }
});

test('only explicit top-level breaks advance the PDF, with no blank pages at the edges', async () => {
  const page = '[[pagebreak]]';
  const text = [page, 'First', page, page, '# Orders', 'Second', page, 'Third', page, 'Fourth', page, 'Fifth', page].join('\n\n');
  const data = await compile({ text, settings: { theme: 'book', paper: 'a4', margins: 'normal' }, images: new Map() }, false);
  const task = getDocument({ data, useSystemFonts: false });
  try {
    const pdf = await task.promise;
    expect(pdf.numPages).toBe(5);
    for (const [i, expected] of ['First', 'Orders Second', 'Third', 'Fourth', 'Fifth'].entries()) {
      const printed = await pdf.getPage(i + 1);
      const content = await printed.getTextContent();
      const text = content.items.map((item) => 'str' in item ? item.str : '').join(' ').replace(/\s+/g, ' ');
      expect(text).toContain(expected);
    }
  } finally { await task.destroy(); }
});

test('a language-only declaration localizes the native PDF and reconstructed table of contents once', async () => {
  const text = '---\nlang: es-ES\n---\n\n[[toc]]\n\n# Últimos pedidos\n\nMálaga y Bogotá.\n';
  for (const theme of ['book', 'paper', 'modern'] as const) {
    const data = await compile({ text, settings: { theme, paper: 'a4', margins: 'normal' }, images: new Map() }, false);
    const task = getDocument({ data, useSystemFonts: false, fontExtraProperties: true });
    try {
      const pdf = await task.promise;
      const page = await pdf.getPage(1);
      const content = await page.getTextContent();
      expect(content.lang).toBe('es-ES');
      expect(content.items.some((item) => 'str' in item && item.str === 'Índice')).toBe(true);
      const options = { signal: new AbortController().signal, progress() {}, first: 1, last: 1 };
      const copy = await reconstruct(pdf, options);
      expect(copy.text).toBe(text);
      expect(copy.text.slice(copy.positions![0]!)).toMatch(/^\[\[toc\]\]/);
    } finally { await task.destroy(); }
  }
});
