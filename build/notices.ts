import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MODELS } from '../src/interop/ocr/languages.ts';

const read = (file: string) => readFileSync(file, 'utf8').trim();

// These packages omit the license file in their published tarballs. The
// compiler and renderer are distributed under the same license as typst.ts.
const bundledElsewhere = new Map([
  ['saxes', 'build/licenses/saxes.txt'],
  ['@myriaddreamin/typst-ts-web-compiler', 'node_modules/@myriaddreamin/typst.ts/LICENSE'],
  ['@myriaddreamin/typst-ts-renderer', 'node_modules/@myriaddreamin/typst.ts/LICENSE'],
]);

interface Package {
  dev?: boolean;
  devOptional?: boolean;
  optional?: boolean;
}

/** Include transitive dependencies and worker-only code. A new production
 * package without a license file needs an explicit notice before shipping. */
export function documentLicenses(): string {
  const { packages } = JSON.parse(read('package-lock.json')) as { packages: Record<string, Package> };
  const notices = new Map<string, string[]>();
  const add = (file: string, label: string) => {
    const text = read(file);
    if (!text) throw new Error(`Empty license for ${label}`);
    const names = notices.get(text) ?? [];
    names.push(label);
    notices.set(text, names);
  };
  add('LICENSE', 'liveprint');
  for (const [dir, entry] of Object.entries(packages)) {
    // The optional native canvas binaries are for Node, never the browser.
    if (!dir || entry.dev || entry.devOptional || entry.optional) continue;
    const { name, version } = JSON.parse(read(join(dir, 'package.json')));
    // Only the traineddata files are copied. The package loaders stay out of the bundle.
    if (name.startsWith('@tesseract.js-data/')) continue;
    add(bundledElsewhere.get(name) ?? join(dir, 'LICENSE'), `${name}@${version}`);
  }
  const pdf = 'node_modules/pdfjs-dist';
  const wasm = readdirSync(join(pdf, 'wasm')).filter((name) =>
    name.startsWith('LICENSE') && !name.includes('QUICKJS')).sort();
  for (const path of ['cmaps/LICENSE', 'iccs/LICENSE', 'standard_fonts/LICENSE_FOXIT', ...wasm.map((f) => 'wasm/' + f)]) {
    add(join(pdf, path), 'pdfjs-dist/' + path);
  }

  return [
    'PDF.js worker modified by liveprint to distinguish marked Form streams, limit associated MathML and expose stored form values, table and span attributes, bounded inline ActualText and source attachment ranges to the local reader.',
    ...Array.from(notices, ([text, names]) => names.join('\n') + '\n\n' + text),
    read('build/licenses/encoding.txt'),
    'Tesseract.js Core 7.0.0 (ES module wrapper added by liveprint), Apache-2.0, https://github.com/naptha/tesseract.js-core',
    'Tesseract traineddata (' + MODELS.map(([id]) => id).join(', ') + '), Apache-2.0, https://github.com/naptha/tessdata',
    read('build/licenses/ocr.txt'),
    'Additional font notices in fonts/ and ui-fonts/. The mitex archive contains its own LICENSE.',
  ].join('\n\n') + '\n';
}
