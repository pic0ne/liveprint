import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { unzipSync } from 'fflate';
import { priceSheet } from './document-fixtures.mjs';

export async function checkSheets({ page, dialog, pick, button, nameIs, text, original, editable, attachments, audit }) {
  const xlsx = readFileSync('test/fixtures/orders.xlsx');
  const ods = readFileSync('test/fixtures/orders.ods');
  const range = dialog.getByLabel('Cell range');
  const sheet = dialog.getByRole('combobox', { name: 'Sheet', exact: true });
  const area = dialog.getByRole('combobox', { name: 'Area', exact: true });
  const header = dialog.getByLabel('First row contains column names');
  const sample = dialog.getByRole('region', { name: 'Selected cells preview' });
  const show = (s) => sample.getByText(s, { exact: true }).waitFor();

  const before = await text();
  // Detect a workbook even under a misleading extension. Cancellation and an invalid selection leave the draft alone.
  await pick('Budget.md', xlsx, 'text/markdown');
  await show('00241');
  assert.equal(await sheet.locator('option').count(), 3);
  assert.equal(await range.inputValue(), 'B4:J8');
  assert.doesNotMatch(await sample.innerText(), /Secret|Hidden|Interno/i);
  await audit();
  await sheet.selectOption('1');
  await show('桜');
  await show('Marta García');
  await sheet.selectOption('2');
  await dialog.getByText(/Choose a smaller range/).waitFor();
  await area.selectOption('B2:C3');
  await show('Cerca');
  await range.fill('AA1:B2');
  await dialog.getByText(/Enter a cell/).waitFor();
  await button('Open Markdown copy');
  assert.equal(await dialog.isVisible(), true);
  await range.fill('C2');
  await range.fill('B2:C3');
  await show('Cerca');
  await button('Cancel');
  assert.equal(await text(), before);

  await pick('Sales.xlsx', xlsx, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  await show('36:14');
  await area.selectOption('B2:J11');
  await show('Pedidos Málaga — 2024');
  await range.fill('B5:I6');
  await header.uncheck();
  await show('00241');
  assert.equal(await header.isChecked(), false);
  await button('Open Markdown copy');
  await nameIs('Sales.md');
  const selected = await text();
  assert.match(selected, /^\| Column B \| Column C \| Column D \| Column E \| Column G \| Column H \| Column I \|/);
  assert.match(selected, /€10,20 \| 21% \| 37\.03 \| 00241/);
  assert.doesNotMatch(selected, /D5\*E5|Secret|Interno|Total|Horas|2024-03-02/i);
  await original(xlsx);
  const copy = await editable();
  const packaged = unzipSync((await attachments(copy.buffer)).get('liveprint.zip'));
  assert.deepEqual(Object.keys(packaged).sort(), ['document.md', 'liveprint.json']);
  assert.equal(Buffer.from(packaged['document.md']).toString(), selected);

  await page.setViewportSize({ width: 375, height: 667 });
  await pick('Calc.ods', ods, 'application/vnd.oasis.opendocument.spreadsheet');
  await show('00241');
  await page.getByRole('dialog', { name: 'Import ODS table?' }).waitFor();
  await audit();
  assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
  // The entire preview must be reachable by keyboard without pushing actions past the bottom.
  await page.setViewportSize({ width: 320, height: 480 });
  const scroll = dialog.getByRole('group', { name: 'Document details' });
  await page.waitForFunction(() => document.querySelector('.document-scroll')?.tabIndex === 0);
  assert.equal(await sample.evaluate((node) => !!node.closest('[aria-live]')), false);
  await scroll.focus();
  await page.keyboard.press('End');
  await page.waitForFunction(() => document.querySelector('.document-scroll').scrollTop > 0);
  assert.ok(await dialog.locator('.document-actions button').evaluateAll((buttons) =>
    buttons.length === 2 && buttons.every((button) => {
      const box = button.getBoundingClientRect();
      return box.bottom < innerHeight && box.left > 0 && box.right < innerWidth;
    })));
  await page.setViewportSize({ width: 375, height: 667 });
  assert.equal(await range.inputValue(), 'B4:J8');
  await button('Open Markdown copy');
  await nameIs('Calc.md');
  await page.setViewportSize({ width: 1370, height: 900 });
  assert.match(await text(), /2024-02-29 \| 3 \| €10\.20 \| 21% \| 37\.03 \| 00241 \| 36:14/);
  await original(ods);

  const rows = Buffer.from('Key,Title,Amount,Note\n' + '99,north,10,private\n'.repeat(20_000) +
    '2,"Málaga,\nCentro",18,hidden\n\n4,"Porto",25,unselected\n');
  await pick('Selection.csv', rows, 'text/csv');
  await range.waitFor();
  assert.equal(await range.inputValue(), 'A1:D20004');
  await audit();
  await button('Select A1:D100');
  await dialog.getByText('100 rows', { exact: false }).waitFor();
  await range.fill('A0');
  await dialog.getByText('Enter a cell', { exact: false }).waitFor();
  await range.fill('B20002:C20004');
  await dialog.locator('.source-sample').filter({ hasText: 'Málaga' }).waitFor();
  await audit();
  await button('Open Markdown copy');
  await nameIs('Selection.md');
  assert.equal(await text(), '| Column 1 | Column 2 |\n| --- | ---: |\n| Málaga,<br>Centro | 18 |\n|  |  |\n| Porto | 25 |\n');
  await original(rows);
}

export async function checkTablePaste({ page, pasteFlavors, button, text, done, editable, attachments, audit }) {
  const prior = await text();
  const html = `<table><colgroup><col><col style="visibility:collapse"><col span="2"></colgroup>
    <tr><th>SKU</th><th>Internal</th><th>City</th><th>Total</th></tr>
    <tr><td class=xl60>0017</td><td>Internal</td><td><a class="comment-indicator"></a>
      <comment>Secret note<img src="data:image/png;base64,AAAA"></comment>
      <a href="https://example.test/route">Málaga</a><br>Spain</td><td x:num=12.2>€12,20</td></tr>
    <tr><td>4219</td><td>Draft</td><td><b>León | Sur</b></td><td data-sheets-formula="=Private()">€7,20</td></tr>
    <tr><td>2047</td><td>Hidden</td><td>Porto</td><td>€34</td></tr></table>`;
  const plain = 'SKU\tCity\tTotal\n0017\t"Málaga\nSpain"\t€12,20\n4219\tLeón | Sur\t€7,20\n2047\tPorto\t€34';
  const insert = async () => {
    await page.locator('.cm-content').focus();
    await page.keyboard.press('Control+a');
    await pasteFlavors({ 'text/html': html, 'text/plain': plain });
    await page.getByRole('button', { name: 'Adjust table…' }).waitFor();
    await page.waitForFunction(() => document.querySelector('.actions').getAttribute('aria-busy') !== 'true');
    await done();
  };
  await insert();
  const full = await text();
  assert.match(full, /^\| SKU \| City \| Total \|/);
  assert.doesNotMatch(full, /hidden|private|internal|secret|draft|image/i);
  await button('Adjust table…');
  const dialog = page.getByRole('dialog', { name: 'Adjust pasted table' });
  assert.equal(await dialog.getByLabel('Cell range').inputValue(), 'A1:C4');
  await dialog.getByLabel('Cell range').fill('B2:C3');
  const header = dialog.getByLabel('First row contains column names');
  await dialog.locator('.source-sample').filter({ hasText: 'Column 1' }).waitFor();
  assert.equal(await header.isChecked(), false);
  await header.check();
  await dialog.locator('.source-sample').filter({ hasText: '| [Málaga]' }).waitFor();
  await header.uncheck();
  await dialog.locator('.source-sample').filter({ hasText: 'Column 1' }).waitFor();
  await audit();
  await button('Apply changes');
  await dialog.waitFor({ state: 'hidden' });
  await done();
  const selected = await text();
  assert.equal(selected, '| Column 1 | Column 2 |\n| --- | ---: |\n' +
    '| [Málaga](https://example.test/route)<br>Spain | €12,20 |\n| **León \\| Sur** | €7,20 |');
  const pdf = await editable();
  const files = unzipSync((await attachments(pdf.buffer)).get('liveprint.zip'));
  assert.deepEqual(Object.keys(files).sort(), ['document.md', 'liveprint.json']);
  assert.equal(new TextDecoder().decode(files['document.md']), selected);
  const undo = async () => {
    await page.locator('.cm-content').focus();
    await page.keyboard.press('Control+z');
  };
  await undo();
  assert.equal(await text(), full);
  await undo();
  assert.equal(await text(), prior);
  await insert();
  await button('Adjust table…');
  await button('Cancel');
  assert.equal(await text(), full);
  await button('Use plain text');
  assert.equal(await text(), plain);
  await undo();
  await undo();
  assert.equal(await text(), prior);
}

export async function checkWorkbookExport({ page, cm, pick, button, nameIs, text, done, more, download, original, audit }) {
  const source = [
    '---', 'title: Private report', 'author: Confidential', '---', '# Records', '',
    '| Name | Units |', '| --- | ---: |', '| Málaga | 7 |', '', 'A private note.', '',
    '| ID | Name | Price | Tax | Status |', '| --- | --- | ---: | ---: | --- |',
    '| 00142 | **Café** de Córdoba | 37,50 | 8,25% | =1+2 |',
    '| 123456789012345678 | <u>Delivery</u><br>Saturday | -4,50 | 21% | CO<sub>2</sub> |',
    '', '[Outside](https://excluded.example/)', '',
  ].join('\n');
  await pick('Orders.md', Buffer.from(source), 'text/markdown');
  await nameIs('Orders.md');
  await page.evaluate(cm + '.dispatch({selection:{anchor:' + source.indexOf('00142') + '}})');
  const save = () => download(() => button('Download spreadsheet'));
  const decimal = page.locator('.workbook-options select');
  const first = page.getByRole('checkbox', { name: /Table 1/ });
  const second = page.getByRole('checkbox', { name: /Table 2/ });
  const inspect = (file) => {
    const files = unzipSync(file.buffer);
    const xml = Object.values(files).map((value) => Buffer.from(value).toString()).join('');
    assert.doesNotMatch(xml, /Private|Confidential|Outside|excluded|<f\b|<hyperlink/i);
    assert.match(xml, /00142/);
    assert.match(xml, /123456789012345678/);
    assert.match(xml, /=1\+2/);
    return files;
  };

  await more('xlsx');
  await second.waitFor();
  assert.equal(await first.isChecked(), false);
  assert.equal(await second.isChecked(), true);
  assert.equal(await decimal.inputValue(), 'text');
  const only = await save();
  assert.equal(only.name, 'Orders.xlsx');
  const literal = inspect(only);
  assert.ok(!literal['xl/worksheets/sheet2.xml']);
  assert.doesNotMatch(Buffer.from(literal['xl/sharedStrings.xml']).toString(), /Málaga/);
  const rows = Buffer.from(literal['xl/worksheets/sheet1.xml']).toString();
  assert.equal(rows.match(/ t="s"/g).length, 15);

  await more('xlsx');
  await second.uncheck();
  assert.ok(await page.getByRole('button', { name: 'Download spreadsheet' }).isDisabled());
  await first.check();
  await page.getByRole('checkbox', { name: 'All tables' }).check();
  await decimal.selectOption(',');
  await audit();
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 480 });
  const both = inspect(await save());
  await page.setViewportSize(viewport);
  assert.match(Buffer.from(both['xl/sharedStrings.xml']).toString(), /Málaga/);
  const numeric = Buffer.from(both['xl/worksheets/sheet2.xml']).toString();
  assert.match(numeric, /<v>37\.50<\/v>/);
  assert.match(numeric, /<v>0\.0825<\/v>/);
  assert.match(numeric, /<c r="A2"[^>]+ t="s">/);
  assert.match(numeric, /<c r="E2"[^>]+ t="s">/);

  await pick(only.name, only.buffer);
  await button('Open Markdown copy');
  await nameIs('Orders.md');
  assert.equal((await text()).trim(), source.slice(source.indexOf('| ID'), source.indexOf('[Outside]')).trim());
  await original(only.buffer);

  const price = priceSheet();
  await pick('Rates.pdf', price);
  await button('Reconstruct Markdown');
  await nameIs('Rates.md');
  const pos = (await text()).indexOf('4.60');
  assert.ok(pos > 0);
  await page.evaluate(`${cm}.dispatch({selection:{anchor:${pos},head:${pos + 4}}});${cm}.focus()`);
  await page.keyboard.insertText('5.25');
  await done();
  const revised = await text();
  assert.match(revised, /Peaches \|  \| 5\.25/);
  await more('xlsx');
  await decimal.selectOption('.');
  const corrected = await save();
  const files = unzipSync(corrected.buffer);
  assert.match(Buffer.from(files['xl/worksheets/sheet1.xml']).toString(), /<v>5\.25<\/v>/);
  assert.doesNotMatch(Buffer.from(files['xl/sharedStrings.xml']).toString(), /tax|España|enero/i);
  await original(price);

  await pick('Corrected.xlsx', corrected.buffer);
  await button('Open Markdown copy');
  await nameIs('Corrected.md');
  assert.equal((await text()).trim(), revised.split('\n').filter((s) => s.startsWith('|')).join('\n'));
  await original(corrected.buffer);
  return { price, corrected: corrected.buffer };
}
