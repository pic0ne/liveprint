import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { convert } from '../src/convert/toTypst';
import type { ImagePath } from '../src/images';
import { plainText } from '../src/interop/html/plain';
import { formatted } from '../src/interop/detect';
import { decodeHtml, readHtml, readHtmlArchive } from '../src/interop/html/read';
import { htmlContent, writeHtml } from '../src/interop/html/write';
import { decode, encode, MiB } from '../src/interop/limits';
import { readMarkdown } from '../src/interop/markdown';
import { readMathML, readOfficeMath } from '../src/interop/math/read';
import { readAnnotatedMath } from '../src/interop/math/annotation';
import { htmlMath, officeMath } from '../src/interop/math/write';
import { readOdt } from '../src/interop/odt/read';
import { writeOdt } from '../src/interop/odt/write';
import { publish } from '../src/interop/publish';
import { imageDescription, markdown, markdownInline, safeLink } from '../src/interop/rich';
import { type Source } from '../src/interop/source';
import { A, M, MATHML, parseXml, R, REL, TYPES, W, withinNodeLimit, WP } from '../src/interop/tree';
import { readWord } from '../src/interop/word/read';
import { writeWord } from '../src/interop/word/write';
import { Archive, archive } from '../src/interop/zip';

const png = new Uint8Array(readFileSync('public/icon-192.png'));
const icon = 'icon.png' as ImagePath;
const pictures = new Map([[icon, new Blob([png], { type: 'image/png' })]]);
const mixed = String.raw`---
title: A working document
author: [María Sanz, Stefanos]
date: 2026-03-16
internal: Never publish this
---

<!-- An unprinted comment -->

# Fruit in Málaga

**Bold *and italic***, ~~crossed~~, ¬inline¬ and [a link][link]. Ελληνικά.[^f]

## Numbers

3. First
   - A nested bullet
   - Another
4. Second

| Item | Cost | Notes |
| --- | ---: | :---: |
| Café | 1.25 | |
| Tea | 0.95 | A \| B |

> An important quote.

Inline $E=mc^2$ or $\alpha_i$.

$$\frac{a+b}{\sqrt{x^2+y^2}} = 2 \times \pi$$

![Figure of a printer](icon.png)

¬¬¬python
print("code here")
¬¬¬

- [x] Done
- [ ] Next

A repeated reference.[^f]

[link]: https://example.org/a?b=1&c=2
[unused]: https://private.invalid

[^f]: A real *footnote*.
[^secret]: Another private note.
`.replaceAll('¬', '`');
const settings = { paper: 'a4', margins: 'wide', theme: 'modern' } as const;

function snapshot(text = mixed): Source {
  const images = new Map(pictures);
  images.set('unused.png' as ImagePath, new Blob([png]));
  return { text, images, settings };
}

