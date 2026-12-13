import { createCanvas } from '@napi-rs/canvas';
import { getDocument, OPS, type PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { expect, test, vi } from 'vitest';
import { foreignPdf, illustratedReport, ledgerPdf, newsletter, priceSheet, reviewedPdf, taggedEquations } from '../bench/document-fixtures.mjs';
import { closestColumn, closestMark } from '../src/doc';
import { rotation } from '../src/interop/ocr/scan';
import type { Copy } from '../src/interop/import';
import { linkComments } from '../src/interop/pdf/comments';
import { selectedText } from '../src/interop/pdf/decoration';
import { diagrams } from '../src/interop/pdf/diagrams';
import { formAnswers, linkAnswers } from '../src/interop/pdf/forms';
import { type Fragment, inlines, type Sheet, type Tag } from '../src/interop/pdf/geometry';
import { equation, groupMath } from '../src/interop/pdf/math';
import { readPage, repairGlyphs } from '../src/interop/pdf/page';
import { presentation, readPresentations } from '../src/interop/pdf/presentation';
import { parseXml } from '../src/interop/tree';
import { attachmentRange, boundedMath, markedContentText, markedStreams, storedAnswers, structureProperties } from '../build/pdfText';
import { assemble } from '../src/interop/pdf/assemble';
import { reconstruct } from '../src/interop/pdf/reconstruct';
import { visibleText } from '../src/interop/pdf/visibility';
import { plain } from '../src/interop/rich';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));

async function printed(bytes: Uint8Array) {
  const task = getDocument({
    data: new Uint8Array(bytes), useSystemFonts: false, fontExtraProperties: true, verbosity: 0,
    standardFontDataUrl: process.cwd() + '/node_modules/pdfjs-dist/standard_fonts/',
  });
  try {
    const pdf = await task.promise;
    return await reconstruct(pdf, { first: 1, last: pdf.numPages, signal: new AbortController().signal, progress() {} });
  } finally { await task.destroy(); }
}

const word = (text: string, x: number, baseline: number, size = 10, width = text.length * size / 2): Fragment =>
  ({ text, x, y: baseline - 0.8 * size, size, baseline, width, height: size });
const sheet = (fragments: Fragment[], page = 1): Sheet => ({
  fragments, page, height: 800, width: 600, figures: [], warnings: [], rules: [],
});

test('OCR review singles out the uncertain cell on the original sideways page', () => {
  const scan = sheet([
    word('Invoices', 20, 32, 19),
    word('Product', 20, 95), word('Detail', 190, 95), word('Units', 260, 95),
    word('Coffee', 20, 122), word('Wrapped', 190, 122), word('12', 260, 122),
    word('line', 190, 135),
    word('Tea', 20, 165), { ...word('7', 260, 165), uncertain: true },
    word('Bread', 20, 194), word('Fresh', 190, 194), word('2', 260, 194),
  ]);
  scan.recognized = true;
  scan.rotation = rotation(800, 600, -90);
  const { text, marks, positions, hasTables } = assemble([scan]);
  expect(hasTables).toBe(true);
  expect(text).toContain('| Coffee | Wrapped line | 12 |\n| Tea |  | 7 |\n| Bread | Fresh | 2 |');
  const i = marks.findIndex((mark) => mark.uncertain);
  expect(positions[i]).toBe(text.indexOf('| Product'));
  expect(marks[i]!.issue).toContain('Check “7”');
  const [cell] = marks[i]!.uncertain!;
  expect(cell!.x).toBeCloseTo(1 - 167 / 800, 4);
  expect(cell!.y).toBeCloseTo(260 / 600, 4);
  const x = cell!.x + cell!.width / 2, y = cell!.y + cell!.height / 2;
  const row = closestMark(marks, 1, x, y);
  expect(positions[row]).toBe(text.indexOf('| Tea |  | 7 |'));
  expect(closestColumn(marks[row], x, y)).toBe(2);
  expect(marks[row]?.table).toBe(marks[i]?.table);
});

test('four pages of ruled and unruled orders retain every value and link to individual rows', async () => {
  const { text, original, positions } = await printed(ledgerPdf());
  expect(text.match(/Delivery ledger/g)).toHaveLength(1);
  expect(text.match(/Order \| City/g)).toHaveLength(1);
  const marks = original.marks!;
  expect(marks.filter((m) => m.issue)).toHaveLength(4);
  expect([...positions]).toEqual([...positions].sort((a, b) => a - b));
  const rows = text.split('\n').filter((s) => s.startsWith('| MK'));
  expect(rows).toHaveLength(160);
  for (let id = 1; id <= 160; id++) {
    const page = Math.ceil(id / 40);
    const units = id % 19 + 1;
    const total = (units * 3.5).toFixed(2);
    const line = `| MK${String(id).padStart(5, '0')} | ${id % 2 ? 'Málaga' : 'Cádiz'} | ${units} | 3.50 | ${total} | 2026-12-0${page} |`;
    expect(rows[id - 1]).toBe(line);
    const x = 420 / 612, y = (792 - 717 + ((id - 1) % 40 + 1) * 16) / 792;
    const row = closestMark(marks, page, x, y);
    expect(positions[row]).toBe(text.indexOf(line));
    expect(closestColumn(marks[row], x, y)).toBe(4);
  }
});

