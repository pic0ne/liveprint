import { type Zippable, zipSync } from 'fflate';
import type { Bytes } from '../protocol';
import { check, decode, inflate, MAX_INPUT, MiB } from './limits';

const MAX_ENTRIES = 2048;
const INVALID = 'This ZIP is damaged or uses an unsupported format.';

const table = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});
export function crc32(data: Uint8Array): number {
  let crc = -1;
  for (const byte of data) crc = table[(crc ^ byte) & 255]! ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

interface Entry {
  raw: Bytes;
  method: number;
  size: number;
  checksum: number;
}

/** Resolve part names, never URLs. Allow the relative paths used by Office and EPUB, confined to this archive. */
export function packagePath(owner: string, target: string): string | undefined {
  if (!target || target.startsWith('//') || target.length > 1024) return;
  const path = target.startsWith('/') ? [] : owner.split('/').slice(0, -1);
  try {
    for (const raw of target.replace(/^\//, '').split('/')) {
      const component = decodeURIComponent(raw);
      if (!component || /[\\/:?#\x00-\x1f]/.test(component)) return;
      if (component === '.') continue;
      if (component === '..') {
        if (!path.length) return;
        path.pop();
      } else path.push(component);
    }
    return path.join('/');
  } catch { return; }
}

function safe(name: string): boolean {
  return name.length > 0 && name.length <= 1024 && !/[\\:\0-\x1f\x7f]/.test(name) &&
    name.replace(/\/$/, '').split('/').every((part) => part !== '.' && part !== '..' && part !== '');
}

/**
 * The subset of ZIP used by office documents and our source files. Inspect the directory first, reject ambiguous names and
 * impossible sizes, and open only requested parts. A DOCX can have hundreds of unused parts or embedded objects.
 * No filesystem extraction, ZIP64, encryption, or multi-volume archives.
 */
export class Archive {
  readonly #entries = new Map<string, Entry>();

  constructor(bytes: Bytes) {
    check(bytes.length >= 22 && bytes.length <= MAX_INPUT, INVALID);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u16 = (at: number) => view.getUint16(at, true);
    const u32 = (at: number) => view.getUint32(at, true);
    let end = bytes.length - 22;
    const min = Math.max(0, end - 65535);
    while (end >= min && !(u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === bytes.length)) end--;
    check(end >= min && u32(end + 4) === 0 && u16(end + 8) === u16(end + 10), INVALID);
    const count = u16(end + 10);
    check(count <= MAX_ENTRIES, 'Too many files in this ZIP.');
    const directory = u32(end + 16);
    check(directory + u32(end + 12) === end, INVALID);

    let next = directory;
    let total = 0;
    const ranges: [number, number][] = [];
    for (let i = 0; i < count; i++) {
      const at = next;
      check(at + 46 <= end && u32(at) === 0x02014b50 && u16(at + 34) === 0, INVALID);
      const flags = u16(at + 8);
      const method = u16(at + 10);
      check(!(flags & 0x2041), 'Open a copy without password protection.');
      check(method === 0 || method === 8, INVALID);
      const compressed = u32(at + 20);
      const size = u32(at + 24);
      total += size;
      check(size <= 32 * MiB && total <= 96 * MiB, 'This ZIP expands to more data than liveprint can open.');
      const start = u32(at + 42);
      const nameEnd = at + 46 + u16(at + 28);
      next = nameEnd + u16(at + 30) + u16(at + 32);
      check(next <= end && start + 30 <= directory && u32(start) === 0x04034b50, INVALID);
      const name = decode(bytes.subarray(at + 46, nameEnd));
      check(safe(name) && !this.#entries.has(name), 'This ZIP has an unsafe or duplicate file name.');
      const localEnd = start + 30 + u16(start + 26);
      const data = localEnd + u16(start + 28);
      check(data + compressed <= directory && (method !== 0 || size === compressed), INVALID);
      check(u16(start + 6) === flags && u16(start + 8) === method && name === decode(bytes.subarray(start + 30, localEnd)), INVALID);
      // Bit 3 signals streaming output, where the CRC and sizes may follow the compressed data.
      if (!(flags & 8)) check(u32(start + 14) === u32(at + 16) && u32(start + 18) === compressed && u32(start + 22) === size, INVALID);
      ranges.push([start, data + compressed]);
      this.#entries.set(name, { raw: bytes.subarray(data, data + compressed), method, size, checksum: u32(at + 16) });
    }
    check(next === end, INVALID);
    ranges.sort(([a], [b]) => a - b);
    for (let i = 1; i < ranges.length; i++) check(ranges[i]![0] >= ranges[i - 1]![1], INVALID);
  }

  get names(): string[] {
    return [...this.#entries.keys()];
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  async read(name: string, limit: number): Promise<Bytes> {
    const entry = this.#entries.get(name);
    check(entry, 'A required part of the document is missing.');
    check(entry.size <= limit, 'A part of the document is too large to open.');
    const data = entry.method === 0 ? entry.raw : await inflate(entry.raw, 'deflate-raw', entry.size);
    check(crc32(data) === entry.checksum, 'A part of the document is damaged.');
    return data;
  }
}

/** Fixed dates keep machine time and time zone out of the source. Typst compresses its own attachments. */
export function archive(entries: ReadonlyMap<string, Bytes>, level: 0 | 6 = 0): Bytes {
  for (const name of entries.keys()) check(safe(name), 'Cannot include an unsafe file name.');
  // OpenDocument requires an uncompressed first member, without an extra field.
  const files: Zippable = Object.create(null);
  for (const [name, bytes] of entries) files[name] = name === 'mimetype' ? [bytes, { level: 0 }] : bytes;
  return zipSync(files, { level, mtime: new Date(2000, 0, 1) }) as Bytes;
}
