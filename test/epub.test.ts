import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { ImagePath } from '../src/images';
import { EPUB } from '../src/interop/detect';
import { readPackage } from '../src/interop/epub/package';
import { bookSummary, readEpub } from '../src/interop/epub/read';
import { bookDetails, writeEpub } from '../src/interop/epub/write';
import { decode, encode, MiB } from '../src/interop/limits';
import { publish } from '../src/interop/publish';
import { languageTag } from '../src/interop/rich';
import { parseXml } from '../src/interop/tree';
import { Archive, archive } from '../src/interop/zip';

const png = new Uint8Array(readFileSync('public/icon-192.png'));
const settings = { paper: 'a4', margins: 'normal', theme: 'book' } as const;
const xhtml = 'application/xhtml+xml';
const content = (s: string) => encode(`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><link rel="stylesheet" href="../theme.css"/></head><body>${s}</body></html>`);
const container = encode(`<c:container xmlns:c="urn:oasis:names:tc:opendocument:xmlns:container"><c:rootfiles>
  <c:rootfile full-path="Book/main.opf" media-type="application/oebps-package+xml"/></c:rootfiles></c:container>`);
const opf = `<package xmlns="http://www.idpf.org/2007/opf" xmlns:d="http://purl.org/dc/elements/1.1/">
  <metadata><d:title>Test &amp; test</d:title><d:language>fr-ca</d:language><d:creator>Private author</d:creator>
  <meta property="rendition:layout">pre-paginated</meta></metadata>
  <manifest>
    <item id="n" href="text/toc.xhtml" properties="nav" media-type="${xhtml}"/>
    <item id="a" href="text/one.xhtml" media-type="${xhtml}"/>
    <item id="b" href="text/second%20part.xhtml" media-type="${xhtml}"/>
    <item id="p" href="art.png" media-type="image/png"/>
    <item id="f" href="text/notes.xhtml" media-type="${xhtml}"/>
    <item id="c" href="theme.css" media-type="text/css"/>
    <item id="z" href="display.otf" media-type="font/otf"/>
  </manifest>
  <spine><itemref idref="a"/><itemref idref="b"/><itemref idref="f" linear="no"/></spine>
</package>`;
function sample(spec = opf, extra: [string, Uint8Array<ArrayBuffer>][] = []) {
  return new Archive(archive(new Map([
    ['mimetype', encode(EPUB)], ['META-INF/container.xml', container], ['Book/main.opf', encode(spec)],
    ['Book/text/toc.xhtml', content(`<nav epub:type="toc"><ol><li><a href="one.xhtml"><span>First</span></a></li>
      <li><a href="second%20part.xhtml#b">Next</a></li></ol></nav><h1>Introduction</h1>`)],
    ['Book/text/second part.xhtml', content(`<h1 id="b">Two</h1><p><ruby>海<rp>(</rp><rt>うみ</rt><rp>)</rp></ruby>
      <span epub:type="pagebreak">172</span></p><p>B<a href="#note" epub:type="noteref">5</a></p>
      <aside id="note" epub:type="footnote"><p>Second note</p></aside>`)],
    ['Book/text/one.xhtml', content(`<h1>One</h1><p class="hide">Private part</p>
      <p>Text <span class="b">here</span><a href="notes.xhtml#note" role="doc-noteref">*</a></p>
      <img src="../art.png" alt="Cover"/><script src="https://invalid.invalid/">bad()</script>`)],
    ['Book/art.png', png], ['Book/theme.css', encode('h1,.b {font-weight:bold}.hide{display:none}')],
    ['Book/text/notes.xhtml', content(`<aside id="note" epub:type="footnote"><p>First <i>note</i><a epub:type="backlink" href="one.xhtml">Up</a></p></aside>
      <p>Private end matter</p><aside id="other" epub:type="footnote"><p>Other note</p></aside>`)],
    ...extra,
  ])));
}

test('spine beats archive order, with confined images, packaged styles, ruby and chapter-scoped endnotes', async () => {
  const zip = sample();
  expect(await bookSummary(zip)).toEqual({ title: 'Test & test', sections: ['First', 'Next'], fixed: true });
  const result = await readEpub(zip);
  expect(result.text).toBe([
    '---\nlang: fr-CA\n---', '# One', 'Text **here**[^1]', '![Cover](art.png)',
    '# Two', '海（うみ）', 'B[^2]', '[^1]: First *note*', '[^2]: Second note',
  ].join('\n\n') + '\n');
  expect(result.notes.join(' ')).toMatch(/fixed-layout/);
  expect(result.notes.join(' ')).toMatch(/Pronunciation/);
  expect(result.images.size).toBe(1);
  const part = await readEpub(zip, { first: 1, last: 1 });
  expect(part.text).toContain('[^1]: First *note*');
  expect(part.text).not.toMatch(/Two|Second note|Private|lang:/);
  expect(part.notes.join(' ')).toContain('1–1');
  await expect(readEpub(zip, { first: 1, last: 4 })).rejects.toThrow(/range/);
});

test('direct picture pages and navigation alongside actual prose are both readable', async () => {
  const zip = sample(opf.replace('<itemref idref="a"/><itemref idref="b"/>', '<itemref idref="n"/><itemref idref="p"/>'));
  const r = await readEpub(zip);
  expect(r.text).toContain('[[toc]]\n\n# Introduction\n\n![Page 2](art.png)');
  expect(r.images.size).toBe(1);
});

