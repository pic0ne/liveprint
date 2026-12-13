// Optional checks with third-party examples. Supply the published files locally with LIVEPRINT_SAMPLES.
// https://www.w3.org/WAI/WCAG21/Techniques/pdf/PDF3 (the two PDF and two editable files in examples 1 and 2)
// https://github.com/mozilla/pdf.js/blob/master/test/pdfs/tracemonkey.pdf
// Optional additional samples, named attention.pdf, bert.pdf and boe.pdf respectively
// https://arxiv.org/pdf/1706.03762
// https://arxiv.org/pdf/1810.04805
// https://www.boe.es/boe/dias/2025/06/12/pdfs/BOE-A-2025-11892.pdf
// https://github.com/mozilla/pdf.js/blob/master/test/pdfs/bug1937438_af_from_latex.pdf
// https://github.com/mozilla/pdf.js/blob/master/test/pdfs/bug1937438_from_word.pdf
// https://octopdf.com/octopdf-sample.pdf (octo.pdf, PDF.js fixture issue20433)
// This check never downloads examples, and no document content is sent off-device.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export async function compareExamples(folder, { pick, button, nameIs, text, original, editable, page, ok }) {
  // A line break or a non-breaking space before a colon can differ between the source and final PDF.
  const normalize = (md) => md.trim().replace(/\s+/g, ' ').replaceAll(' :', ':');
  for (const [author, ext, type] of [
    ['word', 'docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['oo', 'odt', 'application/vnd.oasis.opendocument.text'],
  ]) {
    const name = 'reading-order-2cols-' + author;
    const office = readFileSync(join(folder, name + '.' + ext));
    const pdf = readFileSync(join(folder, name + '.pdf'));
    await pick('Editable.' + ext, office, type);
    await button('Open Markdown copy');
    await nameIs('Editable.md');
    const source = normalize(await text());
    await pick('Columns.pdf', pdf);
    await button('Reconstruct Markdown');
    await nameIs('Columns.md');
    const copy = await text();
    assert.equal(normalize(copy), source);
    assert.equal(copy.match(/^- /gm)?.length, 3);
    assert.equal(copy.match(/^\d\. /gm)?.length, 4);
    await original(pdf);
    ok('W3C PDF3 two-column reading order, headings and lists agree with the ' + ext.toUpperCase() + ' source');
  }

  const research = readFileSync(join(folder, 'tracemonkey.pdf'));
  await pick('Paper.pdf', research);
  await button('Reconstruct Markdown');
  await nameIs('Paper.md');
  const paper = await text();
  assert.match(paper, /^# .+ Dynamic Languages\n/);
  assert.match(paper, /## Abstract[\s\S]+## 1\\?\. Introduction[\s\S]+application logic of browser/);
  assert.equal(paper.match(/^!\[Figure \d+\]/gm)?.length, 8);
  assert.match(paper, /\|  \| Loops \| Trees \| Traces \|/);
  assert.match(paper, /\| boolean null, or undefined \|/);
  assert.ok(paper.split(/\s+/).length > 10000);
  await original(research);
  assert.equal(await page.locator('#overlay .failure').count(), 0);
  const reopened = await editable();
  await pick('Paper copy.pdf', reopened.buffer);
  await button('Open source');
  await nameIs('Paper copy.md');
  assert.equal(await text(), paper);
  ok('PDF.js 14-page example recovers captions, diagrams, tables and reading order and round-trips the reconstruction');

  for (const name of ['attention', 'bert', 'boe', 'bug1937438_af_from_latex', 'bug1937438_from_word', 'octo']) {
    const file = join(folder, name + '.pdf');
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    await pick(name + '.pdf', bytes);
    await button('Reconstruct Markdown');
    await nameIs(name + '.md');
    const md = await text();
    assert.equal(await page.locator('#overlay .failure').count(), 0);
    if (name === 'octo') {
      assert.match(md, /^# Validate that PDF!\n\n1\. \*\*Drop a PDF/m);
      assert.equal(md.match(/^- /gm)?.length, 8);
      assert.ok(md.includes(String.raw`$$\Gamma (t)=\int _{0}^{+\infty}x^{t-1}e^{-x}dx=\frac{1}{t}\prod _{n=1}^{\infty}`));
      assert.ok(md.includes(String.raw`\sqrt{\frac{2\pi}{t}}(\frac{t}{e})^{t}$$`));
      ok('PDF/UA-2 example preserves separate sections and structural MathML with drawn operators');
    } else if (name.startsWith('bug1937438')) {
      const expected = name.endsWith('word')
        ? String.raw`$$6\sum _{n=1}^{\infty}\frac{1}{n^{2}}=\pi ^{2}$$`
        : String.raw`$$\sqrt{x^{2}}=|x|$$`;
      assert.ok(md.includes(expected));
      assert.doesNotMatch(md, /^!\[/m);
      ok(name + ' reconstructs the display formula as editable TeX');
    } else if (name === 'boe') {
      assert.equal(md.match(/^\| Módulo \| Materia \| Asignatura \|/gm)?.length, 5);
      assert.equal(md.match(/^\| :?---:? \|/gm)?.length, 6);
      assert.match(md, /Primer curso\n\n\| Módulo[\s\S]+Cálculo I\.[^\n]+\n\|  \|  \| Cálculo II\.[^\n]+\n\nSegundo curso/);
      assert.match(md, /Tercer curso[\s\S]+Cuarto curso[\s\S]+\nOptativas\n/);
      assert.doesNotMatch(md, /^!\[/m);
      ok('BOE course tables join across pages, keep their captions and omit decorative logos');
    } else {
      assert.equal(md.match(/^!\[Figure /gm)?.length, 5);
      assert.deepEqual([...md.matchAll(/^Figure (\d):/gm)].map((m) => m[1]), ['1', '2', '3', '4', '5']);
      assert.ok(md.includes('\\mathbb{R}'));
      const tables = md.split('\n\n').filter((block) => block.startsWith('| '));
      const shapes = tables.map((table) => {
        const [header, , ...body] = table.split('\n');
        const columns = header.split('|').length - 2;
        assert.ok(body.every((row) => row.split('|').length - 2 === columns));
        return [body.length + 1, columns];
      });
      if (name === 'attention') {
        assert.match(md, /^# Attention Is All You Need$/m);
        assert.equal(md.match(/\[\^p1-star\]/g)?.length, 9);
        assert.equal(md.match(/^\[\^p1-(?:star|dagger|double-dagger)\]: /gm)?.length, 3);
        assert.deepEqual(shapes, [[5, 4], [11, 5], [21, 13], [13, 3]]);
        assert.match(tables[1], /\| BLEU EN-DE \| BLEU EN-FR \|/);
        assert.ok(tables[1].includes('| $3.3 \\cdot 10^{18}$ |  |'));
        assert.ok(tables[2].includes('params $\\times 10^{6}$'));
        assert.match(tables[3], /2014.*\|.*\| 88\.3 \|/);
        assert.ok(md.includes('\\frac{QK^{T}}{\\sqrt{d_{k}}}'));
        assert.match(md, /^\[\^p4-4\]: [^\n]+\\sum \^\{d_\{k\}\}_\{i=1\}/m);
      } else {
        assert.match(md, /^# BERT: Pre-training/m);
        assert.deepEqual(shapes, [[6, 10], [14, 5], [10, 5], [8, 3], [5, 6], [7, 7], [14, 3], [7, 6]]);
        assert.match(tables[1], /\| Dev EM \| Dev F1 \| Test EM \| Test F1 \|/);
        assert.match(tables[7], /NER Fine-tune \| [^|\n]+NER Feature-based \|/);
        assert.match(md, /^### A\.4 [^\n]+ OpenAI GPT$/m);
        assert.ok(md.includes('[https://gluebenchmark.com/leaderboard]'));
        assert.ok(md.includes('![Figure 4](page-15-figure-1.png)'));
      }
      ok(name + ' retains ' + shapes.length + ' tables, grouped headings and five figures with captions, and compiles with reconstructed math');
    }
    await original(bytes);
  }
}
