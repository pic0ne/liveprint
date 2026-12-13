import { zipSync, zlibSync } from 'fflate';
import { expect, test } from 'vitest';
import { repoFile } from '../bench/typst-node';
import { editorText, isEdited, sourceText, untitled } from '../src/doc';
import { readImages } from '../src/files';
import { type ImagePath, safePath } from '../src/images';
import type { Bytes } from '../src/protocol';
import { Assets, checkedImage, imageInfo, printWidth } from '../src/interop/assets';
import { canOpen, detect, WORD } from '../src/interop/detect';
import { decode, encode, inflate, MAX_IMAGE, MiB } from '../src/interop/limits';
import { pack, readMarkdownArchive, unpack, type Source } from '../src/interop/source';
import { archive, Archive } from '../src/interop/zip';

const png = repoFile('public/icon-192.png');

test('PDF Flate streams grow only within their decoded byte budget', async () => {
  const bytes = encode('a'.repeat(131072));
  const compressed = new Uint8Array(zlibSync(bytes));
  expect((await inflate(compressed, 'deflate', { max: bytes.length })).length).toBe(bytes.length);
  await expect(inflate(compressed, 'deflate', { max: bytes.length - 1 })).rejects.toThrow('size limit');
});
const path = 'figures/café.png' as ImagePath;
const text = '\uFEFF# A title\r\n\r\n![A][mark]\r\n\r\n[mark]: figures/caf%C3%A9.png\r\n';
const source: Source = {
  text,
  settings: { theme: 'modern', paper: 'us-letter', margins: 'wide' },
  images: new Map([[path, new Blob([png])], ['unused.png' as ImagePath, new Blob(['private'])]]),
};

test('a standard ZIP contains only referenced image bytes and no personal file name', async () => {
  const zip = new Archive(await pack(source));
  expect(zip.names.sort()).toEqual(['document.md', path, 'liveprint.json']);
  expect(await zip.read('document.md', 200)).toEqual(encode(text));
  const recovered = await unpack(zip);
  expect(recovered.text).toBe(text);
  expect(recovered.settings).toEqual(source.settings);
  expect(recovered.images.size).toBe(1);
  expect(new Uint8Array(await recovered.images.get(path)!.arrayBuffer())).toEqual(png);
});

test('custom code and the saved logo are never part of a source export', async () => {
  const custom = { ...source, settings: { ...source.settings, theme: 'custom' as const, prelude: 'unsafe' } };
  const zip = new Archive(await pack(custom));
  const meta = decode(await zip.read('liveprint.json', 4096));
  expect(meta).not.toContain('unsafe');
  expect((await unpack(zip)).settings.theme).toBe('book');
});

test('BOM, line endings and unsaved detection follow the Markdown file', () => {
  const { file } = untitled(text);
  const normalized = editorText(text);
  expect(normalized.startsWith('#')).toBe(true);
  expect(isEdited(normalized, file)).toBe(false);
  expect(sourceText(normalized, file)).toBe(text);
  expect(sourceText(normalized + 'More\n', file)).toBe(text + 'More\r\n');
  const mixed = 'One\nTwo\rThree\r\n';
  expect(sourceText(editorText(mixed), untitled(mixed).file)).toEqual(mixed);
});

test.each([
  ['future version', { version: 4000 }],
  ['theme', { settings: { ...source.settings, theme: 'custom' } }],
  ['paper', { settings: { ...source.settings, paper: 'tabloid' } }],
  ['digest', { markdown: 'wrong' }],
  ['missing images', { images: [] }],
  ['path', { images: [{ path: '../escape.png', sha256: 'x' }] }],
])('rejects a package with an invalid %s even with fresh ZIP checksums', async (_, changes) => {
  const zip = new Archive(await pack(source));
  const meta = JSON.parse(decode(await zip.read('liveprint.json', 4096)));
  const bad = new Archive(archive(new Map([
    ['document.md', encode(text)], [path, png], ['liveprint.json', encode(JSON.stringify({ ...meta, ...changes }))],
  ])));
  await expect(unpack(bad)).rejects.toThrow();
});

test('an image must actually belong to this source and match its declared hash', async () => {
  const zip = new Archive(await pack(source));
  const entries = new Map([
    ['document.md', encode(text)], [path, repoFile('public/icon-512.png')], ['liveprint.json', await zip.read('liveprint.json', 4096)],
  ]);
  await expect(unpack(new Archive(archive(entries)))).rejects.toThrow('damaged');
  entries.delete(path);
  entries.set('other.png', png);
  await expect(unpack(new Archive(archive(entries)))).rejects.toThrow();
});

