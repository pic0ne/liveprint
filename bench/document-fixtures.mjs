// Small, independent documents for the browser checks.
import { createCanvas } from '@napi-rs/canvas';
import { unzipSync, zipSync } from 'fflate';
import { crc32, deflateSync } from 'node:zlib';

const data = (text) => Buffer.from(text, 'latin1');

function swatches() {
  const c = createCanvas(120, 80);
  const ctx = c.getContext('2d');
  for (const [i, color] of ['#ff0000', '#008000', '#0000ff', '#ffff00'].entries()) {
    ctx.fillStyle = color;
    ctx.fillRect((i % 2) * 60, (i >> 1) * 40, 60, 40);
  }
  return c;
}

function directoryWithCaption(orientation, little) {
  const caption = data('unpublished caption\0');
  const directory = Buffer.alloc(38);
  const u16 = (at, n) => little ? directory.writeUInt16LE(n, at) : directory.writeUInt16BE(n, at);
  const u32 = (at, n) => little ? directory.writeUInt32LE(n, at) : directory.writeUInt32BE(n, at);
  u16(0, little ? 0x4949 : 0x4d4d);
  u16(2, 42); u32(4, 8); u16(8, 2);
  u16(10, 0x10e); u16(12, 2); u32(14, caption.length); u32(18, directory.length);
  u16(22, 0x112); u16(24, 3); u32(26, 1); u16(30, orientation);
  return Buffer.concat([directory, caption]);
}

/** A camera image with a real TIFF IFD, JFIF thumbnail, comment, APP records and bytes after EOI. */
export function privatePhoto(orientation = 6, little = false) {
  const base = swatches().toBuffer('image/jpeg', 96);
  const marker = (id, value) => Buffer.concat([Buffer.from([255, id, (value.length + 2) >> 8, (value.length + 2) & 255]), value]);
  const start = base[3] === 224 ? 4 + base.readUInt16BE(4) : 2;
  return Buffer.concat([
    base.subarray(0, 2),
    marker(224, Buffer.concat([data('JFIF\0'), Buffer.from([1, 2, 1, 0, 144, 0, 144, 1, 1, 10, 20, 30])])),
    marker(225, Buffer.concat([data('Exif\0\0'), directoryWithCaption(orientation, little)])),
    marker(225, data('http://ns.adobe.com/xap/1.0/\0unpublished xmp')),
    marker(237, data('Photoshop 3.0\0unpublished iptc')),
    base.subarray(start, -2), marker(254, data('unpublished after pixels')), base.subarray(-2),
    data('unpublished second photo'),
  ]);
}

function ancillary(name, value) {
  const bytes = Buffer.concat([Buffer.alloc(4), data(name), value, Buffer.alloc(4)]);
  bytes.writeUInt32BE(value.length);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

function riff(name, value) {
  const bytes = Buffer.concat([data(name), Buffer.alloc(4), value, Buffer.alloc(value.length % 2)]);
  bytes.writeUInt32LE(value.length, 4);
  return bytes;
}

/** Both orientations and text metadata regularly occur in screenshots and converted photos. */
export function privateRaster(format, orientation = 6, animated = false) {
  const exif = directoryWithCaption(orientation, orientation % 2 === 0);
  if (format === 'png') {
    const png = swatches().toBuffer('image/png');
    const pixels = png.indexOf('IDAT');
    const idat = png.subarray(pixels + 4, pixels + 4 + png.readUInt32BE(pixels - 4));
    const control = (seq) => ancillary('fcTL', Buffer.from([0, 0, 0, seq, 0, 0, 0, 120, 0, 0, 0, 80, ...Array(8).fill(0), 0, 1, 0, 2, 0, 0]));
    return Buffer.concat([png.subarray(0, 33),
      ancillary('tEXt', data('Author\0unpublished name')), ancillary('eXIf', exif),
      ancillary('zTXt', Buffer.concat([data('Comment\0\0'), deflateSync(data('unpublished compressed text'))])),
      ...(animated ? [ancillary('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 3])), control(0)] : []),
      ancillary('IDAT', idat),
      ...(animated ? [control(1), ancillary('fdAT', Buffer.concat([Buffer.from([0, 0, 0, 2]), idat]))] : []),
      ancillary('iTXt', data('Source\0\0\0en\0Source\0unpublished source')), png.subarray(-12)]);
  }
  if (format === 'webp') {
    const input = swatches().toBuffer('image/webp', 98);
    const at = input.indexOf('VP8 ');
    const pixels = riff('VP8 ', input.subarray(at + 8, at + 8 + input.readUInt32LE(at + 4)));
    const flags = riff('VP8X', Buffer.from([animated ? 14 : 12, 0, 0, 0, 119, 0, 0, 79, 0, 0]));
    const frame = riff('ANMF', Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 119, 0, 0, 79, 0, 0, 244, 1, 0, 0]), pixels]));
    return riff('RIFF', Buffer.concat([data('WEBP'), flags,
      ...(animated ? [riff('ANIM', Buffer.from([0, 0, 0, 0, 3, 0])), frame, frame] : [pixels]),
      riff('EXIF', animated ? Buffer.concat([data('Exif\0\0'), exif]) : exif), riff('XMP ', data('unpublished xml'))]));
  }
  const frame = (pixel) => Buffer.from([33, 249, 4, 0, 50, 0, 0, 0, 44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, pixel, 1, 0]);
  return Buffer.concat([data('GIF89a'), Buffer.from([1, 0, 1, 0, 128, 0, 0, 255, 0, 0, 0, 0, 255]),
    Buffer.from([33, 254, 11]), data('unpublished'), Buffer.from([0]),
    ...(animated ? [data('!\xff\x0bNETSCAPE2.0\x03\x01\x03\0\0'), frame(68)] : []),
    frame(76), Buffer.from([59])]);
}
const stream = (dict, bytes) => Buffer.concat([data(`<< ${dict} /Length ${bytes.length} >>\nstream\n`), bytes, data('\nendstream')]);

