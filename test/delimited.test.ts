import { expect, test } from 'vitest';
import { convert } from '../src/convert/toTypst';
import { readTable } from '../src/interop/delimited';
import { canOpen, detect } from '../src/interop/detect';
import { encode } from '../src/interop/limits';
import { readMarkdown } from '../src/interop/markdown';
import { plain } from '../src/interop/rich';

const csv = (text: string) => readTable(encode(text), { hint: 'csv' });

test('print groups of columns from one wide table without duplicating data in the Markdown', () => {
  const head = Array.from({ length: 19 }, (_, i) => 'Col' + i).join(',');
  const values = Array.from({ length: 19 }, (_, i) => 'Value' + i).join(',');
  const copy = csv(head + '\n' + values);
  expect(copy.notes.join(' ')).toContain('column groups');
  const table = readMarkdown(copy.text).blocks;
  expect(table).toHaveLength(1);
  expect(table[0]).toMatchObject({ kind: 'table', rows: [expect.any(Array), expect.any(Array)] });
  const printed = convert(copy.text);
  expect(printed.typst.match(/#fit-table/g)).toHaveLength(2);
  expect(printed.typst.match(/\[Value0\]/g)).toHaveLength(2);
  expect(printed.typst.match(/\[Value18\]/g)).toHaveLength(1);
  const image = convert(copy.text.replace('Value0', '![mark](mark.png)'));
  expect(image.typst.match(/\[Row\]/g)).toHaveLength(3);
  expect(image.images).toEqual(['mark.png']);
});

test('a short ragged Markdown table cannot allocate millions of blank cells on open or export', () => {
  const input = '| A '.repeat(400) + '|\n' + '| --- '.repeat(400) + '|\n' + '| ![img](one.png) |\n'.repeat(260);
  expect(() => readMarkdown(input)).toThrow('too large');
  const printed = convert(input);
  expect(printed.typst).toContain('#panic(');
  expect(printed.images).toEqual(['one.png']);
});

test('respects RFC 4180 quotes and preserves data with escaped quotes, pipes, literal formulas and a trailing cell', () => {
  const copy = csv('\ufeffName,Text,Cost,Extra\r\nFoo,"One, ""two"" | three",2.50,\r\nBar,"multi\r\nline",€3,=2*4\r\n');
  expect(copy).toMatchObject({ rows: 3, columns: 4, separator: ',', header: true });
  expect(copy.text).toContain('| --- | --- | ---: | --- |');
  expect(copy.text).toContain('multi<br>line');
  const table = readMarkdown(copy.text).blocks[0];
  expect(table?.kind).toBe('table');
  if (table?.kind === 'table') expect(table.rows.map((row) => row.map(plain))).toEqual([
    ['Name', 'Text', 'Cost', 'Extra'], ['Foo', 'One, "two" | three', '2.50', ''], ['Bar', 'multi\nline', '€3', '=2*4'],
  ]);
});

test('table line breaks survive without interpreting literal HTML from a spreadsheet', () => {
  const result = csv('City,Note\nPorto,"A<br>B\nC\n\nD"');
  expect(result.text).toContain('| Porto | A\\<br\\>B<br>C<br><br>D |');
  const block = readMarkdown(result.text).blocks[0];
  if (block?.kind !== 'table') throw new Error('Expected table');
  expect(plain(block.rows[1]![1]!)).toBe('A<br>B\nC\n\nD');
});

test('range adjustment uses the actual pasted rows, ignoring the generated header and preserving cell syntax', () => {
  const table = encode('| Column 1 | Column 2 | Column 3 |\n| --- | :---: | ---: |\n' +
    '|  | first<br>second | 99 |\n| x | [a \\| b](https://example.test/) |  |\n');
  const range = (range: string, header?: boolean) => readTable(table, { hint: 'tsv', markdownHeader: false, range, header });
  expect(range('B1:C2', true).text).toBe('| first<br>second | 99 |\n| :---: | ---: |\n| [a \\| b](https://example.test/) |  |\n');
  expect(range('A1:B1').text).toBe('| Column 1 | Column 2 |\n| --- | :---: |\n|  | first<br>second |\n');
  expect(range('C2').text).toBe('| Column 1 |\n| ---: |\n|  |\n');
  expect(() => range('A1:D2')).toThrow('A1:C2');
  expect(() => range('A0')).toThrow('Enter a cell');
  expect(() => readTable(encode('bad'), { hint: 'tsv', markdownHeader: true })).toThrow('Could not adjust');
});

test.each([
  ['Víveres;Precio\nArroz;2,40 €\nMaíz;1,80 €', ';'], ['"Tea";"Note"\n"Chai";"tea, milk"', ';'],
  ['sep=|\r\nItem|Count\r\nTea|5', '|'], ['X\tY\n1\t2\n3\t4', '\t'], ['Label,A,B\nOne,1,2', ','],
])('detects the separator without consuming data in %s', (input, separator) => {
  const copy = csv(input);
  expect(copy.separator).toBe(separator);
  expect(copy.text).not.toContain('sep=');
});

test('accepts UTF-16 and warns about legacy encodings', () => {
  const input = '\ufeffFirst\tSecond\n€3\t€6';
  const data = Buffer.from(input, 'utf16le');
  const table = readTable(new Uint8Array(data), { hint: 'tsv' });
  expect(table.text).toContain('| €3 | €6 |');
  expect(readTable(new Uint8Array(data.swap16()), { hint: 'tsv' }).text).toBe(table.text);
  const old = readTable(new Uint8Array(Buffer.from('Food,Cost\nCafé,2', 'latin1')), { hint: 'csv', encoding: 'windows-1252' });
  expect(old.text).toContain('| Café | 2 |');
  expect(old.notes.join(' ')).toContain('Windows-1252');
});

test('preserves the first row as data when numeric or instructed, and reports short rows', () => {
  const copy = csv('1,2,3\n4,5\n\n6,7,8\n');
  expect(copy.header).toBe(false);
  expect(copy.text).toContain('| Column 1 | Column 2 | Column 3 |');
  expect(copy.text).toContain('| 4 | 5 |  |');
  expect(copy.notes.join(' ')).toContain('padded');
  expect(readTable(encode('A,B\nC,D'), { hint: 'csv', header: false }).text).toContain('| Column 1 |');
  expect(csv('A,B\n,\nC,D\n').rows).toBe(3);
  expect(csv('""\n""').rows).toBe(2);
});

test('cell text cannot create a Markdown link, image, note, formatting or equation', () => {
  const copy = csv('A,B\n[link](https://example.com),![map](photo.png)\n$price$,**bold**\n[^abc],<script>\nfoo@example.com,www.example.com');
  const doc = readMarkdown(copy.text);
  const table = doc.blocks[0];
  expect(doc.notes.size).toBe(0);
  expect(table?.kind).toBe('table');
  if (table?.kind === 'table') {
    for (const run of table.rows.flat(2)) expect(Object.keys(run)).toEqual(['text']);
    expect(table.rows[1]?.map(plain)).toEqual(['[link](https://example.com)', '![map](photo.png)']);
    expect(table.rows[4]?.map(plain)).toEqual(['foo@example.com', 'www.example.com']);
  }
});

test.each(['', '\r\n', 'A,B\n"unterminated', 'A,B\n"x"y,z', 'a,\0b', ','.repeat(260), 'a,b\n'.repeat(10_001)])(
  'rejects malformed, binary or oversized input %#', (input) => expect(() => csv(input)).toThrow(),
);

test('file routing keeps plain text in the editor and gives PDF and ZIP signatures priority', () => {
  const file = { name: 'Report.CSV', type: 'text/plain' };
  expect(canOpen(file)).toBe(true);
  expect(detect(file, encode('A,B'))).toBe('csv');
  expect(detect({ name: 'report.tsv', type: '' }, encode('A\tB'))).toBe('tsv');
  expect(detect({ name: 'report.txt', type: 'text/plain' }, encode('A\tB'))).toBe('markdown');
  expect(detect(file, encode('%PDF-1.6'))).toBe('pdf');
  expect(detect(file, encode('PK\x03\x04'))).toBe('archive');
});

test('a range in a large UTF-8 file reads only the selected logical cells, without silently truncating', () => {
  const data = encode('ID,Area,Amount,Note\n' + '99,north,10,private\n'.repeat(20_000) +
    '2,"Málaga,\nCentro",18,hidden\n\n4,"Porto",25,unselected\n');
  const start = readTable(data, { hint: 'csv', preview: true });
  expect(start).toMatchObject({ rows: 20_004, columns: 4, extent: 'A1:D20004', text: '' });
  expect(start.error).toContain('smaller');
  const selected = readTable(data, { hint: 'csv', range: '$B$20002:C20004' });
  expect(selected).toMatchObject({ rows: 3, columns: 2, range: 'B20002:C20004', header: false });
  expect(selected.text).toContain('| Málaga,<br>Centro | 18 |\n|  |  |\n| Porto | 25 |');
  expect(selected.text).not.toMatch(/unselected|private|hidden|north/);
  expect(selected.notes.join(' ')).toContain('B20002:C20004 within A1:D20004');
});

test('rejects invalid CSV selections and can read a cell beyond column 256', () => {
  for (const range of ['', 'A0', 'C1:B1', 'A1:C1', 'A1:A1000000', 'Sheet1!A2']) {
    expect(() => readTable(encode('A,B\n1,2'), { hint: 'csv', range })).toThrow();
  }
  expect(readTable(encode(','.repeat(300) + 'Málaga'), { hint: 'csv', range: 'KO1' }).text).toContain('Málaga');
});
