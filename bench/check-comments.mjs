import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import { commentedWord, letterWord, reviewedPdf } from './document-fixtures.mjs';

export async function checkComments({
  page, pick, click, button, nameIs, text, cursor, original, editable, attachments, audit, done,
}, source, expected) {
  const marked = reviewedPdf(source);
  const note = page.locator('#review-note');
  const current = page.locator('#original-paper canvas');
  await pick('Feedback.pdf', marked);
  await page.getByText('Source may be out of date', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Read printed pages');
  await button('Use unverified source');
  await nameIs('Feedback.md');
  await current.waitFor();
  assert.equal(await text(), expected);
  assert.match(await note.innerText(), /Comment 1 of 2 · Highlight · Verify price <img/);
  assert.equal(await note.locator('img').count(), 0);
  await audit();
  const viewport = page.viewportSize();
  for (const [width, height] of [[320, 480], [375, 667], [568, 320], [640, 375]]) {
    await page.setViewportSize({ width, height });
    const sizes = await page.evaluate(() => {
      const scroller = document.querySelector('#original-scroll');
      const mark = document.querySelector('#original-mark');
      const widthOK = ['.bar', '.review-tools', '.review-controls', '.review-message']
        .every((s) => document.querySelector(s).scrollWidth <= document.querySelector(s).clientWidth + 1);
      return { widthOK, height: scroller.clientHeight, highlight: mark.getBoundingClientRect().width };
    });
    assert.ok(sizes.widthOK && sizes.height > 82 && sizes.highlight > 0, JSON.stringify({ width, height, sizes }));
    if (width === 375) await audit();
  }
  await page.setViewportSize(viewport);
  await click('comment-link');
  const apricots = expected.indexOf('Apricots');
  assert.equal(await cursor(), apricots);
  await click('check-toggle');
  await click('next-comment');
  await current.waitFor();
  assert.match(await note.innerText(), /Comment 2 of 2 · No text match · Note · Missing/);
  assert.equal(await page.locator('#comment-link').isVisible(), false);
  assert.equal(await cursor(), apricots);
  await click('next-comment');
  await current.waitFor();
  await page.keyboard.press('Control+Home');
  await page.keyboard.insertText('New line\n\n');
  await done();
  await click('comment-link');
  assert.equal(await cursor(), apricots + 'New line\n\n'.length);
  await page.keyboard.press('Control+z');
  assert.equal(await text(), expected);
  await done();
  await page.reload();
  await nameIs('Feedback.md');
  await current.waitFor();
  await click('comment-link');
  assert.equal(await cursor(), apricots);
  assert.equal(await page.locator('#check-toggle').getAttribute('aria-pressed'), 'true');
  await original(marked);
  const copy = unzipSync((await attachments((await editable()).buffer)).get('liveprint.zip'));
  const unpacked = unzipSync(source);
  assert.deepEqual(Object.keys(copy).sort(), Object.keys(unpacked).sort());
  assert.deepEqual(copy['document.md'], unpacked['document.md']);
  assert.ok(!Object.values(copy).some((file) => Buffer.from(file).includes('Verify price')));

  await pick('Repacked.pdf', reviewedPdf(source, true));
  await page.getByText(/unsupported PDF encoding/).waitFor();
  await button('Reconstruct Markdown');
  await nameIs('Repacked.md');
  await current.waitFor();
  assert.match(await text(), /Apricots.*19/s);
  assert.doesNotMatch(await text(), /Verify price|feedback|private draft/);
  await click('next-comment');
  assert.match(await note.innerText(), /Comment 1 of 2 · Highlight/);
  assert.equal(await cursor(), (await text()).indexOf('Apricots'));
  await click('next-comment');
  await current.waitFor();
  assert.match(await note.innerText(), /Comment 2 of 2 · Nearby passage/);
  assert.equal(await cursor(), (await text()).indexOf('A relocated'));
}
export async function checkOfficeComments({
  page, pick, click, button, nameIs, text, cursor, original, editable, attachments, more, download, audit, done,
}) {
  const file = commentedWord();
  const review = page.getByLabel('Review 4 comments');
  await pick('No feedback.docx', file);
  await review.waitFor();
  assert.equal(await review.isChecked(), false);
  await button('Open Markdown copy');
  await nameIs('No feedback.md');
  assert.equal(await page.locator('#show-original').isVisible(), false);
  const source = await text();
  assert.doesNotMatch(source, /Retired|Private|month to May|Unpublished|comment/);
  assert.match(source, /Contact Support by Friday/);

  await pick('Returned.docx', file);
  await review.check();
  await audit();
  await button('Open Markdown copy');
  await nameIs('Returned.md');
  assert.equal(await text(), source);
  const note = page.locator('#review-note');
  assert.match(await note.innerText(), /Is April confirmed/);
  assert.equal(await page.locator('#pages').isVisible(), true);
  assert.equal(await page.locator('#original-scroll').isVisible(), false);
  // The caret starts near the top of the editor. Its red line must pass below
  // the reviewer controls before crossing into the page preview.
  await page.waitForFunction(() => document.querySelector('.proof-leader path').getTotalLength() > 0);
  assert.ok(await page.evaluate(() => {
    const stroke = document.querySelector('.proof-leader path');
    const origin = stroke.ownerSVGElement.getBoundingClientRect();
    const preview = document.querySelector('#pages').getBoundingClientRect();
    for (let i = 0, end = stroke.getTotalLength(); i < end; i += 2) {
      const { x, y } = stroke.getPointAtLength(i);
      if (x + origin.left >= preview.left && y + origin.top < preview.top) return false;
    }
    return true;
  }));
  await click('comment-link');
  assert.equal(await cursor(), source.indexOf('April'));
  await click('next-comment');
  assert.equal(await cursor(), source.lastIndexOf('April'));
  await page.keyboard.insertText('late ');
  await done();
  await click('check-toggle');
  await click('next-comment');
  assert.equal(await cursor(), source.indexOf('20.00') + 5);
  assert.match(await note.innerText(), /<em>cost<\/em>/);
  assert.equal(await note.locator('em').count(), 0);
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 375, height: 667 });
  await audit();
  await click('next-comment');
  assert.match(await note.innerText(), /No text match/);
  assert.equal(await page.locator('#comment-link').isVisible(), false);
  await click('previous-comment');
  assert.equal(await cursor(), source.indexOf('20.00') + 5);
  await page.setViewportSize(viewport);
  await click('show-original');
  assert.equal(await note.isVisible(), false);
  await click('show-original');
  await page.reload();
  await nameIs('Returned.md');
  await click('next-comment');
  assert.equal(await page.locator('#check-toggle').getAttribute('aria-pressed'), 'true');
  assert.equal(await cursor(), source.lastIndexOf('April'));
  const revised = source.replace('**April** were', '**late April** were');
  assert.equal(await text(), revised);
  const bundle = unzipSync((await attachments((await editable()).buffer)).get('liveprint.zip'));
  assert.equal(Buffer.from(bundle['document.md']).toString(), revised);
  assert.deepEqual(Object.keys(bundle).sort(), ['document.md', 'liveprint.json']);
  const share = await download(() => more('docx'));
  const xml = Object.values(unzipSync(share.buffer)).map((file) => Buffer.from(file).toString()).join('');
  assert.doesNotMatch(xml, /Private reviewer|Change the second month|Retired account|comments.xml|private.invalid/);
  await original(file);
}

