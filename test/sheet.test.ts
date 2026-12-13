import { readFileSync } from 'node:fs';
import { unzipSync, zipSync } from 'fflate';
import { expect, test } from 'vitest';
import { detect } from '../src/interop/detect';
import { decode, encode } from '../src/interop/limits';
import { readOffice } from '../src/interop/office';
import { column, Hidden, nameOf, rangeOf } from '../src/interop/sheet/range';
import { Sheet } from '../src/interop/sheet/sheet';
import { xlsx } from '../src/interop/sheet/xlsx';
import { Archive } from '../src/interop/zip';

// Synthetic order register from XlsxWriter 3.3.5, also opened and saved as ODS by LibreOffice Calc 26.2.7.3.
// Includes a hidden tab, a hidden column, a filtered row, a private comment, a hidden cell format and a far outlier.
const orders = new Uint8Array(readFileSync('test/fixtures/orders.xlsx'));
const calc = new Uint8Array(readFileSync('test/fixtures/orders.ods'));
function change(edits: Record<string, (xml: string) => string>) {
  const files = unzipSync(orders);
  for (const [path, edit] of Object.entries(edits)) {
    const original = decode(files[path]!);
    const next = edit(original);
    expect(next).not.toBe(original);
    files[path] = encode(next);
  }
  return new Archive(zipSync(files) as Uint8Array<ArrayBuffer>);
}

test.each([['opc', orders], ['odf', calc]] as const)('detect %s from package contents, load only visible tables and preserve display values', async (file, bytes) => {
  const book = await readOffice(file, bytes);
  if (!('names' in book)) throw new Error('Expected spreadsheet');
  expect(book.names).toEqual(['Año & región', '測試', 'Scattered']);
  const sheet = await book.load(0);
  const first = sheet.preview({ sheet: 0 });
  expect(first).toMatchObject({ rows: 4, columns: 8, range: 'B4:J8', header: true });
  expect(first.areas.map((a) => a.name)).toEqual(['Used cells', 'Pedidos']);
  expect(first.sample.columns.join('')).toBe('BCDEGHIJ');
  expect(first.sample.rows.map((row) => row.name)).toEqual([4, 5, 6, 8]);
  expect(first.text).toContain('| Producto | Fecha | Unidades | Importe | Impuesto | Total | SKU | Horas |');
  expect(first.text).toContain('Paño \\| café | 2024-02-29 | 3 | €10');
  expect(first.text).toContain('21% | 37.03 | 00241 | 36:14');
  expect(first.text).toContain('10% | (8.24) | 00078 | 54:00');
  expect(first.text).not.toMatch(/hidden|interno|secret|D5\*E5/i);
  expect(first.notes.join(' ')).toMatch(/out of date/);
  const all = sheet.preview({ sheet: 0, range: 'B2:J11' });
  expect(all.text).toContain('Pedidos Málaga');
  expect(all.text).toContain('TRUE | <u>https\\://example.org/market</u>');
  expect(all.text).not.toMatch(/hidden|interno|secret/i);
  expect(all.notes.join(' ')).toMatch(/Merged cells/);
  expect(sheet.preview({ sheet: 0, range: 'F1:F9' }).error).toMatch(/hidden/);
  expect(sheet.preview({ sheet: 0, range: 'B7:J7' }).error).toMatch(/hidden/);
  expect(sheet.preview({ sheet: 0, range: 'B5:D6', header: false }).text)
    .toContain('| Column B | Column C | Column D |');
  const second = (await book.load(1)).preview({ sheet: 1 });
  expect(second.text).toContain('桜 | Marta *García*');
  expect(second.text).toContain('12,345.70 | 29 febrero 2024');
  const far = await book.load(2);
  expect(far.preview({ sheet: 2 }).error).toMatch(/smaller range/);
  expect(far.preview({ sheet: 2 }).areas.map((a) => a.range)).toContain('B2:C3');
  expect(far.preview({ sheet: 2, range: 'b2:c3' }).text).toContain('Cerca | 10');
  expect(far.preview({ sheet: 2, range: 'XFD1048576' }).text).toContain('Marker');
});

test('both calendar origins yield the same date and pure durations never move by 1462 days', async () => {
  const book = await xlsx(change({
    'xl/workbook.xml': (xml) => xml.replace('<workbookPr ', '<workbookPr date1904="true" '),
    'xl/worksheets/sheet1.xml': (xml) => xml.replace('45351', '43889'),
  }));
  expect((await book.load(0)).preview({ sheet: 0 }).text).toMatch(/2024-02-29.+36:14/);
});

test('never substitutes an unevaluated expression or stale hidden result, even in a rich string', async () => {
  const book = await xlsx(change({
    'xl/worksheets/sheet1.xml': (xml) => xml
      .replace('<f>D5*E5*(1+G5)</f><v>37.026</v>', '<f>WEBSERVICE("https://private.invalid/")</f><v/>')
      .replace('<c r="B5" t="s"><v>10</v></c>',
        '<c r="B5" t="inlineStr"><is><r><t>Word_x0020_</t></r><rPh><t>Private</t></rPh><r><t>**bold**</t></r></is></c>'),
  }));
  const shown = (await book.load(0)).preview({ sheet: 0 });
  expect(shown.text).toContain('Word \\*\\*bold\\*\\*');
  expect(shown.text).toContain('21% | — | 00241');
  expect(shown.text).not.toMatch(/private|webservice|37.026/i);
  expect(shown.notes.join(' ')).toMatch(/without a saved/);
});

