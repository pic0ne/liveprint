import { layoutExif } from '../jpeg';
import type { Bytes } from '../protocol';
import { check, MAX_PIXELS } from './limits';
import { crc32 } from './zip';

const BAD = 'This image is damaged or incomplete.';
const MANY = 'This animated image has too many or too large frames.';

export function dimensions(width: number, height: number): void {
  check(width > 0 && height > 0 && width <= 32768 && height <= 32768 && width * height <= MAX_PIXELS,
    'Image dimensions are too large or invalid.');
}

function frames(width: number, height: number) {
  dimensions(width, height);
  let count = 0;
  return (x: number, y: number, w: number, h: number) => {
    check(w > 0 && h > 0 && x + w <= width && y + h <= height, BAD);
    check(++count <= 500 && count * width * height <= 4 * MAX_PIXELS, MANY);
  };
}

function join(parts: Bytes[]): Bytes {
  const output = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    output.set(part, at);
    at += part.length;
  }
  return output;
}

const tag = (data: Bytes, at: number) => String.fromCharCode(data[at]!, data[at + 1]!, data[at + 2]!, data[at + 3]!);
const view = (data: Bytes) => new DataView(data.buffer, data.byteOffset, data.length);
const color = new Set(['PLTE', 'tRNS', 'bKGD', 'cHRM', 'gAMA', 'iCCP', 'sRGB', 'sBIT', 'cICP', 'mDCV', 'cLLI', 'pHYs']);

function exifChunk(data: Bytes): Bytes {
  const chunk = new Uint8Array(12 + data.length);
  const bytes = view(chunk);
  bytes.setUint32(0, data.length);
  chunk.set([101, 88, 73, 102], 4); // eXIf
  chunk.set(data, 8);
  bytes.setUint32(8 + data.length, crc32(chunk.subarray(4, -4)));
  return chunk;
}

// Keep original compressed pixels, transparency, color, size and animation. Text, timestamps, unknown
// ancillary chunks, camera records, thumbnails and other unrelated data stay in the editable original.
function png(data: Bytes, clean: boolean, neutral: boolean) {
  const v = view(data);
  const u32 = (at: number) => v.getUint32(at);
  check(data.length >= 45 && u32(4) === 0x0d0a1a0a && u32(8) === 13 && tag(data, 12) === 'IHDR', BAD);
  const w = u32(16), h = u32(20);
  const frame = frames(w, h);
  const output = [data.subarray(0, 8)];
  let count = 0, expected = 0, seen = 0, orientation = 1;
  let pixels = false, ended = false, exif = false;
  for (let at = 8; at + 12 <= data.length;) {
    const size = u32(at), start = at + 8, end = start + size;
    check(++count <= 65536 && end + 4 <= data.length, BAD);
    const kind = tag(data, at + 4);
    let include = true;
    if (kind === 'IHDR') check(at === 8, BAD);
    else if (kind === 'IDAT') pixels ||= size > 0;
    else if (kind === 'IEND') {
      check(!size && pixels && seen === expected, BAD);
      ended = true;
    } else if (kind === 'acTL') {
      check(size === 8 && !pixels && !expected && u32(start) > 0, BAD);
      expected = u32(start);
    } else if (kind === 'fcTL') {
      check(size === 26 && ++seen <= expected, BAD);
      frame(u32(start + 12), u32(start + 16), u32(start + 4), u32(start + 8));
    } else if (kind === 'fdAT') check(size >= 4 && seen, BAD);
    else if (kind === 'eXIf') {
      check(!exif, BAD);
      exif = true;
      const fields = layoutExif(data.subarray(start, end));
      orientation = fields.orientation;
      if (clean && !neutral && fields.bytes) output.push(exifChunk(fields.bytes));
      include = false;
    } else if (kind === 'pHYs') check(size === 9, BAD);
    else if (!color.has(kind)) {
      check(/^[a-z][A-Za-z]{3}$/.test(kind), BAD);
      include = false;
    }
    if (include && clean) output.push(data.subarray(at, end + 4));
    if (ended) break;
    at = end + 4;
  }
  check(ended, BAD);
  return { type: 'image/png', width: w, height: h, orientation, animated: seen > 1, bytes: clean ? join(output) : data };
}

