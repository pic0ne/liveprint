// Change only the image and frame coordinates in the actual packages produced by the editor.
import assert from 'node:assert/strict';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { unzipSync, zipSync } from 'fflate';
import { privatePhoto, privateRaster } from './document-fixtures.mjs';

const colors = ['#fa0f00', '#117733', '#0223ae', '#e8b52d'];

export async function checkPhotos({ drop, nameIs, done, download, click, editable, attachments, pick, button, more }) {
  const pictures = ['jpeg', 'png', 'webp'].flatMap((format) => Array.from({ length: 8 }, (_, i) => ({
    name: `camera-${i + 1}.${format}`, type: 'image/' + format,
    buffer: format === 'jpeg' ? privatePhoto(i + 1, i % 2 === 0) : privateRaster(format, i + 1),
  })));
  const md = pictures.map(({ name }) => `![Picture](${name})`).join('\n\n');
  await drop([{ name: 'Photos.md', type: 'text/markdown', buffer: Buffer.from(md) }, ...pictures]);
  await nameIs('Photos.md');
  await done();
  const ordinary = await download(() => click('download-pdf'));
  assert.ok(!ordinary.buffer.includes('unpublished'));
  const counterpart = await editable();
  const source = unzipSync((await attachments(counterpart.buffer)).get('liveprint.zip'));
  for (const { name, buffer } of pictures) assert.ok(buffer.equals(source[name]));
  await pick('Photos back.pdf', counterpart.buffer);
  await button('Open source');
  await nameIs('Photos back.md');
  await done();
  const next = await download(() => click('download-pdf'));
  assert.ok(!next.buffer.includes('unpublished'));
  await more('docx');
  const word = unzipSync((await download(() => button('Download Word'))).buffer);
  // Office readers can ignore EXIF orientation. Read the actual media pixels in layout order.
  const order = ['0123', '1032', '3210', '2301', '0213', '2031', '3120', '1302'];
  for (const [i, { name }] of pictures.entries()) {
    const path = `word/media/image${i + 1}.${i ? 'png' : 'jpg'}`;
    const bytes = Buffer.from(word[path]);
    assert.ok(!bytes.includes('unpublished'));
    const image = await loadImage(bytes);
    assert.deepEqual([image.width, image.height], i % 8 >= 4 ? [80, 120] : [120, 80], name);
    const ctx = createCanvas(image.width, image.height).getContext('2d');
    ctx.drawImage(image, 0, 0);
    const actual = [0, 1, 2, 3].map((n) => {
      const [r, g, b] = ctx.getImageData(image.width * (n % 2 ? 0.75 : 0.25), image.height * (n > 1 ? 0.75 : 0.25), 1, 1).data;
      return b > 200 ? 2 : r > 200 && g > 200 ? 3 : r > 200 ? 0 : g > 100 ? 1 : -1;
    }).join('');
    assert.equal(actual, order[i % 8], name);
  }
}

function quadrants() {
  const canvas = createCanvas(192, 192);
  const c = canvas.getContext('2d');
  colors.forEach((color, i) => {
    c.fillStyle = color;
    c.fillRect(i % 2 * 96, (i >> 1) * 96, 96, 96);
  });
  return canvas.toBuffer('image/png');
}

