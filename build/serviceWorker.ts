import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { transformWithOxc, type Plugin } from 'vite';
import { FONT_FILES, type Precache } from '../src/typst/files.ts';

const PLACEHOLDER = '__PRECACHE';

/** Keep optional language models, recognition engine and extra typefaces off the initial download. */
export function precacheFiles(paths: readonly string[]): string[] {
  const boot = new Set<string>(FONT_FILES);
  return paths.filter((path) => path !== 'sw.js' && !path.startsWith('ocr/') &&
    (!path.startsWith('fonts/') || boot.has(path) || /\.(?:md|txt)$/.test(path))).sort();
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'));
}

function contentHash(outDir: string, files: readonly string[], resources: Precache['resources']): string {
  const hash = createHash('sha256');
  const digest = (data: Buffer) => 'sha256-' + createHash('sha256').update(data).digest('base64');
  for (const file of files) {
    const data = readFileSync(join(outDir, file));
    hash.update(file).update('\0').update(data);
    // Both Typst packages and OCR models may arrive as a gzip file or be
    // decoded by fetch when the static host sends Content-Encoding: gzip.
    const decoded = file.endsWith('.gz') ? ' ' + digest(gunzipSync(data)) : '';
    resources[file] = { bytes: data.byteLength, integrity: digest(data) + decoded };
  }
  return hash.digest('hex').slice(0, 12);
}

function precache(outDir: string): Precache {
  const all = listFiles(outDir);
  const files = precacheFiles(all);
  const themeFonts = all.filter((path) => path.startsWith('fonts/') && !files.includes(path)).sort();
  const recognition = all.filter((path) => path.startsWith('ocr/')).sort();
  const resources: Precache['resources'] = {};
  const version = contentHash(outDir, files, resources);
  const fontsVersion = contentHash(outDir, themeFonts, resources);
  const ocrVersion = contentHash(outDir, recognition, resources);
  return { version, files, fontsVersion, ocrVersion, resources };
}

/** Writes `sw.js` into the build's output with the list of what it precaches. */
export function serviceWorker(): Plugin {
  let root = '';
  let outDir = '';
  return {
    name: 'liveprint:service-worker',
    apply: 'build',
    configResolved(config) {
      root = config.root;
      outDir = resolve(root, config.build.outDir);
    },
    async closeBundle() {
      const source = join(root, 'src/sw.ts');
      const { code } = await transformWithOxc(readFileSync(source, 'utf8'), source);
      // A classic worker script: the type-only import leaves only this marker of a module behind.
      const script = code.replace(/^export \{\};\n?/m, '');
      if (/^(import|export)\b/m.test(script) || !script.includes(PLACEHOLDER)) throw new Error('src/sw.ts must compile to a plain script that reads __PRECACHE');
      writeFileSync(join(outDir, 'sw.js'), script.replaceAll(PLACEHOLDER, JSON.stringify(precache(outDir))));
    },
  };
}
