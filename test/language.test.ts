import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { readEpub } from '../src/interop/epub/read';
import { bookDetails, writeEpub } from '../src/interop/epub/write';
import { readHtml } from '../src/interop/html/read';
import { writeHtml } from '../src/interop/html/write';
import { readDocumentLanguage } from '../src/interop/language';
import { decode, encode } from '../src/interop/limits';
import { readOdt } from '../src/interop/odt/read';
import { writeOdt } from '../src/interop/odt/write';
import { publish } from '../src/interop/publish';
import { CORE, DC } from '../src/interop/tree';
import { readWord } from '../src/interop/word/read';
import { writeWord } from '../src/interop/word/write';
import { Archive, archive } from '../src/interop/zip';
import { FontFiles } from '../src/worker/fonts';
import { scriptFonts, scriptMatch, unicodeCoverage } from '../src/worker/scriptFonts';

const settings = { theme: 'book', paper: 'a4', margins: 'normal' } as const;

test.each([['es-ES', 'Índice'], ['zh-Hant-HK', '目錄'], ['ar-EG', 'المحتويات']])(
  'the document language %s reaches native styles and metadata and survives reopening', async (language, heading) => {
    const text = `---\ntitle: One\nlang: ${language}\n---\n\n[[toc]]\n\n# Two\n\nThree.\n`;
    const pub = await publish({ text, settings, images: new Map() });
    const docx = new Archive(await writeWord(pub, settings));
    const odt = new Archive(writeOdt(pub, settings));
    const html = decode(writeHtml(pub, settings));
    const epub = new Archive(writeEpub(pub, bookDetails(pub.doc)));
    const o = decode(await odt.read('styles.xml', 100_000));
    const w = decode(await docx.read('word/styles.xml', 100_000));
    expect(o).toContain(`style:rfc-language-tag="${language}"`);
    expect(w).toContain(`w:lang w:val="${language}"`);
    if (language === 'zh-Hant-HK') {
      expect(w).toContain('w:eastAsia="zh-Hant-HK"');
      expect(o).toContain('style:script-asian="Hant"');
    } else if (language === 'ar-EG') {
      expect(w).toContain('w:bidi="ar-EG"');
      expect(o).toContain('style:country-complex="EG"');
    }
    expect(decode(await odt.read('content.xml', 100_000))).toContain(heading);
    expect(html).toContain(`aria-label="${heading}"`);
    for (const copy of [await readWord(docx), await readOdt(odt), await readHtml(html), await readEpub(epub)]) {
      expect(copy.text).toBe(text);
    }
  },
);

test('accepts a single valid language tag only, never private subtags, unrelated fields or nested text', async () => {
  const language = (value: string) => {
    const body = `<cp:coreProperties xmlns:cp="${CORE}" xmlns:dc="${DC}"><dc:creator>Private</dc:creator>${value}</cp:coreProperties>`;
    return readDocumentLanguage(new Archive(archive(new Map([['props.xml', encode(body)]]))), 'props.xml');
  };
  expect(await language('<dc:language>fr-ca</dc:language>')).toBe('fr-CA');
  for (const data of ['<dc:language>fr-x-private</dc:language>', '<dc:language><dc:title>fr</dc:title></dc:language>',
    '<dc:language>es</dc:language><dc:language>it</dc:language>', '<dc:language>ar', '<dc:title>es</dc:title>']) {
    expect(await language(data)).toBeUndefined();
  }
});

test('choose the correct regional glyph for shared Han characters and include fallback only for missing glyphs', async () => {
  const fonts = new FontFiles(async (path) => readFileSync('node_modules/@betteroffice/fonts-cjk/assets/' + path.split('/').pop()));
  const wanted = (body: string, tag: string) => scriptFonts(body, tag, fonts, new Set());
  const common = '骨 雨 夏 金';
  for (const [tag, region] of [['ko-KR', 'KR'], ['ja', 'JP'], ['zh-TW', 'TC'], ['zh-Hant-HK', 'TC'], ['zh-CN', 'SC']] as const) {
    const face = wanted(common, tag)[0]!;
    expect(face.path).toContain('NotoSans' + region);
    await fonts.load([face.path]);
    expect(wanted(common, tag)).toHaveLength(1);
    expect(scriptMatch(face, fonts)(common)).toBe(true);
    const bytes = fonts.bytes([face.path])[0]!;
    expect(unicodeCoverage(bytes)).toBe(unicodeCoverage(bytes));
    expect(unicodeCoverage(bytes.slice(0, 60))).toBeUndefined();
  }
  const both = wanted('骨辺', 'ko-KR');
  expect(both.map((face) => face.script)).toEqual(['Korean', 'Han']);
  expect(scriptMatch(both[0]!, fonts)('辺')).toBe(false);
  expect(scriptMatch(both[1]!, fonts)('辺')).toBe(true);
  expect(wanted('[[toc]]\n\n# 1', 'hi')[0]?.script).toBe('Devanagari');
  expect(wanted('# 1', 'hi')).toEqual([]);
});
