import { expect, test } from 'vitest';
import { privateRaster } from '../bench/document-fixtures.mjs';
import type { ImagePath } from '../src/images';
import { imageInfo, inspectImage } from '../src/interop/assets';
import { publish } from '../src/interop/publish';
import { pack, type Source, unpack } from '../src/interop/source';
import { Archive } from '../src/interop/zip';
import { defaultSettings } from '../src/settings';

const formats = ['gif', 'png', 'webp'] as const;

test.each(formats)('a %s sharing copy keeps the compressed frames, loop control and orientation', (format) => {
  for (const animated of [true, false]) {
    const data = privateRaster(format, 6, animated);
    const original = Buffer.from(data);
    const picture = inspectImage(data, true);
    expect(picture.animated).toBe(animated);
    expect(picture.orientation).toBe(format === 'gif' ? 1 : 6);
    expect(imageInfo(picture.bytes)).toEqual(format === 'gif'
      ? { width: 1, height: 1, type: 'image/gif' }
      : { width: 80, height: 120, type: 'image/' + format });
    const output = Buffer.from(picture.bytes);
    expect(data.equals(original)).toBe(true);
    expect(data.includes('unpublished')).toBe(true);
    expect(output.includes('unpublished')).toBe(false);
    expect(output.includes('zTXt') || output.includes('XMP ')).toBe(false);
    if (format === 'webp') {
      expect(output.readUInt32LE(4)).toBe(output.length - 8);
      expect(output[20]! & 12).toBe(8);
    }
    const start = data.indexOf(format === 'gif' ? Buffer.from([33, 249]) : format === 'png' ? 'IDAT' : 'VP8 ');
    const length = format === 'gif' ? 23 : format === 'png' ? data.readUInt32BE(start - 4) + 4 : data.readUInt32LE(start + 4) + 8;
    expect(output.indexOf(data.subarray(start, start + length))).toBeGreaterThan(0);
    if (animated) {
      const control = format === 'gif' ? 'NETSCAPE2.0' : format === 'png' ? 'acTL' : 'ANIM';
      const offset = data.indexOf(control);
      expect(output.indexOf(data.subarray(offset, offset + 15))).toBeGreaterThan(0);
    }
    expect(Buffer.from(inspectImage(output, true).bytes).equals(output)).toBe(true);
  }
});

test('only an explicitly editable package keeps private image bytes intact', async () => {
  const images = new Map<ImagePath, Blob>();
  for (const format of formats) {
    images.set(('example.' + format) as ImagePath, new Blob([privateRaster(format, 1, true)]));
  }
  const text = [...images.keys()].map((path) => `![Visible](${path})`).join('\n\n');
  const source: Source = { text, images, settings: defaultSettings('en') };
  const shared = await publish(source);
  const reopened = await unpack(new Archive(await pack(source)));
  expect(shared.warnings.size).toBe(0);
  for (const [path, original] of images) {
    const printed = Buffer.from(shared.pictures.get(path)!.bytes);
    expect(printed.includes('unpublished')).toBe(false);
    expect(inspectImage(printed).animated).toBe(true);
    expect(await reopened.images.get(path)!.arrayBuffer()).toEqual(await original.arrayBuffer());
  }
});

test.each(formats)('incomplete or oversized %s animation frames are refused before decoding', (format) => {
  const data = privateRaster(format, 1, true);
  expect(() => imageInfo(data.subarray(0, -1))).toThrow();
  if (format === 'gif') data.writeUInt16LE(20, data.indexOf(44) + 5);
  else if (format === 'png') data.writeUInt32BE(200_000, data.indexOf('fcTL') + 8);
  else data.writeUIntLE(200_000, data.indexOf('ANMF') + 8 + 6, 3);
  expect(() => imageInfo(data)).toThrow();
});

test('a small WebP canvas cannot disguise a different size in either compressed frame', () => {
  for (const animated of [false, true]) {
    const data = privateRaster('webp', 1, animated);
    data.writeUInt16LE(3000, data.lastIndexOf('VP8 ') + 8 + 6);
    expect(() => imageInfo(data)).toThrow();
  }
});

test('GIF compression cannot bypass the cumulative frame budget', () => {
  const gif = privateRaster('gif', 1);
  const start = gif.indexOf(Buffer.from([33, 249]));
  const prefix = gif.subarray(0, start);
  prefix.writeUInt16LE(4000, 6);
  prefix.writeUInt16LE(4000, 8);
  const file = Buffer.concat([prefix, ...Array(9).fill(gif.subarray(start, -1)), Buffer.from([59])]);
  expect(() => imageInfo(file)).toThrow('frames');
});