function gif(data: Bytes, clean: boolean) {
  const v = view(data);
  const short = (at: number) => v.getUint16(at, true);
  check(data.length >= 14 && [0x6137, 0x6139].includes(short(4)), BAD);
  const width = short(6), height = short(8);
  const frame = frames(width, height);
  const palette = (packed: number) => packed & 128 ? 6 << (packed & 7) : 0;
  let at = 13 + palette(data[10]!);
  const output = [data.subarray(0, at)];
  let blocks = 0, pictures = 0;
  const skip = () => {
    while (at < data.length) {
      check(++blocks <= 200_000, BAD);
      const n = data[at++]!;
      if (!n) return;
      at += n;
    }
    throw new Error(BAD);
  };
  while (at < data.length && data[at] !== 59) {
    const start = at;
    let include = false;
    if (data[at++] === 44) {
      check(at + 9 <= data.length, BAD);
      frame(short(at), short(at + 2), short(at + 4), short(at + 6));
      at += 9 + palette(data[at + 8]!);
      check(data[at]! >= 1 && data[at]! <= 8 && data[at + 1], BAD);
      at++;
      skip();
      pictures++;
      include = true;
    } else {
      check(data[start] === 33 && at < data.length, BAD);
      const kind = data[at++]!;
      skip();
      if (kind === 249) {
        check(data[start + 2] === 4 && at === start + 8, BAD);
        include = true;
      } else if (kind === 255 && at === start + 19 && data[start + 2] === 11 &&
          data[start + 14] === 3 && data[start + 15] === 1) {
        const name = String.fromCharCode(...data.subarray(start + 3, start + 14));
        include = name === 'NETSCAPE2.0' || name === 'ANIMEXTS1.0';
      }
    }
    if (include && clean) output.push(data.subarray(start, at));
  }
  check(pictures && data[at] === 59, BAD);
  output.push(data.subarray(at, at + 1));
  return { type: 'image/gif', width, height, orientation: 1, animated: pictures > 1, bytes: clean ? join(output) : data };
}

