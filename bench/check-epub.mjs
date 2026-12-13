import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { unzipSync } from 'fflate';

export async function checkEpub({ pick, drop, page, button, nameIs, done, text, original, more, download, audit }) {
  const part = '# First\n\n![Map](map.png)\n\nMath $x^2$.[^a]';
  const rest = '# Más\n\n- [x] Café\n- [ ] Té';
  const doc = [part, '<!-- private draft -->', rest, '[^a]: A *note*.'].join('\n\n');
  await drop([
    { name: 'Book.md', type: 'text/markdown', buffer: Buffer.from(doc) },
    { name: 'map.png', type: 'image/png', buffer: readFileSync('public/icon-192.png') },
  ]);
  await nameIs('Book.md');
  await done();
  await more('epub');
  const title = page.getByLabel('Book title');
  const language = page.getByLabel('Language tag');
  assert.equal(await title.inputValue(), 'First');
  assert.equal(await language.inputValue(), 'und');
  await audit();
  await title.fill('North & South');
  await language.fill('en"/');
  await button('Download EPUB');
  assert.equal(await language.evaluate((el) => el.validity.valid), false);
  await language.fill('es-es');
  const book = await download(() => button('Download EPUB'));
  assert.equal(book.name, 'Book.epub');
  assert.equal(book.buffer.subarray(30, 58).toString(), 'mimetypeapplication/epub+zip');
  assert.equal(await text(), doc);
  const pkg = unzipSync(book.buffer);
  const read = (file) => Buffer.from(pkg['EPUB/' + file]).toString();
  assert.ok(pkg['EPUB/images/picture-1.png'] && pkg['EPUB/fonts/Math.woff2']);
  assert.match(read('package.opf'), /<dc:title>North &amp; South<\/dc:title>/);
  assert.match(read('package.opf'), /<dc:language>es-ES<\/dc:language>/);
  assert.match(read('contents.xhtml'), /chapter-2.xhtml#section-2/);
  assert.match(read('chapter-1.xhtml'), /<msup>/);
  assert.doesNotMatch(read('chapter-1.xhtml'), /private draft|document\.md|map\.png/);
  await pick('Copy.epub', book.buffer, 'application/epub+zip');
  await button('Preview Markdown');
  await button('Open Markdown copy');
  await nameIs('Copy.md');
  assert.equal(await text(), ['---\nlang: es-ES\n---', part.replace('map.png', 'picture-1.png').replace('^a', '^1'),
    rest, '[^1]: A *note*.\n'].join('\n\n'));
  await more('epub');
  assert.equal(await language.inputValue(), 'es-ES');
  await page.keyboard.press('Escape');
  await pick('Section.zip', book.buffer, 'application/zip');
  await page.getByLabel('First section').selectOption('2');
  await audit();
  await button('Preview Markdown');
  await button('Open Markdown copy');
  await nameIs('Section.md');
  assert.equal(await text(), rest + '\n');
  await original(book.buffer);
  return book.buffer;
}
