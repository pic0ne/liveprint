// Production build, fresh profile. Run after a build or with npm run check:interop.
// Set BROWSER=firefox or BROWSER=webkit for the other engines used by check:browsers.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import { unzipSync, zipSync } from 'fflate';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { foreignPdf, illustratedReport, markedSections, scannedPdf, taggedEquations } from './document-fixtures.mjs';
import { checkIllustrations, checkInvoices, checkScans } from './check-scans.mjs';
import { checkComments, checkLetter, checkOfficeComments } from './check-comments.mjs';
import { checkComparison } from './check-comparison.mjs';
import { checkForms } from './check-forms.mjs';
import { checkVisibility } from './check-visibility.mjs';
import { checkLedger, checkLongDocument } from './check-long-document.mjs';
import { checkEquations, checkInlineStyles, checkPageBreaks, pageInk } from './check-pages.mjs';
import { checkWebPage } from './check-web-page.mjs';
import { checkEpub } from './check-epub.mjs';
import { checkPairedDrops, checkRepeat, checkRetention, checkTemporary } from './check-retention.mjs';
import { checkLanguage } from './check-language.mjs';
import { checkEncoding } from './check-encoding.mjs';
import { checkSheets, checkTablePaste, checkWorkbookExport } from './check-sheets.mjs';
import { checkFirstInstall, checkInstall, checkOffline, preview } from './check-offline.mjs';
import { checkPhotos, checkPictures } from './check-pictures.mjs';

