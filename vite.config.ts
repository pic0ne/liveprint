import { defineConfig } from 'vitest/config';
import { documentAssets } from './build/documentAssets.ts';
import { pdfText } from './build/pdfText.ts';
import { serviceWorker } from './build/serviceWorker.ts';

export default defineConfig({
  base: './',
  plugins: [documentAssets(), serviceWorker(), pdfText()],
  worker: { format: 'es', plugins: () => [pdfText()] },
  // Shared helpers used by many lazy readers would otherwise split startup into
  // dozens of requests. Group only modules statically needed by the editor.
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'editor-libs', tags: ['$initial'], test: /[\\/]node_modules[\\/]/, priority: 1 },
            { name: 'editor', tags: ['$initial'] },
          ],
        },
      },
    },
  },
  // Vite cannot discover every dependency loaded inside a worker at startup. Discovering one
  // mid-import triggers a development reload, losing the open dialog and pending conversion.
  optimizeDeps: {
    include: [
      '@myriaddreamin/typst.ts/fs/memory', '@myriaddreamin/typst.ts/options.init',
      '@myriaddreamin/typst.ts/renderer', 'parse5', 'temml', 'numfmt',
    ],
  },
  test: { include: ['src/**/*.test.ts', 'test/**/*.test.ts'], testTimeout: 60_000 },
});
