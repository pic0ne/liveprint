import type { Bytes } from '../../protocol';
import { check, encode, MAX_TEXT } from '../limits';

export const bom = (bytes: Uint8Array) =>
  bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' :
  bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' :
  bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191 ? 'utf-8' : undefined;

export const encodingName = (label: string) => label.replace(/^windows/, 'Windows').replace(/^iso-/, 'ISO-')
  .replace(/^utf-.+$/, (name) => name.toUpperCase()).replace(/^shift_jis$/, 'Shift JIS').replace(/^big5$/, 'Big5')
  .replace(/^(?:euc-..|gbk|gb18030|koi8-.)$/, (name) => name.toUpperCase());

export interface Decoded {
  text: string;
  /** Only legacy text without a Unicode signature needs a manual override. */
  encoding?: string;
}

export function decodeAs(bytes: Bytes, encoding?: string): Decoded {
  const fixed = bom(bytes);
  const decoder = new TextDecoder(fixed ?? encoding ?? 'utf-8', { fatal: true });
  const text = decoder.decode(bytes);
  return fixed || decoder.encoding === 'utf-8' ? { text } : { text, encoding: decoder.encoding };
}

/** Run in the document worker. A damaged Unicode signature or a manual choice must never
 * silently fall back to another encoding. Keep a usable selector even if detection is offline. */
export async function readEncoded(bytes: Bytes, choice?: string, declared?: string): Promise<Decoded> {
  try {
    const result = decodeAs(bytes, choice ?? declared);
    // Keep an explicit UTF-8 override when the user later supplies companion pictures.
    if (choice && !result.encoding && !bom(bytes)) result.encoding = 'utf-8';
    return result;
  }
  catch {
    if (bom(bytes)) throw new Error('The Unicode text in this file is damaged or incomplete.');
    if (choice) throw new Error('This encoding cannot read the whole file. Try another encoding.');
  }
  if (declared) {
    try { return decodeAs(bytes); } catch { /* Missing or incorrect declaration. */ }
  }
  try {
    const label = await (await import('./detect')).detect(bytes);
    return decodeAs(bytes, label);
  } catch {
    return decodeAs(bytes, 'windows-1252');
  }
}

export async function readText(bytes: Bytes, choice?: string): Promise<Decoded> {
  const size = 'Choose a text file up to 2 MB when saved as UTF-8.';
  check(bytes.length <= 2 * MAX_TEXT, size);
  const value = await readEncoded(bytes, choice);
  check(!/[\0-\x08\x0e-\x1f]/.test(value.text), 'This looks like a binary file. Open a Markdown or plain text document.');
  check(encode(value.text).length <= MAX_TEXT, size);
  return value;
}
