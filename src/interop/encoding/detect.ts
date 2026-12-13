import init from 'chardetng-wasm/dist/chardetng_wasm_bg.wasm?init';
import type { Bytes } from '../../protocol';

// The published JS glue expects native WebAssembly module imports. Use Vite's URL resolution
// and the single-call wasm-bindgen ABI instead. One fresh instance per disposable reader.
interface Detector {
  memory: WebAssembly.Memory;
  __wbindgen_add_to_stack_pointer(offset: number): number;
  __wbindgen_malloc(length: number): number;
  detect(out: number, input: number, size: number): void;
}

export async function detect(bytes: Bytes): Promise<string> {
  const instance = await init({
    './chardetng_wasm_bg.js': { __wbindgen_throw() { throw new Error('Could not infer a text encoding.'); } },
  });
  const wasm = instance.exports as unknown as Detector;
  // Skip very long ASCII headers. Detection is only a suggestion; the full input is decoded strictly.
  const start = Math.max(0, bytes.findIndex((byte) => byte >= 128) - 2048);
  const sample = bytes.subarray(start, start + 128 * 1024);
  const result = wasm.__wbindgen_add_to_stack_pointer(-16);
  const input = wasm.__wbindgen_malloc(sample.length);
  new Uint8Array(wasm.memory.buffer, input, sample.length).set(sample);
  wasm.detect(result, input, sample.length);
  const out = new Uint32Array(wasm.memory.buffer, result, 2);
  return new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, out[0]!, out[1]!));
}
