import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { detect } from '../src/interop/detect';
import { encode } from '../src/interop/limits';
import { readRtf } from '../src/interop/rtf/read';

const png = readFileSync('public/icon-192.png');
const rtf = (content: string) => String.raw`{\rtf1\ansi\ansicpg1252 ${content}}`;
const bytes = (content: string) => new Uint8Array(Buffer.from(rtf(content), 'latin1'));

describe('rich text interchange', () => {
  test('sniff real RTF including mislabelled files, refuse text with a misleading extension', () => {
    expect(detect({ name: 'recap.doc', type: 'text/plain' }, bytes('recap'))).toBe('rtf');
    expect(detect({ name: 'recap.md', type: 'text/plain' }, encode('# Normal {content}'))).toBe('markdown');
    expect(() => detect({ name: 'recap.rtf', type: 'text/plain' }, encode('bad'))).toThrow(/damaged/);
  });
  test('literal bytes, escaped multibyte font charsets, scoped fallback, Unicode pairs and upright destinations', async () => {
    const raw = bytes(String.raw`{\fonttbl{\f0\fcharset0 Arial;}{\f1\fcharset204 Arial;}{\f2\fcharset128 MS;}}
      Café \'80 {\f1 \'cf\'f0\'e8\'e2\'e5\'f2} {\f2 \'93\'fa\'96\'7b} {\uc2\u937\'3f?} \u-10179?\u-8704?
      {\upr{old}{\*\ud new}} \{one\} \\ \u225\'e1`.replace(/\n\s*/g, ''));
    expect((await readRtf(raw)).text).toBe('Café € Привет 日本 Ω 😀new {one} \\\\ á\n');
  });
  test('paragraph style names, list destinations, code, true footnotes, fields and document settings', async () => {
    const { text, settings } = await readRtf(rtf(String.raw`{\stylesheet{\s1 Heading 1;}{\s2 Title;}{\s3 Quote;}{\s5 Source Code (js);}}
      \paperw12240\margl1000\pard\s2 Test\par\pard\s1\b Heading\b0\par
      \pard Text {\b bold {\i emphasis}}, {\strike old}.
      {\field{\*\fldinst HYPERLINK "https://example.org/a"}{\fldrslt link}}{\super\chftn{\*\footnote \chftn\pard A {\i note}.}}\par
      \pard{\listtext 3.\tab}\ls1\ilvl0 Item\par
      \pard{\listtext \bullet\tab}\ls2\ilvl1 Nested\par
      \pard{\listtext 4.\tab}\ls1\ilvl0 Next\par
      \pard\s3 A quote\par\pard\s5 print(1)\par\pard\s5 print(2)\par
      \pard [x] Done\par\pard [\~] Next\par`.replace(/\n\s*/g, '')));
    expect(settings).toEqual({ theme: 'book', paper: 'us-letter', margins: 'narrow' });
    expect(text).toBe('---\ntitle: Test\n---\n\n# Heading\n\nText **bold *emphasis***, ~~old~~.[link](https://example.org/a)[^1]\n\n' +
      '3. Item\n   - Nested\n4. Next\n\n> A quote\n\n```js\nprint(1)\nprint(2)\n```\n\n- [x] Done\n- [ ] Next\n\n[^1]: A *note*.\n');
  });
  test('Pandoc tab-separated list markers and table cells terminated inside nested groups', async () => {
    const { text } = await readRtf(rtf(String.raw`{\pard\li360 1.\tx360\tab First\par}
      {\pard\li720\endash \tx360\tab Nested\par}{\pard\li360 2.\tx360\tab Last\par}
      {\trowd{\pard\intbl Item\par}\cell{\pard\intbl\qr Price\par}\cell\row}
      {\trowd{\pard\intbl Tea\par}\cell{\pard\intbl\qr 9\par}\cell\row}`.replace(/\n\s*/g, '')));
    expect(text).toBe('1. First\n   - Nested\n2. Last\n\n| Item | Price |\n| --- | ---: |\n| Tea | 9 |\n');
  });
  test('native math supersedes its preview and a second fallback without duplicating either image', async () => {
    const { text, images, notes } = await readRtf(rtf(String.raw`\pard Energy {\mmath {\*\moMath {\mr E}{\mr =}{\mr m}{\msSup {\me {\mr c}}{\msup {\mr 2}}}}{\mmathPict {\*\shppict{\pict\pngblip 0000}}{\nonshppict{\pict\wmetafile8 0000}}}}.\par
      \pard{\mmath {\*\moMath {\mf {\mnum {\mr 1}}{\mden {\mrad {\me {\mr x}}}}}}}\par`));
    expect(text).toBe('Energy $E=mc^{2}$.\n\n$$\\frac{1}{\\sqrt{x}}$$\n');
    expect(images.size).toBe(0);
    expect(notes).toEqual([]);
  });
  test('hex pictures with descriptions, binary payloads including braces, alternate previews and malformed data', async () => {
    const src = bytes(String.raw`{\*\shppict{\pict{\*\picprop{\sp{\sn wzDescription}{\sv City}}}\pngblip ${png.toString('hex')}}}{\nonshppict{\pict\wmetafile8 1234}}\par
      {\pict\pngblip\bin${png.length} ${png.toString('latin1')}}\par{\pict\jpegblip 111}`);
    const { text, images, notes } = await readRtf(src);
    expect(text).toContain('![City](image-1.png)');
    expect(text).toContain('![](image-2.png)');
    expect(images.size).toBe(2);
    for (const image of images.values()) expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
    expect(notes[0]).toMatch(/images/);
  });
  test('no hidden revisions, risky fields, other destinations or embedded object data escape into Markdown', async () => {
    const { text, notes } = await readRtf(rtf(String.raw`{\info{\author Secret}}{\header Secret}{\object{\*\objdata abc}{\result Secret}}
      \pard Safe{\v Secret}{\deleted Secret}{\*\other Secret}{\annotation Secret}{\field{\*\fldinst HYPERLINK "file:///Secret"}{\fldrslt label}}
      {\field{\*\fldinst INCLUDEPICTURE "http://Secret"}}{\*\htmltag1 <script>Secret</script>}\par`.replace(/\n\s*/g, '')));
    expect(text).toBe('Safelabel\n');
    expect(notes.length).toBeGreaterThanOrEqual(2);
  });
  test.each(['{\\rtf1 Text', '{\\rtf1 Text}}', '{\\rtf1 \\bin5 XYZ}', '{\\rtf1\\uc700 word}', "{\\rtf1 \\'eg}", '{\\rtf1' + '{'.repeat(100)])(
    'reject invalid group, byte and size boundaries', async (value) => {
      await expect(readRtf(value)).rejects.toThrow(/damaged|complex/);
    },
  );
});

test('RTF range comments exclude hidden text, destinations, author and deleted content, and never ride along on paste', async () => {
  const input = bytes(String.raw`See {\*\atrfstart 7}{\b update}{\*\atrfend 7}
    {\*\atnauthor Private}\chatn{\*\annotation{\*\atnref 7}{\*\atndate 123}Amend {\b here}{\v hidden}{\deleted lost}{\pict Private}.}`);
  const { text, comments } = await readRtf(input);
  expect(text.trim()).toBe('See **update**');
  expect(comments).toEqual([{ message: 'Amend here.', offset: 6 }]);
  expect((await readRtf(input, { clipboard: true })).comments).toBeUndefined();
});
