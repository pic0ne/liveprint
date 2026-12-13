import { expect, test } from 'vitest';
import { documentLicenses } from '../build/notices';
import { precacheFiles } from '../build/serviceWorker';

test('ships notices for the editor, workers, parsers, math font and recognition data', () => {
  const notices = documentLicenses();
  for (const label of [
    '@codemirror/view@', '@lezer/common@', '@myriaddreamin/typst-ts-web-compiler@',
    '@myriaddreamin/typst-ts-renderer@', 'pdfjs-dist/standard_fonts/LICENSE_FOXIT',
    'saxes@', '@fontsource/stix-two-math@', 'Tesseract traineddata',
  ]) expect(notices).toContain(label);
  expect(notices).not.toContain('@napi-rs/canvas');
});

test('precaches document readers but defers extra fonts and the OCR engine and models until first use', () => {
  const built = [
    'sw.js',
    'index.html',
    'manifest.webmanifest',
    'assets/index-abc.js',
    'assets/reader-abc.js',
    'ocr/engine.wasm',
    'ocr/eng.gz',
    'assets/typst_ts_web_compiler_bg-def.wasm',
    'fonts/LibertinusSerif-Regular.otf',
    'fonts/NewCM10-Regular.otf',
    'fonts/IBMPlex-LICENSE.txt',
    'fonts/Typst-assets-NOTICE.txt',
    'fonts/NotoCJK-LICENSE.txt',
    'fonts/NotoSansJP-Regular.otf',
    'fonts/NewCMMath-Regular.otf',
    'packages/mitex-0.2.6.tar.gz',
  ];
  expect(precacheFiles(built)).toEqual([
    'assets/index-abc.js',
    'assets/reader-abc.js',
    'assets/typst_ts_web_compiler_bg-def.wasm',
    'fonts/IBMPlex-LICENSE.txt',
    'fonts/LibertinusSerif-Regular.otf',
    'fonts/NewCMMath-Regular.otf',
    'fonts/NotoCJK-LICENSE.txt',
    'fonts/Typst-assets-NOTICE.txt',
    'index.html',
    'manifest.webmanifest',
    'packages/mitex-0.2.6.tar.gz',
  ]);
});
