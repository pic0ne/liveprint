import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { ImagePath } from '../src/images';
import { detect, ODT } from '../src/interop/detect';
import { decode, encode, MiB } from '../src/interop/limits';
import { readOdt } from '../src/interop/odt/read';
import { writeOdt } from '../src/interop/odt/write';
import { publish } from '../src/interop/publish';
import { MATHML, ODF, parseXml } from '../src/interop/tree';
import { Archive, archive } from '../src/interop/zip';

const png = new Uint8Array(readFileSync('public/icon-192.png'));
const metadata = `xmlns:o="${ODF.office}" xmlns:t="${ODF.text}" xmlns:d="${ODF.draw}" xmlns:b="${ODF.table}"
  xmlns:x="${ODF.xlink}" xmlns:s="${ODF.style}" xmlns:f="${ODF.fo}" xmlns:v="${ODF.svg}"
  xmlns:l="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"`;
const doc = (body: string, extra = '', kind = 'document') => encode(
  `<o:${kind} ${metadata}>${extra}<o:body><o:text>${body}</o:text></o:body></o:${kind}>`,
);

test('a standard ODT has the required first member, real MathML and no private source', async () => {
  const settings = { paper: 'us-letter', margins: 'narrow', theme: 'book' } as const;
  const text = '# שלום עולם\n\n<!-- secret -->\n\nInline $x^2$ here.[^a] Again.[^a]\n\n![Photo](a.png)\n\n[^a]: Note.\n';
  const images = new Map([['a.png' as ImagePath, new Blob([png])]]);
  const pub = await publish({ text, settings, images });
  const result = writeOdt(pub, settings);
  expect(writeOdt(pub, settings)).toEqual(result);
  expect(decode(result.subarray(30, 38 + ODT.length))).toBe('mimetype' + ODT);
  expect(result[8]).toBe(0);
  const zip = new Archive(result);
  expect(zip.names.sort()).toEqual(['Formula1/content.xml', 'META-INF/manifest.xml', 'Pictures/image1.png', 'content.xml', 'mimetype', 'styles.xml']);
  expect(await zip.read('Pictures/image1.png', MiB)).toEqual(png);
  for (const path of zip.names.filter((n) => n.endsWith('.xml'))) {
    const xml = decode(await zip.read(path, MiB));
    expect(() => parseXml(xml)).not.toThrow();
    expect(xml).not.toMatch(/secret|macro|script:|liveprint\.json/);
  }
  expect(decode(await zip.read('Formula1/content.xml', MiB))).toContain('<msup>');
  const xml = decode(await zip.read('content.xml', MiB));
  expect(xml).toContain('style:writing-mode="rl-tb"');
  expect(xml).toContain('xlink:href="./Formula1"');
  const imported = await readOdt(zip);
  expect(imported.settings).toEqual(settings);
  expect(imported.text).toContain('Inline $x^2$ here.[^1] Again.[^1]');
});

test('Writer list continuation, empty enclosing item, numbered bullet override and checkboxes', async () => {
  const lists = `<o:styles>
    <t:list-style s:name="Num"><t:list-level-style-number t:level="1" s:num-format="1"/></t:list-style>
    <t:list-style s:name="Bul"><t:list-level-style-bullet t:level="2" t:bullet-char="◦"/></t:list-style></o:styles>`;
  const input = doc(`<t:list xml:id="first" t:style-name="Num"><t:list-item t:start-value="4"><t:p>Four</t:p></t:list-item></t:list>
    <t:list t:style-name="Bul"><t:list-item><t:list><t:list-item t:start-value="1"><t:p>Child</t:p></t:list-item></t:list></t:list-item></t:list>
    <t:list t:style-name="Num" t:continue-list="first"><t:list-item><t:p>Five</t:p></t:list-item></t:list>
    <t:p>[<l:content-control l:checkbox="true" l:checked="true">x</l:content-control>] Done</t:p>
    <t:p>[<l:content-control l:checkbox="true">&#160;</l:content-control>] Open</t:p>`, lists);
  expect((await readOdt(input)).text).toBe('4. Four\n   - Child\n5. Five\n\n- [x] Done\n- [ ] Open\n');
});

