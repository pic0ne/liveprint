import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';

export async function pageInk(buffer) {
  const task = getDocument({ data: new Uint8Array(buffer), verbosity: 0 });
  try {
    const pdf = await task.promise;
    assert.equal(pdf.numPages, 1);
    const page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale: 2 });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    return canvas.toBuffer('image/png');
  } finally { await task.destroy(); }
}

/** Reflow the returned Markdown with Typst. Compare rendered pages independently of both
 * the Markdown and XML readers, including the fraction bar, vector weight and indentation. */
export async function checkEquations({ pick, button, nameIs, text, click, original, more, download }) {
  const sample = [
    '# Working notes',
    '- [ ] Prepare\n  - [x] Reviewed\n  - [ ] Follow up\n- [x] File copy',
    '3. Evidence\n\n   A second paragraph.\n\n   > Quoted note.\n4. Dates',
    '> First line.  \n> Next line.\n>\n> - One\n> - Two',
    String.raw`$$\binom{7}{3}=35,\quad \sum _{i=1}^{n} x_{i}y_{i}\in \mathbb{R}$$`,
    String.raw`$$\lVert \mathbf{x}\rVert =\sqrt{x_{1}^{2}+x_{2}^{2}},\qquad \hat{\theta}=\overline{x}$$`,
    String.raw`$$\begin{aligned}a & =b+c \\ x & =3\times 2\end{aligned}$$`,
    String.raw`$$P(x)=\begin{cases}0 & x<0 \\ 1 & x\ge 0\end{cases}$$`,
  ].join('\n\n') + '\n';
  await pick('Notes.md', Buffer.from(sample), 'text/markdown');
  await nameIs('Notes.md');
  const ink = async () => pageInk((await download(() => click('download-pdf'))).buffer);
  const before = await ink();
  for (const [kind, mime] of [
    ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['odt', 'application/vnd.oasis.opendocument.text'], ['html', 'text/html'],
  ]) {
    const file = await download(() => more(kind));
    await pick(`Notes-${kind}.${kind}`, file.buffer, mime);
    await button('Open Markdown copy');
    await nameIs(`Notes-${kind}.md`);
    assert.equal((await text()).replace(/\n +\n/g, '\n\n'), sample);
    assert.ok(before.equals(await ink()), `${kind} changed the rendered page`);
    await original(file.buffer);
  }
}

export async function checkInlineStyles({ pick, button, nameIs, text, click, original, more, download }) {
  const words = [
    'Under <u>review</u>, <mark>needed</mark> and <mark><u>both</u></mark>.',
    'SO<sub>4</sub><sup>2−</sup>, V<sub>out</sub> and 21<sup>st</sup>.',
    '<em>f</em><strong>ine</strong> print. Close <strong>this.</strong>Start anew.',
    '| Task | Detail |\n| --- | --- |\n| <mark>Flag</mark> | Re<sub>8</sub> |\n| <u>Check</u> | A<sup>1</sup> |',
    '- ~~Superseded~~ by <mark>updated text</mark>.[^1]',
    '[^1]: Includes <u>provisional</u> dates.',
  ].join('\n\n');
  await pick('Styles.md', Buffer.from(words), 'text/markdown');
  await nameIs('Styles.md');
  const plain = await download(() => click('download-pdf'));
  await pick('Print.pdf', plain.buffer);
  await button('Reconstruct Markdown');
  await nameIs('Print.md');
  assert.equal((await text()).replaceAll('[^p1-1]', '[^1]').trim(), words);
  await original(plain.buffer);
  const word = await download(() => more('docx'));
  const xml = unzipSync(word.buffer)['word/document.xml'];
  assert.match(new TextDecoder().decode(xml), /<w:highlight w:val="yellow"/);
  await pick('Styles.docx', word.buffer, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  await button('Open Markdown copy');
  await nameIs('Styles.md');
  assert.equal((await text()).trim(), words);
}

export async function checkPageBreaks({ page, pick, button, nameIs, done, text, click, original, more, download, attachments, audit }) {
  const letters = ['# Customers', 'First letter.', '[[pagebreak]]', '# Orders', 'Second letter.', '[[pagebreak]]', '# Delivery', 'Third letter.'].join('\n\n') + '\n';
  await pick('Letters.md', Buffer.from(letters), 'text/markdown');
  await nameIs('Letters.md');
  const pages = await download(() => click('download-pdf'));
  assert.equal((await attachments(pages.buffer)).size, 0);
  await pick('Boundaries.pdf', pages.buffer);
  const boundaries = page.getByLabel('Keep page breaks in Markdown');
  assert.equal(await boundaries.isChecked(), false);
  await page.getByLabel('To page').fill('1');
  assert.equal(await boundaries.isDisabled(), true);
  await page.getByLabel('To page').fill('3');
  await boundaries.check();
  await audit();
  await button('Reconstruct Markdown');
  await nameIs('Boundaries.md');
  assert.equal(await text(), letters);
  await original(pages.buffer);
  await click('show-preview');
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('End');
  await page.keyboard.insertText(' abroad');
  await done();
  const revised = letters.replace('Customers', 'Customers abroad');
  assert.equal(await text(), revised);
  const wordPages = await download(() => more('docx'));
  const wordXml = Buffer.from(unzipSync(wordPages.buffer)['word/document.xml']).toString();
  assert.equal(wordXml.match(/<w:br w:type="page"/g)?.length, 2);
  await pick('New letters.docx', wordPages.buffer, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  await button('Open Markdown copy');
  await nameIs('New letters.md');
  assert.equal(await text(), revised);
  const reprint = await download(() => click('download-pdf'));
  const checkPages = getDocument({ data: new Uint8Array(reprint.buffer), verbosity: 0 });
  try {
    assert.equal((await checkPages.promise).numPages, 3);
  } finally { await checkPages.destroy(); }
}
