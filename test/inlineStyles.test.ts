import { expect, test } from 'vitest';
import { convert } from '../src/convert/toTypst';
import { readEpub } from '../src/interop/epub/read';
import { bookDetails, writeEpub } from '../src/interop/epub/write';
import { readHtml } from '../src/interop/html/read';
import { writeHtml } from '../src/interop/html/write';
import { decode } from '../src/interop/limits';
import { readMarkdown } from '../src/interop/markdown';
import { readOdt } from '../src/interop/odt/read';
import { writeOdt } from '../src/interop/odt/write';
import { publish } from '../src/interop/publish';
import { type Inline, markdownInline, visitInlines } from '../src/interop/rich';
import { readRtf } from '../src/interop/rtf/read';
import { readWord } from '../src/interop/word/read';
import { writeWord } from '../src/interop/word/write';
import { Archive } from '../src/interop/zip';
import { markdownParser } from '../src/markdown/parser';

const settings = { paper: 'a4', margins: 'normal', theme: 'book' } as const;
const sample = [
  'SO<sub>4</sub><sup>2−</sup>, V<sub>out</sub> and 21<sup>st</sup>.',
  '<mark>For review</mark>, <u>underlined</u> and <mark><u>both</u></mark>.',
  '<em>f</em><strong>ine</strong> print. Close <strong>this.</strong>Start anew.',
  '| Task | Detail |\n| --- | --- |\n| <mark>Flag</mark><br>Today | Re<sub>8</sub><br><br><u>Due</u> |',
].join('\n\n');

test('only paired formatting is interpreted, without attributes or execution', () => {
  for (const [raw, name] of [['u', 'Underline'], ['sup', 'Superscript'], ['sub', 'Subscript'], ['mark', 'Highlight']]) {
    expect(markdownParser.parse(`a <${raw}>b</${raw}> c`).toString()).toContain(name);
    for (const example of [`<${raw}>no end`, `<${raw} class="x">b</${raw}>`, `\\<${raw}>b</${raw}>`, `\`<${raw}>b</${raw}>\``]) {
      expect(markdownParser.parse(example).toString()).not.toContain(name);
    }
  }
  expect(convert('a <u>**b**</u> <mark>c</mark>').typst).toContain('#underline[#strong[b];]; #highlight[c];');
  expect(convert('ABC<sub>d</sub><sup>2</sup>').typst).toContain('ABC#sub[d];#super[2];');
  expect(convert('A <u>#read("secret")</u>').typst).toContain('#underline[\\#read("secret")]');
});

function characters(runs: Inline[]) {
  return runs.flatMap((r) => 'text' in r ? [...r.text].map((c) =>
    c.trim() ? c + (+!!r.bold | +!!r.italic << 1 | +!!r.strike << 2 | +!!r.underline << 3 | +!!r.highlight << 4) : ' ') : []).join('').trim();
}

test('spaced, intraword and punctuation boundaries preserve the original characters and emphasis', () => {
  const stress = process.env.LIVEPRINT_STYLES ? 32 : 8;
  const samples = [['A', 'B', 'C'], ['A.', 'B.', 'C.'], ['A ', 'B ', 'C '], ['A', '!', 'x'], ['/', 'أ', '*']];
  for (const parts of samples) {
    for (let bits = 0; bits < stress ** 3; bits++) {
      const expected = parts.map((text, i) => {
        const value = Math.floor(bits / stress ** i) % stress;
        return { text, bold: !!(value & 1), italic: !!(value & 2), strike: !!(value & 4), underline: !!(value & 8), highlight: !!(value & 16) };
      });
      const markdown = markdownInline(expected);
      let actual = '';
      visitInlines(readMarkdown(markdown).blocks, (runs) => { actual += characters(runs); });
      const wanted = characters(expected);
      if (wanted !== actual) expect(actual, markdown).toEqual(wanted);
    }
  }
}, 30_000);

test('Word, ODT, HTML and EPUB carry the same formatting in body and table cells', async () => {
  const pub = await publish({ text: sample, settings, images: new Map() });
  const copies = [
    await readHtml(decode(writeHtml(pub, settings))),
    await readWord(new Archive(await writeWord(pub, settings))),
    await readOdt(new Archive(writeOdt(pub, settings))),
    await readEpub(new Archive(writeEpub(pub, bookDetails(pub.doc)))),
  ];
  for (const copy of copies) expect(copy.text.trim()).toContain(sample);
});

test('direct office formatting round-trips without creating markup from typed tags', async () => {
  const result = await readHtml(`<p>First<span style="vertical-align:super">th</span> H<sub>2</sub>O</p>
    <p><span style="background-color:rgb(255, 255, 0)">Keep</span> <u>this</u> &lt;u&gt;literal&lt;/u&gt;</p>`);
  expect(result.text).toBe('First<sup>th</sup> H<sub>2</sub>O\n\n<mark>Keep</mark> <u>this</u> \\<u\\>literal\\</u\\>\n');
  expect((await readRtf(String.raw`{\rtf1 {\ul Approval} {\highlight1 needed} H{\sub 2}O}`)).text)
    .toBe('<u>Approval</u> <mark>needed</mark> H<sub>2</sub>O\n');
});

test('literal tags, attributed tags and code stay distinct from visible breaks', async () => {
  const source = 'One<BR>Two<br />Three<br/>Four \\<br\\> `<br>` <br data-private="text">';
  expect(convert(source).typst.match(/#linebreak\(\);/g)).toHaveLength(3);
  expect(markdownParser.parse(source).toString().match(/HardBreak/g)).toHaveLength(3);
  const html = '<table><tr><th>Street</th><th>Type</th></tr><tr>' +
    '<td><p>Av. España</p><p>2º<br>Madrid</p></td><td>&lt;br&gt;</td></tr></table>';
  expect((await readHtml(html)).text).toContain('| Av. España<br>2º<br>Madrid | \\<br\\> |');
  const rtf = String.raw`{\rtf1\trowd\intbl City\cell Address\cell\row\trowd\intbl Paris\cell One\par Two\line Three\cell\row}`;
  expect((await readRtf(rtf)).text).toContain('| Paris | One<br>Two<br>Three |');
});
