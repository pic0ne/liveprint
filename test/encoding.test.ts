import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { detect } from '../src/interop/detect';
import { encodingSample } from '../src/interop/encoding/choose';
import { bom, readEncoded, readText } from '../src/interop/encoding/read';
import { declaredCharset } from '../src/interop/html/read';
import { encode } from '../src/interop/limits';

// Vite's ?init loader fetches a URL in production. Exercise the same pinned binary under Node.
vi.mock('chardetng-wasm/dist/chardetng_wasm_bg.wasm?init', () => ({
  default: async (imports: WebAssembly.Imports) => (await WebAssembly.instantiate(
    readFileSync('node_modules/chardetng-wasm/dist/chardetng_wasm_bg.wasm'), imports,
  )).instance,
}));

const html = (source: string) => new Uint8Array(Buffer.from(source, 'latin1'));

test('Unicode signatures override other declarations and never give a UTF-16 file a writable handle', async () => {
  for (const [encoding, swap] of [['utf-16le', false], ['utf-16be', true]] as const) {
    const source = '# 中文 München €\r\n\r\nテスト\r\n';
    const raw = Buffer.from('\ufeff' + source, 'utf16le');
    const bytes = new Uint8Array(swap ? raw.swap16() : raw);
    expect(bom(bytes)).toBe(encoding);
    expect(detect({ name: 'notice.md', type: 'text/plain' }, bytes)).toBe('text');
    expect(await readText(bytes)).toEqual({ text: source });
    expect(await readEncoded(bytes, undefined, 'windows-1252')).toEqual({ text: source });
    await expect(readText(bytes.subarray(0, -1))).rejects.toThrow('damaged');
  }
  await expect(readText(new Uint8Array([0xef, 0xbb, 0xbf, 0x80]))).rejects.toThrow('damaged');
  await expect(readText(encode('First line\n' + 'x'.repeat(2000) + '\x00'))).rejects.toThrow('binary');
});

test('legacy detection handles accented prose and includes text beyond a long ASCII preamble in the preview', async () => {
  const title = '# El próximo miércoles\r\n\r\nLa estación y el café de A Coruña.\r\n';
  const text = '<!-- ' + ' '.repeat(140_000) + '-->\r\n' + title;
  const bytes = html(text);
  expect(await readText(bytes)).toEqual({ text, encoding: 'windows-1252' });
  expect(encodingSample(text).slice(0, 800)).toContain('café de A Coruña');
  await expect(readText(bytes, 'utf-8')).rejects.toThrow(/Try another/);
  const bytes2 = new Uint8Array(Buffer.from('b77cc4b3b04fbffd0ab667a454a457a4c8a451c249a662a4f5a8aeafb8ab65b6b0a658a143', 'hex'));
  expect((await readText(bytes2)).text).toBe('會議記錄\n週三上午十點在火車站前集合。');
});

test('the HTML charset hint is advisory and explicit overrides survive subsequent reads', async () => {
  const text = '<!--<meta charset=us-ascii>--><meta charset=windows-1252><p>Un té.</p>';
  const bytes = encode(text);
  const hint = declaredCharset(bytes);
  expect(hint).toBe('windows-1252');
  expect((await readEncoded(bytes, undefined, hint)).text).toContain('tÃ©');
  const fixed = await readEncoded(bytes, 'utf-8', hint);
  expect(fixed).toEqual({ text, encoding: 'utf-8' });
  expect(await readEncoded(bytes, fixed.encoding, hint)).toEqual(fixed);
  expect((await readEncoded(bytes, undefined, 'unknown')).text).toBe(text);
  expect((await readEncoded(html(text), undefined, 'utf-8')).text).toBe(text);
});
