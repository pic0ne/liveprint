import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import type { Plugin } from 'vite';
import { MODELS } from '../src/interop/ocr/languages.ts';
import { SCRIPT_FACES } from '../src/typst/scripts.ts';
import { documentLicenses } from './notices.ts';

/** One offline download for the CMaps. Loading a PDF must never fetch a URL supplied by that PDF. */
function assets(): Map<string, Uint8Array> {
  const root = 'node_modules/pdfjs-dist';
  const files = new Map<string, Uint8Array>();
  // Only the four unmodified OFL fonts. No library runtime, font directory requests or CDN.
  const cjk = 'node_modules/@betteroffice/fonts-cjk';
  for (const { path } of SCRIPT_FACES) {
    if (path.endsWith('.otf')) files.set(path, readFileSync(join(cjk, 'assets', path.slice('fonts/'.length))));
  }
  files.set('fonts/NotoCJK-LICENSE.txt', readFileSync(join(cjk, 'LICENSES/OFL-NotoCJK.txt')));
  const cmap = Object.fromEntries(readdirSync(join(root, 'cmaps')).filter((name) => name.endsWith('.bcmap')).map((name) =>
    [name, readFileSync(join(root, 'cmaps', name))],
  ));
  files.set('pdf-data/cmaps.zip', zipSync(cmap, { level: 6, mtime: new Date(2000, 0, 1) }));
  for (const [dir, names] of [
    ['wasm', ['qcms_bg.wasm', 'openjpeg.wasm', 'jbig2.wasm']],
    ['iccs', ['CGATS001Compat-v2-micro.icc']],
    ['standard_fonts', ['FoxitDingbats.pfb', 'FoxitSymbol.pfb']],
  ] as const) {
    for (const name of names) files.set('pdf-data/' + name, readFileSync(join(root, dir, name)));
  }

  // Only the LSTM reader and compact integer models. No CDN loader, remote language path, or legacy engine.
  const core = 'tesseract-core-simd-lstm';
  const read = (part: string) => readFileSync(join('node_modules/tesseract.js-core', core + part));
  files.set('ocr/engine.js', Buffer.concat([read('.js'), Buffer.from('\n// Liveprint ES module wrapper\nexport default TesseractCore;\n')]));
  files.set('ocr/engine.wasm', read('.wasm'));
  for (const [lang] of MODELS) {
    files.set('ocr/' + lang + '.gz', readFileSync(join('node_modules/@tesseract.js-data', lang, '4.0.0_best_int', lang + '.traineddata.gz')));
  }

  files.set('document-licenses.txt', new TextEncoder().encode(documentLicenses()));
  return files;
}

/** Serve the same local files in development, a subpath build and the offline cache. */
export function documentAssets(): Plugin {
  return {
    name: 'liveprint:document-assets',
    configureServer(server) {
      const files = assets();
      server.middlewares.use((request, response, next) => {
        const name = request.url?.split('?')[0]?.replace(/^\//, '') ?? '';
        const file = files.get(name);
        if (!file) return next();
        response.setHeader('Content-Type', name.endsWith('.wasm') ? 'application/wasm' : name.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
        response.end(file);
      });
    },
    generateBundle() {
      for (const [fileName, source] of assets()) this.emitFile({ type: 'asset', fileName, source });
    },
  };
}
