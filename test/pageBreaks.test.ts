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
import { readRtf } from '../src/interop/rtf/read';
import { readWord } from '../src/interop/word/read';
import { writeWord } from '../src/interop/word/write';
import { Archive } from '../src/interop/zip';

const boundary = '[[pagebreak]]';

test('a standalone directive can interrupt prose, but stays literal in nested blocks and code', () => {
  const values = [
    'One\n[[PageBreak]]  \nTwo',
    'Inline [[pagebreak]] here.[^a]', '> [[pagebreak]]', '- [[pagebreak]]', '    [[pagebreak]]',
    '```\n[[pagebreak]]\n```', '\\[[pagebreak]]', '[[pagebreak]] other', '[^a]: [[pagebreak]]',
  ];
  const text = values.join('\n\n');
  expect(convert(text).typst.match(/#pagebreak/g)).toHaveLength(1);
  expect(readMarkdown(text).blocks.map((b) => b.kind).slice(0, 3)).toEqual(['paragraph', 'pagebreak', 'paragraph']);
  for (const literal of values.slice(1)) expect(readMarkdown(literal).blocks).not.toContainEqual({ kind: 'pagebreak' });
});

test('manual breaks, inline emphasis and inherited print styles in pasted Office HTML', async () => {
  const { text } = await readHtml(`<style>h2.new {page-break-before: always} .skip {break-after: avoid}</style>
    <p style="page-break-before: always">One<br style="page-break-before:always"><b>Two</b></p>
    <h2 class="new">Three</h2><h2 class="new" style="page-break-before:auto">Same</h2>
    <p style="break-after:page">End</p><p style="break-before:page">Four</p>
    <hr hidden style="break-before:page"><p class="skip">Still four</p><div style="page-break-after:always"></div>`,
    { clipboard: true });
  expect(text).toBe(['One', boundary, '**Two**', boundary, '## Three', '## Same', 'End', boundary, 'Four', 'Still four'].join('\n\n') + '\n');
});

test('RTF page, inherited pagebb and paragraph overrides survive without hidden page breaks', async () => {
  const { text } = await readRtf(String.raw`{\rtf1\ansi{\stylesheet{\s1\pagebb heading 1;}{\s2\sbasedon1 Custom;}{\s3\sbasedon2\pagebb0 No Break;}}
\pard One\page Two{\v\page Hidden}\par\pard\s2 Three\par\pard\s2\pagebb0 Same\par\pard\s3 Also same\par\page}`);
  expect(text).toBe(['One', boundary, 'Two', boundary, '# Three', '# Same', '# Also same'].join('\n\n') + '\n');
});

test('published copies use native page breaks and preserve them when reopened', async () => {
  const settings = { theme: 'book', paper: 'a4', margins: 'normal' } as const;
  const body = ['---\ntitle: Quarterly report\nlang: en\n---', 'Summary.', boundary, '# Orders', 'One', boundary,
    '**Two**', boundary, 'Recorded totals', boundary, '# Appendix', 'End.'];
  const text = [...body.slice(0, 3), boundary, ...body.slice(3), boundary].join('\n\n');
  const pub = await publish({ text, settings, images: new Map() });
  const docx = new Archive(await writeWord(pub, settings));
  const odt = new Archive(writeOdt(pub, settings));
  const html = decode(writeHtml(pub, settings));
  const epub = new Archive(writeEpub(pub, bookDetails(pub.doc)));
  expect(decode(await docx.read('word/document.xml', 100_000))).toContain('<w:br w:type="page"/>');
  expect(decode(await odt.read('styles.xml', 100_000))).toContain('fo:break-after="page"');
  expect(html).toContain('break-before:page');
  for (const copy of [await readWord(docx), await readOdt(odt), await readHtml(html), await readEpub(epub)]) {
    expect(copy.text.trim()).toEqual(body.join('\n\n'));
  }
});
