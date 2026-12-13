import assert from 'node:assert/strict';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { ledgerPdf } from './document-fixtures.mjs';

export async function checkLedger({ page, pick, button, nameIs, text, click, cursor, original, cm, audit, done }) {
  const file = ledgerPdf();
  await pick('Deliveries.pdf', file);
  await button('Reconstruct Markdown');
  await nameIs('Deliveries.md');
  const md = await text();
  assert.equal(md.match(/Order \| City/g)?.length, 1);
  assert.equal(md.match(/MK\d{5}/g)?.length, 160);
  const note = page.locator('#review-note');
  const sheet = page.locator('#original-paper');
  const which = page.locator('#original-page');
  const row = '| MK00054 | Cádiz | 17 | 3.50 | 59.50 | 2026-12-02 |';
  const point = async () => {
    await sheet.locator('canvas').waitFor();
    const box = await sheet.boundingBox();
    await sheet.click({ position: { x: 420 / 612 * box.width, y: (792 - 717 + 14 * 16) / 792 * box.height } });
  };
  await click('next-check');
  assert.equal(await cursor(), md.indexOf('| Order'));
  await click('next-check');
  assert.equal(await cursor(), md.indexOf('| MK00041'));
  assert.equal(await which.inputValue(), '2');
  await point();
  assert.equal(await cursor(), md.indexOf(row) + row.indexOf('59.50'));
  assert.match(await note.innerText(), /2 of 4 · Row 15, column 5/);
  const active = await page.locator('#original-mark').boundingBox();
  const paper = await sheet.boundingBox();
  assert.ok(Math.abs((active.x - paper.x) / paper.width - 400 / 612) < 0.006);
  assert.ok(Math.abs(active.height / paper.height - 16 / 792) < 0.003);
  await sheet.focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await text(), md);
  assert.equal(await cursor(), md.indexOf('3.50', md.indexOf('| MK00055')));
  const addition = '| New order | Paris | 12 | 2 | 24 | 2026-12-02 |\n';
  await page.evaluate(`${cm}.dispatch({changes:{from:${md.indexOf('| MK00050')},insert:${JSON.stringify(addition)}}})`);
  await point();
  assert.equal(await cursor(), (await text()).indexOf('59.50', (await text()).indexOf('| MK00054')));
  await page.keyboard.insertText('corrected ');
  assert.ok((await text()).includes('| corrected 59.50 |'));
  await page.keyboard.press('Control+z');
  assert.equal(await text(), md.replace('| MK00050', addition + '| MK00050'));
  await click('check-toggle');
  await audit();
  await done();
  await page.reload();
  await nameIs('Deliveries.md');
  await click('next-page');
  await point();
  assert.equal(await cursor(), md.indexOf(row) + row.indexOf('59.50') + addition.length);
  assert.equal(await page.locator('#check-toggle').getAttribute('aria-pressed'), 'true');
  await click('next-check');
  assert.equal(await cursor(), md.indexOf('| MK00081') + addition.length);
  await original(file);
}

/** Scrub beyond the retained raster pages, edit an evicted one, follow its link and independently read the PDF. */
export async function checkLongDocument({ page, pick, nameIs, done, click, cm, download }) {
  const source = Array.from({ length: 110 }, (_, i) =>
    `## Section ${i}\n\nThis **review** in *Málaga* costs 5 euros. Review the report and solve $x^2 + ${i}$.\n\n` +
    'Numbers: 12, 14 and 20. A short descriptive paragraph with a conclusion and more text. The cost may change.\n\n' +
    '| Product | Cost |\n| --- | ---: |\n| Coffee | 3.40 |\n| Tea | 2.75 |\n\n',
  ).join('') + 'The final entry mentions a spotted leopard.\n';
  await pick('Long.md', Buffer.from(source), 'text/markdown');
  await nameIs('Long.md');
  const pages = await page.locator('#pages .page').count();
  assert.ok(pages > 16);
  const picture = async (index) => {
    await page.evaluate((n) => {
      const el = document.querySelectorAll('#pages .page')[n];
      // Exercise the same hold-off on following the editing cursor as a reader-initiated scroll.
      el.parentElement.dispatchEvent(new WheelEvent('wheel'));
      el.parentElement.scrollTop = el.offsetTop - 20;
    }, index);
    await page.waitForFunction((n) => document.querySelectorAll('#pages .page canvas')[n]?.width > 0, index);
    const { hash, ink, count } = await page.evaluate((n) => {
      const all = [...document.querySelectorAll('#pages .page canvas')];
      const canvas = all[n], copy = document.createElement('canvas');
      copy.width = canvas.width;
      copy.height = canvas.height;
      const ctx = copy.getContext('2d');
      ctx.drawImage(canvas, 0, 0);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let hash = 0, ink = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] < 210 && data[i + 3]) {
          hash = Math.imul(hash, 31) + data[i] + i;
          ink++;
        }
      }
      return { hash, ink, count: all.filter((c) => c.width > 0).length };
    }, index);
    assert.ok(ink > 100 && count <= 16, JSON.stringify({ ink, count }));
    return hash;
  };
  const title = await picture(0);
  // The text of a deferred page is available for searching before it is drawn. A jump
  // to a match refines the spacing in place, keeping the browser's selection intact.
  await page.locator('#pages').hover();
  const layer = page.locator('#pages .page').last().locator('.text-layer');
  const distant = layer.locator('span', { hasText: 'spotted' }).last();
  await distant.waitFor({ state: 'attached' });
  assert.notEqual(await layer.getAttribute('data-estimated'), null);
  await distant.evaluate((span) => {
    // Find can start while the editor is still focused and awaiting layout.
    document.querySelector('.cm-content').cmTile.view.focus();
    const start = span.textContent.indexOf('spotted');
    const range = document.createRange();
    range.setStart(span.firstChild, start);
    range.setEnd(span.firstChild, start + 7);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  const end = await picture(pages - 1);
  await page.waitForFunction(() => !document.querySelector('#pages .page:last-child .text-layer')?.hasAttribute('data-estimated'));
  assert.equal(await distant.evaluate((span) => getSelection().anchorNode === span.firstChild && getSelection().toString()), 'spotted');
  await page.evaluate(() => getSelection().removeAllRanges());
  assert.equal(await picture(0), title);
  const at = source.indexOf('spotted');
  await page.evaluate(`${cm}.dispatch({changes:{from:${at},to:${at + 7},insert:"clouded"}})`);
  await done();
  assert.notEqual(await picture(pages - 1), end);
  await page.locator('#pages').hover();
  const span = layer.locator('span', { hasText: 'clouded' }).last();
  await span.waitFor();
  await span.scrollIntoViewIfNeeded();
  const center = await span.evaluate((element) => {
    const start = element.textContent.indexOf('clouded');
    const range = document.createRange();
    range.setStart(element.firstChild, start);
    range.setEnd(element.firstChild, start + 7);
    const box = range.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
  await page.mouse.click(center.x, center.y);
  await page.waitForFunction(`Math.abs(${cm}.state.selection.main.head - ${at + 3}) < 6`);
  const { buffer } = await download(() => click('download-pdf'));
  const task = getDocument({ data: new Uint8Array(buffer), verbosity: 0 });
  try {
    const printed = await task.promise;
    assert.equal(printed.numPages, pages);
    const content = await (await printed.getPage(pages)).getTextContent();
    assert.match(content.items.map((t) => t.str).join(' '), /clouded/);
  } finally { await task.destroy(); }
}
