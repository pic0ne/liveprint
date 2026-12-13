import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';

export async function checkWebPage({ page, pick, button, nameIs, text, original, editable, attachments, audit }, picture) {
  const html = Buffer.from(`<!doctype html><html lang="es"><head><title>Café</title>
    <meta name="author" content="Unpublished"></head><body><p align="center">Café</p>
    <p>Menu</p><img alt="logo" src="Caf%C3%A9_files/image01.png">
    <img hidden src="Café_files/draft.png"><img alt="price" src="Café_files/price.png">
    <img src="../private.png" alt="omitted"><img src="Café_files/staff.md" alt="document">
    <img src="https://invalid.example/tracker.png" alt="external"></body></html>`);
  await pick('Café.html', html, 'text/html');
  await page.getByText('2 local images missing').click();
  assert.deepEqual(await page.locator('dialog details li').allTextContents(), ['Café_files/image01.png', 'Café_files/price.png']);
  await audit();
  const select = async (name) => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), button('Choose images…')]);
    assert.ok(chooser.isMultiple());
    await chooser.setFiles([{ name, mimeType: 'image/png', buffer: picture }]);
  };
  await select('unrelated.png');
  await page.getByText(/No matching images were found/).waitFor();
  await select('image01.png');
  await page.getByText('1 local image missing').waitFor();
  await page.evaluate((base64) => {
    window.reads = [];
    window.showDirectoryPicker = async (options) => {
      reads.push(options.mode);
      return {
        name: 'Café_files',
        getDirectoryHandle: async () => { throw new DOMException('Missing', 'NotFoundError'); },
        getFileHandle: async (name, flags) => {
          reads.push([name, !!flags?.create]);
          return { getFile: async () => new File([Uint8Array.from(atob(base64), (s) => s.charCodeAt(0))], name, { type: 'image/png' }) };
        },
      };
    };
  }, picture.toString('base64'));
  await button('Choose folder…');
  await page.locator('.source-sample').filter({ hasText: 'price.png' }).waitFor();
  await button('Open Markdown copy');
  await nameIs('Café.md');
  assert.deepEqual(await page.evaluate(() => { delete window.showDirectoryPicker; return reads; }), ['read', ['price.png', false]]);
  const md = await text();
  assert.match(md, /^---\ntitle: Café\nlang: es\n---/);
  assert.match(md, /!\[logo\]\(image01\.png\)/);
  assert.match(md, /!\[price\]\(price\.png\)/);
  assert.doesNotMatch(md, /private\.png|tracker|Unpublished|staff\.md|unrelated|draft/);
  await original(html);
  const files = unzipSync((await attachments((await editable()).buffer)).get('liveprint.zip'));
  assert.deepEqual(Object.keys(files).sort(), ['document.md', 'image01.png', 'liveprint.json', 'price.png']);
  for (const name of ['image01.png', 'price.png']) assert.ok(picture.equals(files[name]));
}
