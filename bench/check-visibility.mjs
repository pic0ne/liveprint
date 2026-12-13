import assert from 'node:assert/strict';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { unzipSync } from 'fflate';
import { coveredPdf, scannedPdf } from './document-fixtures.mjs';

// The interior of the pending redaction must be black, in both a review canvas and a shared picture.
function brightness(c) {
  const x = Math.round(c.width * 60 / 612), y = Math.round(c.height * (792 - 355) / 792);
  const pixels = c.getContext('2d').getImageData(x, y, Math.floor(178 * c.width / 612), Math.floor(10 * c.height / 792));
  return pixels.data.reduce((max, v, i) => i % 4 === 3 ? max : Math.max(max, v), 0);
}

export async function checkVisibility({ page, pick, button, click, nameIs, text, original, editable, attachments }) {
  const bytes = coveredPdf(), paper = page.locator('#original-paper canvas');
  const source = async () => unzipSync((await attachments((await editable()).buffer)).get('liveprint.zip'));
  const check = (s) => {
    assert.match(s, /White letters on a black box/);
    assert.match(s, /Visible correction/);
    assert.match(s, /Contact: \\\[…\\\] visible suffix/);
    assert.match(s, /Visible text over a blue tint/);
    assert.match(s, /Clipped rectangle/);
    assert.doesNotMatch(s, /account|Invisible|0123456|9876543|Black letters|Replaced|890|1234567890|white paper|private reason/);
  };
  await pick('Proposed.pdf', bytes);
  await button('Reconstruct Markdown');
  await nameIs('Proposed.md');
  await paper.waitFor();
  const markdown = await text();
  check(markdown);
  assert.match(markdown, /Marked for redaction/);
  assert.equal(await paper.evaluate(brightness), 0);
  await click('next-check');
  assert.match(await page.locator('#review-note').innerText(), /marked for redaction/);
  await click('capture');
  await button('Entire page');
  await button('Extract text');
  check(await page.getByLabel('Extracted Markdown').inputValue());
  await page.keyboard.press('Escape');
  assert.equal(await text(), markdown);
  check(Buffer.from((await source())['document.md']).toString('utf8'));
  await original(bytes);

  await pick('Masked.pdf', bytes);
  await page.getByLabel('Ignore the PDF text layer').check();
  await button('Reconstruct Markdown');
  await nameIs('Masked.md');
  await paper.waitFor();
  const jpeg = await loadImage(Buffer.from((await source())['page-1.jpg']));
  const copy = createCanvas(jpeg.width, jpeg.height);
  copy.getContext('2d').drawImage(jpeg, 0, 0);
  assert.ok(brightness(copy) < 10);
  await original(bytes);

  for (const [name, layer] of [['Hidden', true], ['Stamped', 'stamp']]) {
    const scan = scannedPdf('eng', layer);
    await pick(name + '.pdf', scan);
    await button('Reconstruct Markdown');
    await nameIs(name + '.md');
    assert.equal((await text()).trim(), '![Page 1](page-1.jpg)');
    await original(scan);
  }
}
