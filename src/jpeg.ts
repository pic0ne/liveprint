import type { Bytes } from './protocol';

const damaged = 'This JPEG image is damaged or incomplete.';
type Density = [number, number];
interface Exif {
  orientation?: number;
  x?: Density;
  y?: Density;
  unit?: number;
}

/** Read only the primary TIFF directory. Never follow pointers to GPS, camera data or thumbnail directories. */
function exifFields(bytes: Bytes): Exif {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const fields: Exif = {};
  if (bytes.length < 8) return fields;
  const little = view.getUint16(0) === 0x4949;
  const short = (at: number) => view.getUint16(at, little);
  const long = (at: number) => view.getUint32(at, little);
  if (!little && short(0) !== 0x4d4d || short(2) !== 42) return fields;
  const first = long(4);
  if (first < 8 || first + 2 > bytes.length) return fields;
  const count = short(first);
  for (let i = 0; i < count; i++) {
    const at = first + 2 + i * 12;
    if (at + 12 > bytes.length) break;
    const tag = short(at), type = short(at + 2);
    if (long(at + 4) !== 1) continue;
    if (type === 3) {
      const value = short(at + 8);
      if (tag === 0x0112 && value >= 1 && value <= 8) fields.orientation = value;
      if (tag === 0x0128 && value >= 1 && value <= 3) fields.unit = value;
    } else if (type === 5 && (tag === 0x011a || tag === 0x011b)) {
      const offset = long(at + 8);
      if (offset + 8 <= bytes.length && long(offset) && long(offset + 4)) {
        fields[tag === 0x011a ? 'x' : 'y'] = [long(offset), long(offset + 4)];
      }
    }
  }
  return fields;
}

/** Fresh directory with at most four numeric layout tags, no unused space or next-directory pointer. */
function layoutTags(fields: Exif): Bytes | undefined {
  const values: [number, number | Density][] = [];
  if (fields.orientation && fields.orientation !== 1) values.push([0x0112, fields.orientation]);
  if (fields.x) values.push([0x011a, fields.x]);
  if (fields.y) values.push([0x011b, fields.y]);
  if (fields.unit && (fields.x || fields.y)) values.push([0x0128, fields.unit]);
  if (!values.length) return;
  let next = 14 + 12 * values.length;
  const segment = new Uint8Array(10 + next + (Number(!!fields.x) + Number(!!fields.y)) * 8);
  segment.set([255, 225, 0, segment.length - 2, 69, 120, 105, 102, 0, 0]);
  const tiff = new DataView(segment.buffer, 10);
  tiff.setUint16(0, 0x4d4d);
  tiff.setUint16(2, 42);
  tiff.setUint32(4, 8);
  tiff.setUint16(8, values.length);
  for (const [i, [tag, value]] of values.entries()) {
    const at = 10 + i * 12;
    tiff.setUint16(at, tag);
    tiff.setUint16(at + 2, typeof value === 'number' ? 3 : 5);
    tiff.setUint32(at + 4, 1);
    if (typeof value === 'number') tiff.setUint16(at + 8, value);
    else {
      tiff.setUint32(at + 8, next);
      tiff.setUint32(next, value[0]);
      tiff.setUint32(next + 4, value[1]);
      next += 8;
    }
  }
  return segment;
}

/** PNG stores a bare TIFF directory. Both bare and Exif-prefixed forms occur in WebP. */
export function layoutExif(data: Bytes) {
  const prefixed = data[0] === 69 && data[1] === 120 && data[2] === 105 && data[3] === 102 && !data[4] && !data[5];
  const fields = exifFields(data.subarray(prefixed ? 6 : 0));
  return { orientation: fields.orientation ?? 1, bytes: layoutTags(fields)?.subarray(prefixed ? 4 : 10) };
}

function assemble(parts: Bytes[]): Bytes {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    output.set(part, at);
    at += part.length;
  }
  return output;
}

const jfifHeader = [255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 2];