export async function checkLetter({ page, pick, button, click, nameIs, text, cursor, original, editable, attachments, audit }) {
  const file = letterWord();
  const viewport = page.viewportSize();
  for (const select of [false, true]) {
    const name = select ? 'Letter' : 'Body';
    await pick(name + '.docx', file);
    const panel = page.locator('.page-parts');
    await panel.locator('summary').click();
    const logo = panel.locator('img');
    await logo.waitFor();
    await logo.evaluate((n) => n.decode());
    const samples = await panel.innerText();
    assert.match(samples, /Córdoba/);
    assert.doesNotMatch(samples, /Terms|recipient|Internal|Página/);
    const header = panel.getByRole('checkbox', { name: 'First page header' });
    const footer = panel.getByRole('checkbox', { name: 'First page footer' });
    assert.equal(await header.isChecked(), false);
    await header.check();
    await footer.check();
    if (select) {
      await page.setViewportSize({ width: 320, height: 480 });
      await page.getByLabel('Review 4 comments').check();
      await audit();
    } else {
      await header.uncheck();
      await footer.uncheck();
    }
    await panel.locator('summary').click();
    if (select) assert.match(await panel.locator('summary').textContent(), /2 selected/);
    await button('Open Markdown copy');
    await nameIs(name + '.md');
    await page.setViewportSize(viewport);
    const src = await text();
    assert.doesNotMatch(src, /Terms|recipient|Internal|Página|Continuation/);
    if (select) {
      assert.match(src, /!\[\]\(letter.png\)Market[\s\S]+Córdoba[\s\S]+April[\s\S]+Call 555 0111\s*$/);
      await click('comment-link');
      assert.equal(await cursor(), src.indexOf('April'));
    } else assert.doesNotMatch(src, /Market|letter\.png|Córdoba|Call/);
    const bundle = unzipSync((await attachments((await editable()).buffer)).get('liveprint.zip'));
    assert.equal(Buffer.from(bundle['document.md']).toString(), src);
    assert.deepEqual(Object.keys(bundle).sort(), select ? ['document.md', 'letter.png', 'liveprint.json'] : ['document.md', 'liveprint.json']);
    await original(file);
  }
}