function pdf(pages, image, { catalog = '', annotations = [], extra = [], xobjects = '' } = {}) {
  const fonts = ['/Helvetica', '/Helvetica-Bold'].map((name) => `<< /Type /Font /Subtype /Type1 /BaseFont ${name} /Encoding /WinAnsiEncoding >>`);
  const resources = `<< /Font << /F 3 0 R /B 4 0 R >> ${image ? '/XObject << /Im 5 0 R >>' : xobjects} >>`;
  const start = image ? 6 : 5;
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R${catalog} >>`,
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => (start + i * 2) + ' 0 R').join(' ')}] >>`,
    ...fonts,
  ];
  if (image) objects.push(stream('/Type /XObject /Subtype /Image /ColorSpace /DeviceRGB /Width 1200 /Height 1500 /BitsPerComponent 8 /Filter /DCTDecode', image));
  for (const [i, commands] of pages.entries()) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${resources} /Contents ${objects.length + 2} 0 R${annotations[i] ?? ''} >>`);
    objects.push(stream('', data(commands.join('\n'))));
  }
  objects.push(...extra);
  const chunks = [data('%PDF-1.6\n%\xe2\xe3\xcf\xd3\n')];
  const offsets = [];
  for (const [i, body] of objects.entries()) {
    offsets.push(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    chunks.push(data(`${i + 1} 0 obj\n`), typeof body === 'string' ? data(body) : body, data('\nendobj\n'));
  }
  const xref = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  chunks.push(data(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`));
  for (const offset of offsets) chunks.push(data(`${String(offset).padStart(10, '0')} 00000 n \n`));
  chunks.push(data(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  return Buffer.concat(chunks);
}

const line = (x, y, text, size = 11, bold = false) => `BT /${bold ? 'B' : 'F'} ${size} Tf ${x} ${y} Td (${text}) Tj ET`;

/** Alternating ruled and borderless pages, including repeated running headings and rows near both margins. */
export function ledgerPdf(pages = 4) {
  const xs = [40, 135, 250, 319, 400, 480, 570];
  return pdf(Array.from({ length: pages }, (_, page) => {
    const body = [line(40, 752, 'Delivery ledger', 17, true), line(300, 30, String(page + 1), 9)];
    for (let i = 0; i <= 40; i++) {
      const y = 714 - i * 16;
      const id = page * 40 + i;
      const cells = i === 0 ? ['Order', 'City', 'Units', 'Rate', 'Total', 'Date'] : [
        'MK' + String(id).padStart(5, '0'), id % 2 ? 'Málaga' : 'Cádiz', String(id % 19 + 1), '3.50',
        (3.5 * (id % 19 + 1)).toFixed(2), '2026-12-' + String(page % 28 + 1).padStart(2, '0'),
      ];
      for (const [j, value] of cells.entries()) body.push(line(xs[j] + 6, y, value, 10, !i));
    }
    if (page % 2) {
      body.push('0.4 w');
      for (let i = 0; i <= 41; i++) body.push(`40 ${726 - i * 16} m 570 ${726 - i * 16} l S`);
      for (const x of xs) body.push(`${x} 726 m ${x} 70 l S`);
    }
    return body;
  }));
}

/** Page, sidebar, nested logo and equation all start at MCID 0.
 * The integral is a vector path and its limits are marked MathML leaves. */
export function markedSections() {
  const form = (index, commands, nested = '') => stream('/Type /XObject /Subtype /Form /BBox [0 0 612 792] ' +
    (index ? '/StructParents ' + index : '') + ' /Resources << /Font << /F 3 0 R >> ' + nested + ' >>', data(commands));
  const struct = (role, parent, kid) => `<< /Type /StructElem /P ${parent} 0 R /S /${role} /Pg 5 0 R /K ${kid} >>`;
  const marked = (index, stream = 13) => `<< /Type /MCR /MCID ${index} /Stm ${stream} 0 R /Pg 5 0 R >>`;
  const main = '/H1 << /MCID 0 >> BDC ' + line(60, 715, 'An integral', 16, true) + ' EMC';
  return pdf([['q /Example Do Q', main, 'q /Sidebar Do Q']], undefined, {
    catalog: ' /StructTreeRoot 7 0 R /MarkInfo << /Marked true >>',
    xobjects: '/XObject << /Sidebar 12 0 R /Example 13 0 R >>',
    annotations: [' /StructParents 0'],
    extra: [
      '<< /Type /StructTreeRoot /K [8 0 R] /ParentTree << /Nums [0 [9 0 R] 1 [10 0 R] 2 [16 0 R 17 0 R 18 0 R 19 0 R 20 0 R 21 0 R]] >> >> >>',
      struct('Document', 7, '[9 0 R 10 0 R 11 0 R]'),
      struct('h1', 8, 0), struct('p', 8, marked(0, 12)), struct('Formula', 8, '14 0 R'),
      form(1, '/p << /MCID 0 >> BDC q /Logo Do Q EMC', '/XObject << /Logo 22 0 R >>'),
      form(2, [
        '/mo << /MCID 0 /ActualText <FEFF222B> >> BDC 1.1 w 235 568 m 246 558 234 608 245 600 c S EMC',
        ...['0', '1', 'x', 'd', 'x'].map((value, i) => `/${i < 2 ? 'mn' : 'mi'} << /MCID ${i + 1} >> BDC ` +
          (i < 2 ? line(245, 565 + i * 31, value, 7) : line(237 + i * 9, 580, value)) + ' EMC'),
      ].join('\n')),
      struct('math', 11, '[15 0 R 19 0 R 20 0 R 21 0 R]'), struct('msubsup', 14, '[16 0 R 17 0 R 18 0 R]'),
      struct('mo', 15, marked(0)), struct('mn', 15, marked(1)), struct('mn', 15, marked(2)),
      ...[3, 4, 5].map((id) => struct('mi', 14, marked(id))),
      form(0, '/text << /MCID 0 >> BDC ' + line(60, 650, 'An independent paragraph.') + ' EMC'),
    ],
  });
}

/** Tagged math with a Word attribute, compressed presentation MathML, a stale
 * formula and a compressed stream that exceeds the formula output budget. */
export function taggedEquations() {
  const rows = [[1, 2], [3, 4]].map((row) =>
    '<mtr>' + row.map((n) => `<mtd><mn>${n}</mn></mtd>`).join('') + '</mtr>').join('');
  const matrix = `<math><mtable>${rows}</mtable></math>`;
  const fraction = '<math><semantics><mfrac><mi mathvariant="bold">x</mi><mn>7</mn></mfrac>' +
    '<annotation encoding="application/x-tex">hidden text</annotation></semantics></math>';
  const stale = '<math><mi>unpublished</mi></math>';
  const oversized = '<math>' + ' '.repeat(35000) + '<mi mathvariant="bold">v</mi></math>';
  const body = [
    line(65, 700, 'Array and fraction', 20, true),
    [line(255, 650, '1'), line(285, 650, '2'), line(255, 620, '3'), line(285, 620, '4')].join('\n'),
    [line(270, 550, 'x', 11, true), '259 544 m 286 544 l S', line(270, 530, '7')].join('\n'),
    line(270, 475, 't'), line(270, 420, 'v'),
  ];
  const parts = body.map((_, i) => (9 + i) + ' 0 R').join(' ');
  const word = (xml) => ' /A << /O /MSFT_Office /MSFT_MathML (' + xml + ') >>';
  const file = (id) => ` /AF [<< /Type /Filespec /F (math.xml) /AFRelationship /Supplement /EF << /F ${id} 0 R >> >>]`;
  const attributes = ['', word(matrix), file(14), word(stale), file(15)];
  const commands = body.map((s, i) => `/${i ? 'Formula' : 'H1'} << /MCID ${i} >> BDC\n${s}\nEMC`);
  return pdf([commands], undefined, {
    catalog: ' /StructTreeRoot 7 0 R /MarkInfo << /Marked true >>',
    annotations: [' /StructParents 0'],
    extra: [
      `<< /Type /StructTreeRoot /K [8 0 R] /ParentTree << /Nums [0 [${parts}]] >> >>`,
      `<< /Type /StructElem /S /Document /P 7 0 R /K [${parts}] >>`,
      ...attributes.map((a, i) => `<< /Type /StructElem /P 8 0 R /Pg 5 0 R /S /${i ? 'Formula' : 'H1'} /K ${i}${a} >>`),
      ...[fraction, oversized].map((xml) => stream(
        '/Type /EmbeddedFile /Subtype /application#2Fmathml+xml /Filter /FlateDecode', deflateSync(data(xml)))),
    ],
  });
}

/** Text extraction and the pixels on this page disagree. Include a pending PDF redaction. */
export function coveredPdf(redaction = true) {
  return pdf([[
    line(60, 715, 'Public copy', 21, true),
    line(60, 665, 'Visible prose before the rectangles.'),
    line(60, 625, 'Covered account number 0123456'), '0 g 56 620 195 19 re f',
    '0 g 56 580 195 19 re f', 'q 1 g', line(60, 585, 'White letters on a black box'), 'Q',
    'q 1 g', line(60, 545, 'White letters on white paper'), 'Q',
    'q BT 3 Tr /F 11 Tf 60 505 Td (Invisible text layer) Tj ET Q',
    line(60, 465, 'Black letters on black box'), '0 g 56 460 195 19 re f',
    line(60, 425, 'Replaced reference 890'), '1 g 56 420 195 19 re f 0 g', line(60, 425, 'Visible correction'),
    line(60, 385, 'Keep these public words.'),
    ...(redaction ? [line(60, 345, 'Marked account 9876543')] : []),
    line(60, 305, 'Contact: 1234567890   visible suffix'), '0 g 102 300 65 19 re f',
    'q 0.8 0.9 1 rg 56 260 195 19 re f Q', line(60, 265, 'Visible text over a blue tint'),
    line(60, 225, 'Clipped rectangle'), 'q 40 220 9 23 re W n 56 220 195 19 re f Q',
    line(60, 185, 'Plain text at the end'),
  ]], null, redaction ? {
    annotations: [' /Annots [7 0 R]'],
    extra: ['<< /Type /Annot /Subtype /Redact /Rect [55 340 251 360] /QuadPoints [55 360 251 360 55 340 251 340] /Contents (private reason) /F 4 >>'],
  } : {});
}

/** Saved answers are separate from the page text. Only a subset belongs in a Markdown copy. */
export function formPdf() {
  const form = (value) => stream('/Type /XObject /Subtype /Form /BBox [0 0 16 16]', data(value));
  const field = (value) => stream('/Type /XObject /Subtype /Form /BBox [0 0 199 20] /Resources << /Font << /F 3 0 R >> >>',
    data(`0 0 199 20 re S BT /F 12 Tf 4 5 Td (${value}) Tj ET`));
  const widget = (y, id, fields, flags = 4) =>
    `<< /Type /Annot /Subtype /Widget /F ${flags} /P 5 0 R /T (private label ${id}) /Rect [206 ${y - 5} 405 ${y + 15}] ${fields} >>`;
  const widgets = [
    widget(665, 1, '/FT /Tx /V (Ana **Test**) /AP << /N 18 0 R >>'),
    widget(625, 2, '/FT /Ch /Ff 131072 /Opt [[(internal-north) (North)] [(internal-south) (South)]] /V (internal-south) /I [1] /AP << /N 19 0 R >>'),
    '<< /Type /Annot /Subtype /Widget /F 4 /FT /Btn /T (private label 3) /Rect [60 579 76 595] /P 5 0 R /AS /Yes /V /Yes /AP << /N << /Off 16 0 R /Yes 17 0 R >> >> >>',
    widget(545, 4, '/FT /Tx /Ff 8192 /V (test password)'),
    widget(505, 5, '/FT /Tx /Ff 4 /V (restricted value)'),
    widget(465, 6, '/FT /Tx /Ff 1048576 /V (private path)'),
    widget(425, 7, '/FT /Tx /V (invisible value)', 2),
    widget(385, 8, '/FT /Tx /V (no view value)', 32),
    widget(305, 9, '/FT /Tx /DV (private default)'),
  ];
  const fields = '[' + widgets.map((_, i) => (7 + i) + ' 0 R').join(' ') + ']';
  return pdf([[
    line(60, 715, 'Workshop registration', 21, true), line(60, 665, 'Your name'), line(60, 625, 'Meeting room'),
    line(85, 585, 'Bring materials'), line(60, 545, 'Access code'), line(60, 350, 'Thank you.'),
  ]], null, {
    catalog: ` /AcroForm << /Fields ${fields} /DA (/F 12 Tf 0 g) /DR << /Font << /F 3 0 R >> >> >>`,
    annotations: [' /Annots ' + fields],
    extra: [...widgets, form('0 0 16 16 re S'), form('0 0 16 16 re S 2 9 m 6 3 l 14 14 l S'),
      field('Ana **Test**'), field('North')],
  });
}

/** Simulate a PDF editor that rewrote the PDF, compressed its attachment and added review marks. */
export function reviewedPdf(source, unsupported = false) {
  const extra = [
    '<< /Type /Annot /Subtype /Highlight /Rect [60 646 102 660] /QuadPoints [60 660 102 660 60 646 102 646] /Contents (Verify price <img src=https://example.invalid/review>) /T (Private reviewer) >>',
    '<< /Type /Annot /Subtype /Text /Rect [45 610 65 630] /Contents (Hidden feedback) /F 2 >>',
    '<< /Type /Annot /Subtype /Text /Rect [45 570 65 590] /Contents (Non-viewable feedback) /F 32 >>',
    '<< /Type /Annot /Subtype /Text /Rect [45 642 65 662] /Contents (Missing from the attachment) >>',
  ];
  if (source) {
    extra.push('<< /Type /Filespec /F (liveprint.zip) /EF << /F 14 0 R >> >>');
    extra.push(unsupported ? stream('/Type /EmbeddedFile /Filter /ASCIIHexDecode', data(Buffer.from(source).toString('hex') + '>'))
      : stream('/Type /EmbeddedFile /Filter /FlateDecode', deflateSync(source)));
  }
  return pdf([
    [line(60, 698, 'Mercado de Málaga', 21, true), line(60, 650, 'Apricots'), line(178, 650, '19')],
    [line(60, 650, 'A relocated paragraph only printed on this copy.')],
  ], null, {
    catalog: source ? ' /Names << /EmbeddedFiles << /Names [(liveprint.zip) 13 0 R] >> >>' : '',
    annotations: [' /Annots [9 0 R 10 0 R 11 0 R]', ' /Annots [12 0 R]'], extra,
  });
}

export function foreignPdf() {
  const header = (page) => [line(60, 762, 'Monthly review', 9), line(300, 30, String(page), 9)];
  return pdf([
    [
      ...header(1), line(60, 694, 'Fresh produce in Málaga', 21, true),
      line(60, 650, 'A brief report on the market.'),
      ...['Product', 'Quantity', 'Price'].map((word, i) => line(60 + i * 115, 610, word, 11, true)),
      ...['Peaches', '12', '4.60'].map((word, i) => line(60 + i * 115, 591, word)),
      ...['Coffee', '4', '3.50'].map((word, i) => line(60 + i * 115, 572, word)),
      line(60, 512, '1. Buy fruit'), line(60, 493, '2. Pack a lunch'),
    ],
    [
      ...header(2),
      ...Array.from({ length: 5 }, (_, i) => [
        line(60, 682 - i * 15, `Left ${i + 1} opens with oranges and coffee.`),
        line(320, 682 - i * 15, `Right ${i + 1} continues with peaches.`),
      ]).flat(),
    ],
  ]);
}

export function scannedPdf(language = 'eng', hiddenLayer = false) {
  const canvas = createCanvas(1200, 1500);
  const g = canvas.getContext('2d');
  g.fillStyle = 'white';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = 'black';
  g.font = 'bold 50px "Liberation Sans", sans-serif';
  g.fillText(language === 'spa' ? 'Mercado de Málaga' : 'Village market', 100, 160);
  g.font = '38px "Liberation Sans", sans-serif';
  g.fillText(language === 'spa' ? 'Café, piñas y manzanas' : 'Fresh apples and oranges', 100, 260);
  g.fillText(language === 'spa' ? 'Miércoles por la mañana' : 'Wednesday morning at ten', 100, 330);
  const layer = hiddenLayer === 'stamp' ? line(400, 743, 'Received yesterday') :
    hiddenLayer ? 'BT /F 11 Tf 3 Tr 120 620 Td (Unrelated hidden text layer) Tj ET' : '';
  return pdf([['q 612 0 0 765 0 20 cm /Im Do Q', layer]], canvas.toBuffer('image/jpeg', 94));
}

/** The page is upright according to the PDF. Only the text inside its photograph is rotated. */
export function photographedPdf(degrees, faint = false, quality = 84) {
  const canvas = createCanvas(1200, 1500);
  const g = canvas.getContext('2d');
  const color = g.createLinearGradient(0, 0, canvas.width, canvas.height);
  color.addColorStop(0, faint ? '#aaa9a1' : '#f3f2ef');
  color.addColorStop(1, '#fff');
  g.fillStyle = color;
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.translate(600, 750);
  g.rotate(degrees * Math.PI / 180);
  g.fillStyle = faint ? '#878580' : '#181714';
  g.font = 'bold 42px "Liberation Sans", sans-serif';
  g.fillText('Harbour office', -400, -350);
  g.font = '32px "Liberation Sans", sans-serif';
  [
    'These records are for the coming season.',
    'We keep the charts near the front desk.',
    'The blue folder contains the new timetable.',
    'Open every Thursday from nine until noon.',
    'Return borrowed books to the library.',
    'Visitors can request a copy of the report.',
  ].forEach((line, i) => g.fillText(line, -400, -235 + 53 * i));
  g.fillText('Reference 72845', -400, 208);
  return photoPage(canvas.toBuffer('image/jpeg', quality));
}

export function photoPage(jpeg) {
  return pdf([['q 612 0 0 765 0 20 cm /Im Do Q']], jpeg);
}

/** A framed, two-panel color illustration on the same scan as ordinary printed text. */
export function illustratedPhoto(angle = 0) {
  const canvas = createCanvas(1200, 1500);
  const g = canvas.getContext('2d');
  g.fillStyle = '#fcfbf7';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.translate(600, 750);
  g.rotate(angle * Math.PI / 180);
  g.fillStyle = '#171719';
  g.font = 'bold 61px "Liberation Sans", sans-serif';
  g.fillText('The harbor at sunset', -472, -554);
  g.font = '38px "Liberation Sans", sans-serif';
  g.fillText('The last ship was leaving the port.', -470, -453);
  g.fillText('From the hill we could see the lighthouse.', -470, -393);
  for (const [i, offset] of [-470, 5].entries()) {
    g.save();
    g.translate(offset, -264);
    g.fillStyle = i ? '#ed8858' : '#407bc2';
    g.fillRect(0, 0, 465, 412);
    g.fillStyle = '#ffd36e';
    g.beginPath();
    g.arc(i ? 143 : 306, i ? 205 : 144, 64, 0, 2 * Math.PI);
    g.fill();
    g.fillStyle = '#162d4d';
    g.fillRect(0, 300, 465, 112);
    for (let j = 0; j < 5; j++) {
      g.fillStyle = i ? '#e5c7a6' : '#78bee6';
      for (let k = 0; k < 5; k++) g.fillRect(12 + k * 91 + (j % 2) * 24, 317 + j * 18, 30 + 8 * Math.cos(k), 3);
    }
    g.fillStyle = '#fbf7ec';
    g.beginPath();
    const x = i ? 320 : 117;
    g.moveTo(x, 116);
    g.lineTo(x + 24, 289);
    g.lineTo(x - 25, 289);
    g.closePath();
    g.fill();
    g.fillStyle = '#22334a';
    g.fillRect(x - 25, 95, 50, 26);
    g.fillRect(x - 45, 271, 92, 40);
    g.lineWidth = 6;
    g.strokeStyle = '#18223d';
    g.strokeRect(0, 0, 465, 412);
    g.restore();
  }
  g.fillText('Our fishing boats had already returned.', -470, 287);
  g.fillText('Tomorrow they will sail again at dawn.', -470, 347);
  g.fillText('Filed on 10 May 2026', -470, 517);
  return canvas.toBuffer('image/jpeg', 92);
}

/** Unaligned text above the table, a wrapped label, empty description and narrow quantities.
 * The invoice is an actual JPEG, with no text layer, PDF lines or hint for the extractor. */
export function invoicePhoto(angle = 0, rule = 2) {
  const canvas = createCanvas(1200, 1500);
  const g = canvas.getContext('2d');
  g.fillStyle = 'white';
  g.fillRect(0, 0, 1200, 1500);
  g.translate(600, 750);
  g.rotate(angle * Math.PI / 180);
  g.translate(-600, -750);
  const label = (value, x, y, bold = false, size = 28) => {
    g.fillStyle = '#171821';
    g.font = `${bold ? 'bold ' : ''}${size}px "Liberation Sans", sans-serif`;
    g.fillText(value, x, y);
  };
  label('Order confirmation', 82, 146, true, 49);
  label('Harbour Stores', 82, 232, true, 32);
  label('10 Market Street', 82, 287);
  label('Brighton', 82, 335);
  label('Invoice 10482', 875, 233);
  label('12 July 2025', 875, 284);
  const rows = [
    ['Product', 'Description', 'Units', 'Amount'],
    ['Coffee', 'Dark roast\nfrom Colombia', '12', '42.00'],
    ['Peaches', '', '10', '12.50'],
    ['Bread', 'Wholemeal', '2', '4.90'],
    ['Tea', 'Green', '7', '11.20'],
    ['Butter', 'Salted', '3', '6.60'],
    ['Total', '', '34', '77.20'],
  ];
  const xs = [82, 392, 731, 886, 1118];
  let y = 460;
  const ys = [y];
  rows.forEach((cols, i) => {
    cols.forEach((col, j) => col.split('\n').forEach((part, k) =>
      label(part, xs[j] + 15, y + 46 + 35 * k, i === 0 || i === 6)));
    y += i === 1 ? 116 : 72;
    ys.push(y);
  });
  if (rule) {
    g.lineWidth = rule;
    g.strokeStyle = '#303030';
    for (const bar of ys) { g.beginPath(); g.moveTo(xs[0], bar); g.lineTo(xs.at(-1), bar); g.stroke(); }
    for (const edge of xs) { g.beginPath(); g.moveTo(edge, ys[0]); g.lineTo(edge, y); g.stroke(); }
  }
  label('Amounts include tax.', 82, y + 85);
  label('Return the signed copy to the office.', 82, y + 143);
  return canvas.toBuffer('image/jpeg', 91);
}

/** A ruled price sheet with an intentionally blank cell, a wrapped label, a raised note and a running folio. */
export function priceSheet() {
  const box = (x, y) => `${x} ${y} 140 40 re S`;
  return pdf([[
    line(60, 725, 'Precios de enero', 18, true),
    '0.5 w',
    ...[620, 580, 540, 500].flatMap((y) => [60, 200, 340].map((x) => box(x, y))),
    ...['Product', 'Description', 'Cost'].map((s, i) => line(67 + 140 * i, 633, s, 11, true)),
    line(67, 603, 'Coffee'), line(207, 605, 'Dark roast'), line(207, 591, 'from Colombia'), line(347, 603, '3.50'),
    line(67, 563, 'Peaches'), line(347, 563, '4.60'),
    line(67, 523, 'Tea'), line(207, 523, 'Green'), line(347, 523, '1.20'),
    line(60, 459, 'All prices include tax.'), line(161, 463, '1', 7),
    line(60, 74, '1. Válido en toda España.', 9), line(288, 30, '1', 9),
  ]]);
}

/** Different baseline grids prevent a reader from assuming a gutter will be visible between aligned rows. */
export function newsletter() {
  const paragraph = (label, x, from, step) => Array.from({ length: 5 }, (_, i) =>
    line(x, from - i * step, `${label} ${i + 1} has a short line.`));
  return pdf([[
    line(88, 713, 'A newspaper that spans three columns of regional news', 18, true),
    ...paragraph('East', 426, 671, 14), ...paragraph('West', 50, 666, 15), ...paragraph('Middle', 236, 674, 15.6),
    line(164, 540, 'A separate full-width section continues below.', 14, true),
    ...paragraph('Left', 62, 497, 15), ...paragraph('Right', 340, 490, 15),
  ]]);
}
/** A small chart built of painted paths and live text. The labels belong in the diagram, the caption does not. */
export function illustratedReport() {
  const values = [32, 63, 47, 105, 71, 84];
  return pdf([[
    line(65, 712, 'Six months in the market', 18, true),
    line(65, 664, 'These are sales for the first half of the year.'),
    '0.5 w 92 468 m 511 468 l S 92 468 m 92 598 l S',
    ...values.flatMap((value, i) => [
      `q 0.1 0.4 0.6 rg ${114 + 65 * i} 468 40 ${value} re f Q`,
      line(127 + 65 * i, 476 + value, String(value), 9),
      line(125 + 65 * i, 453, ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'][i], 9),
    ]),
    '65 432 m 535 432 l S', line(65, 416, 'Figure 1. Monthly sales by volume.', 11, true),
    line(65, 370, 'April led the period.'),
  ]]);
}

/** Different occurrences of the same words, reversed comment IDs, a table, an accepted revision,
 * a reference without a range, an unreferenced comment and private reviewer details. */
export function commentedWord() {
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const rels = (type, target) => Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="rel" Type="${office}/${type}" Target="${target}"/></Relationships>`);
  const ref = (id) => `<w:r><w:commentReference w:id="${id}"/></w:r>`;
  const marked = (id, value) => `<w:commentRangeStart w:id="${id}"/><w:r><w:rPr><w:b/></w:rPr><w:t>${value}</w:t></w:r>
    <w:commentRangeEnd w:id="${id}"/>${ref(id)}`;
  const run = (text) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
  const cell = (content) => `<w:tc><w:p>${content}</w:p></w:tc>`;
  const messages = ['Change the second month to May.', 'Is April confirmed?', 'Confirm &lt;em&gt;cost&lt;/em&gt;.', 'Check the date.', 'Unpublished'];
  const notes = messages.map((message, id) => `<w:comment w:id="${id}" w:author="Private reviewer">
    <w:p>${run(message)}<w:r><w:rPr><w:vanish/></w:rPr><w:t>Hidden text</w:t></w:r>
    <w:del>${run('Gone')}</w:del><w:r><w:instrText>URL https://private.invalid</w:instrText></w:r></w:p></w:comment>`).join('');
  return Buffer.from(zipSync({
    '[Content_Types].xml': Buffer.from(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/feedback.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>`),
    '_rels/.rels': rels('officeDocument', 'word/document.xml'),
    'word/_rels/document.xml.rels': rels('comments', 'feedback.xml'),
    'word/document.xml': Buffer.from(`<w:document ${ns}><w:body>
      <w:p>${run('Orders in ')}${marked(1, 'April')}${run(' arrived. Orders in ')}${marked(0, 'April')}${run(' were late.')}</w:p>
      <w:tbl><w:tr>${cell(run('Fruit'))}${cell(run('Cost'))}</w:tr>
        <w:tr>${cell(run('Apples'))}${cell(marked(2, '20.00'))}</w:tr></w:tbl>
      <w:p>${run('Contact ')}<w:del>${run('Retired account')}</w:del><w:ins>${run('Support')}</w:ins>${run(' by Friday.')}${ref(3)}</w:p>
    </w:body></w:document>`),
    'word/feedback.xml': Buffer.from(`<w:comments ${ns}>${notes}</w:comments>`),
  }));
}

/** A letter with dormant stationery, a logo scoped to a header and a repeated body phrase under review. */
export function letterWord({ first = true, even = false, settings = true } = {}) {
  const pkg = unzipSync(commentedWord());
  const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const ns = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${r}"`;
  const rel = (id, type, path) => `<Relationship Id="${id}" Type="${r}/${type}" Target="${path}"/>`;
  const add = (path, tag, xml) => {
    pkg[path] = Buffer.from(Buffer.from(pkg[path]).toString().replace(`</${tag}>`, xml + `</${tag}>`));
  };
  const entry = (type, variant, id) => `<w:${type}Reference w:type="${variant}" r:id="${id}"/>`;
  const p = (t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
  const cell = (text) => `<w:tc>${p(text)}</w:tc>`;
  const field = `<w:fldSimple w:instr=" PAGE "><w:r><w:t>3</w:t></w:r></w:fldSimple>`;
  const image = swatches().toBuffer('image/png');
  add('word/document.xml', 'w:body', `<w:sectPr xmlns:r="${r}">
    ${entry('header', 'first', 'logo')}${entry('header', 'default', 'repeat')}${entry('header', 'even', 'even')}
    ${entry('footer', 'first', 'address')}${entry('footer', 'default', 'folio')}
    <w:titlePg w:val="${first}"/></w:sectPr>`);
  add('word/_rels/document.xml.rels', 'Relationships', [
    rel('logo', 'header', 'top.xml'), rel('repeat', 'header', 'other.xml'), rel('even', 'header', 'left.xml'),
    rel('folio', 'footer', 'bottom.xml'), rel('address', 'footer', 'contact.xml'),
    rel('prefs', 'settings', 'settings.xml'), rel('unused', 'header', 'private.xml'),
  ].join(''));
  if (settings) pkg['word/settings.xml'] = Buffer.from(`<w:settings ${ns}><w:evenAndOddHeaders w:val="${even}"/></w:settings>`);
  pkg['word/top.xml'] = Buffer.from(`<w:hdr ${ns} xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
    <w:p><w:r><w:drawing><a:blip r:embed="logo"/></w:drawing></w:r><w:r><w:t>Market</w:t></w:r>
    <w:r><w:rPr><w:vanish/></w:rPr><w:t>Internal</w:t></w:r></w:p>
    <w:tbl><w:tr>${cell('Number')}${cell('Office')}</w:tr><w:tr>${cell('A-2026')}${cell('Córdoba')}</w:tr></w:tbl>
    </w:hdr>`);
  pkg['word/_rels/top.xml.rels'] = Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    ${rel('logo', 'image', 'media/letter.png')}</Relationships>`);
  pkg['word/media/letter.png'] = image;
  pkg['word/other.xml'] = Buffer.from(`<w:hdr ${ns}>${p('Continuation')}</w:hdr>`);
  pkg['word/left.xml'] = Buffer.from(`<w:hdr ${ns}>${p('Terms')}</w:hdr>`);
  pkg['word/private.xml'] = Buffer.from(`<w:hdr ${ns}>${p('Previous recipient')}</w:hdr>`);
  pkg['word/contact.xml'] = Buffer.from(`<w:ftr ${ns}>${p('Call 555 0111')}</w:ftr>`);
  pkg['word/bottom.xml'] = Buffer.from(`<w:ftr ${ns}><w:p><w:r><w:t>Página </w:t></w:r>${field}</w:p></w:ftr>`);
  return Buffer.from(zipSync(pkg));
}
