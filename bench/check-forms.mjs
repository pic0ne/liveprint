import assert from 'node:assert/strict';
import { formPdf } from './document-fixtures.mjs';

export async function checkForms({ page, pick, button, click, nameIs, text, cursor, original, audit }) {
  const bytes = formPdf();
  const answers = page.getByLabel('Include saved form answers');
  const visual = page.getByLabel('Ignore the PDF text layer');
  const paper = page.locator('#original-paper canvas');
  await pick('Blank.pdf', bytes);
  await answers.waitFor();
  assert.equal(await answers.isChecked(), false);
  await audit();
  await button('Reconstruct Markdown');
  await nameIs('Blank.md');
  await paper.waitFor();
  const blank = await text();
  assert.match(blank, /Your name[\s\S]+Meeting room[\s\S]+Bring materials/);
  assert.doesNotMatch(blank, /Ana|Test|North|South|\[x\]|private|password|restricted|value/);
  await original(bytes);

  await pick('Filled.pdf', bytes);
  await answers.check();
  await visual.check();
  assert.equal(await answers.isEnabled(), false);
  await visual.uncheck();
  assert.equal(await answers.isChecked(), true);
  await button('Reconstruct Markdown');
  await nameIs('Filled.md');
  await paper.waitFor();
  const filled = await text();
  assert.equal(filled.trim(), [
    '# Workshop registration', 'Your name — Ana \\*\\*Test\\*\\*', 'Meeting room — South',
    '- [x] Bring materials', 'Access code', 'Thank you.',
  ].join('\n\n'));
  // An old appearance stream says North, the choice's saved value actually means South.
  // Guide the reader back to this exact part of the unmodified page, including its answer box.
  for (const [i, label] of ['Your name', 'Meeting room', '- [x]'].entries()) {
    await click('next-check');
    const note = await page.locator('#review-note').innerText();
    assert.ok(note.startsWith(`${i + 1} of 3`) && note.includes('saved form answer'), note);
    assert.equal(await cursor(), filled.indexOf(label));
    const box = await page.locator('#original-mark').evaluate((node) =>
      [node.style.left, node.style.top, node.style.width].map(parseFloat));
    assert.ok(Math.abs(box[1] - (112 + i * 40) / 792 * 100) < 1.5, JSON.stringify(box));
    assert.ok(box[0] < 11 && box[2] > (i < 2 ? 55 : 15), JSON.stringify(box));
    await click('check-toggle');
  }
  assert.equal(await page.locator('#next-check').isEnabled(), false);
  await audit();
  await original(bytes);
}