test('a PDF without tags recovers table, list, accent, folios and column order', async () => {
  const { text, original, positions, settings } = await printed(foreignPdf());
  expect(settings.paper).toBe('us-letter');
  expect(text).toContain('# Fresh produce in Málaga');
  expect(text).not.toContain('Monthly review');
  expect(text).toContain('| Peaches | 12 | 4.60 |');
  expect(text).toContain('1. Buy fruit\n2. Pack a lunch');
  expect(text).toMatch(/Left 1.*Left 5.*Right 1.*Right 5/s);
  const table = original.marks!.findIndex((m) => m.issue?.includes('table'));
  expect(positions[table]).toEqual(text.indexOf('| Product'));
  expect(original.marks![table]).toMatchObject({ page: 1 });
  expect(original.notes.some((n) => n.includes('columns'))).toBe(true);
});

test('only stored user-facing form values are candidates for the editable copy', () => {
  const view = { width: 600, height: 800, convertToViewportPoint: (x: number, y: number) => [x, 800 - y] } as unknown as ReturnType<PDFPageProxy['getViewport']>;
  const box = { subtype: 'Widget', hasStoredValue: true, rect: [90, 760, 150, 780] };
  const choice = { ...box, fieldType: 'Ch', options: [
    { displayValue: 'Grande', exportValue: '01' }, { displayValue: 'Pequeña', exportValue: '02' },
  ] };
  const selected = { ...box, fieldType: 'Btn', fieldValue: 'private', buttonValue: 'private', radioButton: true };
  const text = { ...box, fieldType: 'Tx', fieldValue: '123' };
  const answers = formAnswers(view, [
    text, { ...choice, fieldValue: ['02', '01'] }, { ...choice, fieldValue: 'unknown' },
    selected, { ...selected, buttonValue: 'else' },
    { ...text, hasStoredValue: false }, { ...text, hidden: true }, { ...text, password: true },
    { ...text, rect: [] }, { ...text, rect: [10, 850, 150, 870] }, { ...text, fieldType: 'Sig' },
    ...[1, 2, 32].map((annotationFlags) => ({ ...text, annotationFlags })),
    ...[4, 8192, 1048576].map((fieldFlags) => ({ ...text, fieldFlags })),
  ]);
  expect(answers.map(({ value }) => value)).toEqual(['123', 'Pequeña, Grande', '☑', '☐']);
  const doc = sheet([word('Room 123', 45, 33), word('How to enter.', 90, 52)]);
  doc.answers = answers.slice(0, 1);
  const parts = linkAnswers(doc, [{ kind: 'paragraph', text: 'Room 123 How to enter.',
    mark: { page: 1, x: 45 / 600, y: 25 / 800, width: 111 / 600, height: 30 / 800 } }]);
  expect(parts[0]?.text).toBe('Room 123 — 123  \nHow to enter.');
  expect(parts[0]?.mark.issue).toContain('saved form answer');
});

test('capture clips PDF text runs to the selected glyphs, including right-to-left starts', () => {
  const tokens = [word('123456789', 0, 10), word('OTHER LINE', 0, 24)];
  const box = { x: 10, y: 1, width: 15, height: 11 };
  expect(selectedText(tokens, box, null)).toEqual([{ ...tokens[0], x: 10, width: 15, text: '345' }]);
  const arabic = { ...word('مرحبا', 0, 10), rtl: true };
  expect(selectedText([arabic], box, null)[0]?.text).toBe('مرح');
  expect(selectedText([word('a😀bc', 0, 10, 10, 20)], { ...box, x: 5, width: 5 }, null)[0]?.text).toBe('😀');
});

test('bounded replacement text repairs missing glyphs, contextual marks and ligatures, never unrelated prose', () => {
  for (const [encoded, actual] of [['ते', 'त'], ['รุ', 'ร'], ['ﺣ', 'ح'], ['\ufffd', '7'], ['\ue000', '⅓']] as const) {
    const tokens = [word(encoded, 20, 20)];
    expect(repairGlyphs(tokens, 0, actual)).toBe(true);
    expect(tokens[0]?.text).toBe(actual);
  }
  for (const [encoded, actual] of [['5', '7'], ['Shown', 'Invisible'], ['5', '5\0'], ['\ufffd', 'Hidden sentence.'],
    ['\ue000', 'א\u202et'], ['\ufffd', 'a'.repeat(70)]] as const) {
    const tokens = [word(encoded, 20, 20)];
    expect(repairGlyphs(tokens, 0, actual)).toBe(false);
    expect(tokens[0]?.text).toBe(encoded);
  }
  expect(() => markedContentText('upstream emitted new code')).toThrow('Review PDF.js');
  expect(() => attachmentRange('upstream emitted new code')).toThrow('Review PDF.js');
  expect(() => storedAnswers('upstream emitted new code')).toThrow('Review PDF.js');
  expect(() => structureProperties('upstream emitted new code')).toThrow('Review PDF.js');
  expect(() => boundedMath('upstream emitted new code')).toThrow('Review PDF.js');
  expect(() => markedStreams('upstream emitted new code')).toThrow('Review PDF.js');
});

