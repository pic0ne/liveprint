import { unzipSync, zipSync } from 'fflate';
import { expect, test } from 'vitest';
import { letterWord } from '../bench/document-fixtures.mjs';
import { encode } from '../src/interop/limits';
import { readRtf } from '../src/interop/rtf/read';
import { readOdt } from '../src/interop/odt/read';
import { ODF, R } from '../src/interop/tree';
import { readWord } from '../src/interop/word/read';
import { Archive } from '../src/interop/zip';

function word(file: Uint8Array<ArrayBuffer>, request?: 'inspect' | number[]) {
  return readWord(new Archive(file), undefined, undefined, request);
}

test('page variants are opt-in, use local relationships and shift comment positions with the actual included text', async () => {
  const file = letterWord();
  const body = await word(file);
  expect(body.hasPageParts).toBe(true);
  expect(body.images.size).toBe(0);
  expect(body.text).not.toMatch(/Market|Call|letter|Terms|Continuation|recipient/);
  const preview = await word(file, 'inspect');
  expect(preview.pageChoices?.map((p) => p.label)).toEqual(['First page header', 'Header', 'First page footer']);
  expect(preview.pageChoices?.[0]?.text).toMatch(/!\[\]\(letter.png\)Market[\s\S]*A-2026 \| Córdoba/);
  expect(JSON.stringify(preview.pageChoices)).not.toMatch(/recipient|Internal|Página|Terms/);
  expect(preview.images.size).toBe(0);
  expect(preview.comments).toBeUndefined();
  const full = await word(file, [0, 0, 2]);
  expect(full.text).toContain(body.text.trim());
  expect(full.text.match(/Market/g)).toHaveLength(1);
  expect(full.text).toMatch(/Call 555 0111\s*$/);
  expect(full.text).not.toMatch(/Internal|Terms|Continuation|recipient/);
  expect([...full.images.keys()]).toEqual(['letter.png']);
  expect(full.comments?.[0]?.offset).toBe(full.text.indexOf('April'));
  expect(full.comments?.[1]?.offset).toBe(full.text.lastIndexOf('April'));
  const footer = await word(file, [2]);
  expect(footer.images.size).toBe(0);
  expect(footer.text.trim()).toBe(body.text.trim() + '\n\nCall 555 0111');
});

test('disabled first/even, unknown settings and unrelated header parts never surface in the preview', async () => {
  for (const settings of [false, true]) {
    const file = letterWord({ first: false, even: !settings, settings });
    const preview = await word(file, 'inspect');
    expect(preview.pageChoices?.map((p) => p.text)).toEqual(['Continuation']);
  }
  const enabled = await word(letterWord({ first: false, even: true }), 'inspect');
  expect(enabled.pageChoices?.map((p) => p.text)).toEqual(['Continuation', 'Terms']);
  const pkg = unzipSync(letterWord({ even: true }));
  pkg['word/settings.xml'] = encode('<broken>');
  pkg['word/top.xml'] = encode('not XML');
  const bytes = new Uint8Array(zipSync(pkg));
  const preview = await word(bytes, 'inspect');
  expect(preview.pageChoices?.map((p) => p.text)).toEqual(['Continuation', 'Call 555 0111']);
  expect(preview.notes).toContain('Some headers or footers could not be read.');
  expect((await word(bytes)).text).toContain('April');
  await expect(word(bytes, [0])).rejects.toThrow();
  await expect(word(bytes, [99])).rejects.toThrow();
});

test('a later section can inherit active first page stationery, ignoring its historical section properties', async () => {
  const pkg = unzipSync(letterWord({ first: false }));
  const main = 'word/document.xml';
  const src = new TextDecoder().decode(pkg[main]);
  const marked = src.replace('<w:sectPr ', '<w:p><w:pPr><w:sectPr ').replace('</w:sectPr>',
    `</w:sectPr></w:pPr></w:p><w:p><w:r><w:t>Next section</w:t></w:r></w:p>
    <w:sectPr xmlns:r="${R}"><w:titlePg/><w:sectPrChange><w:sectPr>
    <w:headerReference w:type="default" r:id="unused"/></w:sectPr></w:sectPrChange></w:sectPr>`);
  pkg[main] = encode(marked);
  const preview = await word(new Uint8Array(zipSync(pkg)), 'inspect');
  expect(preview.pageChoices?.map((p) => p.label)).toEqual(['Header', 'First page header · Section 2', 'First page footer · Section 2']);
  expect(JSON.stringify(preview.pageChoices)).not.toContain('recipient');
});

test('OpenDocument only offers visible items from current and following page styles', async () => {
  const file = encode(`<o:document xmlns:o="${ODF.office}" xmlns:t="${ODF.text}" xmlns:s="${ODF.style}">
    <o:automatic-styles>
      <s:style s:name="Title" s:family="paragraph" s:master-page-name="Cover"/>
      <s:style s:name="Hidden" s:family="text"><s:text-properties t:display="none"/></s:style>
    </o:automatic-styles>
    <o:master-styles>
      <s:master-page s:name="Dormant"><s:header><t:p>Discarded</t:p></s:header></s:master-page>
      <s:master-page s:name="Cover" s:next-style-name="Standard">
        <s:header-first><t:p>Received <t:span t:style-name="Hidden">Private</t:span>letter</t:p></s:header-first>
        <s:footer s:display="false"><t:p>Internal</t:p></s:footer>
      </s:master-page>
      <s:master-page s:name="Standard" s:next-style-name="Standard">
        <s:footer><t:p>Page <t:page-number>3</t:page-number> of <t:page-count>5</t:page-count></t:p></s:footer>
        <s:footer-left><t:p>Office hours</t:p></s:footer-left>
      </s:master-page>
    </o:master-styles><o:body><o:text>
      <t:p t:style-name="Title">Body</t:p><t:p>Second paragraph</t:p>
    </o:text></o:body></o:document>`);
  const preview = await readOdt(file, 'inspect');
  expect(preview.pageChoices?.map((p) => p.text)).toEqual(['Received letter', 'Office hours']);
  expect((await readOdt(file)).text.trim()).toBe('---\ntitle: Body\n---\n\nSecond paragraph');
  const selected = await readOdt(file, preview.pageChoices!.map((p) => p.index));
  expect(selected.text.trim()).toBe('---\ntitle: Body\n---\n\nReceived letter\n\nSecond paragraph\n\nOffice hours');
});
test('RTF honours facing pages and section inheritance and never imports clipboard stationery', async () => {
  const rtf = String.raw`{\rtf1\ansi\facingp\sectd
    {\header Dormant}{\headerl Even}{\headerr Odd}{\headerf Logo {\v Internal}}
    {\footerf Phone 1234}{\footerl Page {\field{\*\fldinst PAGE}{\fldrslt 2}}}
    {\object{\headerf Template}}Body\sect\sectd\titlepg End}`;
  const choices = (await readRtf(rtf, { pageParts: 'inspect' })).pageChoices!;
  expect(choices.map(({ text }) => text)).toEqual(['Odd', 'Even', 'Logo', 'Phone 1234']);
  const result = await readRtf(rtf, { pageParts: [choices[2]!.index, choices[3]!.index] });
  expect(result.text.trim()).toBe('Logo\n\nBody\n\nEnd\n\nPhone 1234');
  const paste = await readRtf(rtf, { clipboard: true });
  expect(paste.hasPageParts).toBeUndefined();
  expect(paste.text.trim()).toBe('Body\n\nEnd');
});