test('external worksheets and private or unsupported package types never become text', async () => {
  const book = await xlsx(change({
    'xl/_rels/workbook.xml.rels': (xml) => xml.replace('Target="worksheets/sheet1.xml"', 'Target="https://invalid.example/" TargetMode="External"'),
  }));
  expect(book.names).toEqual(['測試', 'Scattered']);
  await expect(xlsx(change({
    '[Content_Types].xml': (xml) => xml.replace('spreadsheetml.sheet.main+xml', 'spreadsheetml.sheet.macroEnabled.main+xml'),
  }))).rejects.toThrow('macro-free');
  await expect(xlsx(change({
    '[Content_Types].xml': (xml) => xml.replace('</Types>', '<Override PartName="/xl/workbook.xml" ContentType="x"/></Types>'),
  }))).rejects.toThrow('readable');
  expect(detect({ name: 'Report.md', type: 'text/plain' }, orders.slice(0, 100))).toBe('archive');
  expect(() => detect({ name: 'Legacy.xls', type: 'text/plain' }, new Uint8Array(20))).toThrow('xlsx');
  expect(detect({ name: 'table.xls', type: 'application/vnd.ms-excel' }, encode('<table><tr>'))).toBe('html');
});

test('flat ODS uses visible paragraphs and expands only the requested part of a repeated region', async () => {
  const odf = (name: string) => 'urn:oasis:names:tc:opendocument:xmlns:' + name + ':1.0';
  const file = encode(`<o:document xmlns:o="${odf('office')}" xmlns:t="${odf('table')}" xmlns:p="${odf('text')}" o:mimetype="application/vnd.oasis.opendocument.spreadsheet">
  <o:body><o:spreadsheet><t:table t:name="Roster">
  <t:table-row-group t:display="false"><t:table-row><t:table-cell><p:p>Hidden</p:p></t:table-cell></t:table-row></t:table-row-group>
  <t:table-row t:number-rows-repeated="1048575">
    <t:table-cell o:value-type="percentage" o:value="0.147"/>
    <t:table-cell t:number-columns-repeated="16383" o:string-value="Private">
      <o:annotation><p:p>Secret</p:p></o:annotation><p:p>OK</p:p>
    </t:table-cell>
  </t:table-row>
  </t:table></o:spreadsheet></o:body></o:document>`);
  const book = await readOffice('flat', file);
  if (!('load' in book)) throw new Error('Expected FODS');
  expect(book.format).toBe('FODS');
  const sheet = await book.load(0);
  const table = sheet.preview({ sheet: 0, range: 'A1:C3', header: false });
  expect(table.rows).toBe(2);
  expect(table.text).toContain('14.7% | OK | OK');
  expect(table.text).not.toMatch(/Hidden|Secret|Private/);
  expect(sheet.preview({ sheet: 0, range: 'XFD1048576' }).text).toContain('OK');
  expect(sheet.preview({ sheet: 0 }).error).toMatch(/smaller/);
});

test('repeated values, overlapping cells and excessive merges are bounded before Markdown allocation', () => {
  const sheet = new Sheet();
  sheet.put(1, 1, { text: 'a'.repeat(50000) }, 10000, 10);
  expect(sheet.preview({ sheet: 0 }).error).toContain('too much text');
  const two = new Sheet();
  two.put(1, 1, { text: 'a' }, 1000, 30);
  two.put(7, 5, { text: 'b' });
  expect(two.preview({ sheet: 0 }).error).toContain('overlapping');
  const merged = new Sheet();
  merged.put(1, 1, { text: 'a' }, 1000, 30);
  for (let n = 0; n < 8; n++) merged.merges.push(rangeOf('A1:AD1000')!);
  expect(merged.preview({ sheet: 0 }).error).toContain('complex');
});

test('hidden bands are coalesced without expanding or exposing their contents', () => {
  const h = new Hidden();
  for (const [a, b] of [[8, 8], [5, 7], [10, 12], [3, 5]] as const) h.add(a, b);
  expect(h.visible(1, 13, 50)).toEqual([1, 2, 9, 13]);
  expect([h.first(4), h.last(4)]).toEqual([9, 2]);
  expect(column(16384)).toBe('XFD');
  expect(nameOf(rangeOf('$b$1 : $XfD1048576')!)).toBe('B1:XFD1048576');
});
test.each(['', 'A0', 'XFE1', 'A1048577', 'A2:B1', 'B1:A1', 'A1:B2:C3', 'A1:', 'B-1', 'Sheet!A2', '=A1:A2'])(
  'rejects invalid or non-local selection %s', (value) => expect(rangeOf(value)).toBeUndefined(),
);
