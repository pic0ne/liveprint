import type { Box } from './geometry';

const unit = (value: number) => Math.min(1, Math.max(0, value));
const full = (): Box => ({ x: 0, y: 0, width: 1, height: 1 });

/** Fractions of the original page. Use the high-resolution original for the crop, never this selection preview. */
export function regionPicker(source: HTMLCanvasElement, initial?: Box) {
  const panel = document.createElement('div');
  panel.className = 'capture-region';
  const reset = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Entire page', className: 'quiet' });
  const scale = Math.min(1, 1400 / Math.max(source.width, source.height));
  const canvas = Object.assign(document.createElement('canvas'), {
    width: Math.max(1, Math.round(source.width * scale)), height: Math.max(1, Math.round(source.height * scale)), tabIndex: 0,
  });
  canvas.setAttribute('role', 'group');
  canvas.setAttribute('aria-label', 'Region on the original page. Arrow keys move the box. Shift and arrows resize it.');
  const context = canvas.getContext('2d')!;
  const readout = document.createElement('span');
  readout.setAttribute('role', 'status');
  const help = Object.assign(document.createElement('p'), { className: 'ocr-help', textContent: 'Drag to select a region. Arrow keys move the box. Shift + arrows resize it.' });
  const tools = document.createElement('div');
  tools.append(reset, readout);
  panel.append(canvas, tools, help);

  let box = initial?.width && initial.height ? { x: initial.x, y: initial.y, width: initial.width, height: initial.height } : full();
  function draw() {
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const { x, y, width, height } = box;
    const w = canvas.width, h = canvas.height;
    const line = Math.max(2, Math.round(w / 260));
    context.fillStyle = 'rgba(20,22,26,0.44)';
    context.beginPath();
    context.rect(0, 0, w, h);
    context.rect(x * w, y * h, width * w, height * h);
    context.fill('evenodd');
    context.strokeStyle = '#ad1f1f';
    context.lineWidth = line;
    context.strokeRect(x * w + line / 2, y * h + line / 2, Math.max(0, width * w - line), Math.max(0, height * h - line));
    readout.textContent = `${Math.round(100 * width)}% × ${Math.round(100 * height)}% at ${Math.round(100 * x)}%, ${Math.round(100 * y)}%`;
  }
  reset.onclick = () => { box = full(); draw(); canvas.focus(); };
  const coords = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    return { x: unit((event.clientX - rect.left) / rect.width), y: unit((event.clientY - rect.top) / rect.height) };
  };
  let start: { x: number; y: number } | undefined;
  canvas.onpointerdown = (event) => {
    if (!event.isPrimary || event.button) return;
    canvas.setPointerCapture(event.pointerId);
    start = coords(event);
  };
  canvas.onpointermove = (event) => {
    if (!start || !canvas.hasPointerCapture(event.pointerId)) return;
    const end = coords(event);
    const width = Math.abs(start.x - end.x), height = Math.abs(start.y - end.y);
    if (width < 0.008 || height < 0.008) return;
    box = { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width, height };
    draw();
  };
  canvas.onlostpointercapture = () => { start = undefined; };
  canvas.onkeydown = (event) => {
    const step = event.altKey ? 0.0025 : 0.015;
    const dx = event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0;
    const dy = event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    if (event.shiftKey) {
      box.width = Math.min(1 - box.x, Math.max(0.01, box.width + dx));
      box.height = Math.min(1 - box.y, Math.max(0.01, box.height + dy));
    } else {
      box.x = Math.min(1 - box.width, unit(box.x + dx));
      box.y = Math.min(1 - box.height, unit(box.y + dy));
    }
    draw();
  };
  draw();
  return { panel, selected: () => box };
}