const engine = process.env.BROWSER ?? 'chrome';
const { url, server, network } = await preview();
const browser = await ({ chrome: chromium, firefox, webkit })[engine].launch(
  engine === 'chrome' ? { executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome' } : {},
);
const context = await browser.newContext({ viewport: { width: 1370, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
page.setDefaultTimeout(15_000);
const errors = [], requests = [], violations = new Set(), recognitionAssets = new Set();
const ok = (message) => console.log('ok  ' + message);
page.on('pageerror', (error) => errors.push(error.message));
context.on('request', (req) => {
  if (req.url().startsWith(url + 'ocr/')) recognitionAssets.add(req.url().split('/').at(-1));
  if (/^https?:/.test(req.url()) && (req.method() !== 'GET' || !req.url().startsWith(url))) requests.push(req.method() + ' ' + req.url());
});
let refused;
page.on('dialog', (dialog) => {
  if (dialog.type() === 'confirm' && /Leave anyway/.test(dialog.message())) {
    refused = dialog.message();
    return dialog.dismiss();
  }
  return dialog.accept();
});
await context.addInitScript(() => {
  delete window.showOpenFilePicker;
  delete window.showSaveFilePicker;
  delete window.showDirectoryPicker;
  window.printed = {};
  window.Worker = class extends Worker {
    constructor(...args) {
      super(...args);
      if (args[1]?.name === 'liveprint-document') {
        window.reading = true;
        const terminate = this.terminate.bind(this);
        this.terminate = () => { window.reading = false; terminate(); };
      }
      this.addEventListener('message', (event) => {
        const { data } = event;
        if (data?.kind === 'pdf' && window.holdPdf) {
          event.stopImmediatePropagation();
          window.holdPdf = false;
          window.lateReply = data;
        }
        if (data?.kind === 'pages') Object.assign(window.printed, {
          rev: data.rev, final: data.final, settings: data.settings, scripts: data.scriptFonts, fontNotice: data.fontNotice,
        });
      });
      const post = this.postMessage.bind(this);
      this.postMessage = (data, ...rest) => {
        if (data?.kind === 'paste' && window.holdPaste) {
          window.releasePaste = () => { window.holdPaste = false; window.releasePaste = null; post(data, ...rest); };
          return;
        }
        if (data?.kind === 'edit') window.printed.sent = data.rev;
        if (data?.kind === 'pdf' && window.lateReply) {
          this.dispatchEvent(new MessageEvent('message', { data: window.lateReply }));
          window.lateReply = null;
        }
        return post(data, ...rest);
      };
    }
  };
});
const cm = 'document.querySelector(".cm-content").cmTile.view';
const text = () => page.evaluate(cm + '.state.doc.toString()');
const cursor = () => page.evaluate(cm + '.state.selection.main.head');
const click = (id) => page.locator('#' + id).click();
const button = (name) => page.getByRole('button', { name, exact: true }).click();
const done = () => page.waitForFunction(() => printed.final && printed.sent === printed.rev, null, { timeout: 60_000 });
const dialog = page.locator('dialog');
async function pasteFlavors(values) {
  await page.evaluate((values) => {
    const clipboardData = new DataTransfer();
    for (const [type, value] of Object.entries(values)) clipboardData.setData(type, value);
    // Firefox ignores clipboardData in the synthetic ClipboardEvent constructor.
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: clipboardData });
    document.querySelector('.cm-content').dispatchEvent(event);
  }, values);
}
const manage = async () => {
  await page.locator('.recent-toggle').click();
  await page.locator('.manage-copies').click();
  await dialog.getByRole('radiogroup').waitFor();
};
async function localData() {
  return page.evaluate(async () => {
    const request = (r) => new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const db = await request(indexedDB.open('liveprint'));
    const tx = db.transaction(['docs', 'images']);
    const [docs, images] = await Promise.all(['docs', 'images'].map((store) => request(tx.objectStore(store).getAllKeys())));
    db.close();
    return { current: sessionStorage.getItem('liveprint.doc'), docs, images };
  });
}
const nameIs = async (name) => {
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction((name) => document.querySelector('#file-name').textContent === name &&
    document.querySelector('.actions').getAttribute('aria-busy') !== 'true', name);
  await done();
};
async function download(action) {
  const [file] = await Promise.all([page.waitForEvent('download'), action()]);
  return { name: file.suggestedFilename(), buffer: readFileSync(await file.path()) };
}
async function pick(name, buffer, mimeType = 'application/pdf') {
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), click('open')]);
  await picker.setFiles({ name, buffer, mimeType });
}
async function drop(files) {
  await page.evaluate((files) => {
    const dataTransfer = new DataTransfer();
    for (const { name, buffer, type } of files) {
      dataTransfer.items.add(new File([Uint8Array.from(atob(buffer), (c) => c.charCodeAt(0))], name, { type }));
    }
    window.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, files.map((file) => ({ ...file, buffer: file.buffer.toString('base64') })));
}
const more = async (kind) => {
  await page.locator('.export-toggle').click();
  await page.locator('[data-format="' + kind + '"]').click();
};
async function editable() {
  await more('editable');
  return download(() => button('Download editable PDF'));
}
const original = async (expected) => {
  await click('review-info');
  const received = await download(() => button('Download original'));
  assert.ok(expected.equals(received.buffer), 'Original did not survive byte for byte');
};
async function attachments(bytes) {
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  try {
    const pdf = await task.promise;
    const files = new Map();
    for (const [id, file] of await pdf.getAttachments() ?? []) files.set(file.filename, file.content ?? await pdf.getAttachmentContent(id));
    return files;
  } finally { await task.destroy(); }
}
async function audit() {
  if (engine !== 'chrome') return;
  if (!await page.evaluate(() => !!window.axe)) await page.addScriptTag({ path: 'node_modules/axe-core/axe.min.js' });
  const result = await page.evaluate(async () => (await axe.run({
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
  })).violations.flatMap((rule) => rule.nodes.slice(0, 3).map((node) => [rule.id, node.target.join(), node.failureSummary].join(' '))));
  for (const issue of result) violations.add(issue);
}

try {
  await page.goto(url);
  await done();
  const early = await page.evaluate(() => performance.getEntriesByType('resource').map((entry) => entry.name));
  assert.equal(early.some((url) => url.includes('/fonts/Noto')), false);
  assert.deepEqual(early.filter((name) => /\/(?:pdf[.-]|read(?:er)?-|write-|reconstruct-|saxes-|docx-|html-|chardetng|ocr-)/i.test(name)), []);
  if (engine === 'chrome') {
    await page.waitForFunction(() => navigator.serviceWorker.controller, null, { timeout: 45_000 });
    if (network) ok(`verified ${await checkInstall(page, url)} build files, initial cache, worker scope and optional resources`);
    await context.setOffline(true);
    await page.reload();
    await done();
    ok('offline reload before the first import, no PDF or Office reader on the initial path');
  }
  const raw = '\ufeff# Mercado de Málaga\r\n\r\n<!-- private draft -->\r\n\r\nA **table** and $6/3 = 2$.[^a]\r\n\r\n| Name | Qty |\r\n| --- | ---: |\r\n| Apricots | 15 |\r\n\r\n![Mark](mark.png)\r\n\r\n[^a]: A footnote.\r\n';
  const normalized = raw.slice(1).replaceAll('\r\n', '\n');
  const mark = readFileSync('public/icon-192.png');
  await drop([{ name: 'Market.md', type: 'text/markdown', buffer: Buffer.from(raw) }, ...['mark.png', 'unused.png'].map((name) => ({ name, buffer: mark, type: 'image/png' }))]);
  await nameIs('Market.md');
  assert.equal(await text(), normalized);
  await page.locator('#settings > button').click();
  await page.locator('input[name=margins][value=wide]').check();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => printed.settings.margins === 'wide');
  await done();
  await audit();
  await page.locator('.export-toggle').focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await dialog.getByRole('button', { name: 'Download editable PDF' }).waitFor();
  assert.match(await dialog.innerText(), /comments.*1 original image/s);
  await audit();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement.matches('.export-toggle')), true);
  ok('keyboard export, private data disclosure, cancellation and restored focus');

  const pdf = await editable();
  assert.equal(pdf.name, 'Market.editable.pdf');
  const files = await attachments(pdf.buffer);
  assert.deepEqual([...files.keys()], ['liveprint.zip']);
  const zipped = unzipSync(files.get('liveprint.zip'));
  assert.deepEqual(Object.keys(zipped).sort(), ['document.md', 'liveprint.json', 'mark.png']);
  assert.ok(Buffer.from(raw).equals(zipped['document.md']) && mark.equals(zipped['mark.png']));
  const plain = await download(() => click('download-pdf'));
  assert.equal(plain.name, 'Market.pdf');
  assert.equal((await attachments(plain.buffer)).size, 0);
  assert.ok(!plain.buffer.includes('private draft') && !plain.buffer.includes('%liveprint'));
  ok('exact source and referenced image only, followed by a source-free PDF');
  await page.evaluate(() => { window.holdPdf = true; });
  await more('editable');
  await button('Download editable PDF');
  await page.waitForFunction(() => !!window.lateReply);
  await page.keyboard.press('Escape');
  const afterCancel = await download(() => click('download-pdf'));
  assert.equal((await attachments(afterCancel.buffer)).size, 0);
  ok('a late reply to a cancelled editable download cannot supply the next ordinary PDF');

  await pick('Recovered.editable.pdf', pdf.buffer);
  await button('Open source');
  await nameIs('Recovered.md');
  assert.equal(await text(), normalized);
  assert.equal(await page.evaluate(() => printed.settings.margins), 'wide');
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Control+Home');
  await page.keyboard.insertText('New draft\n\n');
  await done();
  const edited = await editable();
  await pick('Reopened.pdf', edited.buffer);
  await button('Open source');
  await nameIs('Reopened.md');
  assert.equal(await text(), 'New draft\n\n' + normalized);
  await page.reload();
  await nameIs('Reopened.md');
  await original(edited.buffer);
  await click('show-original');
  await page.locator('#original-paper canvas').waitFor();
  await click('show-preview');
  ok('edit, export, reopen, reload, view and download an unchanged original');

  const changed = Buffer.concat([pdf.buffer, Buffer.from('\n% changed later\n')]);
  await pick('Changed.pdf', changed);
  await page.getByText('Source may be out of date', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Read printed pages');
  await page.keyboard.press('Escape');
  await nameIs('Reopened.md');
  await pick('Visible.pdf', changed);
  await button('Read printed pages');
  await page.getByLabel('Ignore the PDF text layer').check();
  await button('Reconstruct Markdown');
  await nameIs('Visible.md');
  assert.equal(await text(), '![Page 1](page-1.jpg)\n');
  await original(changed);
  const damaged = Buffer.from(pdf.buffer);
  const offset = damaged.indexOf(Buffer.from(files.get('liveprint.zip')));
  assert.ok(offset > 0);
  damaged[offset + 30] ^= 1;
  await pick('Damaged.pdf', damaged);
  await page.getByText(/Could not use the embedded source/).waitFor();
  await button('Reconstruct Markdown');
  await nameIs('Damaged.md');
  const inferred = await text();
  assert.match(inferred, /Mercado de Málaga/);
  assert.match(inferred, /\| Apricots \| 15 \|/);
  assert.match(inferred, /!\[Mark\]\(.*\.png\)/);
  assert.match(inferred, /\[\^.+\]: A footnote\./);
  assert.doesNotMatch(inferred, /private draft/);
  assert.equal(await page.locator('#pages canvas').count(), 1);
  await original(damaged);
  ok('stale source defaults to the pages, damaged source recovers the printed table, picture and footnote');

  const unsafe = JSON.parse(Buffer.from(zipped['liveprint.json']).toString());
  unsafe.settings.theme = 'custom';
  await pick('Bad.zip', Buffer.from(zipSync({ ...zipped, 'liveprint.json': Buffer.from(JSON.stringify(unsafe)) })), 'application/zip');
  await page.locator('#overlay').filter({ hasText: /unsupported page settings/ }).waitFor();
  await pick('Broken.pdf', Buffer.from('%PDF-1.6\nabc\n'));
  await page.locator('#overlay').filter({ hasText: /could not be read/i }).waitFor();
  assert.equal(await text(), inferred);
  ok('template injection and broken files leave the current document intact');

  await checkComments({ page, pick, click, button, nameIs, text, cursor, original, editable, attachments, audit, done },
    files.get('liveprint.zip'), normalized);
  ok('repacked source, isolated reviewer comments, exact and nearby links, edits, undo and checked status after reload');

  // Produced with pypdf 7.3.1 by cloning foreignPdf() into a PdfWriter and calling encrypt('market-sample').
  const protectedPdf = readFileSync('test/fixtures/market-protected.pdf');
  const beforePassword = await text();
  await pick('Locked.pdf', protectedPdf);
  const password = page.getByLabel('PDF password');
  await password.waitFor();
  assert.match(await dialog.innerText(), /without encryption/);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await text(), beforePassword);
  await pick('Locked.pdf', protectedPdf);
  await password.fill('incorrect');
  await password.press('Enter');
  await page.getByText('That password did not unlock the PDF. Try again.').waitFor();
  await password.fill('market-sample');
  await password.press('Enter');
  await page.getByLabel('To page').fill('1');
  await button('Reconstruct Markdown');
  await nameIs('Locked.md');
  await page.locator('#original-paper canvas').waitFor();
  assert.match(await text(), /Fresh produce/);
  assert.doesNotMatch(await text(), /Right 1/);
  await original(protectedPdf);
  await page.reload();
  await nameIs('Locked.md');
  await click('show-original');
  await password.waitFor();
  assert.equal(await password.inputValue(), '');
  await page.keyboard.press('Escape');
  await page.getByText(/The original is locked/).waitFor();
  await click('show-original');
  await password.fill('market-sample');
  await password.press('Enter');
  await page.locator('#original-paper canvas').waitFor();
  await nameIs('Locked.md');
  ok('password prompts support retry, cancel and page ranges. The encrypted original survives, the password does not persist');

  await checkForms({ page, pick, button, click, nameIs, text, cursor, original, audit });
  ok('form answers require consent, keep choice labels, exclude private fields and link to the original');
  await checkVisibility({ page, pick, button, click, nameIs, text, original, editable, attachments });
  ok('masked and obsolete PDF text, white-on-white, pending redactions, original pixels, capture and re-export');

  const equations = taggedEquations();
  await pick('Equations.pdf', equations);
  await button('Reconstruct Markdown');
  await nameIs('Equations.md');
  assert.equal((await text()).trim(), String.raw`# Array and fraction

$$\begin{matrix}1 & 2 \\ 3 & 4\end{matrix}$$

$$\frac{\mathbf{x}}{7}$$

$$t$$

$$v$$`);
  assert.equal(await page.locator('#overlay .failure').count(), 0);
  await original(equations);
  ok('Word and compressed MathML recover a matrix and fraction while stale values, TeX annotations and oversized data stay out');

  const sections = markedSections();
  await pick('Sections.pdf', sections);
  await button('Reconstruct Markdown');
  await nameIs('Sections.md');
  assert.equal((await text()).trim(), '# An integral\n\nAn independent paragraph.\n\n$$\\int _{0}^{1}xdx$$');
  assert.equal(await page.locator('#overlay .failure').count(), 0);
  await original(sections);
  ok('marked page and Form streams keep separate reading order and drawn MathML operators');

  const report = foreignPdf();
  await drop([{ name: 'Report.pdf', type: 'application/pdf', buffer: report }]);
  await page.getByLabel('From page').fill('2');
  await page.getByLabel('To page').fill('1');
  await button('Reconstruct Markdown');
  assert.equal(await dialog.locator('input:invalid').count(), 1);
  await page.getByLabel('From page').fill('1');
  await page.getByLabel('To page').fill('2');
  await button('Reconstruct Markdown');
  await nameIs('Report.md');
  await page.locator('#original-paper canvas').waitFor();
  const reportText = await text();
  assert.match(reportText, /^# Fresh produce in Málaga/);
  assert.match(reportText, /\| Peaches \| 12 \| 4\.60 \|/);
  assert.match(reportText, /1\. Buy fruit\n2\. Pack a lunch/);
  assert.doesNotMatch(reportText, /Monthly review/);
  assert.ok(reportText.indexOf('Right 1') > reportText.indexOf('Left 5') && reportText.includes('Left 5'));
  await audit();
  await click('next-check');
  const table = await cursor();
  assert.equal(table, reportText.indexOf('| Product'));
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('Overwritten temporarily');
  assert.equal(await text(), 'Overwritten temporarily');
  await page.keyboard.press('Control+z');
  assert.equal(await text(), reportText);
  await click('next-check');
  assert.equal(await cursor(), table);
  await page.keyboard.press('Control+Home');
  await page.keyboard.insertText('Introduction\n\n');
  await click('next-check');
  assert.equal(await cursor(), table + 'Introduction\n\n'.length);
  await click('check-toggle');
  assert.equal(await page.locator('#check-toggle').getAttribute('aria-pressed'), 'true');
  await page.reload();
  await nameIs('Report.md');
  await page.locator('#original-paper canvas').waitFor();
  await page.evaluate(`(() => {const view = ${cm};view.dispatch({selection:{anchor:view.state.doc.toString().indexOf('| Product')}})})()`);
  assert.equal(await page.locator('#check-toggle').getAttribute('aria-pressed'), 'true');
  await click('check-toggle');
  await click('capture');
  const region = page.locator('.capture-region canvas');
  await region.focus();
  await page.keyboard.press('Shift+ArrowLeft');
  await audit();
  await button('Insert image');
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(`${cm}.state.doc.toString().includes('page-1-crop.png')`);
  await page.keyboard.press('Control+z');
  assert.equal(await text(), 'Introduction\n\n' + reportText);
  ok('review progress and corrected links survive reload, keyboard region capture takes one undo');
  const beforeCapture = await text();
  const startTable = beforeCapture.indexOf('| Product');
  const endTable = beforeCapture.indexOf('\n\n', startTable);
  await page.evaluate(`${cm}.dispatch({selection:{anchor:${startTable},head:${endTable}}})`);
  await click('capture');
  await button('Extract text');
  const extracted = page.getByLabel('Extracted Markdown');
  assert.equal(await extracted.inputValue(), beforeCapture.slice(startTable, endTable));
  await audit();
  await extracted.fill((await extracted.inputValue()).replace('Peaches', 'Nectarines'));
  await button('Replace selection');
  assert.equal(await text(), beforeCapture.replace('Peaches', 'Nectarines'));
  await page.keyboard.press('Control+z');
  assert.equal(await text(), beforeCapture);
  await click('next-page');
  const paper = page.locator('#original-paper');
  await paper.locator('canvas').waitFor();
  await click('capture');
  const drag = async (x1, y1, x2, y2) => {
    const area = await region.boundingBox();
    await page.mouse.move(area.x + x1 * area.width, area.y + y1 * area.height);
    await page.mouse.down();
    await page.mouse.move(area.x + x2 * area.width, area.y + y2 * area.height, { steps: 5 });
    await page.mouse.up();
  };
  await drag(.01, .5, .5, .9);
  await button('Extract text');
  await page.getByText('No PDF text in this area.', { exact: false }).waitFor();
  await drag(.01, .11, .47, .25);
  await button('Extract text');
  const column = await extracted.inputValue();
  assert.match(column, /Left 1 opens.*Left 5 opens/s);
  assert.doesNotMatch(column, /Right|peaches/);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await text(), beforeCapture);
  ok('capture edits just the selected table, recovers from an empty region and isolates a single column');
  const box = await paper.boundingBox();
  await paper.click({ position: { x: box.width * 0.6, y: box.height * 0.15 } });
  assert.equal((await text()).slice(await cursor(), await cursor() + 7), 'Right 1');
  await original(report);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 375, height: 740 });
  await audit();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 1370, height: 900 });
  ok('untagged headings, table, list, running headers, columns, linked corrections and compact dark view');

  await pick('Chart.pdf', illustratedReport());
  await button('Reconstruct Markdown');
  await nameIs('Chart.md');
  assert.match(await text(), /first half.*!\[Figure 1\]\(page-1-figure-1\.png\).*Figure 1\. Monthly sales.*April led/s);
  assert.doesNotMatch(await text(), /Jan|Feb/);
  await click('next-check');
  assert.match(await page.locator('#review-note').textContent(), /Diagram/);
  const chart = await editable();
  const picture = unzipSync((await attachments(chart.buffer)).get('liveprint.zip'))['page-1-figure-1.png'];
  assert.ok(picture?.length > 1000);
  ok('painted chart, editable caption and linked figure crop survive an editable PDF export');

  await pick('Scan.pdf', scannedPdf());
  await button('Reconstruct Markdown');
  await nameIs('Scan.md');
  assert.match(await text(), /^!\[Page 1\]\(page-1\.jpg\)/);
  await page.locator('#original-paper canvas').waitFor();
  assert.match(await page.locator('#review-note').textContent(), /text|scan/i);
  ok('scans without a text layer survive as local page images');

  await pick('Article.pdf', pdf.buffer);
  await button('Open source');
  await nameIs('Article.md');
  await click('save');
  const backup = await download(() => button('Download ZIP'));
  assert.equal(backup.name, 'Article.zip');
  const backupFiles = unzipSync(backup.buffer);
  assert.ok(Buffer.from(raw).equals(backupFiles['document.md']) && mark.equals(backupFiles['mark.png']));
  await pick('Article.zip', backup.buffer, 'application/zip');
  await button('Open source');
  await nameIs('Article.md');
  assert.equal(await text(), normalized);
  await original(backup.buffer);
  await click('save');
  const md = await download(() => button('Markdown only'));
  assert.equal(md.name, 'Article.md');
  assert.ok(Buffer.from(raw).equals(md.buffer));
  ok('saving an imported copy can download a portable project or the exact Markdown alone');
  await more('html');
  const html = await download(() => button('Download HTML'));
  assert.equal(html.name, 'Article.html');
  const web = html.buffer.toString();
  assert.match(web, /data:font\/woff2;base64,d09GMg/);
  assert.match(web, /STIX Fonts Project Authors/);
  assert.match(web, /<math [^>]+>.*<annotation encoding="application\/x-tex">6\/3 = 2/);
  assert.match(web, /<table>.*<th scope="col"/);
  assert.match(web, /src="data:image\/png;base64,/);
  assert.doesNotMatch(web, /private draft|unused.png|<script/);
  await pick('Web.html', html.buffer, 'text/html');
  await button('Open Markdown copy');
  await nameIs('Web.md');
  assert.equal(await text(), normalized.replace('<!-- private draft -->\n\n', '').replace('mark.png', 'image-1.png').replaceAll('[^a]', '[^1]'));
  await original(html.buffer);
  ok('standalone HTML publishes the visible document, with a working table, equation, note and local picture on return');
  await more('docx');
  const word = await download(() => button('Download Word'));
  assert.equal(word.name, 'Web.docx');
  const packageFiles = unzipSync(word.buffer);
  const doc = Buffer.from(packageFiles['word/document.xml']).toString();
  assert.ok(packageFiles['word/footnotes.xml'] && packageFiles['word/media/image1.png']);
  assert.match(doc, /<w:tbl>/);
  assert.match(doc, /<m:oMath>/);
  assert.doesNotMatch(doc, /private draft|unused.png|liveprint\.json/);
  await pick('Article.docx', word.buffer, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  await button('Open Markdown copy');
  await nameIs('Article.md');
  assert.equal(await text(), normalized.replace('<!-- private draft -->\n\n', '').replace('mark.png', 'image1.png').replaceAll('[^a]', '[^1]').replace('$6/3 = 2$', '$6/3=2$'));
  await original(word.buffer);
  ok('a new Word document with native math, table, footnote and picture reopens as an editable Markdown copy');
  const asWord = await text();
  await more('odt');
  const odt = await download(() => button('Download OpenDocument'));
  assert.equal(odt.name, 'Article.odt');
  assert.equal(odt.buffer.subarray(30, 38).toString(), 'mimetype');
  const contents = unzipSync(odt.buffer);
  assert.ok(contents['Formula1/content.xml'] && contents['Pictures/image1.png']);
  assert.match(Buffer.from(contents['content.xml']).toString(), /<text:note /);
  await pick('Writer.odt', odt.buffer, 'application/vnd.oasis.opendocument.text');
  await button('Open Markdown copy');
  await nameIs('Writer.md');
  assert.equal(await text(), asWord);
  await original(odt.buffer);
  const reprint = await download(() => click('download-pdf'));
  assert.ok((await pageInk(plain.buffer)).equals(await pageInk(reprint.buffer)),
    'HTML → DOCX → ODT changed the printed picture or other page content');
  ok('HTML → DOCX → ODT preserves the equation, footnote and picture size, matching the original page pixel for pixel');
  const book = await checkEpub({ pick, drop, page, button, nameIs, done, text, original, more, download, audit });
  ok('EPUB language, chapters, pictures, math, notes, section choice and the complete original after a partial import');
  await checkPictures({ pick, button, nameIs, text, original, more, download }, packageFiles, contents);
  ok('actual crop pixels, a shared image with different frames, rotation and malformed crop handling');
  await checkPhotos({ drop, nameIs, done, download, click, editable, attachments, pick, button, more });
  ok('private photo metadata stays out of normal PDFs, exact recovery and eight orientations for JPEG, PNG and WebP in Word');
  const beforeCancel = await text();
  await pick('Large.html', Buffer.from('<p>Repeated <b>sample</b></p>'.repeat(36_000)), 'text/html');
  await page.waitForFunction(() => window.reading);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !window.reading);
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await text(), beforeCancel);
  ok('cancelling a large document stops its reader and keeps the editor intact');

  const vector = readFileSync('public/icon.svg');
  const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
  const poster = '# Poster\n\n![Printer](mark.svg)\n\n![Dot](dot.webp)';
  await drop([{ name: 'Poster.md', buffer: Buffer.from(poster), type: 'text/markdown' },
    { name: 'mark.svg', type: 'image/svg+xml', buffer: vector }, { name: 'dot.webp', type: 'image/webp', buffer: webp }]);
  await nameIs('Poster.md');
  await more('docx');
  const imagesDocx = await download(() => button('Download Word'));
  const media = unzipSync(imagesDocx.buffer);
  assert.ok(media['word/media/image1.png'].length > 2048 && media['word/media/image2.png']);
  await pick('Copy.docx', imagesDocx.buffer);
  await button('Open Markdown copy');
  await nameIs('Copy.md');
  assert.equal(await text(), '# Poster\n\n![Printer](image1.png)\n\n![Dot](image2.png)\n');
  ok('locally rasterized SVG and WebP images survive a Word round trip');

  const zippedPage = Buffer.from(zipSync({
    'Web Archive/Trip.html': Buffer.from(`<html><head><style>.c4 {font-weight:700}.c5{display:none}</style></head>
      <body><h2>Trip</h2><p>Visit <span class=c4>Oviedo</span>.</p><p class=c5>Hidden</p>
      <p><img alt="Map" src="images/map.png"></p></body></html>`),
    'Web Archive/images/map.png': mark, 'Unused.png': mark,
  }));
  await pick('Trip.zip', zippedPage, 'application/zip');
  await button('Open Markdown copy');
  await nameIs('Trip.md');
  assert.equal(await text(), '## Trip\n\nVisit **Oviedo**.\n\n![Map](map.png)\n');
  await original(zippedPage);
  ok('zipped web page uses class styles and local pictures and retains the received archive');
  await checkWebPage({ page, pick, button, nameIs, text, original, editable, attachments, audit }, mark);
  ok('HTML side folders, individual pictures, precise read access and no hidden file lookups');
  const folder = Buffer.from(zipSync({
    'Notes/Overview.html': Buffer.from('<h1>Another entry</h1>'),
    'Notes/Plan.md': Buffer.from(raw.replace('mark.png', 'images/mark.png')), 'Notes/images/mark.png': mark,
    '__MACOSX/._Plan.md': Buffer.from('Hidden'), 'Unused.png': mark,
  }));
  await pick('Notes.zip', folder, 'application/zip');
  const entries = page.getByLabel('Document in ZIP');
  await entries.waitFor();
  assert.equal(await entries.locator('option').count(), 2);
  await entries.selectOption('Notes/Plan.md');
  await audit();
  await button('Preview document');
  await button('Open Markdown copy');
  await nameIs('Plan.md');
  assert.equal(await text(), normalized.replace('mark.png', 'images/mark.png'));
  await original(folder);
  const packaged = unzipSync((await attachments((await editable()).buffer)).get('liveprint.zip'));
  assert.deepEqual(Object.keys(packaged).sort(), ['document.md', 'images/mark.png', 'liveprint.json']);
  assert.ok(Buffer.from(raw.replace('mark.png', 'images/mark.png')).equals(packaged['document.md']));
  ok('choice of Markdown or HTML from a ZIP, entire original retained and only referenced files repackaged');

  const csv = Buffer.from('\ufeffProduct;Price;Region\r\nCoffee;2,40 €;Málaga\r\nTea;1,50 €;Porto\r\n');
  await pick('Prices.csv', csv, 'text/csv');
  const separator = dialog.getByLabel('Separator');
  const header = dialog.getByLabel('First row contains column names');
  const sampleTable = dialog.locator('.source-sample');
  assert.equal(await separator.inputValue(), ';');
  assert.equal(await header.isChecked(), true);
  await audit();
  await separator.selectOption('|');
  await dialog.getByText('Only one column', { exact: false }).waitFor();
  await separator.selectOption(';');
  await header.uncheck();
  await sampleTable.filter({ hasText: 'Column 1' }).waitFor();
  await header.check();
  await sampleTable.filter({ hasText: '| Coffee | 2,40 € | Málaga |' }).waitFor();
  await button('Open Markdown copy');
  await nameIs('Prices.md');
  const priceList = '| Product | Price | Region |\n| --- | ---: | --- |\n| Coffee | 2,40 € | Málaga |\n| Tea | 1,50 € | Porto |\n';
  assert.equal(await text(), priceList);
  await original(csv);
  const tabs = 'Name\tPrice\n"Orange\njuice"\t3.50\n"Rice | milk"\t2.40';
  const insertCells = async () => {
    await page.locator('.cm-content').focus();
    await page.keyboard.press('Control+a');
    await pasteFlavors({ 'text/plain': tabs });
    assert.equal(await text(), tabs);
    await button('Make table…');
    await sampleTable.filter({ hasText: 'Orange<br>juice' }).waitFor();
  };
  await insertCells();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await text(), tabs);
  await page.keyboard.press('Control+z');
  assert.equal(await text(), priceList);
  await insertCells();
  await button('Make table');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await text(), '| Name | Price |\n| --- | ---: |\n| Orange<br>juice | 3.50 |\n| Rice \\| milk | 2.40 |');
  await page.keyboard.press('Control+z');
  assert.equal(await text(), tabs);
  await page.keyboard.press('Control+z');
  assert.equal(await text(), priceList);
  ok('semicolon CSV, separator and heading changes, original bytes and opt-in pasted table with cancel and undo');

  await checkOfficeComments({ page, pick, click, button, nameIs, text, cursor, original, editable, attachments, more, download, audit, done });
  ok('opt-in Word feedback, matching repeated words, inline edits and checks kept separate from exported copies');
  await checkLetter({ page, pick, button, click, nameIs, text, cursor, original, editable, attachments, audit });
  ok('letterhead, table and footer selection kept separate from unselected content and review notes');
  await checkPageBreaks({ page, pick, button, nameIs, done, text, click, original, more, download, attachments, audit });
  ok('opt-in PDF page breaks, visible edit and Word round trip through a three-page reprint');
  await checkEquations({ pick, button, nameIs, text, click, original, more, download });
  ok('the typeset page of equations and nested lists matches pixel for pixel via DOCX, ODT and HTML');
  await checkInlineStyles({ pick, button, nameIs, text, click, original, more, download });
  ok('source-free PDF through native Word preserves adjacent emphasis, highlights, underline, scripts and a linked list note');
  await checkEncoding({ page, dialog, pick, button, click, nameIs, text, original, download, audit });
  ok('local text encoding detection, invalid choice, manual correction, UTF-8 copy and byte-for-byte originals');
  await checkSheets({ page, dialog, pick, button, nameIs, text, original, editable, attachments, audit });
  await checkTablePaste({ page, pasteFlavors, button, text, done, editable, attachments, audit });
  ok('pasted sheet selection, headline, line breaks, formatting, excluded comments and undo');
  const rates = await checkWorkbookExport({ page, cm, pick, button, nameIs, text, done, more, download, original, audit });
  ok('selected worksheets, literal and numeric values, corrected PDF table to Excel and back');
  ok('Excel and Calc tables, visible sheets, custom range, hidden cells, cached formulas, mobile, cancellation and clean export');

  const rich = String.raw`{\rtf1\ansi\ansicpg1252\pard\outlinelevel0\b Caf\'e9\b0\par\pard Price {\mmath {\*\moMath {\mf {\mnum {\mr 1}}{\mden {\mr 2}}}}}.\par{\pict\pngblip ${mark.toString('hex')}}}`;
  await pick('Notes.rtf', Buffer.from(rich), 'application/rtf');
  await button('Open Markdown copy');
  await nameIs('Notes.md');
  assert.equal(await text(), '# Café\n\nPrice $\\frac{1}{2}$.\n\n![](image-1.png)\n');
  await original(Buffer.from(rich));
  ok('RTF with a legacy accent, native Office Math and a local image');
  const legacyReport = Buffer.from('\ufeff<html xmlns:w="urn:schemas-microsoft-com:office:word"><body><h1>Informe de otoño</h1><p>Un <b>precio</b>.</p></body></html>', 'utf16le');
  await pick('Prices.doc', legacyReport, 'application/msword');
  await button('Open Markdown copy');
  await nameIs('Prices.md');
  assert.equal(await text(), '# Informe de otoño\n\nUn **precio**.\n');
  await original(legacyReport);
  ok('a UTF-16 HTML report with a .doc name opens as a separate editable copy');
  const hostile = Buffer.from(`<!doctype html><meta charset="utf-8"><style>p{background:url(https://no.invalid/track)}</style>
    <iframe src="https://no.invalid/view"></iframe><script>window.injected = true</script><h2>Web article</h2>
    <p>Text <i>près de</i> Montréal. <a href="javascript:alert(1)">label</a></p><p style="display:none">hidden</p>
    <img alt="Remote picture" src="https://no.invalid/pixel.png" onerror="window.injected = true">`);
  await pick('Offline.htm', hostile, 'text/html');
  await page.getByText(/Linked images were not fetched/).waitFor();
  await button('Open Markdown copy');
  await nameIs('Offline.md');
  const clean = await text();
  assert.equal(clean, '## Web article\n\nText *près de* Montréal. label\n\nRemote picture\n');
  assert.equal(await page.evaluate(() => window.injected), undefined);
  ok('no execution or network requests from pasted and opened HTML');

  const clipboard = '<b style="font-weight:normal" id="docs-internal-guid-42"><h2>Trip</h2><p>Meet <span style="font-weight:700">here</span>.</p>' +
    '<table><tr><th>Place</th><th>Day</th></tr><tr><td>Porto</td><td>Friday</td></tr></table></b>';
  const plainText = 'Trip\nMeet here.\nPlace\tDay\nPorto\tFriday';
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Control+a');
  if (engine === 'chrome') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.evaluate(async ([html, text]) => navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }),
    })]), [clipboard, plainText]);
    await page.keyboard.press('Control+v');
  } else await pasteFlavors({ 'text/html': clipboard, 'text/plain': plainText });
  await page.locator('#paste-plain').waitFor();
  assert.equal(await text(), '## Trip\n\nMeet **here**.\n\n| Place | Day |\n| --- | --- |\n| Porto | Friday |');
  await audit();
  await click('paste-plain');
  assert.equal(await text(), plainText);
  await page.keyboard.press('Control+z');
  assert.match(await text(), /Meet \*\*here\*\*/);
  await page.keyboard.press('Control+z');
  assert.equal(await text(), clean);
  await done();
  ok('rich office paste over a selection, plain alternative and undo');

  const selectAll = async () => {
    await page.locator('.cm-content').focus();
    await page.keyboard.press('Control+a');
  };
  await selectAll();
  await pasteFlavors({ 'text/html': '<p>Printed <img alt="Map" src="file:///C:/Word/temp/img001.png"></p>', 'text/rtf': rich, 'text/plain': 'Printed' });
  await page.locator('#paste-plain').waitFor();
  assert.equal(await text(), 'Printed ![Map](image-1.png)');
  await page.keyboard.press('Control+z');
  assert.equal(await text(), clean);
  await selectAll();
  await pasteFlavors({
    'text/html': `<p class="MsoNormal">The <b>latest</b>report <v:shape alt="Title: Plan - Description: Macintosh HD:Users:personal:secret.jpg">
      <v:imagedata src="file:///C:/Temp/img001.png"/></v:shape></p>`,
    'text/rtf': rich, 'text/plain': 'The latest report Plan',
  });
  await page.waitForFunction(() => document.querySelector('.cm-content').cmTile.view.state.doc.toString().startsWith('The '));
  assert.match(await text(), /^The \*\*latest\*\* report !\[Plan\]\(image-1(?:-\d+)?\.png\)$/);
  await page.keyboard.press('Control+z');
  assert.equal(await text(), clean);
  await selectAll();
  await page.evaluate(() => window.holdPaste = true);
  await pasteFlavors({ 'text/rtf': String.raw`{\rtf1\ansi\b Now}`, 'text/plain': 'Now' });
  await page.waitForFunction(() => window.releasePaste);
  await page.keyboard.type(' later');
  await page.evaluate(() => window.releasePaste());
  await page.locator('#paste-plain').waitFor();
  assert.equal(await text(), '**Now** later');
  assert.equal(await cursor(), '**Now** later'.length);
  await page.keyboard.press('Control+z');
  assert.equal(await text(), ' later');
  await selectAll();
  await page.evaluate(() => window.holdPaste = true);
  await pasteFlavors({ 'text/html': '<p><b>Cancelled</b></p>', 'text/plain': 'Cancelled' });
  await page.getByRole('button', { name: 'Cancel paste' }).waitFor();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !window.reading);
  await page.evaluate(() => { window.holdPaste = false; window.releasePaste = null; });
  assert.equal(await text(), ' later');
  ok('Word clipboard image from RTF, typing while formatting is pending, cancellation and single-step undo');

  const letters = '---\ntitle: To share\ninternal: Do not include\n---\n\n<!-- only in the source -->\n\n## Project\n\nVisit **Porto** and [read](https://example.com/port).\n\n' +
    '- [x] Pack\n- [ ] Leave\n\nPrice $x^2 + 1$.[^a]\n\n| Cost | Qty |\n|---|---:|\n| €20 | 2 |\n\n![Map](mark.png)\n\n[^a]: Includes *lunch*.';
  await drop([{ name: 'Letters.md', buffer: Buffer.from(letters), type: 'text/markdown' }, { name: 'mark.png', buffer: mark, type: 'image/png' }]);
  await nameIs('Letters.md');
  const copy = async (target) => {
    await more('clipboard');
    await dialog.getByText('Copy formatted ' + target + '?', { exact: true }).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /Do not include|only in the source/);
    await button('Copy to clipboard');
    await page.locator('#paste-summary').filter({ hasText: 'Copied formatted text' }).waitFor();
    await dialog.waitFor({ state: 'hidden' });
  };
  await copy('document');
  if (engine === 'chrome') {
    const [rich, plain] = await page.evaluate(async () => {
      const [item] = await navigator.clipboard.read();
      return Promise.all(['text/html', 'text/plain'].map(async (type) => (await item.getType(type)).text()));
    });
    assert.match(plain, /Cost\tQty\n€20\t2/);
    assert.match(rich, /<strong>Porto<\/strong>/);
    assert.match(rich, /data:image\/png;base64,/);
    assert.doesNotMatch(rich + plain, /Do not include|only in the source|127\.0\.0\.1/);
  }
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Control+v');
  await page.waitForFunction(cm + '.state.doc.toString().startsWith("# To share")', null, { timeout: 5000 });
  const pasted = await text();
  assert.match(pasted, /- \[x\] Pack\n- \[ \] Leave/);
  assert.match(pasted, /\| €20 \| 2 \|/);
  assert.match(pasted, /!\[Map\]\(.+\.png\)/);
  assert.match(pasted, /\[\^1\]: Includes \*lunch\*\./);
  assert.match(pasted.replaceAll(' ', ''), /Price\$x\^\{?2\}?\+1\$/);
  await page.keyboard.press('Control+z');
  assert.equal(await text(), letters);
  const from = letters.indexOf('**Porto**');
  await page.evaluate(`${cm}.dispatch({selection:{anchor:${from},head:${from+9}}})`);
  await copy('selection');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Control+v');
  await page.waitForFunction(cm + '.state.doc.toString() === "**Porto**"', null, { timeout: 5000 });
  await page.keyboard.press('Control+z');
  assert.equal(await text(), letters);
  if (engine === 'chrome') {
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'write', { value: async () => { throw new DOMException('Denied', 'NotAllowedError'); }, configurable: true });
    });
    await more('clipboard');
    await button('Copy to clipboard');
    await page.locator('#overlay').filter({ hasText: 'blocked clipboard access' }).waitFor();
    assert.equal(await text(), letters);
    await page.evaluate(() => { delete navigator.clipboard.write; });
  }
  ok('real formatted copy and paste preserve tasks, images, math and notes, restrict the selection and omit hidden content');

  const recognize = async (name, language, bytes = scannedPdf(language)) => {
    await pick(name + '.pdf', bytes);
    await page.locator('.ocr-language select').selectOption(language);
    if (name === 'OfflineOCR') await page.locator('.ocr-help').filter({ hasText: 'available offline' }).waitFor();
    await button('Reconstruct Markdown');
    await nameIs(name + '.md');
    await page.locator('#original-paper canvas').waitFor();
    return text();
  };
  await pick('Just looking.pdf', scannedPdf());
  for (const language of ['fra', 'ara', 'eus', 'chi_sim']) await page.locator('.ocr-language select').selectOption(language);
  await button('Cancel');
  assert.deepEqual([...recognitionAssets], [], 'Exploring image languages should not download anything');
  if (engine === 'chrome') {
    const cold = await recognize('Cold', 'eng');
    assert.match(cold, /^!\[Page 1\]/);
    assert.match(await page.locator('#review-note').textContent(), /unavailable/);
    await context.setOffline(false);
    ok('no first-use network while offline, uncached recognition preserves the original scan');
  }
  const english = await recognize('English', 'eng');
  assert.match(english, /Village market/);
  assert.match(english, /Fresh apples and oranges/);
  assert.match(english, /Wednesday morning at ten/);
  assert.match(await page.locator('#review-note').textContent(), /Recognized text/);
  const spanish = await recognize('Spanish', 'spa');
  assert.match(spanish, /Mercado de Málaga/);
  assert.match(spanish, /Café, piñas y manzanas/);
  assert.match(spanish, /Miércoles por la mañana/);
  if (engine === 'chrome') {
    assert.deepEqual([...recognitionAssets].sort(), ['eng.gz', 'engine.js', 'engine.wasm', 'spa.gz']);
    await context.setOffline(true);
    await page.reload();
    await nameIs('Spanish.md');
    assert.equal(await recognize('OfflineOCR', 'spa'), spanish);
  }
  ok('local English and Spanish recognition, accents, page links and language reuse');
  await checkScans({ page, recognize, click, cursor, original });
  ok('rotated and faint scans retain reading order and original correction targets');
  await checkIllustrations({ page, recognize, pick, button, click, cursor, original, text, editable, attachments });
  ok('cancel during recognition, retry, recover both illustration panels and compare the crop with the original');
  const invoice = await checkInvoices({ page, recognize, pick, button, click, cursor, original, nameIs, text, audit });
  ok('opening photographs, scanned invoices, uncertain cells, wrapped labels and capture from an upright selection');
  const overlayPdf = scannedPdf('eng', true);
  await pick('Conflicting.pdf', overlayPdf);
  await page.getByLabel('Ignore the PDF text layer').check();
  await page.getByLabel('All selected pages').selectOption('eng');
  await button('Reconstruct Markdown');
  await nameIs('Conflicting.md');
  assert.equal(await text(), english);
  assert.doesNotMatch(await text(), /unrelated|hidden/i);
  await original(overlayPdf);
  const fromPixels = await editable();
  assert.ok(!fromPixels.buffer.includes('Unrelated hidden'));
  ok('rendered-page import ignores an unreliable text layer, keeping only page pictures or recognized text');
  await pick('Picture.pdf', scannedPdf());
  await button('Reconstruct Markdown');
  await nameIs('Picture.md');
  const imageOnly = await text();
  await click('capture');
  await page.locator('.ocr-language select').selectOption('eng');
  await button('Recognize text');
  const field = page.getByLabel('Recognized Markdown');
  await field.waitFor();
  assert.match(await field.inputValue(), /Village market/);
  await field.fill('Village market\n\nCorrected phrase');
  await button('Replace page image');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await text(), 'Village market\n\nCorrected phrase\n');
  await page.keyboard.press('Control+z');
  assert.equal(await text(), imageOnly);
  ok('recognition is editable before insertion and replacing a scanned image is undoable');

  const manyScripts = [
    '# 東京と京都', '你好世界。汉字测试。', '한국어 안녕하세요', 'السلام عليكم. مرحبًا بالعالم 123', 'שלום עולם הגיע.',
    'กรุงเทพมหานคร สวัสดี', 'नमस्ते भारत 12345', 'বাংলা ভাষা', 'Русский текст, Καλημέρα, Málaga.',
  ].join('\n\n');
  await drop([{ name: 'Scripts.md', type: 'text/markdown', buffer: Buffer.from(manyScripts) }]);
  await nameIs('Scripts.md');
  const readyFonts = () => page.waitForFunction(() => printed.scripts?.length === 7 && !printed.fontNotice && printed.final, null, { timeout: 45_000 });
  if (engine === 'chrome') {
    await page.locator('#overlay').filter({ hasText: /Connect once to load fonts/ }).waitFor();
    assert.equal(await text(), manyScripts);
    await context.setOffline(false);
    // After an offline reload Chromium may omit the online event or deliver
    // it late. Exercise the handler without racing a click against recovery.
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
  }
  await readyFonts();
  assert.equal(await page.locator('.cm-line[dir=rtl]').count(), 2);
  const international = await download(() => click('download-pdf'));
  const task = getDocument({ data: new Uint8Array(international.buffer), useSystemFonts: false, fontExtraProperties: true, verbosity: 0 });
  try {
    const pdf = await task.promise;
    const first = await pdf.getPage(1);
    const content = await first.getTextContent();
    const words = content.items.map((item) => item.str).join('').replace(/[\s]/g, '');
    assert.match(words, /東京と京都你好世界。汉字测试。한국어안녕하세요/);
    assert.doesNotMatch(words, /\u0000/);
    await first.getOperatorList();
    const fonts = Object.keys(content.styles).map((key) => first.commonObjs.get(key)?.name);
    for (const name of ['NaskhArabic', 'SansThai', 'SansBengali', 'SansDevanagari']) assert.ok(fonts.some((f) => f?.includes(name)), name);
  } finally { await task.destroy(); }
  if (engine === 'chrome') {
    await context.setOffline(true);
    await page.reload();
    await nameIs('Scripts.md');
    await readyFonts();
  }
  const languageCopy = await editable();
  await pick('International.pdf', languageCopy.buffer);
  await button('Open source');
  await nameIs('International.md');
  assert.equal(await text(), manyScripts);
  ok('on-demand script fonts, mixed-direction editing, non-Latin PDF glyphs and exact multilingual source');
  await pick('NoSource.pdf', international.buffer);
  await button('Reconstruct Markdown');
  await nameIs('NoSource.md');
  assert.equal((await text()).trim(), manyScripts);
  ok('source-free multilingual reconstruction retains script marks, right-to-left word order and numbers');
  await checkLanguage({ page, context, pick, button, click, nameIs, text, download, original, engine, network });
  ok('localized PDF headings, accessible document language and regional Han glyphs with offline fallback');

  if (engine === 'chrome') {
    // Let another writer produce both structured and completely untagged PDFs. Print the endnotes on a new page.
    const sample = [
      '# Fruit in Málaga', '**Bold *and italic***, ~~crossed~~, `inline` and [a link](https://example.org/a?b=1&c=2). A Spanish € and Greek Καλημέρα.[^f]',
      '## Numbers', '1. First\n   - A nested bullet\n   - Another\n2. Second',
      '| Item | Cost |\n| --- | ---: |\n| Café | 1.25 |\n| Tea | 0.95 |',
      '> An important quote.', 'Inline $E=mc^2$ or $\\alpha_i$.', '$$\\frac{a+b}{\\sqrt{x^2+y^2}} = 2 \\times \\pi$$',
      '![Figure of a printer](mark.png)', '```python\nprint("code here")\n```', '- [x] Done\n- [ ] Next', '[^f]: A real *footnote*.',
    ].join('\n\n');
    await drop([{ name: 'Print.md', type: 'text/markdown', buffer: Buffer.from(sample) }, { name: 'mark.png', type: 'image/png', buffer: mark }]);
    await nameIs('Print.md');
    await more('html');
    const web = await download(() => button('Download HTML'));
    const viewer = await context.newPage();
    try {
      await viewer.setContent(web.buffer.toString().replace('</style>', '@media print{section[role=doc-endnotes]{break-before:page}}</style>'));
      assert.equal(await viewer.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].some((font) => font.family === 'LiveprintMath' && font.status === 'loaded');
      }), true);
      for (const tagged of [true, false]) {
        const pdf = await viewer.pdf({ tagged, preferCSSPageSize: true, printBackground: true });
        const name = tagged ? 'Structured' : 'Unstructured';
        await pick(name + '.pdf', pdf);
        await button('Reconstruct Markdown');
        await nameIs(name + '.md');
        const md = await text();
        assert.match(md, /~~crossed~~,/);
        assert.match(md, /\[a link\]\(https:\/\/example.org\/a\?b=1&c=2\)/);
        assert.match(md, /Καλημέρα\.\[\^fn1\]/);
        assert.match(md, /\[\^fn1\]: A real \*footnote\*\./);
        assert.match(md, /1\. First\n   - A nested bullet\n   - Another\n2\. Second/);
        assert.match(md, /\| Café \| 1\.25 \|/);
        assert.match(md, /- \[x\] Done\n- \[ \] Next/);
        assert.match(md, /!\[.*\]\(page-\d+-figure-1\.png\)/);
        assert.ok(md.replaceAll(' ', '').includes(String.raw`$$\frac{a+b}{\sqrt{x^{2}+y^{2}}}=2\times\pi$$`), md);
        assert.ok(md.replaceAll(' ', '').includes(String.raw`Inline$E=mc^{2}$or$\alpha_{i}$.`), md);
        await original(pdf);
        ok(name + ' Chromium print recovers linked endnote, nested bullets, tasks, math, table, picture and partial-run formatting');
      }
      const { scriptPage, expectedText } = await import('./printed-scripts.mjs');
      await viewer.setContent(scriptPage());
      await viewer.evaluate(() => document.fonts.ready);
      for (const tagged of [true, false]) {
        const pdf = await viewer.pdf({ tagged, format: 'A4' });
        const name = tagged ? 'Bilingual' : 'Untagged';
        await pick(name + '.pdf', pdf);
        await button('Reconstruct Markdown');
        await nameIs(name + '.md');
        assert.equal((await text()).trim(), expectedText);
      }
      ok('Chromium print retains right-to-left amounts, punctuation, ligatures and contextual marks with and without tags');
    } finally { await viewer.close(); }
  }

  // An original that won't fit must roll back the draft put before it, preserving the old record and session.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    window.quota = 'original';
    IDBObjectStore.prototype.put = function (record, key) {
      if ((window.quota === 'original' && this.name === 'images' && key?.[1] === 0)
        || (window.quota === 'edit' && this.name === 'docs' && key === sessionStorage.getItem('liveprint.doc'))) {
        throw new DOMException('Injected storage failure', 'QuotaExceededError');
      }
      return put.call(this, record, key);
    };
  });
  const before = await localData();
  const previous = await text();
  await pick('No room.pdf', pdf.buffer);
  await button('Open source');
  await page.locator('#overlay').filter({ hasText: /Local storage is full/ }).waitFor();
  assert.equal(await text(), previous);
  assert.deepEqual(await localData(), before);
  await page.evaluate(() => window.quota = '');
  await pick('Temporary.pdf', pdf.buffer);
  await button('Open source');
  await nameIs('Temporary.md');
  const { current: draft } = await localData();
  await page.evaluate(() => window.quota = 'edit');
  await page.locator('.cm-content').focus();
  await page.keyboard.type('Unsaved');
  await page.locator('#overlay').filter({ hasText: /Local storage is full/ }).waitFor();
  await page.locator('.recent-toggle').click();
  await page.locator('.recent-row').first().click();
  await page.waitForFunction(() => document.querySelector('#overlay').innerText.includes('Could not keep a copy'));
  assert.match(refused, /Temporary\.md/);
  assert.ok((await text()).includes('Unsaved'));
  await page.evaluate(() => window.quota = '');
  await page.locator('.cm-content').focus();
  await page.keyboard.type('!');
  await page.locator('#overlay').filter({ hasText: /Local storage is full/ }).waitFor({ state: 'hidden' });
  await done();
  await original(pdf.buffer);
  ok('failed original write rolls back, failed autosave warns before switching, retry preserves the open draft');

  const removal = async () => {
    await manage();
    await dialog.getByRole('radio', { name: /Temporary\.pdf/ }).check();
    await button('Review removal…');
    assert.match(await dialog.innerText(), /unsaved edits/);
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Cancel');
  };
  await removal();
  await button('Cancel');
  const kept = await localData();
  assert.deepEqual(kept.images.filter(([id]) => id === draft), [[draft, 0], [draft, 'mark.png']]);
  await removal();
  await button('Remove copy');
  await nameIs('Untitled.md');
  assert.equal(await text(), '');
  await page.keyboard.press('Control+z');
  assert.equal(await text(), '', 'Undo cannot resurrect a removed draft');
  const after = await localData();
  assert.deepEqual(after.docs, kept.docs.filter((id) => id !== draft));
  assert.deepEqual(after.images, kept.images.filter(([id]) => id !== draft));
  assert.ok(after.docs.includes(before.current));
  ok('explicit removal clears only the selected draft, original and images, with cancellation and no undo residue');

  if (engine === 'chrome') {
    await checkRetention({ page, pick, button, click, nameIs, done, text, original, localData }, files.get('liveprint.zip'));
    ok('more than ten imports preserve unsaved edits, checked reviews and a document held by another tab');
  }

  const returned = await checkComparison({ page, cm, pick, button, click, nameIs, done, text, original, editable, attachments, audit });
  ok('compare original pages with the draft, correct changed words, verify a visual match and locate a new page');
  await checkRepeat({ page, dialog, pick, button, click, nameIs, done, text, original, audit });
  ok('repeat a conversion from the stored original, change ranges, retain edits and checks and recover on quota failure');
  await checkLedger({ page, pick, button, nameIs, text, click, cursor, original, cm, audit, done });
  ok('ledger pages merge and individual cells follow editing, keyboard navigation, undo and reload');
  await checkLongDocument({ page, pick, nameIs, done, click, cm, download });
  ok('long documents release distant bitmaps and redraw after jumps, preserving edits, selection, links and all PDF pages');
  if (network) {
    await checkOffline({ page, context, pick, button, nameIs, done, text, original, audit, network });
    ok('offline repair, interruption and retry, preparing a recognition language and typeface before opening a scan');
  }
  if (engine === 'chrome' && process.env.LIVEPRINT_EXPORT_TIMES) {
    const { measureExports } = await import('./measure-exports.mjs');
    await measureExports({ page, pick, nameIs, more, dialog, button, download, text });
  }
  if (process.env.LIVEPRINT_SAMPLES) {
    const { compareExamples } = await import('./compare-examples.mjs');
    await compareExamples(process.env.LIVEPRINT_SAMPLES, { pick, button, nameIs, text, original, editable, page, ok });
  }
  if (process.env.LIVEPRINT_SCAN_SAMPLES) {
    await context.setOffline(false);
    const { checkLanguageScans } = await import('./language-scans.mjs');
    await checkLanguageScans({ recognize, ok });
  }

  await checkPairedDrops({ page, drop, text, done, nameIs, editable, attachments });
  ok('atomic Markdown and picture drops, rollback on quota, detached edits after interrupted reads and same-filename retries');
  await checkTemporary({ page, url, pick, button, click, dialog, done, nameIs, text, editable, attachments, original });
  ok('blocked database migration, restoration after closing the old tab, and explicit temporary imports without storage');
  if (network) {
    await checkFirstInstall({ browser, url, network });
    ok('offline setup rejects missing and stale files and retries without losing the current edit');
  }
  assert.deepEqual(requests, [], 'External requests or uploads');
  assert.deepEqual(errors, [], 'Unexpected browser errors');
  assert.deepEqual([...violations], [], 'Automated accessibility issues');
  ok(engine + ' passed without uploads, external requests or page errors');
  // Only synthetic examples. Never copy input from LIVEPRINT_SAMPLES or overwrite existing work.
  if (process.env.LIVEPRINT_OUTPUT) {
    const folder = mkdtempSync(join(process.env.LIVEPRINT_OUTPUT, 'liveprint-' + engine + '-'));
    const examples = {
      'Market.editable.pdf': pdf.buffer, 'Market.pdf': plain.buffer, 'Market.zip': backup.buffer,
      'Market.html': html.buffer, 'Market.docx': word.buffer, 'Market.odt': odt.buffer,
      'Book.epub': book, 'Rates.pdf': rates.price, 'Corrected.xlsx': rates.corrected,
      'Invoice.jpg': invoice, 'Returned.pdf': returned,
    };
    for (const [name, data] of Object.entries(examples)) writeFileSync(join(folder, name), data, { flag: 'wx' });
    console.log('Examples saved in ' + folder);
  }
} catch (error) {
  console.error(await page.evaluate(() => ({
    file: document.querySelector('#file-name')?.textContent,
    dialog: document.querySelector('dialog')?.innerText?.slice(0, 450),
    overlay: document.querySelector('#overlay')?.textContent?.slice(0, 450),
    note: document.querySelector('#review-note')?.textContent,
    clicked: document.activeElement?.outerHTML.slice(0, 140), printed,
  })).catch(() => ({})), errors, requests, [...violations]);
  console.error((await text().catch(() => '')).slice(0, 500));
  throw error;
} finally {
  await browser.close();
  await server?.close();
}
