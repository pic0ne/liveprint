import assert from 'node:assert/strict';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { unzipSync } from 'fflate';
import { illustratedPhoto, invoicePhoto, photoPage, photographedPdf, privateRaster } from './document-fixtures.mjs';

const prose = [
  'These records are for the coming season.',
  'We keep the charts near the front desk.',
  'The blue folder contains the new timetable.',
  'Open every Thursday from nine until noon.',
  'Return borrowed books to the library.',
  'Visitors can request a copy of the report.',
].join(' ');

/** Cancel a real recognition pass and retry on the same scan. The working bitmap is deskewed,
 * the original still tilted and the two panels remain one color figure between the paragraphs. */
export async function checkIllustrations({ page, recognize, pick, button, click, cursor, original, text, editable, attachments }) {
  const before = await text();
  const bytes = photoPage(illustratedPhoto(5));
  await pick('Book.pdf', bytes);
  await page.locator('.ocr-language select').selectOption('eng');
  await page.evaluate(() => {
    const status = document.querySelector('#document-detail');
    const monitor = new MutationObserver(() => {
      if (!/Recognizing text.*\d+%/.test(status.textContent)) return;
      monitor.disconnect();
      const cancel = document.activeElement;
      window.scanProgress = cancel?.textContent === 'Cancel';
      if (window.scanProgress) cancel.click();
    });
    monitor.observe(status, { subtree: true, childList: true });
  });
  await button('Reconstruct Markdown');
  await page.waitForFunction(() => document.querySelector('.actions').getAttribute('aria-busy') !== 'true');
  assert.equal(await page.evaluate(() => window.scanProgress), true, 'Cancel must stay focused throughout recognition');
  assert.equal(await text(), before);
  const md = await recognize('Book', 'eng', bytes);
  assert.match(md, /^# The harbor at sunset[\s\S]*lighthouse\.\n\n!\[Illustration on page 1\]\(page-1-figure-1\.jpg\)\n\nOur fishing boats[\s\S]*10 May 2026/);
  assert.equal(md.match(/!\[/g)?.length, 1);
  const start = md.indexOf('![Illustration');
  for (let i = 0; i < 6 && await cursor() !== start; i++) await click('next-check');
  assert.equal(await cursor(), start);
  assert.match(await page.locator('#review-note').textContent(), /Check the cropped figure/);
  const position = await page.locator('#original-mark').evaluate(({ style }) => [style.left, style.top, style.width, style.height].map(parseFloat));
  const [x, y, w, h] = position;
  assert.ok(x < 12 && x > 2 && y < 33 && y > 25 && w > 78 && w < 90 && h > 29 && h < 39, position.join(' '));
  await original(bytes);
  const source = (await attachments((await editable()).buffer)).get('liveprint.zip');
  const picture = await loadImage(unzipSync(source)['page-1-figure-1.jpg']);
  const ctx = createCanvas(80, 40).getContext('2d');
  assert.ok(picture.width / picture.height > 2 && picture.width / picture.height < 2.4);
  ctx.drawImage(picture, 0, 0, 80, 40);
  const color = (u, v) => ctx.getImageData(u, v, 1, 1).data;
  assert.ok(color(8, 8)[2] > 170 && color(8, 8)[0] < 85, 'Left blue sky is missing');
  assert.ok(color(70, 8)[0] > 205 && color(70, 8)[2] < 110, 'Right sunset is missing');
  assert.ok(color(9, 36)[0] < 70 && color(69, 36)[0] < 70, 'The illustration was cropped or tilted');
}

const invoice = [
  '| Product | Description | Units | Amount |',
  '| --- | --- | --- | --- |',
  '| Coffee | Dark roast from Colombia | 12 | 42.00 |',
  '| Peaches |  | 10 | 12.50 |',
  '| Bread | Wholemeal | 2 | 4.90 |',
  '| Tea | Green | 7 | 11.20 |',
  '| Butter | Salted | 3 | 6.60 |',
  '| Total |  | 34 | 77.20 |',
].join('\n');

export async function checkInvoices({ page, recognize, pick, button, click, cursor, original, nameIs, text, audit }) {
  const before = await text();
  await pick('Copy.png', privateRaster('png'), 'image/png');
  await button('Cancel');
  assert.equal(await text(), before);
  for (const type of ['png', 'webp']) {
    const bytes = privateRaster(type, 6);
    await pick(`Swatch-${type}.${type}`, bytes, 'application/octet-stream');
    await button('Keep as image');
    await nameIs(`Swatch-${type}.md`);
    await page.locator('#original-paper canvas').waitFor();
    assert.equal(await text(), '![Page 1](page-1.jpg)\n');
    assert.match(await page.locator('#review-note').textContent(), /Use Capture/);
    await original(bytes);
  }
  const jpeg = invoicePhoto(5);
  await pick('Order.jpg', jpeg, 'image/jpeg');
  await page.getByRole('dialog', { name: 'Open a scanned image?' }).waitFor();
  await audit();
  await page.getByLabel('Recognition language').selectOption('eng');
  await button('Recognize text');
  await nameIs('Order.md');
  const md = await text();
  assert.ok(md.includes(invoice), md);
  assert.match(md, /Harbour Stores  \n10 Market Street  \nBrighton\n\nInvoice 10482  \n12 July 2025/);
  await original(jpeg);
  await page.locator('#original-paper canvas').waitFor();
  for (let i = 0; i < 10 && await cursor() !== md.indexOf('| Product'); i++) await click('next-check');
  assert.equal(await cursor(), md.indexOf('| Product'));
  const uncertain = page.locator('#original-mark span');
  // Rasterizers may already have read the digit correctly on the first pass.
  if ((await page.locator('#review-note').textContent()).includes('“7”')) {
    const { x, y } = await uncertain.first().evaluate((el) => {
      const box = el.getBoundingClientRect(), paper = el.closest('#original-paper').getBoundingClientRect();
      return { x: (box.x + box.width / 2 - paper.x) / paper.width, y: (box.y + box.height / 2 - paper.y) / paper.height };
    });
    assert.ok(x > 0.60 && x < 0.65 && y > 0.54 && y < 0.58, `Expected the flagged quantity on the received photo, got ${x}, ${y}`);
  }
  await click('capture');
  await page.getByText('The scan is straightened here', { exact: false }).waitFor();
  await page.locator('.ocr-language select').selectOption('eng');
  await button('Recognize text');
  const field = page.getByLabel('Recognized Markdown');
  await field.waitFor();
  assert.equal((await field.inputValue()).trim(), invoice);
  await button('Cancel');
  assert.equal(await text(), md);
  const paper = page.locator('#original-paper');
  const box = await paper.boundingBox();
  await paper.click({ position: { x: 0.625 * box.width, y: 0.56 * box.height } });
  assert.equal(await cursor(), md.indexOf('| 7 | 11.20') + 2);
  assert.match(await page.locator('#review-note').innerText(), /Row 5, column 3/);
  for (const line of process.env.LIVEPRINT_SCAN_SAMPLES ? [0, 0.8, 2] : [0]) {
    const result = await recognize('Sheet-' + line, 'eng', photoPage(invoicePhoto(0, line)));
    assert.ok(result.includes(invoice), result);
  }
  return jpeg;
}

/** The source is never rotated. Check the original coordinates of two printed lines far apart on the page. */
export async function checkScans({ page, recognize, click, cursor, original }) {
  const cases = process.env.LIVEPRINT_SCAN_SAMPLES
    ? [[0], [4.3], [-7], [90], [-90], [180], [94.8], [-90, true], [0, true], [6, true]]
    : [[94.8], [-90, true]];
  const region = page.locator('#original-mark');
  for (const [i, [angle, faint]] of cases.entries()) {
    const bytes = photographedPdf(angle, faint);
    const md = await recognize('Camera' + i, 'eng', bytes);
    assert.equal(md, '# Harbour office\n\n' + prose + '\n\nReference 72845\n');
    const expectInside = async (x, y) => {
      const r = angle * Math.PI / 180;
      const fx = (600 + Math.cos(r) * x - Math.sin(r) * y) / 1200;
      const fy = (7 + 0.51 * (750 + Math.sin(r) * x + Math.cos(r) * y)) / 792;
      await region.waitFor();
      const [left, top, width, height] = await region.evaluate(({ style }) =>
        [style.left, style.top, style.width, style.height].map((s) => parseFloat(s) / 100));
      assert.ok(width * height < 0.025 && fx >= left && fx < left + width && fy >= top && fy < top + height,
        JSON.stringify({ angle, fx, fy, left, top, width, height }));
    };
    await expectInside(-260, -365);
    await click('next-check');
    await click('next-check');
    assert.equal(await cursor(), md.indexOf('Reference'));
    await expectInside(-278, 197);
    if (!i) await original(bytes);
  }
  if (process.env.LIVEPRINT_SCAN_SAMPLES) {
    // At quality zero it is safer to offer the original page image than confident-looking nonsense.
    assert.match(await recognize('Illegible', 'eng', photographedPdf(0, true, 0)), /^!\[Page 1\]/);
  }
}