export async function checkPictures({ pick, button, nameIs, text, original, more, download }, word, odt) {
  const png = quadrants();
  const doc = Buffer.from(word['word/document.xml']).toString();
  const frame = doc.match(/<w:r><w:drawing>[\s\S]+?<\/w:drawing><\/w:r>/)[0];
  const changed = (attrs) => frame.replace('<a:stretch>', `<a:srcRect ${attrs}/><a:stretch>`);
  const blue = changed('l="0" r="50000" t="50000"');
  const green = changed('l="50%" b="50%"');
  const turn = frame.replace('<a:xfrm>', '<a:xfrm rot="5400000">');
  const invalid = changed('l="100000"');
  const docx = Buffer.from(zipSync({ ...word, 'word/media/image1.png': png,
    'word/document.xml': Buffer.from(doc.replace(frame, blue + green + turn + invalid)) }));
  const odf = Buffer.from(odt['content.xml']).toString()
    .replace(/draw:style-name="Inline"(?= draw:name="Picture\d+")/, 'draw:style-name="Cut"')
    .replace('</office:automatic-styles>', '<style:style style:name="Cut" style:family="graphic"><style:graphic-properties fo:clip="rect(1in, 1in, 0in, 0in)"/></style:style></office:automatic-styles>');
  const writer = Buffer.from(zipSync({ ...odt, 'Pictures/image1.png': png, 'content.xml': Buffer.from(odf) }));
  const src = `src="data:image/png;base64,${png.toString('base64')}"`;
  const html = Buffer.from(`<p>Clips</p><span style="display:inline-block;overflow:hidden;width:96px;height:96px">
    <img ${src} style="width:192px;height:192px;margin-left:-96px;margin-top:0px;transform:rotate(0rad) translateZ(0px)"></span>
    <p><img ${src} width="192" height="192" style="clip-path:inset(50% 50% 0 0)"></p>
    <p><img ${src} width="96" height="192" style="object-fit:cover;object-position:right center"></p>`);
  const rtf = Buffer.from(String.raw`{\rtf1 Two views\par{\pict\pngblip\picwgoal2880\pichgoal2880\piccropl1440\piccropb1440 ${png.toString('hex')}}
    \par{\shp{\*\shpinst\shpleft0\shptop0\shpright1440\shpbottom1440{\sp{\sn shapeType}{\sv 75}}{\sp{\sn cropFromTop}{\sv 32768}}{\sp{\sn cropFromRight}{\sv 32768}}{\sp{\sn pib}{\sv {\pict\pngblip ${png.toString('hex')}}}}}}}`);
  for (const [ext, file, expected] of [
    ['docx', docx, ['2222', '1111', '2031']], ['odt', writer, ['2222']],
    ['html', html, ['1111', '2222', '1133']], ['rtf', rtf, ['1111', '2222']],
  ]) {
    await pick('Clip.' + ext, file, 'application/octet-stream');
    await button('Open Markdown copy');
    await nameIs('Clip.md');
    await original(file);
    const paths = [...(await text()).matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((m) => m[1]);
    assert.equal(paths.length, expected.length, ext + ' pictures');
    await more('zip');
    const copy = unzipSync((await download(() => button('Download ZIP'))).buffer);
    assert.deepEqual(Object.keys(copy).filter((path) => path.endsWith('.png')).sort(), [...paths].sort());
    for (const [index, path] of paths.entries()) {
      const image = await loadImage(Buffer.from(copy[path]));
      const ctx = createCanvas(image.width, image.height).getContext('2d');
      ctx.drawImage(image, 0, 0);
      // Sample all four quadrants, and every pixel in crops that should be a single solid color.
      const pixels = Buffer.from(ctx.getImageData(0, 0, image.width, image.height).data);
      const samples = expected[index];
      const rgba = (which) => Buffer.from(colors[which].slice(1) + 'ff', 'hex');
      if (new Set(samples).size === 1) {
        assert.equal(image.width, 96, ext + ' crop width');
        assert.equal(image.height, 96, ext + ' crop height');
        assert.ok(Buffer.alloc(pixels.length, rgba(samples[0])).equals(pixels), ext + ' exposed a hidden pixel');
      } else {
        for (let i = 0; i < 4; i++) {
          const pixel = (i >> 1 ? 3 : 1) * image.height / 4 * image.width + (i % 2 ? 3 : 1) * image.width / 4;
          assert.deepEqual(pixels.subarray(4 * pixel, 4 * pixel + 4), rgba(samples[i]));
        }
      }
    }
  }
}
