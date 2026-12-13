import { unzipSync } from 'fflate';
import { expect, test } from 'vitest';
import { decode } from '../src/interop/limits';
import { exportTables, numberOf, type SourceTable } from '../src/interop/sheet/export';
import { writeWorkbook } from '../src/interop/sheet/write';
import { xlsx } from '../src/interop/sheet/xlsx';
import { Archive } from '../src/interop/zip';

const orders = [
  '| ID | Customer | Price | Tax | Status |', '| --- | --- | ---: | ---: | :---: |',
  '| 0007 | **Café** de Córdoba | 49.50 | 8.25% | =1+2 |',
  '| 123456789012345678 | <u>Delivery</u><br>Saturday | -0.75 | 10% | +119 |',
  '| 032 | CO<sub>2</sub> \\| *North* | 2.00 | 20% | \\_x0041\\_ |',
].join('\n');

const text = [
  '---\ntitle: Secret\nauthor: Unpublished\n---',
  '```\n' + orders + '\n```',
  '| Inventory | Units |\n| --- | --- |\n| Classified | 73 |',
  'A private narrative.', orders, 'A private postscript.',
].join('\n\n');

test('choose the table at the caret or all intersecting tables, excluding code', () => {
  const pos = text.lastIndexOf('0007');
  const { choices } = exportTables(text, pos);
  expect(choices.map((c) => c.selected)).toEqual([false, true]);
  expect(choices[1]).toMatchObject({ rows: 4, columns: 5, numbers: { text: 0, '.': 6, ',': 2 } });
  expect(choices[1]!.sample.rows[2]!.values[1]).toBe('Delivery\nSaturday');
  expect(exportTables(text, 0).choices.map((c) => c.selected)).toEqual([true, false]);
  expect(exportTables(text, text.indexOf('Inventory'), pos).choices.every((c) => c.selected)).toBe(true);
  expect(() => exportTables('```\n' + orders + '\n```', 0)).toThrow(/No Markdown table/);
});

test.each(['text', '.'] as const)('workbook %s mode can be re-edited without the surrounding document', async (mode) => {
  const { tables } = exportTables(text, 0);
  const bytes = writeWorkbook([tables[1]!], mode);
  const files = unzipSync(bytes);
  const sheet = decode(files['xl/worksheets/sheet1.xml']!);
  expect(sheet).toContain('<autoFilter ref="A1:E4"/>');
  expect(sheet).toContain('state="frozen"');
  expect(sheet).toContain('fitToWidth="1"');
  expect(sheet).toMatch(/<c r="A3"[^>]+ t="s">/);
  expect(sheet).toMatch(/<c r="E2"[^>]+ t="s">/);
  expect(decode(files['xl/sharedStrings.xml']!)).toContain('_x005F_x0041_');
  expect(Object.values(files).map((s) => decode(s)).join('')).not.toMatch(/Private|Secret|Classified|Unpublished|<f\b|<hyperlink/i);
  if (mode === 'text') expect(sheet.match(/ t="s"/g)).toHaveLength(20);
  else {
    expect(sheet).toContain('<v>49.50</v>');
    expect(sheet).toContain('<v>0.0825</v>');
    expect(decode(files['xl/styles.xml']!)).toContain('formatCode="0.00%"');
  }
  const book = await xlsx(new Archive(bytes));
  expect(book.names).toEqual(['Table 1']);
  const reopened = (await book.load(0)).preview({ sheet: 0 });
  expect(reopened).toMatchObject({ range: 'A1:E4', header: true, rows: 4, columns: 5 });
  expect(reopened.sample.rows[3]!.values).toEqual(['032', 'CO2 | North', '2.00', '20%', '_x0041_']);
  expect(reopened.text.trim()).toBe(orders);
});

test('each sheet carries only visible cells, even when the Markdown contains links, notes, pictures and math', async () => {
  const raw = [
    '| Item | Qty | Extra |', '| --- | ---: | --- |',
    '| [Brochure](https://private.example/) | 1 | ![Folder](private-path.png) |',
    '| $a^2$ | 2 | See here[^n] |', '| | | |',
    '', '[^n]: Secret detail', '', '| السنة | الرقم |\n| --- | --- |\n| يناير | 009 |',
  ].join('\n');
  const { tables, choices } = exportTables(raw, 0);
  expect(choices[0]!.notes).toHaveLength(4);
  const bytes = writeWorkbook(tables, 'text', 'us-letter');
  const files = unzipSync(bytes);
  const xml = Object.values(files).map((s) => decode(s)).join('');
  expect(xml).not.toMatch(/private|Secret|<f\b|\.png|TargetMode="External"/i);
  expect(xml).toContain('rightToLeft="1"');
  expect(xml).toContain('paperSize="1"');
  const book = await xlsx(new Archive(bytes));
  expect(book.names).toEqual(['Table 1', 'Table 2']);
  const preview = (await book.load(0)).preview({ sheet: 0 });
  expect(preview.range).toBe('A1:C4');
  expect(preview.sample.rows.map((r) => r.values)).toEqual([
    ['Item', 'Qty', 'Extra'], ['Brochure', '1', 'Folder'], ['$a^2$', '2', 'See here[Note]'], ['', '', ''],
  ]);
  expect((await book.load(1)).preview({ sheet: 1 }).text).toContain('| يناير | 009 |');
});