test('returned PDFs keep reviewer feedback apart from the printed text and the export', async () => {
  const { text, original, positions } = await printed(reviewedPdf());
  expect(text).toContain('Apricots');
  expect(text).not.toMatch(/Verify|Missing|feedback|reviewer|<img/);
  const marks = original.marks!;
  const comments = marks.filter((mark) => mark.comment);
  expect(comments.map((mark) => mark.issue)).toEqual([
    'Highlight · Verify price <img src=https://example.invalid/review>', 'Note · Missing from the attachment',
  ]);
  expect(comments.map((mark) => mark.comment)).toEqual(['quote', 'nearby']);
  const highlight = marks.indexOf(comments[0]!);
  expect(positions[highlight]).toBe(text.indexOf('Apricots'));
  expect(positions[marks.indexOf(comments[1]!)]).toBe(text.indexOf('A relocated'));
  expect(closestMark(marks, 1, 0.12, 0.175)).toBe(highlight);
  expect(closestMark(marks, 1, 0.12, 0.12)).not.toBe(highlight);
});

test('links require a unique quote, follow editor offsets and retain ambiguous comments as page-only notes', () => {
  const copy: Copy = { text: '\uFEFF# Intro\r\n\r\n**Café** prices 🍊\r\n\r\n同じ行だ。同じ行だ。',
    images: new Map(), original: { format: 'PDF', method: 'unverified', notes: [] } };
  const mark = { x: 0.1, y: 0.5, width: 0.2, height: 0.1, page: 1, issue: 'Question' };
  linkComments(copy, [{ mark: { ...mark }, quote: 'Café prices' }, { mark: { ...mark }, quote: '同じ行だ' }]);
  expect(copy.original.marks?.map((mark) => mark.comment)).toEqual(['quote', 'unlinked']);
  expect([...copy.positions!]).toEqual([11, 11]);
});

test('right-to-left runs are ordered per line and preserve an embedded left-to-right phrase', () => {
  const rtl = (text: string, x: number, y = 10, width = 20) => ({ ...word(text, x, y, 10, width), rtl: true });
  const tokens = [rtl('עולם', 8), rtl('שלום', 32), rtl('כאן', 8, 24), word('Code', 35, 24),
    word('123', 59, 24), rtl('שלום', 80, 24)];
  expect(plain(inlines(tokens))).toEqual('שלום עולם שלום Code 123 כאן');
  expect(plain(inlines([rtl('יע', 10), rtl('ול', 34), rtl('של', 58), word('.', 78, 10)]))).toBe('של ול יע.');
  expect(plain(inlines([rtl('جمالية', 20), rtl('إ', 40, 10, 0), rtl('ال', 40)]))).toBe('الإجمالية');
});

test('a PDF area keeps the editable table and excludes headers, prose and nearby lists', async () => {
  const task = getDocument({ data: new Uint8Array(foreignPdf()), verbosity: 0 });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const area = await readPage(page, { x: 0.05, y: 0.21, width: 0.5, height: 0.08 });
    const { text } = assemble([area]);
    expect(text).toContain('| Peaches | 12 | 4.60 |');
    expect(text).not.toMatch(/review|produce|report|Pack|fruit/);
    const single = await readPage(page, { x: 0.05, y: 0.11, width: 0.288, height: 0.02 });
    expect(single.fragments.map((t) => t.text).join('')).toEqual('Fresh produce');
  } finally { await task.destroy(); }
});

test('ruled cells preserve blanks, join wrapped text and leave raised references outside the table', async () => {
  const { text, original } = await printed(priceSheet());
  expect(text).toContain('| Product | Description | Cost |\n| --- | --- | --- |\n' +
    '| Coffee | Dark roast from Colombia | 3.50 |\n| Peaches |  | 4.60 |\n| Tea | Green | 1.20 |');
  expect(text).toContain('All prices include tax.[^p1-1]');
  expect(text).toContain('[^p1-1]: Válido en toda España.');
  expect(original.marks?.filter((m) => m.issue?.includes('table'))).toHaveLength(1);
});

test('three staggered columns followed by a heading and two columns read in sections', async () => {
  const { text } = await printed(newsletter());
  expect(text).toMatch(/West 1.*West 5.*Middle 1.*Middle 5.*East 1.*East 5.*full-width.*Left 1.*Left 5.*Right 1.*Right 5/s);
  expect(text).not.toContain('| --- |');
});