test.each(['../x.png', 'a/../x.png', 'a/%2e%2e/x.png', '.liveprint/logo.png', 'a/.hidden/x.png', 'x\\y.png', 'C:\\x.png', '/x.png', 'a//x.png',
  'x\0.png', 'x\u202e.png', 'x%3Ay.png', 'AUX.png', 'a?/x.png', 'folder./x.png', 'NUL/file.png', 'COM¹/x.png',
  '字'.repeat(90) + '.png'])('rejects unsafe imported path %j', (name) => {
  expect(safePath(name)).toBe(false);
});

test.each(['x.png', 'folder/日.png', 'figures/€ 50%.png'])('allows safe paths %s', (name) => {
  expect(safePath(name)).toBe(true);
});

test.each([
  ['Icon.png', 'icon.PNG'], ['café.png', 'cafe\u0301.png'], ['document.md/pic.png', 'other.png'],
  ['a.PNG/b.png', 'a.png'], ['a.PNG', 'a.png/b.png'], ['Liveprint.JSON/pic.png', 'other.png'],
])('source files can safely share a folder across platforms (%s and %s)', async (a, b) => {
  const images = new Map([a, b].map((path) => [path as ImagePath, new Blob([png])]));
  await expect(pack({ ...source, images, text: `![a](${a}) ![b](${b})` })).rejects.toThrow('conflicts');
});

test('imported image names avoid local directories, reserved device names, duplicates and overlong components', async () => {
  const assets = new Assets(new Map([['Test.PNG/foo.png' as ImagePath, new Blob([png])]]));
  expect(await assets.add('test.png', png)).toBe('test-2.png');
  expect(await assets.add('TEST.png', png)).toBe('TEST-3.png');
  expect(await assets.add('NUL.png', png)).toBe('image-NUL.png');
  expect(safePath(await assets.add('字'.repeat(120), png))).toBe(true);
});

test('automatic folder lookups are limited to supported image files', async () => {
  const reads: string[] = [];
  const folder = { getFileHandle: async (name: string) => {
    reads.push(name);
    return { getFile: async () => new File([png], name) };
  } } as FileSystemDirectoryHandle;
  const found = await readImages(folder, ['note.md', 'data', 'img.PNG', 'x.png.zip', 'path/report.pdf'] as ImagePath[]);
  expect([...found.keys()]).toEqual(['img.PNG']);
  expect(reads).toEqual(['img.PNG']);
});

test('rejects inconsistent ZIP names, checksums and wrong sizes before using content', async () => {
  const data = archive(new Map([['text', encode('Hello')]]));
  const bad = data.slice();
  bad[30] = 97;
  expect(() => new Archive(bad)).toThrow();
  const wrong = data.slice();
  wrong[34] = 0;
  await expect(new Archive(wrong).read('text', 20)).rejects.toThrow('damaged');
  await expect(new Archive(data).read('text', 4)).rejects.toThrow('too large');
  expect(() => new Archive(zipSync({ '../evil': encode('xxx') }) as Bytes)).toThrow('unsafe');
  const expanding = zipSync({ long: new Uint8Array(MiB) }) as Bytes;
  const dir = new DataView(expanding.buffer, expanding.byteOffset, expanding.length);
  dir.setUint32(dir.getUint32(expanding.length - 6, true) + 24, 100, true);
  expect(() => new Archive(expanding)).toThrow('damaged');
  dir.setUint32(22, 100, true);
  await expect(new Archive(expanding).read('long', 500)).rejects.toThrow('beyond');
  await expect(inflate(encode('bad'), 'deflate', 0)).rejects.toThrow();
});

test('one compressed member cannot overlap the next local file header', () => {
  const zip = archive(new Map([['a', encode('Hello')], ['b', encode('Goodbye')]]));
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const offset = view.getUint32(zip.length - 6, true);
  for (const at of [18, 22, offset + 20, offset + 24]) view.setUint32(at, 10, true);
  expect(() => new Archive(zip)).toThrow('damaged');
});

test('ordinary compressed ZIP entries are decompressed selectively', async () => {
  const zip = new Archive(archive(new Map([['word/document.xml', encode('Hi'.repeat(500))]]), 6));
  expect(decode(await zip.read('word/document.xml', 1024))).toEqual('Hi'.repeat(500));
});

test('ordinary Markdown ZIP reads just the chosen file and safe relative pictures, preserving source bytes', async () => {
  const raw = text + '\r\n![Other](elsewhere.jpg) ![Hidden](.folder/logo.png) ![Binary](file.exe) ![Broken](bad.png)\r\n';
  const zip = new Archive(archive(new Map([
    ['Book/main.md', encode(raw)], ['Book/figures/café.png', png], ['Book/bad.png', encode('damaged')],
    ['elsewhere.jpg', png], ['Book/unrelated.png', png], ['Book/.folder/logo.png', png], ['Book/file.exe', png],
    ['Outro.md', encode('Other material')], ['Book/settings.json', encode('{"theme":"custom"}')],
  ]), 6));
  const copy = await readMarkdownArchive(zip, 'Book/main.md');
  expect(copy.text).toBe(raw);
  expect([...copy.images.keys()]).toEqual([path]);
  expect(copy.settings).toBeUndefined();
  expect(copy.notes.join(' ')).toContain('4 missing');
  expect((await readMarkdownArchive(zip, 'Outro.md')).images.size).toBe(0);
});