function webp(data: Bytes, clean: boolean, neutral: boolean) {
  const v = view(data);
  const u16 = (at: number) => v.getUint16(at, true);
  const u24 = (at: number) => u16(at) + data[at + 2]! * 65536;
  const u32 = (at: number) => v.getUint32(at, true);
  const end = u32(4) + 8;
  check(tag(data, 8) === 'WEBP' && end <= data.length, BAD);
  const extended = tag(data, 12) === 'VP8X';
  let width = 0, height = 0, orientation = 1, chunks = 0;
  let image = false, animation = false, profile = false;
  let frame: ReturnType<typeof frames> | undefined;
  let exif: Bytes | undefined;
  const output: Bytes[] = [data.subarray(0, 12)];
  let features: Bytes | undefined;
  const copy = (start: number, size: number, parts: Bytes[]) => {
    parts.push(data.subarray(start, start + size + 8));
    if (size % 2) parts.push(new Uint8Array(1));
  };
  const emit = (kind: string, value: Bytes) => {
    const prefix = new Uint8Array(8);
    for (let i = 0; i < 4; i++) prefix[i] = kind.charCodeAt(i);
    view(prefix).setUint32(4, value.length, true);
    output.push(prefix, value);
    if (value.length % 2) output.push(new Uint8Array(1));
  };

  function read(from: number, limit: number, inner?: { w: number; h: number; parts: Bytes[] }) {
    let found = false;
    for (let at = from; at < limit;) {
      check(++chunks <= 65536 && at + 8 <= limit, BAD);
      const kind = tag(data, at), size = u32(at + 4), start = at + 8;
      const next = start + size + size % 2;
      check(next <= limit, BAD);
      if (kind === 'VP8 ' || kind === 'VP8L') {
        check(!found && (inner || !animation), BAD);
        let w: number, h: number;
        if (kind === 'VP8L') {
          check(size >= 5 && data[start] === 47, BAD);
          w = 1 + (u16(start + 1) & 16383);
          h = 1 + ((u32(start + 1) >>> 14) & 16383);
        } else {
          check(size >= 10 && u24(start + 3) === 0x2a019d, BAD);
          w = u16(start + 6) & 16383;
          h = u16(start + 8) & 16383;
        }
        dimensions(w, h);
        if (inner) check(w === inner.w && h === inner.h, BAD);
        else if (extended) check(w === width && h === height, BAD);
        else { width = w; height = h; }
        found = image = true;
        if (clean) copy(at, size, inner?.parts ?? output);
      } else if (kind === 'ALPH') {
        check(size && !found && extended, BAD);
        if (clean) copy(at, size, inner?.parts ?? output);
      } else if (inner) {
        // No nested animation or metadata inside a frame. Ignore unknown optional chunks.
        check(!['VP8X', 'ANIM', 'ANMF'].includes(kind), BAD);
      } else if (kind === 'VP8X') {
        check(at === 12 && size === 10, BAD);
        width = 1 + u24(start + 4);
        height = 1 + u24(start + 7);
        frame = frames(width, height);
        if (clean) {
          features = new Uint8Array(data.subarray(at, next));
          output.push(features);
        }
      } else if (kind === 'ANIM') {
        check(size === 6 && frame && !animation && !image, BAD);
        animation = true;
        if (clean) copy(at, size, output);
      } else if (kind === 'ANMF') {
        check(size >= 24 && animation && frame, BAD);
        const w = 1 + u24(start + 6), h = 1 + u24(start + 9);
        frame(2 * u24(start), 2 * u24(start + 3), w, h);
        const parts = [data.subarray(start, start + 16)];
        read(start + 16, start + size, { w, h, parts });
        if (clean) emit(kind, join(parts));
      } else if (kind === 'ICCP' && extended && !profile) {
        profile = true;
        if (clean) copy(at, size, output);
      } else if (kind === 'EXIF' && extended) {
        const fields = layoutExif(data.subarray(start, start + size));
        orientation = fields.orientation;
        if (!neutral) exif = fields.bytes;
      }
      at = next;
    }
    check(!inner || found, BAD);
  }
  read(12, end);
  check(image, BAD);
  if (features) {
    // Rebuild feature flags after dropping XMP and any unneeded EXIF.
    features[8] = (data[20]! & 16) | (profile ? 32 : 0) | (exif ? 8 : 0) | (animation ? 2 : 0);
    if (exif) emit('EXIF', exif);
  }
  const bytes = clean ? join(output) : data;
  if (clean) view(bytes).setUint32(4, bytes.length - 8, true);
  return { type: 'image/webp', width, height, orientation, animated: animation, bytes };
}

/** Check framing and actual decoder dimensions before passing anything to a native bitmap decoder. */
export function raster(data: Bytes, clean = false, neutral = false) {
  switch (tag(data, 0)) {
    case '\x89PNG': return png(data, clean, neutral);
    case 'GIF8': return gif(data, clean);
    case 'RIFF': return webp(data, clean, neutral);
  }
}

/** Some decoders honor PNG and WebP orientation and some ignore it. Decode without that ambiguity
 * before cropping a region or baking the orientation into a picture for a word processor. */
export async function uprightBitmap(bytes: Bytes, type: string, orientation: number): Promise<ImageBitmap> {
  if (orientation === 1 || type === 'image/jpeg') return createImageBitmap(new Blob([bytes], { type }));
  const raw = raster(bytes, true, true);
  check(raw, BAD);
  const image = await createImageBitmap(new Blob([raw.bytes], { type }));
  try {
    const { width: w, height: h } = image;
    check(w === raw.width && h === raw.height, BAD);
    const canvas = orientation < 5 ? new OffscreenCanvas(w, h) : new OffscreenCanvas(h, w);
    const ctx = canvas.getContext('2d');
    check(ctx, BAD);
    switch (orientation) {
      case 2: ctx.setTransform(-1, 0, 0, 1, w, 0); break;
      case 3: ctx.setTransform(-1, 0, 0, -1, w, h); break;
      case 4: ctx.setTransform(1, 0, 0, -1, 0, h); break;
      case 5: ctx.setTransform(0, 1, 1, 0, 0, 0); break;
      case 6: ctx.setTransform(0, 1, -1, 0, h, 0); break;
      case 7: ctx.setTransform(0, -1, -1, 0, h, w); break;
      case 8: ctx.setTransform(0, -1, 1, 0, 0, w); break;
    }
    ctx.drawImage(image, 0, 0);
    return canvas.transferToImageBitmap();
  } finally { image.close(); }
}