test('numeric titles and accents survive running-header removal', () => {
  const chapters = [1, 2, 3].map((i) => sheet([
    word('Capítulo ' + i, 60, 66, 18), word('Información muy importante para todo el mundo.', 60, 114),
    word('Página ' + i + ' de 3', 250, 765, 9),
  ], i));
  const { text } = assemble(chapters);
  expect(text.match(/# Capítulo \d/g)).toEqual(['# Capítulo 1', '# Capítulo 2', '# Capítulo 3']);
  expect(text).not.toContain('Página');
});

test('paired address blocks retain line breaks and separate links, without splitting a table of amounts', () => {
  const data = sheet([
    word('Order confirmation', 42, 75, 20),
    word('Harbour Stores', 42, 120), word('Invoice 10482', 440, 120),
    word('10 Market Street', 42, 138), word('12 July 2025', 440, 138),
    word('Brighton', 42, 157),
    word('Product', 42, 210), word('Price', 440, 210),
    word('Bread', 42, 226), word('4.90', 440, 226),
    word('Rice', 42, 242), word('3.50', 440, 242),
  ]);
  const { text, marks, positions } = assemble([data]);
  expect(text).toContain('Harbour Stores  \n10 Market Street  \nBrighton\n\nInvoice 10482  \n12 July 2025');
  expect(text).toContain('| Product | Price |');
  expect(positions[closestMark(marks, 1, 0.76, 0.15)]).toBe(text.indexOf('Invoice'));
});

test('a repeating borderless ledger stays one linked table without losing the title or any data row', () => {
  const ledger = (page: number, x = 50, label = 'Order') => {
    const row = (a: string, b: string, y: number) => [word(a, x, y), word(b, x + 145, y)];
    return sheet([
      word('Delivery ledger', 50, 37, 17), ...row(label, 'Quantity', 75),
      ...Array.from({ length: 44 }, (_, i) => row(`MK${page}-${i + 1}`, String(i + 10), 90 + 15 * i)).flat(),
      word(`Page ${page} of 3`, 255, 776, 9),
    ], page);
  };
  const pages = [ledger(1), ledger(2), ledger(3)];
  const { text, notes, marks, positions } = assemble(pages);
  expect(text.match(/Delivery ledger/g)).toHaveLength(1);
  expect(text.match(/Order \| Quantity/g)).toHaveLength(1);
  expect(text.match(/MK\d-\d+/g)).toHaveLength(132);
  expect(text).toContain('| MK1-44 | 53 |\n| MK2-1 | 10 |');
  expect(text).not.toContain('Page ');
  expect(notes.join(' ')).toContain('matching headings');
  const second = marks.findIndex((mark) => mark.page === 2);
  expect(text.slice(positions[second])).toMatch(/^\| MK2-1 \| 10 \|/);
  const printed = assemble(pages, true);
  expect(printed.text.match(/Order \| Quantity/g)).toHaveLength(3);
  expect(printed.text.match(/\[\[pagebreak\]\]/g)).toHaveLength(2);
  expect(assemble([ledger(1), ledger(2, 100)]).text.match(/Order \| Quantity/g)).toHaveLength(2);
  expect(assemble([ledger(1), ledger(2, 50, 'City')]).text).toContain('| City | Quantity |');
});

test('totals and repeated IDs at a page edge are never normalized to page numbers', () => {
  const pages = [1, 2, 3].map((page) => sheet([
    word('Invoices', 60, 200, 15), word('Merchandise', 60, 240),
    word(`Total due: €${page}47.12`, 60, 734), word(`Página ${page} de 3`, 250, 769, 9),
  ], page));
  const result = assemble(pages).text;
  expect(result.match(/Total due/g)).toHaveLength(3);
  expect(result).not.toContain('Página');
});

test('match actual baselines, preserve ligatures and only join hyphenation across lines', () => {
  expect(plain(inlines([word('inter-', 10, 50), word('national', 10, 65), word('oﬃce', 53, 65)]))).toBe('international oﬃce');
  expect(plain(inlines([word('Málaga-', 10, 50), word('Madrid', 48, 50)]))).toBe('Málaga- Madrid');
  expect(plain(inlines([word('中文', 10, 50), word('文本。', 10, 65)]))).toBe('中文文本。');
  const words = [word('עולם', 420, 50), word('123', 460, 50), word('שלום', 480, 50)];
  words[0]!.rtl = words[2]!.rtl = true;
  expect(assemble([sheet(words)]).text.trim()).toBe('שלום 123 עולם');
});

test('geometric math only uses a fraction when there is a measured horizontal bar', () => {
  const line = [word('α', 10, 80), word('2', 16, 76, 6), word('+', 24, 80), word('b', 34, 80)];
  expect(equation(line, [])).toContain('\\alpha ^{2}');
  const fraction = [word('x', 10, 62), word('y', 10, 78)];
  expect(equation(fraction, [])).not.toContain('\\frac');
  expect(equation(fraction, [{ x: 8, y: 69, width: 10, height: 0.5 }])).toBe('\\frac{x}{y}');
});

test('a TeX radical drawn from its overbar stays with the line or fraction that contains it', () => {
  const math = (s: string, x: number, y: number, size = 10) => ({ ...word(s, x, y, size), mathFont: true });
  const inline = sheet([word('Divide by', 60, 100), math('√', 108, 92), math('d', 113, 100), math('k', 118, 101.5, 7), word('here.', 125, 100)]);
  inline.rules = [{ x: 113, y: 91.8, width: 9, height: 0.4 }];
  expect(assemble([inline]).text.trim()).toBe('Divide by $\\sqrt{d_{k}}$ here.');
  const tokens = [math('QK', 100, 120), math('T', 110, 117, 7), math('√', 100, 126), math('d', 105, 134), math('k', 110, 135.5, 7)];
  const result = groupMath(tokens, [{ x: 100, y: 124, width: 14, height: 0.4 }, { x: 105, y: 125.8, width: 9, height: 0.4 }]);
  expect(result).toHaveLength(1);
  expect(result[0]?.replacement).toEqual({ math: '\\frac{QK^{T}}{\\sqrt{d_{k}}}' });
  expect(result[0]?.baseline).toBeCloseTo(126.5);
});

test('upright numeric runs stay inside the equation, including decimals and both scripts', () => {
  const m = (text: string, x: number, y: number, size = 10) => ({ ...word(text, x, y, size), mathFont: true });
  const r = (text: string, x: number, y: number, size = 10) => ({ ...word(text, x, y, size), roman: true });
  const copy = assemble([sheet([
    word('Here', 60, 80), m('β', 83, 80), r('1', 88, 81.5, 7), r('= 0', 95, 80), m('.', 110, 80),
    r('9', 115, 80), word('and', 123, 80), m('d', 141, 80), m('−', 146, 76, 7), r('0', 149.5, 76, 7),
    m('.', 153, 76, 7), r('5', 156.5, 76, 7), word('model', 146, 83, 7), word('agree.', 167, 80),
  ])]);
  expect(copy.text.trim()).toBe('Here $\\beta _{1} = 0.9$ and $d^{-0.5}_{model}$ agree.');
});

test('a line break before a variable ends the preceding TeX command and AMS double-struck letters retain their meaning', () => {
  const member = { ...word('W ∈', 475, 80), replacement: { math: 'W \\in' } };
  expect(equation([member, word('R', 70, 92)], [])).toBe('W \\in R');
  expect(equation([member, { ...word('R', 70, 92), texFace: 'blackboard' }], [])).toBe('W \\in\\mathbb{R}');
  const raw = { ...word('P', 10, 58, 10, 10), mathFont: true };
  expect(groupMath([{ ...raw, texFace: 'extension' }], [])[0]?.text).toBe('∑');
  expect(groupMath([raw], [])[0]?.text).toBe('P');
});

test('a vertical margin identifier is preserved without splitting paragraphs or demoting the title', () => {
  const copy = assemble([sheet([
    { ...word('Margin ID', 25, 115, 20, 20), height: 240, vertical: true },
    word('The report', 100, 60, 17), word('A short report about the end of', 100, 110),
    word('the first year in operation.', 100, 122),
  ])]);
  expect(copy.text.trim()).toBe('# The report\n\nA short report about the end of the first year in operation.\n\nMargin ID');
});

test('a small raised label against the first word of the footnote can match the raised reference', () => {
  const copy = assemble([sheet([
    word('Nearby', 75, 120), word('4', 107, 116.5, 7), word('body text.', 114, 120),
    word('4', 75, 706, 6), word('The note text.', 78, 710, 9),
  ])]);
  expect(copy.text).toContain('Nearby[^p1-4] body text.');
  expect(copy.text).toContain('[^p1-4]: The note text.');
});

function node(role: string, ...children: (Tag | Fragment)[]): Tag {
  const kids = children.map((child): Tag => 'role' in child ? child : { role: 'content', children: [], fragments: [child], figures: [] });
  return { role, fragments: kids.flatMap((c) => c.fragments), children: kids, figures: [] };
}

test('PDF math is derived from presentation structure that agrees with the printed symbols', async () => {
  const { text, original } = await printed(taggedEquations());
  expect(text).toContain(String.raw`$$\begin{matrix}1 & 2 \\ 3 & 4\end{matrix}$$`);
  expect(text).toContain(String.raw`$$\frac{\mathbf{x}}{7}$$`);
  expect(text).toContain('$$t$$\n\n$$v$$');
  expect(text).not.toMatch(/hidden|unpublished|mathbf\{v\}/);
  expect(original.marks?.filter((m) => m.issue?.includes('formula'))).toHaveLength(4);
});

test('PDF formula measurements include multiplicities, complete terms and visible operators', () => {
  const tex = (xml: string, printed: string) => presentation(parseXml(`<math>${xml}</math>`), printed);
  const sum = '<munderover><mo>∑</mo><mrow><mi>n</mi><mo>=</mo><mn>1</mn></mrow><mo>∞</mo></munderover>';
  expect(tex(sum, '∑∞𝑛=1')).toBe('\\sum _{n=1}^{\\infty}');
  expect(tex('<mi>x</mi><mi>x</mi>', 'x')).toBeUndefined();
  expect(tex('<mn>120</mn>', '210')).toBeUndefined();
  expect(tex('<mi>x</mi><mo>-</mo><mi>y</mi>', 'x+y')).toBeUndefined();
  expect(tex('<mi>x</mi><mphantom><mi>hidden</mi></mphantom>', 'x')).toBeUndefined();
  expect(tex('<mi>x</mi><mtext>\u202e</mtext>', 'x')).toBeUndefined();
  expect(tex('<mfrac><mi>x</mi></mfrac>', 'x')).toBeUndefined();
  expect(tex('<msqrt><mi>x</mi></msqrt>', '√𝑥')).toBe('\\sqrt{x}');
  expect(tex('<msqrt><mi>x</mi></msqrt>', '𝑥')).toBe('\\sqrt{x}');
});

test('tagged MathML leaves can supply the structure, and a damaged attachment never poisons other formulas', async () => {
  const broken = node('Formula', word('x', 10, 10));
  const malformed = node('Formula', word('x', 10, 20));
  const visible = node('Formula', node('math', node('msup', node('mi', word('𝑥', 10, 36)), node('mn', word('2', 17, 33)))));
  const sources = new Map<Tag, unknown>([[broken, new Uint8Array([0, 0, 0])], [malformed, '<math>'], [visible, undefined]]);
  await readPresentations(sources, new AbortController().signal);
  expect(broken.tex).toBeUndefined();
  expect(malformed.tex).toBeUndefined();
  expect(visible.tex).toBe('x^{2}');
});

test('a PDF table can lose the entire heading subtree on later pages, keeping its object number', () => {
  const row = (title: string, n: string, y: number, tag = 'TD') => node('TR',
    node(tag, word(title, 40, y)), node(tag, word(n, 160, y)));
  const withTable = (page: number, tableRef: string, ...children: Tag[]) => {
    const table = { ...node('Table', ...children), tableRef };
    const tree = node('Root', node('Document', table));
    return { ...sheet(tree.fragments, page), tree };
  };
  const first = withTable(1, '12R', node('Caption', word('Primer curso', 30, 500)),
    node('P', row('Materia', 'ECTS', 526, 'TH')), row('Cálculo I', '9', 565));
  const next = withTable(2, '12R', node('Caption'), node('P'), row('Cálculo II', '9', 52));
  const result = assemble([first, next]);
  expect(result.text.trim()).toMatch(/^Primer curso\n\n\| Materia \| ECTS \|\n[^\n]+\n\| Cálculo I \| 9 \|\n\| Cálculo II \| 9 \|$/);
  const separate = withTable(2, '20R', node('Caption'), node('P'), row('Tesis', '6', 53),
    row('Examen', '2', 75), node('Caption', word('Otros cursos', 30, 105)));
  expect(assemble([first, separate]).text).toMatch(/Cálculo I \| 9 \|\n\n\|  \|  \|\n[^\n]+\n\| Tesis [^\n]+\n[^\n]+\n\nOtros cursos/);
  expect(assemble([next]).text.trim()).toMatch(/^\|  \|  \|\n[^\n]+\n\| Cálculo II \| 9 \|$/);
});

test('a short caption and outer frame select all panels without swallowing the section heading', () => {
  const heading = { ...word('Visualizations', 110, 106, 14), bold: true };
  const caption = word('Figure 4: Ablations', 210, 440, 10, 180);
  const page = sheet([heading, word('A', 115, 145), word('B', 335, 176), caption]);
  page.figures.push({ x: 120, y: 170, width: 100, height: 150 }, { x: 330, y: 180, width: 150, height: 200 });
  diagrams(page, [{ x: 100, y: 110, width: 400, height: 310, complex: true }]);
  expect(page.fragments).toEqual([heading, caption]);
  expect(page.figures).toHaveLength(1);
  expect(page.figures[0]).toMatchObject({ diagram: true, alt: 'Figure 4' });
  expect(page.figures[0]!.width).toBeGreaterThanOrEqual(400);
});

test('text visibility follows text operations when the renderer batches the intervening graphics', async () => {
  const fragments = [word('Start', 120, 35), word('Legend', 110, 58), word('Hidden', 110, 92)];
  const page = sheet(fragments);
  const ops = {
    fnArray: [OPS.showText, OPS.save, OPS.restore, OPS.setFillRGBColor, OPS.showText, OPS.showText, OPS.showText],
    argsArray: [[[{ unicode: 'Start' }]], [], [], ['#ffffff'], [[]], [[{ unicode: 'Legend' }]], [[{ unicode: 'Hidden' }]]],
    lastChunk: true, separateAnnots: null,
  };
  const proxy = {
    getAnnotations: async () => [],
    getViewport: () => ({ width: 600, height: 800 }),
    render({ canvas, operationsFilter }: Parameters<PDFPageProxy['render']>[0]) {
      const ctx = canvas!.getContext('2d')!;
      ctx.fillStyle = 'black';
      ctx.fillRect(100, 40, 80, 28);
      const batched = { ...ops, fnArray: [OPS.showText, OPS.setFillRGBColor, OPS.showText, OPS.showText, OPS.showText] };
      for (let i = 0; i < batched.fnArray.length; i++) {
        if (operationsFilter && !operationsFilter(i, batched)) continue;
        if (i === 3) {
          ctx.fillStyle = 'white';
          ctx.fillRect(110, 50, 25, 7);
        }
      }
      return { promise: Promise.resolve() };
    },
  } as unknown as PDFPageProxy;
  vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) });
  try {
    await visibleText(page, proxy, ops, [], new AbortController().signal);
    expect(page.fragments.map((t) => t.text)).toEqual(['Start', 'Legend']);
  } finally { vi.unstubAllGlobals(); }
});