const encryption = (path: string) => encode(`<encryption xmlns:e="http://www.w3.org/2001/04/xmlenc#">
  <e:EncryptedData><e:CipherData><e:CipherReference URI="${path}"/></e:CipherData></e:EncryptedData></encryption>`);
test('rejects encrypted content, invalid or ambiguous books and missing reading order without using unrelated entries', async () => {
  const file = 'META-INF/encryption.xml';
  await expect(readPackage(sample(opf, [[file, encryption('Book/text/one.xhtml')]]))).rejects.toThrow(/protected/);
  await expect(readEpub(sample(opf, [[file, encryption('Book/display.otf')]]))).resolves.toMatchObject({ images: expect.any(Map) });
  await expect(readPackage(sample(opf, [['mimetype', encode('application/zip')]]))).rejects.toThrow(/EPUB/);
  await expect(readPackage(sample(opf.replace('text/one.xhtml', '../../one.xhtml')))).rejects.toThrow(/EPUB/);
  await expect(readPackage(sample(opf.replace('idref="b"', 'idref="a"')))).rejects.toThrow(/EPUB/);
  await expect(readPackage(sample(opf.replace('text/one.xhtml', 'text/second%20part.xhtml')))).rejects.toThrow(/same location/);
  await expect(readPackage(sample(opf.replace('idref="a"', 'idref="missing"')))).rejects.toThrow(/EPUB/);
  await expect(readPackage(sample('<!DOCTYPE package>' + opf))).rejects.toThrow(/declarations/);
});

test('generates a reflowable book with chapter navigation, native formulas, pictures, repeated notes and no editable package', async () => {
  const text = [
    '---\ntitle: Travel & science\nauthor: Ana\nlang: es-ES\nkey: private\n---', '[[toc]]',
    '# First', 'One $x^2$.[^n]', '![Tree](private-directory/p.png)', '### Branch',
    '| A | B |\n| --- | ---: |\n| C | 1 |', '# Two', 'Again.[^n]', '- [x] Done\n- [ ] Later',
    '# End', 'Last', '<!-- private -->', '[^n]: Real *note*.', '[^secret]: private',
  ].join('\n\n');
  const images = new Map([['private-directory/p.png' as ImagePath, new Blob([png])]]);
  const pub = await publish({ text, settings, images });
  const info = bookDetails(pub.doc);
  expect(info).toEqual({ title: 'Travel & science', language: 'es-ES' });
  const bytes = writeEpub(pub, info);
  expect(bytes[8]).toBe(0);
  expect(decode(bytes.subarray(30, 38 + EPUB.length))).toBe('mimetype' + EPUB);
  const zip = new Archive(bytes);
  const manifest = await readPackage(zip);
  expect(manifest.title).toBe(info.title);
  expect(manifest.spine).toHaveLength(3);
  const xml = new Map<string, string>();
  for (const name of zip.names) {
    expect(name).not.toMatch(/private|liveprint|document\.md/);
    if (!name.match(/\.(opf|xhtml|xml)$/)) continue;
    const doc = decode(await zip.read(name, MiB));
    xml.set(name, doc);
    expect(() => parseXml(doc.replace('<!DOCTYPE html>', ''))).not.toThrow();
    expect(doc).not.toMatch(/private|<script|https?:\/\/invalid/);
  }
  expect(xml.get('EPUB/contents.xhtml')).toMatch(/>First<\/a><ol><li>.*>Branch<\/a>/);
  expect(xml.get('EPUB/package.opf')).toContain('properties="mathml"');
  expect(xml.get('EPUB/chapter-2.xhtml')).toContain('<msup>');
  expect(xml.get('EPUB/chapter-2.xhtml')).toContain('id="fn1"');
  expect(xml.get('EPUB/chapter-2.xhtml')?.match(/href="#fn1"/g)).toHaveLength(2);
  const restored = await readEpub(zip);
  expect(restored.text).toBe(text.replace('\nkey: private', '').replace('private-directory/p.png', 'picture-1.png')
    .replace('\n\n<!-- private -->', '').replace('\n\n[^secret]: private', '').replaceAll('[^n]', '[^1]') + '\n');
  expect(restored.notes).toEqual([]);
  expect(restored.images.size).toBe(1);
});

test('a descriptive book title is separate from the filename and language never becomes script or an arbitrary attribute', async () => {
  expect(languageTag('es-es')).toBe('es-ES');
  expect(languageTag('zh-hant-tw')).toBe('zh-Hant-TW');
  expect(languageTag('en-X-hidden')).toBeUndefined();
  expect(languageTag('invalid" onclick="hello')).toBeUndefined();
  const pub = await publish({ text: '# שלום עולם\n\nא', settings, images: new Map() });
  const info = bookDetails(pub.doc);
  expect(info).toEqual({ title: 'שלום עולם', language: 'und' });
  expect(() => writeEpub(pub, { ...info, language: '<bad>' })).toThrow(/language/);
  const zip = new Archive(writeEpub(pub, { title: 'A < B', language: 'he' }));
  expect((await readPackage(zip)).direction).toBe('rtl');
  const chapter = decode(await zip.read('EPUB/chapter-1.xhtml', MiB));
  expect(chapter).toContain('<title>A &lt; B</title>');
  expect(chapter).toContain('dir="rtl"');
});
