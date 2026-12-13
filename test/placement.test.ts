import { expect, test } from 'vitest';
import { placement, type Placement } from '../src/interop/placement';
import { element } from '../src/interop/tree';
import { wordPlacement } from '../src/interop/word/picture';
import { Styles } from '../src/interop/odt/styles';

const plan = (frame: Placement) => placement(480, 320, 360, frame);

test('DrawingML, strict percentages and VML describe the same visible pixels', () => {
  const shape = element('v:shape', [
    element('v:imagedata', [], { cropleft: '32768f', cropbottom: '.5' }),
  ], { style: 'height:80pt;width:120pt;flip:x' });
  const image = element('pic:pic', [
    element('a:srcRect', [], { l: '50%', b: '50000' }),
    element('pic:spPr', [element('a:xfrm', [
      element('a:ext', [], { cx: '1524000', cy: '1016000' }),
    ], { flipH: 'true' })]),
  ]);
  const vml = wordPlacement(shape), drawing = wordPlacement(image);
  expect(vml.flipX && drawing.flipX).toBe(true);
  expect(plan(vml)).toEqual(plan(drawing));
  expect(plan(drawing)).toMatchObject({ pixelsX: 240, pixelsY: 160, x: { from: 240, size: 240 }, y: { from: 0, size: 160 }, points: 120 });
});

test('Writer rounds clip lengths, inherits graphic styles and uses radians with the opposite sign', () => {
  const graphic = element('style:graphic-properties', [], { 'fo:clip': 'rect(0in, 0in, 1.6665in, 2.4992in)', 'style:mirror': 'horizontal' });
  const style = (name: string, parent: string) => element('style:style', parent ? [] : [graphic], {
    'style:name': name, 'style:family': 'graphic', 'style:parent-style-name': parent,
  });
  const styles = new Styles(undefined, element('office:document', [
    element('office:automatic-styles', [style('base', ''), style('frame', 'base')]),
  ]));
  const frame = styles.placement(element('draw:frame', [], {
    'draw:style-name': 'frame', 'svg:width': '120pt', 'svg:height': '80pt', 'draw:transform': 'rotate (-1.5707963267949) translate (1in 2in)',
  }));
  expect(frame.flipX).toBe(true);
  const turned = plan(frame);
  expect(turned.points).toBeCloseTo(80);
  expect(turned).toMatchObject({ pixelsX: 160, pixelsY: 240, x: { from: 240, size: 240 }, y: { from: 0, size: 160 } });
});

test('insets, padding and clipping against the destination rectangle', () => {
  const pad = plan({ crop: [-0.5, 0, 0, -0.5], width: 120, height: 80 });
  expect(pad.x.start).toBeCloseTo(1 / 3);
  expect(pad).toMatchObject({ pixelsX: 720, pixelsY: 480, x: { size: 480 }, y: { size: 320 } });
  expect(plan({ fill: [-1, 0, 0, -1] })).toMatchObject({ x: { from: 240, size: 240 }, y: { from: 0, size: 160 } });
  expect(plan({ width: 120, height: 160, fit: 'cover', position: [1, 0.5] }).x).toMatchObject({ from: 240, size: 240 });
  expect(plan({ width: 120, height: 160, fit: 'contain' }).y).toMatchObject({ from: 0, size: 320, fraction: 0.5 });
});

test('unreadable crops and masks never restore the entire picture', () => {
  expect(() => plan({ crop: [1, 0, 0, 0] })).toThrow();
  expect(() => plan({ fill: [0, Infinity, 0, 0] })).toThrow();
  expect(() => plan({ crop: [NaN, 0, 0, 0] })).toThrow();
  expect(() => wordPlacement(element('pic:spPr', [element('a:custGeom')]))).toThrow();
  const large = placement(6000, 4200, 4500, { width: 90, height: 65, angle: Math.PI / 3 });
  expect(large.pixelsX * large.pixelsY).toBeLessThan(9_010_000);
  expect(Math.max(large.pixelsX, large.pixelsY)).toBeLessThanOrEqual(4096);
})