test('LibreOffice-style linked note, adjacent nested lists and a visible contents block', () => {
  const item = (prefix: string, text: string, x: number, y: number) => node('L', node('LI', node('Lbl', word(prefix, x, y)), node('LBody', word(text, x + 20, y))));
  const root = node('Root', node('Document',
    node('P', word('The item has a footnote.', 40, 100), node('Link', word('1', 160, 96, 7))),
    item('1.', 'First', 50, 125), item('•', 'Nested', 70, 145), item('2.', 'Second', 50, 165),
    node('H1', word('Contents', 60, 230)), node('TOC', word('Generated page numbers', 60, 260)),
    node('Note', node('Lbl', node('Link', word('1', 30, 723, 8))), node('P', word('Note text.', 50, 723, 8))),
  ));
  const { text } = assemble([{ ...sheet(root.fragments), tree: root }]);
  expect(text).toContain('footnote.[^p1-1]');
  expect(text).toContain('1. First\n   - Nested\n2. Second');
  expect(text).toContain('[[toc]]');
  expect(text).not.toMatch(/Contents|Generated/);
  expect(text).toContain('[^p1-1]: Note text.');
});

test('hidden PDF metadata cannot enter the document, even beside a valid visible title', () => {
  const root = node('Root', node('Document', node('Span', word('Visible', 30, 80)), node('P', word('Public text.', 30, 125))));
  const { text } = assemble([{ ...sheet(root.fragments), tree: root, title: 'Visible', author: 'Private owner', date: 'D:20250601000000Z' }]);
  expect(text).toContain('title: Visible');
  expect(text).not.toMatch(/Private|2025|author:|date:/);
});