describe('semantic publishing', () => {
  test('clipboard flavors share only visible content and keep lists, notes, images and table rows intelligible', async () => {
    const pub = await publish(snapshot());
    const { fragment } = htmlContent(pub, true);
    const text = plainText(pub.doc);
    expect(fragment + text).not.toMatch(/unprinted|private|internal|Never publish|<style|<script|<input/);
    expect(fragment).toContain('data:image/png;base64,');
    expect(fragment).toContain('border-collapse:collapse');
    expect(fragment).toContain('☑ ');
    expect(text).toContain('3. First\n  • A nested bullet\n  • Another\n4. Second');
    expect(text).toContain('Item\tCost\tNotes\nCafé\t1.25\t\nTea\t0.95\tA | B');
    expect(text).toContain('A repeated reference.[1]');
    expect(text).toContain('☑ Done\n☐ Next');
    expect(text).toContain('Figure of a printer');
    expect(text).toContain('[1] A real footnote.');
    expect(text).not.toMatch(/##|[*][*]|icon.png|<img/);
    expect(plainText(readMarkdown('$x%private\n+1$'))).not.toContain('private');
  });
  test('the publisher and compiler agree on visible fields, links, notes and empty table cells', () => {
    const doc = readMarkdown(mixed);
    const md = markdown(doc);
    expect(convert(md).frontMatter).toEqual(convert(mixed).frontMatter);
    expect([...doc.notes.keys()]).toEqual(['f']);
    expect(md).toContain('| Café | 1.25 |  |');
    expect(md).toContain('| Tea | 0.95 | A \\| B |');
    expect(md).toContain('[a link](https://example.org/a?b=1&c=2)');
    expect(md).toContain('**Bold *and italic***');
    expect(md).not.toMatch(/unprinted|private|internal/);
  });
  test('unclosed math, code markers, escaped punctuation and entities stay visible', () => {
    const doc = readMarkdown('Setext\n---\n\n&amp; \\*literal\\* ``a ` b``  \nnext\n\n$$unclosed');
    expect(markdown(doc)).toContain('## Setext');
    expect(markdown(doc)).toContain('& \\*literal\\* ``a ` b``  \nnext');
    expect(markdown(doc)).toContain('`$$unclosed`');
  });
  test('never emits a remote image request and retains a useful description', async () => {
    const pub = await publish(snapshot('![Unknown](absent.png) and ![Remote](https://example.org/image.gif)'));
    const output = decode(writeHtml(pub, settings));
    expect(output).toContain('Unknown and Remote');
    expect(output).not.toMatch(/<img|https:\/\//);
    expect(pub.warnings.size).toBe(1);
  });
  for (const kind of ['HTML', 'Word', 'OpenDocument'] as const) {
    test(kind + ' preserves checked subitems, continuation paragraphs, quoted lists and hard line breaks twice', async () => {
      const source = [
        '- [ ] Order', '  - [x] First check', '  - [ ] Another check', '- [x] Filing', '  1. Names', '  2. Dates', '- [ ] Finish',
        '', '3. **Price**', '', '   A second paragraph', '', '   > First part.', '   >', '   > Second part.', '4. Total',
        '', '> First line.  ', '> Another statement.', '>', '> - Example A', '> - Example B', '', 'One final paragraph.',
      ].join('\n');
      const canonical = markdown(readMarkdown(source));
      expect(canonical).toContain('> First line.  \n> Another statement.');
      let copy = source;
      for (let i = 0; i < 2; i++) {
        const pub = await publish(snapshot(copy));
        const bytes = kind === 'HTML' ? writeHtml(pub, settings) : kind === 'Word' ? await writeWord(pub, settings) : writeOdt(pub, settings);
        const imported = kind === 'HTML' ? await readHtml(decode(bytes)) : await (kind === 'Word' ? readWord : readOdt)(new Archive(bytes));
        expect(imported.text).toBe(canonical);
        copy = imported.text;
      }
    });
    test(kind + ' round trip preserves structure, image, language, native math and one repeated note', async () => {
      const pub = await publish(snapshot());
      expect([...pub.pictures.keys()]).toEqual(['icon.png']);
      const bytes = kind === 'HTML' ? writeHtml(pub, settings) : kind === 'Word' ? await writeWord(pub, settings) : writeOdt(pub, settings);
      const imported = kind === 'HTML' ? await readHtml(decode(bytes)) : await (kind === 'Word' ? readWord : readOdt)(new Archive(bytes));
      expect([...pub.warnings]).toEqual([]);
      expect(imported.notes).toEqual([]);
      const md = imported.text;
      expect(md).not.toMatch(/unprinted|private|internal/);
      expect(md).toContain('3. First\n   - A nested bullet\n   - Another\n4. Second');
      expect(md).toContain('| Item | Cost | Notes |\n| --- | ---: | :---: |');
      expect(md).toContain('| Café | 1.25 |  |');
      expect(md).toContain('| Tea | 0.95 | A \\| B |');
      expect(md).toContain('> An important quote.');
      expect(md).toContain('**Bold *and italic***, ~~crossed~~, `inline`');
      expect(md).toContain('```python\nprint("code here")\n```');
      expect(md).toContain('- [x] Done\n- [ ] Next');
      expect(md.match(/\[\^1\]/g)).toHaveLength(3);
      expect(md).toContain('[^1]: A real *footnote*.');
      expect(md).toMatch(/!\[Figure of a printer\]\(image-?1\.png\)/);
      expect(md).toContain('$$\\frac{a+b}{\\sqrt{x^');
      expect(md).toContain('\\times \\pi$$');
      expect(imported.images.size).toBe(1);
      // A density-free 192 px image must retain its 192 pt Typst width on reopening.
      const restored = await publish({ text: md, images: imported.images, settings });
      expect([...restored.pictures.values()][0]?.points).toBeCloseTo(192, 1);
      expect(convert(md).frontMatter).toEqual(convert(mixed).frontMatter);
      if (kind !== 'HTML') expect(imported.settings).toEqual({ paper: 'a4', margins: 'wide', theme: 'book' });
    });
  }
  test('a 9,000-item task list reopens despite the XML expansion of native checkbox controls', { timeout: 20_000 }, async () => {
    const text = '- [x] Done\n'.repeat(9000);
    const pub = await publish({ text, images: new Map(), settings });
    const bytes = await writeWord(pub, settings);
    expect(pub.warnings.size).toBe(0);
    expect((await readWord(new Archive(bytes))).text).toBe(text);
  });
  test('generated markup is checked against import complexity limits without constructing another document', () => {
    const value = '<?xml version="1.0"?><p><t>Hello &amp; goodbye</t><br/></p>';
    expect(withinNodeLimit(value, 4)).toBe(true);
    expect(withinNodeLimit(value, 3)).toBe(false);
    expect(withinNodeLimit(value, 20, 6)).toBe(false);
  });
  test('the DOCX is a normal OPC package with no copy of the input or unused assets', async () => {
    const pub = await publish(snapshot());
    const bytes = await writeWord(pub, settings);
    const zip = new Archive(bytes);
    expect(zip.names.filter((n) => n.includes('media/'))).toEqual(['word/media/image1.png']);
    expect(await zip.read('word/media/image1.png', MiB)).toEqual(png);
    for (const path of zip.names.filter((n) => /\.(?:rels|xml)$/.test(n))) {
      const xml = decode(await zip.read(path, MiB));
      expect(() => parseXml(xml)).not.toThrow();
      expect(xml).not.toMatch(/private|internal|unprinted|customXml|macroEnabled|w:attachedTemplate/);
    }
    const body = decode(await zip.read('word/document.xml', MiB));
    expect(body).toMatch(/<w:tbl>[\s\S]+?<m:oMath>[\s\S]+?<m:f>[\s\S]+?<m:rad>[\s\S]+?<w:drawing>/);
    expect(body).toContain('<w:footnoteReference w:id="1"/>');
    expect(body.match(/<w14:checkbox>/g)).toHaveLength(2);
    expect(body).toContain('<w14:checked w14:val="1"/>');
    expect(body).toContain('<w14:checked w14:val="0"/>');
    expect(zip.has('word/numbering.xml')).toBe(true);
    expect(await writeWord(pub, settings)).toEqual(bytes);
  });
  test('the HTML is self-contained with constrained MathML and safe visible text', async () => {
    const pub = await publish(snapshot(mixed + '\n\n<img src=x onerror=alert(1)> & [safe](javascript:alert)\n'));
    const html = decode(writeHtml(pub, settings));
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain('src="data:image/png;base64,');
    expect(html).toContain('<mfrac>');
    expect(html).toContain('role="doc-noteref"');
    expect(html).toContain('&lt;img src=x');
    expect(html).not.toMatch(/<script|javascript:|private|unprinted|internal/);
  });
});
describe('open office sources, HTML and clipboard', () => {
  test('zipped web page uses its own relative assets, head styles and Google Docs footnote conventions', async () => {
    const body = encode(`<html><head><style>@import "https://invalid/foo.css";
        .c0 {font-weight:700;color:blue}.c1,.c2{font-style:italic}.c0{font-style:normal}
        span.c2 {font-weight:bold} p.gone{display:none} @media print {p{visibility:hidden}}</style></head>
      <body><h1>Prices</h1><p class="gone">private</p><p>One <span class="c0">bold</span>
      <span class="c2">word</span> <span style="font-weight:normal" class="c0">only</span><sup><a href="#ftnt1" id="ftnt_ref1">[1]</a></sup>.</p>
      <p><img alt="Map" src="images/local%20map.png"></p><div id="ftnt1"><p><a href="#ftnt_ref1">[1]</a> Check <span class="c1">this</span>.</p></div>
      </body></html>`);
    const entries = new Map([['Article/download.html', body], ['Article/images/local map.png', png], ['other.png', png]]);
    const { text, notes, images } = await readHtmlArchive(new Archive(archive(entries, 6)));
    expect(text).toBe('# Prices\n\nOne **bold** ***word*** only[^1].\n\n![Map](local-map.png)\n\n[^1]: Check *this*.\n');
    expect(images.size).toBe(1);
    expect(notes).toEqual([]);
    entries.set('another.html', body);
    await expect(readHtmlArchive(new Archive(archive(entries)))).rejects.toThrow(/single HTML/);
  });
  test('clipboard boundaries discard surrounding text and images while retaining table and style context', async () => {
    const { text, images, notes } = await readHtml(`Version:1.0\r\nStartHTML:00000123\r\n<html><head><style>.x{font-weight:bold}</style></head>
      <body><p>Unselected</p><table><tr><td>Omitted</td></tr><!--StartFragment --><tr><td>City</td><td>Trip</td></tr>
      <tr><td class=x>Faro</td><td>Sun</td></tr><!--EndFragment--></table><img src="https://invalid/pixel"></body></html>`, { clipboard: true });
    expect(text).toBe('| City | Trip |\n| --- | --- |\n| **Faro** | Sun |\n');
    expect(images.size).toBe(0);
    expect(notes).toEqual([]);
  });
  test('unwrapped Office math pasted in HTML stays editable after case folding', async () => {
    const { text } = await readHtml(`<p>Formula <m:oMath><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e>
      <m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:oMath>.</p>
      <m:oMathPara><m:oMath><m:f><m:num><m:r><m:t>3</m:t></m:r></m:num><m:den><m:r><m:t>x</m:t></m:r></m:den>
      </m:f></m:oMath></m:oMathPara>`, { clipboard: true });
    expect(text).toBe('Formula $x^{2}$.\n\n$$\\frac{3}{x}$$\n');
  });
  test('Writer sibling lists, note backlinks, code fonts, quotes and inner cell alignment', async () => {
    const { text } = await readHtml(`<p>Try <font face="Consolas, serif">word</font>.<a class=sdfootnoteanc name=sdfootnote1anc href="#sdfootnote1sym">1</a></p>
      <ol><li value=3>One</li></ol><ul><ul><li>☑ Nested</li><li>☐ Next</li></ul></ul><ol start=4><li>Two</li></ol>
      <p class=block-text>A quote.</p><table><tr><td><p align="right">Cost</p></td></tr><tr><td>45</td></tr></table>
      <div id=sdfootnote1><p class=sdfootnote><a href="#sdfootnote1anc">1</a>A note.</p></div>`);
    expect(text).toBe('Try `word`.[^1]\n\n3. One\n   - [x] Nested\n   - [ ] Next\n4. Two\n\n> A quote.\n\n| Cost |\n| ---: |\n| 45 |\n\n[^1]: A note.\n');
  });
  test('Word numbering, list indentation, direct style and punctuation', async () => {
    const { text } = await readHtml(`
       <p class=MsoHeading1>Équations</p>
       <p class=MsoListParagraph style="mso-list:l2 level1 lfo1"><span style="mso-list:Ignore">3.&nbsp;</span>One <b>thing</b></p>
       <p class=MsoListParagraph style="mso-list:l2 level2 lfo2"><span style="mso-list:Ignore">·&nbsp;</span>Nested</p>
       <p class=MsoListParagraph style="mso-list:l2 level1 lfo1"><span style="mso-list:Ignore">4.&nbsp;</span>Another</p>
       <p style="font-weight:normal" class="MsoNormal">A <span style="font-weight:700"> bold </span>word and <sup>2</sup>.</p>`);
    expect(text).toBe('# Équations\n\n3. One **thing**\n   - Nested\n4. Another\n\nA **bold** word and <sup>2</sup>.\n');
  });
  test('Google Docs outer bold wrapper, classes, nesting and headings', async () => {
    const { text } = await readHtml(`<b style="font-weight:normal" id="docs-internal-guid-42">
      <h2>Trip</h2><p>Meet <span style="font-weight:700">here</span>.<br>Again</p>
      <ol start="4"><li>One<ul><li>Two</li></ul></li></ol></b>`, { clipboard: true });
    expect(text).toBe('## Trip\n\nMeet **here**.  \nAgain\n\n4. One\n   - Two\n');
  });
  test('headerless spreadsheet, merged cells, alignment, blank columns and literal pipes', async () => {
    const { text, notes } = await readHtml(`<table><tr><td rowspan="2">Area</td><td colspan="2">Prices</td></tr>
      <tr><td style="text-align:right"><p>10.00</p></td><td>A|B</td></tr></table>`);
    expect(text).toBe('| Area | Prices |  |\n| --- | ---: | --- |\n|  | 10.00 | A\\|B |\n');
    expect(notes).toContainEqual(expect.stringContaining('Merged cells'));
  });

  test('Calc HTML promotes a merged title without widening the data and links the visible sheets', async () => {
    const markup = `<a href="#table3">Pedidos</a><a name="table3"><h1>Sheet 3: <em>Málaga</em></h1></a>
      <table><colgroup span=2></colgroup><tr><td colspan=3><b>Pedidos</b></td></tr>
      <tr><td><font><br></font></td><td><br></td></tr>
      <tr><td data-sheets-value="hidden">Item</td><td>Total</td></tr>
      <tr><td><b>Paño</b></td><td align=right sdval="21.573" sdnum="1033;0;0.00">21.57</td></tr>
      <tr><td>Niño</td><td align=right data-sheets-formula="=Private()">4.30</td></tr>
      <tr><td>Note</td><td align=left>No fees</td></tr><tr><td><br></td><td><br></td></tr></table>`;
    expect((await readHtml(markup)).text).toBe('[Pedidos](#sheet-3-málaga)\n\n# Sheet 3: *Málaga*\n\n**Pedidos**\n\n' +
      '| Item | Total |\n| --- | ---: |\n| **Paño** | 21.57 |\n| Niño | 4.30 |\n| Note | No fees |\n');
  });

  test('hidden spreadsheet columns, pictures, comments and stored formulas never supply visible cells or assets', async () => {
    const markup = `<style>.internal {visibility:collapse}</style><table>
      <col><colgroup class="internal"><col span=2></colgroup><col>
      <tr><th>SKU</th><th colspan="2">Secret</th><th>Cost</th></tr>
      <tr><td class=xl60 rowspan=2 align=left><a class="comment-indicator"></a>
        <comment>Secret note<img src="evidence.png"></comment>00041</td><td><img src="Secret.png"></td><td>Internal</td><td x:num=12.50>€12,50</td></tr>
      <tr><td>another</td><td>private</td><td x:fmla="=SUM(A1:A2)" x:num=2.345>€2,35</td></tr>
      <tr style="visibility:collapse"><td colspan=4>hidden row</td></tr>
      <tr><td style="text-align:left">00201</td><td colspan=2>omitted</td><td><span style="opacity:0.00">unseen</span>€3</td></tr>
      </table>`;
    for (const clipboard of [false, true]) {
      const { text, missingImages, images } = await readHtml(markup, { clipboard });
      expect(text).toBe('| SKU | Cost |\n| --- | ---: |\n| 00041 | €12,50 |\n|  | €2,35 |\n| 00201 | €3 |\n');
      expect(missingImages).toBeUndefined();
      expect(images.size).toBe(0);
    }
  });

  test('Word clipboard annotations are not document contents even without the original stylesheet', async () => {
    const markup = `<p>New <span style="mso-comment-reference:AB_1">public wording</span><a href="#_msocom_1">[AB1]</a>
      <span class="MsoDeletion">earlier revision</span><span class="MsoCommentReference">author name</span>
      <span style="mso-special-character:comment">[1]</span></p>
      <div style="mso-element:comment-list"><p>Omit<img src="comment.png"></p></div>
      <p class=MsoCommentText>Confidential</p>`;
    const result = await readHtml(markup, { clipboard: true });
    expect(result.text).toBe('New public wording\n');
    expect(result.missingImages).toBeUndefined();
  });

  test('pasted spreadsheet values preserve line breaks and alignment even when no header was selected', async () => {
    const markup = `<google-sheets-html-origin><table><tr>
      <td data-sheets-value='{"1":2,"2":"earlier"}' style="white-space:pre-wrap">Delivered\nNorth</td><td>3</td></tr>
      <tr><td>West</td><td>18</td></tr></table></google-sheets-html-origin>`;
    expect((await readHtml(markup, { clipboard: true })).text).toBe(
      '| Column 1 | Column 2 |\n| --- | ---: |\n| Delivered<br>North | 3 |\n| West | 18 |\n');
  });
  test('HTML footnotes and MathML, without a TeX annotation', async () => {
    const { text } = await readHtml(`<p>First<a role="doc-noteref" href="#fn4"><sup>4</sup></a></p>
      <math display="block"><mfrac><mi>α</mi><msqrt><mi>x</mi></msqrt></mfrac></math>
      <section role="doc-endnotes"><ol><li id="fn4"><p>A <i>note</i>.<a href="#fnref4">↩</a></p></li></ol></section>`);
    expect(text).toBe('First[^1]\n\n$$\\frac{\\alpha}{\\sqrt{x}}$$\n\n[^1]: A *note*.\n');
  });
  test('pasted notes do not take over a definition or unresolved reference in the editor', async () => {
    const { text } = await readHtml(`<p>First<a role="doc-noteref" href="#fn1">1</a> twice<a role="doc-noteref" href="#fn1">1</a>.
      Second<a role="doc-noteref" href="#fn2">2</a>.</p><section role="doc-endnotes"><ol>
      <li id="fn1">First</li><li id="fn2">Second</li></ol></section>`, { clipboard: true, reservedNotes: new Set(['1', '3']) });
    expect(text).toBe('First[^2] twice[^2]. Second[^4].\n\n[^2]: First\n\n[^4]: Second\n');
  });
  test('incoming HTML cannot instantiate network resources, active markup or hostile Markdown', async () => {
    const { text, notes, images } = await readHtml(`<object data="https://invalid"></object><script>window.pwned=1</script>
      <p hidden>Secret</p><p style="mso-hide:all">Secret again</p><style>@import 'secret';</style>
      <p># Not a heading</p><p>![bad](remote.png)</p><a href="java&#115;cript:alert(1)">harmless</a>
      <img src="https://invalid/a.svg" alt="Unavailable"><img src="data:image/svg+xml,%3Csvg%20onload='run()'%3E" alt="Unsafe">`);
    expect(text).not.toMatch(/secret|script|window|data:|https:/i);
    expect(text).toContain('\\# Not a heading');
    expect(text).toContain('harmless');
    expect(convert(text).images).toEqual([]);
    expect(images.size).toBe(0);
    expect(notes.length).toBeGreaterThan(1);
  });
  test('companion images, clipboard image files and name collisions', async () => {
    const result = await readHtml('<img alt="Picture" src="cid:image001"><p>Explanation</p>', { files: pictures, clipboard: true, used: pictures });
    expect(result.images.size).toBe(1);
    expect(result.text).toContain('![Picture](image-1.png)');
    const folder = await readHtml('<img alt="Picture" src="./photos/icon.png">', { files: pictures, used: pictures });
    expect(folder.text).toContain('![Picture](icon-2.png)');
    expect(pictures.size).toBe(1);
  });
  test('an Office description preserves the written title without disclosing generated file locations', () => {
    expect(imageDescription('Title: Map of Cork - Description: Macintosh HD:Users:me:Desktop:plan.png')).toBe('Map of Cork');
    for (const raw of [String.raw`C:\Users\Private work\plan.png`, 'file:///secret/a.png', 'blob:https://example.org/id',
      '/home/secret/plan.png', 'https://storage.invalid/?token=xyz', String.raw`\\server\home\file.jpg`]) {
      expect(imageDescription(raw)).toBe('');
    }
    expect(imageDescription('Survey data: 4 teams')).toBe('Survey data: 4 teams');
  });
  test('a direct VML shape uses an explicitly supplied clipboard image without following its path', async () => {
    const source = `<p>Site: <v:shape type="#_x0000_t75" alt="Workshop"><v:imagedata
      src="file:///C:/Users/private/Temp/msohtmlclip/1.png"/></v:shape></p>`;
    expect(formatted(source)).toBe(true);
    const copy = await readHtml(source, { clipboard: true, files: pictures });
    expect(copy.text.trim()).toBe('Site: ![Workshop](image-1.png)');
    expect(copy.images.size).toBe(1);
    const empty = await readHtml(source);
    expect(empty.text.trim()).toBe('Site: Workshop');
    expect(empty.missingImages).toBeUndefined();
    expect(empty.images.size).toBe(0);
    expect((await readHtml(source.replace('type=', 'hidden type='), { clipboard: true, files: pictures })).text.trim()).toBe('Site:');
  });
  test('plain clipboard text can supply missing spaces only between matching formatted runs', async () => {
    const html = '<p>All <b>these</b>words</p><p><i>To</i>gether</p><p>Keep <b>only</b>this</p>';
    expect((await readHtml(html, { clipboard: true, spacing: 'All these words\nTogether\nKeep unpublished text' })).text.trim())
      .toBe('All **these** words\n\n*To*gether\n\nKeep **only**this');
    expect((await readHtml(html, { clipboard: true, spacing: 'All these words\nunselected' })).text).toContain('**these**words');
  });
  test('declared legacy encoding and BOM', () => {
    expect(decodeHtml(new Uint8Array(Buffer.from('<meta charset=windows-1252><p>Caf\xe9</p>', 'latin1')))).toContain('Café');
    expect(decodeHtml(new Uint8Array(Buffer.from('\ufeff<p>Mañana</p>', 'utf16le')))).toContain('Mañana');
    expect(() => decodeHtml(new Uint8Array([0xfc, 0x80]))).toThrow(/encoding/);
  });
  test('broken and expansive input fails before emitting Markdown', async () => {
    await expect(readHtml('<table><tr><td colspan="9999999">a</td></tr></table>')).rejects.toThrow(/complex/);
    await expect(readHtml('<span>'.repeat(200) + 'deep' + '</span>'.repeat(200))).rejects.toThrow(/complex/);
    await expect(readHtml('<body><script>hello</script></body>')).rejects.toThrow(/no readable/);
    expect(() => parseXml('<!DOCTYPE a><a/>')).toThrow(/declarations/);
    expect(() => parseXml('<a>'.repeat(200) + '</a>'.repeat(200))).toThrow(/complex/);
  });
  test('plain editor content is not intercepted by the rich clipboard', () => {
    expect(formatted('<div><span>plain</span></div>')).toBe(false);
    expect(formatted('<span class="cm-line"><strong>plain</strong></span>')).toBe(false);
    expect(formatted('<p class="MsoNormal">Word</p>')).toBe(true);
    expect(formatted('<table><tbody><tr></tr></tbody></table>')).toBe(true);
    expect(formatted('<span style="font-weight:700">bold</span>')).toBe(true);
  });
  test.each(['javascript:alert()', 'data:text/html,test', 'https://u:pass@example.org/', 'file:///home/name', '..\\test', '//example.org', 'https://bad\n.example/'])('ignores unsafe link %s', (url) => {
    expect(safeLink(url)).toBeUndefined();
  });
});

describe('math interoperability', () => {
  test('digits adjacent to the closing math mark cannot absorb the following prose as math', () => {
    const result = markdownInline([{ math: 'x' }, { text: '1. More prose and ' }, { math: 'y' }, { text: '2.' }]);
    expect(result).toBe('$x$ 1. More prose and $y$ 2.');
  });
  test.each([
    ['\\frac{a}{b}', '\\frac{a}{b}'],
    ['x_i^2', 'x_{i}^{2}'],
    ['\\sqrt[3]{x}', '\\sqrt[3]{x}'],
    ['\\sqrt{x^2+y^2}', '\\sqrt{x^{2}+y^{2}}'],
    ['\\binom{7}{3}', '\\binom{7}{3}'],
    ['\\mathbf{x}\\in\\mathbb{R}', '\\mathbf{x}\\in \\mathbb{R}'],
    ['\\bar{x}+\\overline{x}+\\dot{y}+\\tilde{z}', '\\bar{x}+\\overline{x}+\\dot{y}+\\tilde{z}'],
    ['\\sin x+\\quad\\log y', '\\sin x+\\quad \\log y'],
    ['\\sum_{k=1}^n x_k+\\int_0^1 t\\,dt', '\\sum _{k=1}^{n} x_{k}+\\int _{0}^{1} t\\,dt'],
    ['\\begin{aligned}a&=3\\\\b&=4\\end{aligned}', '\\begin{aligned}a & =3 \\\\ b & =4\\end{aligned}'],
    ['\\begin{cases}0&x<0\\\\1&x\\ge 0\\end{cases}', '\\begin{cases}0 & x<0 \\\\ 1 & x\\ge 0\\end{cases}'],
    ['\\begin{matrix}a&b\\\\c&d\\end{matrix}', '\\begin{matrix}a & b \\\\ c & d\\end{matrix}'],
  ])('TeX through native Office Math and MathML, %s', (source, expected) => {
    const word = officeMath(source, true);
    expect(word).toBeDefined();
    expect(readOfficeMath(parseXml(`<m:math xmlns:m="${M}">${word}</m:math>`))).toBe(expected);
    expect(readOfficeMath(parseXml(`<m:math xmlns:m="${M}">${officeMath(expected, true)}</m:math>`))).toBe(expected);
    expect(readAnnotatedMath(parseXml(htmlMath(source, true)!))).toBe(source);
  });
  test('distinguishes barless coefficients from fractions and preserves native equation structures', () => {
    const tex = '\\binom{n}{2}+\\frac{n}{2}=\\sum_{k=1}^n k+\\overline{v}';
    const xml = officeMath(tex, true)!;
    expect(xml.match(/<m:f>/g)).toHaveLength(2);
    expect(xml.match(/<m:type m:val="noBar"/g)).toHaveLength(1);
    expect(xml).toContain('<m:nary>');
    expect(xml).toContain('<m:bar>');
    expect(officeMath('\\begin{aligned}a&=2\\\\b&=3\\end{aligned}', true)).toContain('<m:eqArr>');
    const math = `<math xmlns="${MATHML}"><mrow><mo>(</mo><mfrac linethickness="0px"><mi>n</mi><mn>2</mn></mfrac><mo>)</mo></mrow>
      <mo>+</mo><mfrac linethickness="0.5pt"><mi>𝐱</mi><mn>2</mn></mfrac><mo>∈</mo><mi>ℝ</mi></math>`;
    expect(readMathML(parseXml(math))).toBe('\\binom{n}{2}+\\frac{\\mathbf{x}}{2}\\in \\mathbb{R}');
  });
  test('respects native style and hidden operators when the received file uses ordinary Unicode letters', () => {
    const xml = `<m:oMath xmlns:m="${M}" xmlns:w="${W}">
      <m:rad><m:radPr><m:degHide/></m:radPr><m:deg><m:r><m:t>private</m:t></m:r></m:deg>
        <m:e><m:r><m:rPr><m:sty m:val="bi"/></m:rPr><m:t>x</m:t></m:r></m:e></m:rad>
      <m:r><w:rPr><w:vanish/></w:rPr><m:t>hidden</m:t></m:r><m:r><m:t>∈</m:t></m:r>
      <m:r><m:rPr><m:scr m:val="double-struck"/></m:rPr><m:t>R</m:t></m:r>
      <m:nary><m:naryPr><m:chr m:val="∑"/><m:subHide m:val="1"/></m:naryPr>
        <m:sub><m:r><m:t>not displayed</m:t></m:r></m:sub><m:e><m:r><m:t>y</m:t></m:r></m:e></m:nary></m:oMath>`;
    expect(readOfficeMath(parseXml(xml))).toBe('\\sqrt{\\mathbf{x}}\\in \\mathbb{R}\\sum y');
  });
  test('untrusted annotations cannot end a math block or inject a Markdown image', () => {
    const math = `<math xmlns="${MATHML}"><semantics><mi>x</mi><annotation encoding="application/x-tex">$$ ![](file.png)</annotation></semantics></math>`;
    expect(readAnnotatedMath(parseXml(math))).toBe('x');
  });
  test('an alternate formula cannot silently change the displayed operator, exponent or words', async () => {
    const pair = (display: string, source: string) => `<math xmlns="${MATHML}"><semantics>${display}
      <annotation encoding="application/x-tex">${source}</annotation></semantics></math>`;
    expect(readAnnotatedMath(parseXml(pair('<msup><mi>x</mi><mn>2</mn></msup>', 'x_2')))).toBe('x^{2}');
    expect(readAnnotatedMath(parseXml(pair('<mfrac><mn>7</mn><mn>3</mn></mfrac>', '\\binom{7}{3}')))).toBe('\\frac{7}{3}');
    const ratio = '<mfrac><mrow><mi>x</mi><mi>y</mi></mrow><mi>z</mi></mfrac>';
    expect(readAnnotatedMath(parseXml(pair(ratio, '\\frac{x}{yz}')))).toBe('\\frac{xy}{z}');
    const page = await readHtml('<p>Measured ' + pair('<mi>x</mi>', '\\text{Private alternate}') + '.</p>' +
      '<p><math><mphantom><mi>hidden</mi></mphantom></math></p>');
    expect(page.text).toContain('Measured $x$.');
    expect(page.text).not.toMatch(/hidden|Private/);
    expect(page.notes).toContainEqual(expect.stringMatching(/formula/i));
    const file = await readWord(office('<x:p><m:oMath><m:phant><m:e><m:r><m:t>hidden</m:t></m:r></m:e></m:phant></m:oMath></x:p>'));
    expect(file.text).not.toContain('hidden');
  });
  test('unknown macros do not pass through as executable markup', () => {
    expect(htmlMath('\\nosuchmacro{abc}', false)).toBeUndefined();
    const tex = '\\href{javascript:alert(1)}{link}';
    expect(htmlMath(tex, true) ?? '').not.toMatch(/href|javascript:/i);
  });
});
/** A third-party OPC file. Deliberately uses a non-standard main path, different namespace prefixes and no writer code. */
function office(body: string, type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml') {
  const namespaces = `xmlns:x="${W}" xmlns:q="${R}" xmlns:m="${M}" xmlns:a="${A}" xmlns:wp="${WP}"`;
  const rels = (entries: string) => `<Relationships xmlns="${REL}">${entries}</Relationships>`;
  const ref = (id: string, role: string, target: string, external = false) =>
    `<Relationship Id="${id}" Type="${R}/${role}" Target="${target}"${external ? ' TargetMode="External"' : ''}/>`;
  return new Archive(archive(new Map([
    ['[Content_Types].xml', encode(`<Types xmlns="${TYPES}"><Override PartName="/content/body.xml" ContentType="${type}"/></Types>`)],
    ['_rels/.rels', encode(rels(ref('rId7', 'officeDocument', 'content/body.xml')))],
    ['content/body.xml', encode(`<x:document ${namespaces}><x:body>${body}</x:body></x:document>`)],
    ['content/_rels/body.xml.rels', encode(rels([
      ref('style', 'styles', 'styles.xml'), ref('num', 'numbering', 'num.xml'), ref('end', 'endnotes', 'notes.xml'),
      ref('img', 'image', '../media/photo%20one.png'), ref('track', 'image', 'https://private.invalid/pixel', true),
      ref('bad', 'hyperlink', 'javascript:bad()', true), ref('good', 'hyperlink', 'https://example.org/', true),
      ref('template', 'attachedTemplate', 'remote.dot', true),
    ].join('')))],
    ['content/styles.xml', encode(`<x:styles ${namespaces}>
      <x:style x:styleId="base"><x:name x:val="Heading base"/><x:pPr><x:outlineLvl x:val="2"/></x:pPr><x:rPr><x:b/></x:rPr></x:style>
      <x:style x:styleId="custom"><x:basedOn x:val="base"/></x:style>
      <x:style x:styleId="start"><x:pPr><x:pageBreakBefore/></x:pPr></x:style>
      <x:style x:styleId="section"><x:basedOn x:val="start"/></x:style>
      <x:style x:styleId="a"><x:basedOn x:val="b"/><x:rPr><x:i/></x:rPr></x:style>
      <x:style x:styleId="b"><x:basedOn x:val="a"/></x:style>
    </x:styles>`)],
    ['content/num.xml', encode(`<x:numbering ${namespaces}>
      <x:abstractNum x:abstractNumId="10"><x:lvl x:ilvl="0"><x:numFmt x:val="decimal"/></x:lvl>
      <x:lvl x:ilvl="1"><x:numFmt x:val="bullet"/></x:lvl></x:abstractNum>
      <x:num x:numId="7"><x:abstractNumId x:val="10"/><x:lvlOverride x:ilvl="0"><x:startOverride x:val="5"/></x:lvlOverride></x:num>
      <x:num x:numId="8"><x:abstractNumId x:val="10"/></x:num>
      ${[' ', '\uf020', '☐', '☒'].map((glyph, i) => `<x:abstractNum x:abstractNumId="${20 + i}">${[0, 1].map((level) =>
        `<x:lvl x:ilvl="${level}"><x:numFmt x:val="bullet"/><x:lvlText x:val="${glyph}"/></x:lvl>`).join('')}</x:abstractNum>
        <x:num x:numId="${20 + i}"><x:abstractNumId x:val="${20 + i}"/></x:num>`).join('')}
    </x:numbering>`)],
    ['content/notes.xml', encode(`<x:endnotes ${namespaces}><x:endnote x:id="14"><x:p><x:r><x:t>End matter.</x:t></x:r></x:p></x:endnote></x:endnotes>`)],
    ['media/photo one.png', png], ['customXml/user.xml', encode('private')], ['word/vbaProject.bin', encode('never execute')],
  ]), 6));
}

describe('foreign Word files', () => {
  const run = (text: string) => `<x:r><x:t>${text}</x:t></x:r>`;
  const para = (body: string, props = '') => `<x:p><x:pPr>${props}</x:pPr>${body}</x:p>`;
  const marker = (name: string) => `<x:r><x:fldChar x:fldCharType="${name}"/></x:r>`;
  test('Word checkbox bullets, invisible markers and a Writer numbering override preserve item boundaries', async () => {
    const item = (id: number, level: number, text: string) =>
      para(run(text), `<x:numPr><x:ilvl x:val="${level}"/><x:numId x:val="${id}"/></x:numPr>`);
    const result = await readWord(office(item(7, 0, 'First') + item(20, 0, 'Line') + item(21, 0, 'More') +
      item(8, 0, 'Next') + item(22, 0, 'Buy') + item(23, 1, 'Apples') + item(22, 1, 'Pears') + item(23, 0, 'Leave')));
    expect(result.text.replace(/\n +\n/g, '\n\n')).toBe('5. First\n\n   Line\n\n   More\n6. Next\n\n- [ ] Buy\n  - [x] Apples\n  - [ ] Pears\n- [x] Leave\n');
  });
  const instruction = (text: string) => `<x:r><x:instrText>${text}</x:instrText></x:r>`;
  const field = (code: string, cached: string) =>
    marker('begin') + instruction(code) + marker('separate') + cached + marker('end');

  test('preserves explicit page breaks and overrides, ignoring automatic pagination hints', async () => {
    const styled = '<x:pStyle x:val="section"/>';
    const body = para('<x:r><x:t>One</x:t><x:lastRenderedPageBreak/><x:t>.</x:t><x:br x:type="page"/><x:t>Two</x:t></x:r>') +
      para(run('Three'), styled) + para(run('Same'), styled + '<x:pageBreakBefore x:val="false"/>') +
      para('<x:r><x:br x:type="page"/></x:r>') + para(run('Four'), '<x:pageBreakBefore/>');
    expect((await readWord(office(body))).text).toBe('One.\n\n[[pagebreak]]\n\nTwo\n\n[[pagebreak]]\n\nThree\n\nSame\n\n[[pagebreak]]\n\nFour\n');
  });

  test('matches split hyperlinks, bookmarks, complex TOCs spanning paragraphs and ruby in visible results', async () => {
    const body = [
      para(marker('begin') + instruction(' TOC ') + marker('separate') + run('Contents')),
      para(run('Page 1') + field('PAGEREF old \\h', run('42')) + marker('end')),
      para(marker('begin') + instruction('HYPER') + instruction('LINK "https://example.net" \\l "abc" ') + marker('separate') +
        run('Visit ') + '<x:r><x:rPr><x:i/></x:rPr><x:t>here</x:t></x:r>' + marker('end')),
      para(field('HYPERLINK \\l "Bookmark_21"', run('First')) + run(' and ') + field('REF Bookmark_21 \\h', run('second'))),
      para('<x:bookmarkStart x:id="1" x:name="Bookmark_21"/>' + run('École') + '<x:bookmarkEnd x:id="1"/>', '<x:outlineLvl x:val="1"/>'),
      para(`<x:r><x:ruby><x:rt>${run('うみ')}</x:rt><x:rubyBase>${run('海')}</x:rubyBase></x:ruby></x:r>`),
    ].join('');
    const result = await readWord(office(body));
    expect(result.text).toBe('[[toc]]\n\n[Visit *here*](https://example.net#abc)\n\n[First](#école) and [second](#école)\n\n## École\n\n海（うみ）\n');
    expect(result.notes.join(' ')).toContain('Pronunciation');
  });

  test('uses the following section to distinguish new pages from continuous or column changes', async () => {
    const section = (kind = '') => `<x:sectPr>${kind ? `<x:type x:val="${kind}"/>` : ''}</x:sectPr>`;
    const document = para(run('One'), section()) + para(run('Same'), section('continuous')) +
      para(run('Two'), section('nextPage')) + para(run('Same'), section('nextColumn')) +
      para(run('Three'), section('oddPage')) + para(run('Four')) + section();
    expect((await readWord(office(document))).text).toBe('One\n\nSame\n\n[[pagebreak]]\n\nTwo\n\nSame\n\n[[pagebreak]]\n\nThree\n\n[[pagebreak]]\n\nFour\n');
  });

  test('field instructions, external objects and invalid links stay inert and incomplete markers cannot hide later prose', async () => {
    const body = [
      para(field('INCLUDETEXT "file:///private.txt"', run('Cached text'))),
      para(field('HYPERLINK "javascript:alert(0)"', run('Bad link'))),
      para(field('HYPERLINK "file:///private.txt"', run('File link'))),
      para(field('DATE', run('2026'))),
      para(marker('begin') + instruction(' TOC ') + marker('separate') + run('Partial')),
      para(run('Still visible.')),
    ].join('');
    const result = await readWord(office(body));
    expect(result.text).toBe('Cached text\n\nBad link\n\nFile link\n\n2026\n\nPartial\n\nStill visible.\n');
    expect(result.notes.join(' ')).toMatch(/will not update/);
    expect(result.notes.join(' ')).toMatch(/incomplete/);
    expect(result.notes.join(' ')).toMatch(/links/);
  });
  test('follows registered part, localized heading styles, inherited outline levels and direct overrides, while ignoring hidden and deleted text', async () => {
    const body = [
      para(run('Relative'), '<x:pStyle x:val="custom"/>'),
      para(run('Localizado'), '<x:pStyle x:val="Título2"/>'),
      para(`<x:del>${run('deleted')}</x:del><x:ins>${run('inserted')}</x:ins>` + run(' ') +
        '<x:r><x:rPr><x:vanish/></x:rPr><x:t>hidden</x:t></x:r>' +
        '<x:r><x:rPr><x:rStyle x:val="a"/><x:i x:val="0"/><x:b/></x:rPr><x:t>present</x:t></x:r>'),
    ].join('');
    const imported = await readWord(office(body));
    expect(imported.text).toBe('### Relative\n\n## Localizado\n\ninserted **present**\n');
    expect(imported.notes.join()).toContain('deleted text');
  });
  test('numbering overrides, nested bullet level and endnote', async () => {
    const item = (level: number) => `<x:numPr><x:ilvl x:val="${level}"/><x:numId x:val="7"/></x:numPr>`;
    const body = para(run('One'), item(0)) + para(run('Child'), item(1)) + para(run('Two') + '<x:r><x:endnoteReference x:id="14"/></x:r>', item(0));
    const { text } = await readWord(office(body));
    expect(text).toBe('5. One\n   - Child\n6. Two[^1]\n\n[^1]: End matter.\n');
  });
  test('relative internal images, links and external references, without consulting other paths or templates', async () => {
    const image = (id: string, alt: string) => `<x:r><x:drawing><wp:inline><wp:docPr descr="${alt}"/><a:blip q:embed="${id}"/></wp:inline></x:drawing></x:r>`;
    const body = para(`<x:hyperlink q:id="bad">${run('Visible')}</x:hyperlink>${run(' ')}<x:hyperlink q:id="good">${run('link')}</x:hyperlink>`) +
      para(image('img', 'Printer')) + para(image('track', 'Marketing'));
    const imported = await readWord(office(body));
    expect(imported.text).toBe('Visible [link](https://example.org/)\n\n![Printer](photo-one.png)\n\nMarketing\n');
    expect(imported.notes).toHaveLength(2);
    expect(imported.images.size).toBe(1);
    expect(imported.settings).toBeUndefined();
  });
  test('does not trust arbitrary ZIP, macro-enabled main parts, or malformed XML', async () => {
    await expect(readWord(office('<x:p/>', 'application/vnd.ms-word.document.macroEnabled.main+xml'))).rejects.toThrow(/macro-free/);
    await expect(readWord(office('<x:p/>', 'application/vnd.ms-excel.sheet.main+xml'))).rejects.toThrow(/not a readable/);
    await expect(readWord(office('<x:p>broken'))).rejects.toThrow(/invalid XML/);
    await expect(readWord(office('<x:p/>'))).rejects.toThrow(/no readable/);
  });
});
describe('HTML saved with a picture folder', () => {
  test('only visible matching title fields become front matter, and never during paste', async () => {
    const html = `<!doctype html><html lang="es"><head><title>Mi informe</title><meta name="author" content="María Sanz">
      <meta name="date" content="Unpublished"><style>p {text-align: left}</style></head>
      <body><p align="center"><font size="6">Mi\ninforme</font></p>
      <p align="center"><font size="3">María Sanz</font></p><p align="center">Fecha de entrega</p><p>Texto</p></body></html>`;
    expect((await readHtml(html)).text).toBe('---\ntitle: Mi informe\nauthor: María Sanz\nlang: es\n---\n\nFecha de entrega\n\nTexto\n');
    expect((await readHtml(html, { clipboard: true })).text).toBe('Mi informe\n\nMaría Sanz\n\nFecha de entrega\n\nTexto\n');
    expect((await readHtml(html.replace('Mi informe', 'Private metadata'))).text).toContain('---\nlang: es\n---\n\nMi informe\n\nMaría Sanz');
  });

  test('no remote URLs, unsafe paths, hidden pictures or arbitrary file extensions enter the image picker', async () => {
    const refs = ['../private.png', '/not-allowed.jpeg', '%2e%2e/pic.png', 'images/note.md', 'file:///temp/abc.png',
      'https://test.invalid/tracker.gif', '//example.org/x.png', '.hidden.svg', 'saved%20page/visible.JPG?cache', 'saved%20page/visible.JPG'];
    const html = '<p>Copy</p><img hidden src="invisible.jpg">' + refs.map((src) => `<img src="${src}">`).join('');
    expect((await readHtml(html)).missingImages).toEqual(['saved page/visible.JPG']);
    expect((await readHtml(html, { clipboard: true })).missingImages).toBeUndefined();
  });

  test('two paths with one basename are never filled by the same ambiguous flat picture', async () => {
    const source = '<img src="first/icon.png" alt="left"><img src="second/icon.png" alt="right">';
    const copy = await readHtml(source, { files: pictures });
    expect(copy.images.size).toBe(0);
    expect(copy.missingImages).toEqual(['first/icon.png', 'second/icon.png']);
    const exact = new Map<ImagePath, Blob>([['first/icon.png' as ImagePath, new Blob([png])]]);
    const one = await readHtml(source, { files: exact });
    expect(one.images.size).toBe(1);
    expect(one.missingImages).toEqual(['second/icon.png']);
    expect(one.text).toBe('![left](icon.png)right\n');
  });
});