test('images are checked by signature and size, with a matching extension', async () => {
  await expect(checkedImage(png, 'file.jpg' as ImagePath)).rejects.toThrow('extension');
  expect(() => imageInfo(new Uint8Array(MAX_IMAGE + 1))).toThrow();
  const huge = png.slice();
  new DataView(huge.buffer).setUint32(16, 200_000);
  expect(() => imageInfo(huge)).toThrow('dimensions');
  expect(imageInfo(printWidth(png, 64))).toMatchObject({ type: 'image/png', width: 192, height: 192 });
  expect(imageInfo(repoFile('public/icon.svg')).type).toBe('image/svg+xml');
});

test.each(['<foreignObject/>', '<script/>', '<svg onload="a"/>', '<image href="https://invalid.example"/>', '<style>@import "x";</style>',
  '<style>.x {background:image-set("https://invalid.example")}</style>', '<style>@im<!-- -->port "bad";</style>',
  '<style>path {fill:u<![CDATA[rl(https://invalid.example)]]>}</style>', '<g style="list-style-image:image(\\000022file)"/>',
  '<use href="javascript:alert(1)"/>', '<image href="&#x68;ttps://example.invalid/x.png"/>', '<animate/>', '<style>.a {fill:url(https://example.invalid)}</style>'])('rejects active SVG %s', (markup) => {
  expect(() => imageInfo(encode(`<svg xmlns="http://www.w3.org/2000/svg">${markup}</svg>`))).toThrow();
});

test('allows static local paint and labels that merely resemble stylesheet text', () => {
  const picture = encode(`<svg xmlns="http://www.w3.org/2000/svg" width="30" height="50">
    <style><![CDATA[.a{fill:url('#paint')}]]></style><linearGradient id="paint"/>
    <text class="a">A@B \\ English</text></svg>`);
  expect(imageInfo(picture)).toEqual({ type: 'image/svg+xml', width: 30, height: 50 });
});

test.each([
  ['really.md', 'text/plain', '%PDF-1.6', 'pdf'],
  ['test.docx', WORD, 'PK\x03\x04', 'archive'],
  ['hello', 'text/plain', '<!DOCTYPE html>', 'html'],
  ['test.md', 'text/markdown', '<body>a</body>', 'markdown'],
  ['document.htm', '', '<p>text</p>', 'html'],
  ['review.doc', 'application/msword', '<?xml version="1.0"?><html xmlns:w="urn:schemas-microsoft-com:office:word">', 'html'],
  ['orders.csv', 'application/vnd.ms-excel', 'Item,Price', 'csv'],
  ['doc.bin', 'application/octet-stream', '%PDF-2.0', 'pdf'],
])('detects %s without trusting a misleading MIME', (name, type, raw, expected) => {
  expect(detect({ name, type }, encode(raw))).toBe(expected);
});

test('a BOM can identify a UTF-16 HTML report in a legacy Office wrapper without enabling direct edits', () => {
  const bytes = new Uint8Array(Buffer.from('\ufeff<html><body>Informe</body></html>', 'utf16le'));
  expect(detect({ name: 'Informe.doc', type: 'application/msword' }, bytes)).toBe('html');
  expect(detect({ name: 'Informe.xls', type: 'application/vnd.ms-excel' }, bytes)).toBe('html');
  expect(detect({ name: 'Informe.txt', type: 'text/plain' }, bytes)).toBe('text');
});

test('the picker recognizes scan bytes without making an ordinary image drop change documents', () => {
  expect(detect({ name: 'scan.md', type: 'text/plain' }, png)).toBe('image');
  expect(detect({ name: 'scan', type: '' }, new Uint8Array([0xff, 0xd8, 0xff]))).toBe('image');
  expect(detect({ name: 'scan', type: '' }, encode('RIFF0000WEBP'))).toBe('image');
  expect(canOpen({ name: 'image.jpg', type: 'image/jpeg' })).toBe(false);
  expect(() => detect({ name: 'broken.jpg', type: 'text/plain' }, encode('bad'))).toThrow('JPEG');
});

test.each([['mistake.pdf', 'text'], ['binary.txt', '\x00\x01'], ['corrupt.docx', 'bad'], ['legacy.doc', 'old']])('refuses %s as writable text', (name, raw) => {
  expect(() => detect({ name, type: 'text/plain' }, encode(raw))).toThrow();
});