test('partial structure tags must not drop a minority of untagged text', async () => {
  const items = Array.from({ length: 20 }, (_, i) => [
    { type: 'beginMarkedContentProps', id: 'm' + i },
    { str: i === 19 ? 'Total 1,200.00' : 'An ordinary line of text.', transform: [10, 0, 0, 10, 60, 730 - i * 18], width: 180, fontName: 'F1' },
    { type: 'endMarkedContent' },
  ]).flat();
  const proxy = {
    pageNumber: 1, getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
    getTextContent: async () => ({ items, styles: {} }), commonObjs: { has: () => false },
    getOperatorList: async () => ({ fnArray: [], argsArray: [] }), getAnnotations: async () => [],
    getStructTree: async () => ({ role: 'P', children: Array.from({ length: 19 }, (_, i) => ({ type: 'content', id: 'm' + i })) }),
  } as unknown as PDFPageProxy;
  const page = await readPage(proxy);
  expect(page.tree).toBeUndefined();
  expect(assemble([page]).text).toContain('Total 1,200.00');
});

test('labels printed inside a tagged list body are normalized once, across columns', () => {
  const tree = node('Root', node('Document', node('L',
    node('LI', node('LBody', word('•', 10, 52), word('A plain item', 24, 52))),
    node('LI', node('LBody', node('P', word('2. Second', 340, 42)))),
    node('LI', node('LBody', word('3.', 340, 56), word('Last', 360, 56))),
  )));
  expect(assemble([{ ...sheet(tree.fragments), tree }]).text).toBe('- A plain item\n2. Second\n3. Last\n');
});

