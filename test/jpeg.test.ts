import { expect, test } from 'vitest';
import { privatePhoto } from '../bench/document-fixtures.mjs';
import { imageInfo, printSize, printWidth } from '../src/interop/assets';
import { jpeg, printImage } from '../src/jpeg';

test.each([1, 2, 3, 4, 5, 6, 7, 8])('JPEG orientation %i survives privacy filtering without changing the scan', (orientation) => {
  for (const little of [true, false]) {
    const source = privatePhoto(orientation, little);
    const copy = printImage(source);
    expect(source.includes('unpublished')).toBe(true);
    expect(Buffer.from(copy).includes('unpublished')).toBe(false);
    expect(Buffer.from(copy).includes('ICC_PROFILE')).toBe(true);
    expect(copy[18]).toBe(0);
    expect(copy[19]).toBe(0);
    expect(jpeg(copy)).toMatchObject({ ppi: 144, orientation, width: orientation >= 5 ? 80 : 120, height: orientation >= 5 ? 120 : 80 });
    expect(printImage(copy)).toEqual(copy);
    const sos = Buffer.from([255, 218]);
    const pixels = Buffer.from(copy).subarray(Buffer.from(copy).indexOf(sos), -2);
    expect(source.indexOf(pixels)).toBe(source.indexOf(sos));
    const sized = printWidth(source, 72);
    const { type, width } = imageInfo(sized);
    expect(printSize(sized, type, width)).toBeCloseTo(72);
    expect(jpeg(sized).orientation).toBe(orientation);
    expect(Buffer.from(sized).includes('unpublished')).toBe(false);
  }
});

test('rejects truncated pictures even if dimensions are available, without falling back to private bytes', () => {
  const damaged = privatePhoto().subarray(0, -50);
  expect(() => imageInfo(damaged)).toThrow('damaged');
  expect(printImage(damaged)).toHaveLength(0);
  const hostile = privatePhoto();
  hostile.writeUInt16BE(65535, 4);
  expect(() => jpeg(hostile)).toThrow('damaged');
  expect(printImage(hostile)).toHaveLength(0);
});

test('unreadable TIFF offsets cannot spill into a different marker', () => {
  const data = privatePhoto();
  data.writeUInt32BE(0xfffffff0, data.indexOf('Exif') + 10);
  const clean = printImage(data);
  expect(jpeg(clean).orientation).toBe(1);
  expect(Buffer.from(clean).includes('unpublished')).toBe(false);
});
