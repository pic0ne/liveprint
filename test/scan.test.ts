import { createCanvas, loadImage } from '@napi-rs/canvas';
import { expect, test } from 'vitest';
import { illustratedPhoto, invoicePhoto, photographedPdf } from '../bench/document-fixtures.mjs';
import { illustrations } from '../src/interop/ocr/illustrations';
import { extraNumbers } from '../src/interop/ocr/columns';
import { detectGrids, gridRules } from '../src/interop/ocr/rulings';
import { boxes } from '../src/interop/ocr/words';
import { analyse, originalBox, rotation } from '../src/interop/ocr/scan';
import { ocrFragments } from '../src/interop/ocr/recognize';
import { inlines } from '../src/interop/pdf/geometry';
import { plain } from '../src/interop/rich';

test.each([0, 4.3, -7, 90, -90, 180, 95.6])('finds lines in a photograph rotated by %s degrees', async (degrees) => {
  for (const faint of [false, true]) {
    const pdf = photographedPdf(degrees, faint);
    const jpeg = pdf.subarray(pdf.indexOf(Buffer.from([0xff, 0xd8])), pdf.lastIndexOf(Buffer.from([0xff, 0xd9])) + 2);
    const image = await loadImage(jpeg);
    const canvas = createCanvas(720, 900);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0, 720, 900);
    const result = analyse(ctx.getImageData(0, 0, 720, 900).data, 720, 900);
    // Opposite orientations have the same baselines. Text confidence breaks that tie in the worker.
    const delta = degrees + result.angle;
    expect(Math.abs(delta - Math.round(delta / 180) * 180)).toBeLessThan(0.5);
    expect(result.faint).toBe(faint);
    expect(result.text).toBe(true);
  }
});

test('blank pages are left alone', () => {
  expect(analyse(new Uint8ClampedArray(128 * 240 * 4).fill(255), 128, 240)).toEqual({ angle: 0, text: false, faint: false });
});

test('illustrations keep adjoining panels, excluding text, tables and blank paper', async () => {
  const image = await loadImage(illustratedPhoto());
  const ctx = createCanvas(720, 900).getContext('2d');
  ctx.drawImage(image, 0, 0, 720, 900);
  const data = ctx.getImageData(0, 0, 720, 900).data;
  const text = [[92, 113, 992, 298], [92, 974, 992, 350]];
  const words = (boxes: number[][]) => boxes.map((box, i) => [5, 1, i, 1, 1, 1, ...box, 92, 'words'].join('\t')).join('\n');
  const find = (tsv: string, grids?: { xs: number[]; ys: number[] }[]) =>
    illustrations(data, 720, 900, { tsv, grids }, 1200, 1500);
  const figures = find(words(text));
  expect(figures).toHaveLength(1);
  const box = figures[0]!;
  expect(box.x).toBeGreaterThan(94);
  expect(box.y).toBeGreaterThan(444);
  expect(box.width).toBeGreaterThan(940);
  expect(box.height).toBeGreaterThan(412);
  expect(box.y + box.height).toBeLessThan(952);
  expect(find(words(text), [{ xs: [100, 450, 1100], ys: [440, 500, 930] }])).toEqual([]);
  expect(find(words([...text, [100, 440, 1000, 490]]))).toEqual([]);
  data.fill(255);
  expect(find('')).toEqual([]);
});

test('lines full of descenders in one paragraph keep the type size of adjacent lines', () => {
  const tsv = [24, 24, 32, 24, 54].map((height, i) =>
    [5, 1, 1, 1, i, 1, 20, 40 * i, 100, height, 95, 'growing'].join('\t')).join('\n');
  const lines = ocrFragments({ tsv, text: 'growing', confidence: 95 }, 1);
  expect(lines.map((line) => line.size)).toEqual([31, 31, 31, 31, 69]);
});

test.each([0, 0.8, 2])('finds just the closed grid on a printed invoice with %s px rules', async (rule) => {
  const image = await loadImage(invoicePhoto(0, rule));
  const context = createCanvas(1200, 1500).getContext('2d');
  context.drawImage(image, 0, 0);
  const grids = detectGrids(context.getImageData(0, 0, 1200, 1500).data, 1200, 1500);
  expect(grids).toHaveLength(rule ? 1 : 0);
  if (!rule) return;
  const { rules, verticals } = gridRules(grids, 0.5);
  expect(rules).toHaveLength(8);
  expect(verticals).toHaveLength(5);
  expect(verticals[2]!.x).toBeCloseTo(365.5, 0);
  expect(rules[0]!.y).toBeCloseTo(230, 0);
});

test('a second reading can add a missed quantity without moving a trusted figure to another row', () => {
  const row = (n: number, x: number, text: string, confidence = 92) =>
    [5, 1, 1, 1, n, 1, x, n * 75, 35, 18, confidence, text].join('\t');
  const original = [row(1, 30, 'Tea'), row(1, 180, '12.30'), row(2, 30, 'Bread'), row(2, 180, '12.30')];
  const first = [...boxes(original.join('\n'))];
  const next = [original[0]!, row(1, 130, '7'), ...original.slice(1)];
  const compare = (data: string[]) => extraNumbers(first, [...boxes(data.join('\n'))]);
  expect(compare(next)).toEqual(new Set([1]));
  expect(compare([...next.slice(0, 4), row(2, 180, '12.38')])).toBeUndefined();
  expect(compare([...next.slice(0, 4), row(3, 180, '12.30')])).toBeUndefined();
  expect(compare([...original, row(2, 130, 'unknown')])).toBeUndefined();
  const tsv = [...next, row(2, 130, 'Fi', 37)].join('\n');
  const tokens = ocrFragments({ tsv, confidence: 96, text: '', rechecked: new Map([[5, '7']]), added: new Set([1]) }, 1);
  expect(tokens.filter((w) => w.uncertain).map((w) => w.text)).toEqual(['7', '7']);
});

test('review rectangles undo a turn around the expanded page center and stay inside the original', () => {
  const box = { x: 0.125, y: 0.25, width: 0.5, height: 0.125 };
  const near = (value: number) => expect.closeTo(value, 9);
  expect(originalBox(box, rotation(400, 800, -90))).toEqual({ x: near(0.625), y: near(0.125), width: near(0.125), height: near(0.5) });
  expect(originalBox(box, rotation(400, 800, 90))).toEqual({ x: near(0.25), y: near(0.375), width: near(0.125), height: near(0.5) });
  for (const degrees of [-6.5, 0, 93, -84, 180]) {
    const full = originalBox({ x: 0, y: 0, width: 1, height: 1 }, rotation(1230, 1800, degrees));
    expect(full).toEqual({ x: near(0), y: near(0), width: near(1), height: near(1) });
  }
});

test('OCR uses line baselines, paragraph sizes and right-to-left word order', () => {
  const tsv = [
    '5\t1\t1\t1\t1\t1\t62\t10\t45\t16\t90\tمرحبا',
    '5\t1\t1\t1\t1\t2\t10\t8\t42\t18\t90\tبكم',
    '5\t1\t1\t1\t2\t1\t10\t40\t40\t14\t90\tTest',
  ].join('\n');
  const tokens = ocrFragments({ tsv, confidence: 90, text: 'مرحبا بكم\nTest' }, 0.5);
  expect(tokens).toHaveLength(3);
  expect(new Set(tokens.map((t) => t.size)).size).toBe(1);
  expect(tokens[0]?.baseline).toBe(tokens[1]?.baseline);
  expect(plain(inlines([tokens[1]!, tokens[0]!]))).toBe('مرحبا بكم');
});