test('only a row with the same index on both pages is rejoined, keeping the correction target in its cell', () => {
  const part = (page: number, rows: string[][]) => {
    const body = rows.map((row, i) => {
      const cells = row.map((text, col) => {
        const parts = text ? [word(text, 20 + 120 * col, 100 + 15 * i)] : [];
        return node(i === 0 ? 'TH' : 'TD', ...parts);
      });
      return node('TR', ...cells);
    });
    const tree = node('Root', node('Document', node('Table', ...body)));
    return { ...sheet(tree.fragments, page), tree };
  };
  const first = part(1, [['Order', 'Description'], ['C1', 'A | B'], ['', '']]);
  const rest = part(2, [['', ''], ['', 'continued'], ['C2', 'Next']]);
  const joined = assemble([first, rest]);
  expect(joined.text).toContain('| C1 | A \\| B continued |\n| C2 | Next |');
  const second = joined.marks.findIndex((mark) => mark.page === 2);
  expect(joined.positions[second]).toBe(joined.text.indexOf('continued'));
  expect(joined.positions[second + 1]).toBe(joined.text.indexOf('| C2 |'));
  expect(joined.marks[second + 1]?.row?.number).toBe(2);
  const separate = part(2, [['', ''], ['', ''], ['C2', 'Next']]);
  expect(assemble([first, separate]).text).toContain('| C1 | A \\| B |\n| C2 | Next |');
});

test('a centered byline above a two-column paper does not connect the text columns', () => {
  const page = sheet([
    word('Mapping the seasons of', 102, 60, 18, 396), word('market trade', 230, 80, 18, 140),
    word('The department of geometry', 194, 110, 10, 212),
    ...Array.from({ length: 5 }, (_, i) => [word(`West ${i} is clear prose`, 50, 165 + i * 12, 10, 228), word(`East ${i} is clear prose`, 310, 161 + i * 12, 10, 228)]).flat(),
  ]);
  const { text } = assemble([page]);
  expect(text).toContain('# Mapping the seasons of market trade');
  expect(text).toMatch(/West 0.*West 4.*East 0.*East 4/s);
  expect(text).not.toContain('| ---');
});

test('an empty corner cell and a wrapped body cell keep the table aligned', () => {
  const data = sheet([
    word('Cost', 190, 110), word('Unit', 270, 110),
    word('Banana', 50, 123), word('4.00', 190, 123), word('per', 270, 123),
    word('box', 270, 136),
    word('Tea', 50, 149), word('2.80', 190, 149), word('kg', 270, 149),
    word('A separate paragraph.', 50, 166),
  ]);
  data.verticals = [{ x: 265, y: 120, width: 0.5, height: 24 }];
  const { text } = assemble([data]);
  expect(text).toContain('|  | Cost | Unit |\n');
  expect(text).toContain('| Banana | 4.00 | per box |\n| Tea | 2.80 | kg |\n\nA separate paragraph.');
});