test('flat OpenDocument has embedded images, automatic styles, explicit spaces and hidden spans', async () => {
  const styles = `<o:automatic-styles>
    <s:style s:name="P" s:family="paragraph" s:parent-style-name="Quotations"/>
    <s:style s:name="Hidden" s:family="text"><s:text-properties t:display="none"/></s:style>
    <s:style s:name="E" s:family="text"><s:text-properties f:font-style="italic"/></s:style>
  </o:automatic-styles>`;
  const data = doc(`<o:annotation><t:p>Secret</t:p></o:annotation>
   <t:h t:outline-level="2">Été</t:h><t:p t:style-name="P">La <t:span t:style-name="E">mer</t:span>.<t:span t:style-name="Hidden">Hidden</t:span></t:p>
   <t:p t:style-name="Preformatted_20_Text">a<t:line-break/><t:s t:c="4"/>b<t:tab/>c</t:p>
   <t:p><d:frame><d:image><o:binary-data>${Buffer.from(png).toString('base64')}</o:binary-data></d:image><v:desc>Logo</v:desc></d:frame></t:p>`, styles);
  expect(detect({ name: 'file.fodt', type: '' }, data.slice(0, 1000))).toBe('fodt');
  const result = await readOdt(data);
  expect(result.text).toBe('## Été\n\n> La *mer*.\n\n```\na\n    b\tc\n```\n\n![Logo](image-1.png)\n');
  expect(result.images.size).toBe(1);
  expect(result.notes.join(' ')).toContain('Comments');
});

test('Writer math objects win over their bitmap previews, links resolve only inside the same ZIP', async () => {
  const input = doc(`<t:p>A <d:frame><d:object x:href="./Object%201"/><d:image x:href="Pictures/a.png"/></d:frame>.</t:p>
    <t:p><d:frame><d:image x:href="https://invalid/Pictures/a.png"/><v:desc>remote</v:desc></d:frame></t:p>`, '', 'document-content');
  const meta = (encrypted: string) => encode(`<m:manifest xmlns:m="${ODF.manifest}"><m:file-entry m:full-path="/" m:media-type="${ODT}">${encrypted}</m:file-entry></m:manifest>`);
  const source = new Map([
    ['mimetype', encode(ODT)], ['content.xml', input], ['META-INF/manifest.xml', meta('')],
    ['Object 1/content.xml', encode(`<math xmlns="${MATHML}"><semantics><mrow><mi>x</mi><mtext>=</mtext><mn>2</mn></mrow>
     <annotation encoding="StarMath 5.0">ignored</annotation></semantics></math>`)], ['Pictures/a.png', png],
  ]);
  const result = await readOdt(new Archive(archive(source, 6)));
  expect(result.text).toBe('A $x=2$.\n\nremote\n');
  expect(result.images.size).toBe(0);
  expect(result.notes.join(' ')).toContain('not fetched');
  source.set('META-INF/manifest.xml', meta('<m:encryption-data/>'));
  await expect(readOdt(new Archive(archive(source)))).rejects.toThrow('unencrypted');
  source.set('mimetype', encode('application/vnd.oasis.opendocument.spreadsheet'));
  await expect(readOdt(new Archive(archive(source)))).rejects.toThrow('OpenDocument');
});

test('repeated cells, continued spans and bounded expansion', async () => {
  const grid = (rows: number, cols: number) => doc(`<b:table>
    <b:table-row><b:table-cell b:number-columns-spanned="2"><t:p>Sheet</t:p></b:table-cell><b:covered-table-cell/></b:table-row>
    <b:table-row b:number-rows-repeated="${rows}"><b:table-cell b:number-columns-repeated="${cols}"><t:p>1</t:p></b:table-cell></b:table-row>
  </b:table>`);
  expect((await readOdt(grid(2, 2))).text).toBe('| Sheet |  |\n| --- | --- |\n| 1 | 1 |\n| 1 | 1 |\n');
  await expect(readOdt(grid(10000, 256))).rejects.toThrow('too complex');
  await expect(readOdt(grid(1, 2000000))).rejects.toThrow('too complex');
  await expect(readOdt(doc('<t:p><t:s t:c="9999999"/></t:p>'))).rejects.toThrow('too complex');
  await expect(readOdt(encode('<!DOCTYPE x><x/>'))).rejects.toThrow('type declarations');
});

test('only visible, unresolved Writer comment text is offered separately for review', async () => {
  const input = doc(`<t:p>A <o:annotation o:name="early">
    <d:name>Private author</d:name><t:p>Use <t:span>tomorrow</t:span>.</t:p></o:annotation>date<o:annotation-end o:name="early"/>.</t:p>
    <t:p><o:annotation o:name="late" l:resolved="true"><t:p>Private response</t:p></o:annotation>Next</t:p>`);
  const { text, comments } = await readOdt(input);
  expect(text).toBe('A date.\n\nNext\n');
  expect(comments).toEqual([{ message: 'Use tomorrow.', offset: 2 }]);
});
