import type { Bytes } from '../protocol';

export const MiB = 1024 * 1024;
export const MAX_INPUT = 64 * MiB;
export const MAX_TEXT = 2 * MiB;
export const MAX_IMAGES = 128;
export const MAX_IMAGE = 16 * MiB;
export const MAX_ASSETS = 40 * MiB;
export const MAX_PIXELS = 32_000_000;

export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export const encode = (text: string) => new TextEncoder().encode(text);
export const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

export async function sha256(bytes: Bytes): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Stop at the declared length, or a hard ceiling when an enclosing PDF filter has no decoded size. */
export async function inflate(bytes: Bytes, format: 'deflate-raw' | 'deflate', size: number | { max: number }): Promise<Bytes> {
  const limit = typeof size === 'number' ? size : size.max;
  let output = new Uint8Array(typeof size === 'number' ? size : Math.min(limit, bytes.length * 2));
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format)).getReader();
  let at = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      check(value.byteLength <= limit - at, 'The compressed file expands beyond its size limit.');
      if (at + value.length > output.length) {
        const larger = new Uint8Array(Math.min(limit, Math.max(at + value.length, 2 * output.length)));
        larger.set(output);
        output = larger;
      }
      output.set(value, at);
      at += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  check(typeof size !== 'number' || at === size, 'The compressed file is incomplete.');
  return output.subarray(0, at);
}