test('two columns of code and its comments remain one code listing', () => {
  const data = Array.from({ length: 4 }, (_, i) => [
    word(`values.push(${i})`, 56, 70 + 12 * i, 10, 121),
    word(`// a comment for item ${i}`, 253, 70 + 12 * i, 10, 202),
  ]).flat().map((token) => ({ ...token, code: true }));
  const { text } = assemble([sheet(data)]);
  expect(text.match(/```/g)).toHaveLength(2);
  expect(text).toMatch(/push\(0\) +\/\/ a comment for item 0\nvalues/);
});

test('a caption anchors a single chart containing its live labels and vector paths', async () => {
  const task = getDocument({
    data: new Uint8Array(illustratedReport()), verbosity: 0, fontExtraProperties: true,
    standardFontDataUrl: process.cwd() + '/node_modules/pdfjs-dist/standard_fonts/',
  });
  try {
    const pdf = await task.promise;
    const page = await readPage(await pdf.getPage(1));
    expect(page.figures).toHaveLength(1);
    expect(page.figures[0]).toMatchObject({ diagram: true, alt: 'Figure 1' });
    expect(page.fragments.map((t) => t.text).join(' ')).not.toContain('Jan');
    expect(page.fragments.map((t) => t.text).join(' ')).toContain('Figure 1. Monthly sales');
  } finally { await task.destroy(); }
});

test('does not impose a printer locale on a document written in an unrelated script', () => {
  const page = { ...sheet([word('Review', 45, 70), word('مرحبا بكم في هذا اللقاء في صباح يوم الأربعاء في المدينة', 60, 110)]), language: 'en-US' };
  const skipped = assemble([page]);
  expect(skipped.text).not.toContain('lang:');
  expect(skipped.notes.join(' ')).toContain('language tag (en-US)');
  const matching = assemble([{ ...page, language: 'ar-EG' }]);
  expect(matching.text).toContain('lang: ar-EG');
  expect(matching.positions[0]).toBe(matching.text.indexOf('Review'));
});
test('a set of aligned names and emails keeps affiliations and shared symbol notes in reading order', () => {
  const name = (s: string, x: number) => ({ ...word(s, x, 154, 10, 72), bold: true });
  const symbol = (x: number) => ({ ...word('∗', x, 150, 7), mathFont: true });
  const paper = sheet([
    { ...word('Seasonal census', 198, 104, 18, 204), bold: true },
    name('Anne Torres', 141), symbol(213), name('Jane Ezra', 381), symbol(453),
    word('Hill Institute', 134, 166, 10, 90), word('Lake Lab', 391, 166, 10, 56),
    word('anne@example.org', 119, 178, 10, 120), word('jane@example.org', 359, 178, 10, 120),
    word('We counted migratory birds in the mountains and at the lake.', 80, 260),
    { ...word('∗', 86, 640, 6), mathFont: true }, word('Data gathered together.', 90, 644, 8),
  ]);
  const { text, marks } = assemble([paper]);
  expect(text).toContain('**Anne Torres**[^p1-star]  \nHill Institute  \nanne@example.org\n\n**Jane Ezra**[^p1-star]  \nLake Lab  \njane@example.org');
  expect(text).toContain('[^p1-star]: Data gathered together.');
  expect(text).not.toContain('|');
  expect(marks.filter((m) => m.issue?.includes('affiliations'))).toHaveLength(2);
  expect(marks[1]!.x + marks[1]!.width).toBeLessThan(marks[2]!.x);
});

test('open side tables keep sparse numeric values, spanning headings, subheadings, and a separate prose column', () => {
  const table = sheet([
    word('Season', 47, 94), word('Morning', 143, 88, 10, 51), word('Evening', 226, 88, 10, 51),
    ...[149, 189, 232, 272].map((x, i) => word(i % 2 ? 'Fri' : 'Mon', x - 8, 102, 10, 16)),
    word('Spring', 48, 119), word('12', 144, 119), word('42', 184, 119), word('23', 227, 119), word('24', 267, 119),
    word('Summer', 48, 131), word('20', 144, 131), word('30', 227, 131), word('44', 267, 131),
    word('Winter', 48, 143), word('44', 144, 143), word('14', 184, 143), word('41', 227, 143), word('73', 267, 143),
    word('Autumn', 48, 155), word('34', 144, 155), word('31', 184, 155), word('11.30', 240, 155, 10, 25),
    ...[86, 98, 110, 122, 134, 146].map((y, i) => word('Right column text ' + i, 310, y, 10, 217)),
  ]);
  table.rules = [78, 107, 161].map((y) => ({ x: 41, y, width: 246, height: 0.6 }));
  const { text, marks, positions } = assemble([table]);
  expect(text).toMatch(/^\| Season \| Morning Mon \| Morning Fri \| Evening Mon \| Evening Fri \|/);
  expect(text).toContain('| Summer | 20 |  | 30 | 44 |\n| Winter | 44 | 14 | 41 | 73 |\n| Autumn | 34 | 31 | 11.30 |  |\n\nRight column text 0');
  const index = marks.findIndex((m) => m.row?.number === 3);
  expect(marks[index]!.row?.cells).toHaveLength(5);
  expect(positions[index]).toBe(text.indexOf('| Summer'));
  expect(marks[index]!.row!.cells![3]!.x * table.width).toBeLessThan(227);
  const shared = marks.find((m) => m.row?.number === 5)!;
  expect(closestColumn(shared, 242 / table.width, 151 / table.height)).toBe(3);
  expect(closestColumn(shared, 262 / table.width, 151 / table.height)).toBe(3);
  expect(shared.row?.cells?.[4]?.span).toEqual({ first: 3, last: 4 });
});

test('a hanging heading and a line-wrapped URL do not make new headings or table cells', () => {
  const link = 'https://example.test/three-part-address';
  const heading = (s: string, x: number, y: number) => ({ ...word(s, x, y), bold: true });
  const doc = sheet([
    heading('A.3', 40, 100), heading('Directions for the', 66, 100), heading('last delivery.', 66, 113),
    word('See', 40, 154), { ...word('https://example.test/three-', 120, 154), href: link },
    { ...word('part-address', 40, 167), href: link }, word('for details.', 120, 167),
    heading('A.4', 40, 201), heading('Collections', 66, 201),
  ]);
  const { text } = assemble([doc]);
  expect(text.trim()).toBe(`### A.3 Directions for the last delivery.\n\nSee [${link}](${link}) for details.\n\n### A.4 Collections`);
});