test('numbers require an explicit decimal convention and preserve scale without parsing instructions or guessing dates', () => {
  const n = (text: string) => numberOf([{ text }], ',');
  expect(n('15,0%')).toEqual({ value: '0.150', format: '0.0%' });
  expect(n('-0,005%')).toEqual({ value: '-0.00005', format: '0.000%' });
  expect(n('225%')).toEqual({ value: '2.25', format: '0%' });
  expect(n('123456789012345')?.value).toBe('123456789012345');
  expect(numberOf([{ text: '12' }], 'text')).toBeUndefined();
  for (const text of ['=1+2', '-0', '01', '-01', '+3', ' 9', '9 ', '1.23', '1234567890123456', '1e30', '12-10', '@A1', '€42', '1.400,95']) {
    expect(n(text), text).toBeUndefined();
  }
  for (const style of [{ code: true }, { href: 'https://example.test' }, { script: 'sup' }] as const) {
    expect(numberOf([{ text: '12', ...style }], ',')).toBeUndefined();
  }
});

test('only significant boundary whitespace needs Excel’s space-preservation attribute', async () => {
  const table: SourceTable = { kind: 'table', rows: [
    [[{ text: 'Customer name' }]],
    [[{ text: 'Marta', bold: true }, { text: ' García' }]],
    [[{ text: 'Fresh ' }, { text: 'tea', italic: true }]],
    [[{ text: 'One\ntwo' }]],
  ] };
  const bytes = writeWorkbook([table], 'text');
  const xml = decode(unzipSync(bytes)['xl/sharedStrings.xml']!);
  expect(xml).toContain('<t>Customer name</t>');
  expect(xml).toContain('<t>One\ntwo</t>');
  expect(xml.match(/xml:space="preserve"/g)).toHaveLength(2);
  expect(xml).toContain('<t xml:space="preserve"> García</t>');
  expect(xml).toContain('<t xml:space="preserve">Fresh </t>');
  const sheet = await (await xlsx(new Archive(bytes))).load(0);
  expect(sheet.preview({ sheet: 0 }).sample.rows.map((r) => r.values[0])).toEqual(['Customer name', 'Marta García', 'Fresh tea', 'One\ntwo']);
});

test('literal strings are never converted into workbook actions', async () => {
  const values = ['=HYPERLINK("https://example.test/")', '+SUM(A1:A5)', '@value', '-2+3', '020030', '_x0041_', '_x005F_x0020_', 'A & B < 2'];
  const table: SourceTable = { kind: 'table', rows: [[[{ text: 'Entry' }]], ...values.map((text) => [[{ text }]])] };
  const bytes = writeWorkbook([table], '.');
  const files = unzipSync(bytes);
  expect(decode(files['xl/worksheets/sheet1.xml']!)).not.toMatch(/<f\b|<hyperlink/);
  expect(decode(files['xl/_rels/workbook.xml.rels']!)).not.toContain('example.test');
  const book = await xlsx(new Archive(bytes));
  const result = await book.load(0);
  expect(result.preview({ sheet: 0, range: 'A2:A6' }).sample.rows.map((r) => r.values[0])).toEqual(values.slice(0, 5));
  expect(result.preview({ sheet: 0, range: 'A7:A9' }).sample.rows.map((r) => r.values[0])).toEqual(values.slice(5));
});

test('an oversized or blank sheet is rejected without a partial download', () => {
  expect(() => writeWorkbook([], 'text')).toThrow(/Select/);
  expect(() => writeWorkbook([{ kind: 'table', rows: [[[], []]] }], 'text')).toThrow(/no visible/);
  expect(() => writeWorkbook([{ kind: 'table', rows: [[[], [{ text: 'x'.repeat(32768) }]]] }], 'text')).toThrow(/cell B1/);
});