/**
 * Typst can place the actual JPEG stream in a PDF. Copy encoded pixels, quantization tables and color
 * profiles, without copying private APP markers (EXIF, IPTC, XMP, thumbnails), comments or the trailer.
 * Scan to EOI even on progressive JPEGs. An APP or COM segment can occur between two scans.
 */
export function jpeg(data: Bytes, clean = false, dpi?: number) {
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  if (data[0] !== 255 || data[1] !== 216) throw new Error(damaged);
  let at = 2, width = 0, height = 0, scans = 0, segments = 0;
  let jfif: Bytes | undefined, fields: Exif | undefined;
  const body: Bytes[] = [];
  for (;;) {
    const start = at;
    if (++segments > 65536 || data[at++] !== 255) throw new Error(damaged);
    while (data[at] === 255) at++;
    const code = data[at++]!;
    if (code === 217) {
      if (!width || !height || !scans) throw new Error(damaged);
      if (clean) body.push(new Uint8Array([255, 217]));
      break;
    }
    if (!code || code === 216 || at + 2 > data.length) throw new Error(damaged);
    const length = view.getUint16(at);
    const end = at + length;
    at += 2;
    if (length < 2 || end > data.length) throw new Error(damaged);
    const starts = (s: string) => end - at >= s.length && [...s].every((ch, i) => data[at + i] === ch.charCodeAt(0));
    if (code >= 224 && code <= 239 || code === 254) {
      if (code === 224 && !jfif && starts('JFIF\0') && length >= 16) {
        jfif = new Uint8Array(18);
        jfif.set(jfifHeader);
        jfif.set(data.subarray(at + 7, at + 12), 11);
      } else if (code === 225 && !fields && starts('Exif\0\0')) fields = exifFields(data.subarray(at + 6, end));
      else if (clean && code === 226 && length >= 17 && starts('ICC_PROFILE\0')) body.push(data.subarray(start, end));
      else if (clean && code === 238 && length === 14 && starts('Adobe')) body.push(data.subarray(start, end));
      at = end;
      continue;
    }
    if (code >= 192 && code <= 207 && code !== 196 && code !== 200 && code !== 204) {
      if (length < 11 || width || height) throw new Error(damaged);
      width = view.getUint16(at + 3);
      height = view.getUint16(at + 1);
    }
    at = end;
    if (code === 218) {
      scans++;
      for (;;) {
        at = data.indexOf(255, at);
        if (at < 0) throw new Error(damaged);
        const next = data[at + 1]!;
        if (next === 0 || next >= 208 && next <= 215) at += 2;
        else if (next === 255) at++;
        else break;
      }
    }
    if (clean) body.push(data.subarray(start, at));
  }

  const orientation = fields?.orientation ?? 1;
  if (dpi && clean) {
    const value = Math.max(1, Math.min(65535, Math.round(dpi)));
    jfif = new Uint8Array([...jfifHeader, 1, value >> 8, value & 255, value >> 8, value & 255, 0, 0]);
    fields = { orientation };
  }
  const density = (value?: Density) => value ? value[0] / value[1] : 0;
  let ppi = Math.max(density(fields?.x), density(fields?.y)) * (fields?.unit === 3 ? 2.54 : 1);
  if (!ppi && jfif) {
    const j = new DataView(jfif.buffer);
    ppi = Math.max(j.getUint16(12), j.getUint16(14)) * (jfif[11] === 1 ? 1 : jfif[11] === 2 ? 2.54 : 0);
  }
  const tags = clean && fields && layoutTags(fields);
  if (tags) body.unshift(tags);
  if (clean && jfif) body.unshift(jfif);
  return {
    bytes: clean ? assemble([data.subarray(0, 2), ...body]) : data,
    width: orientation >= 5 ? height : width, height: orientation >= 5 ? width : height, orientation, ppi,
  };
}

export const isJpeg = (data: Bytes) => data[0] === 255 && data[1] === 216;

export function printImage(data: Bytes): Bytes {
  if (!isJpeg(data)) return data;
  try { return jpeg(data, true).bytes; }
  // Let Typst report an invalid picture. A parse failure must never send the unfiltered file to the PDF.
  catch { return new Uint8Array(); }
}
