import type { Bytes } from '../../protocol';
import { DocumentDialog } from '../dialog';
import { type Comparison, comparePages, type Documents, WIDTH } from './comparePages';
import type { Difference, Focus } from './differences';
import { bounds, type Box } from './geometry';
import { drawPage, readPdf } from './reader';

const LIMIT = 100;
const button = (text: string, label: string) => {
  const b = Object.assign(document.createElement('button'), { type: 'button', textContent: text });
  b.setAttribute('aria-label', label);
  return b;
};
const explanation = 'Compares the appearance of corresponding pages on this device. Small details can be missed. Reflow can move the same words to a different page. This does not verify the source or compare hidden data.';

async function range(count: number, dialog: DocumentDialog) {
  if (count <= LIMIT) return { from: 1, to: count };
  const label = Object.assign(document.createElement('label'), { textContent: 'Compare pages ' });
  const part = document.createElement('select');
  for (let from = 1; from <= count; from += LIMIT) {
    part.add(new Option(`${from}–${Math.min(count, from + LIMIT)}`, String(from)));
  }
  label.append(part);
  if (!await dialog.choose('Compare printed pages', [explanation], [['start', 'Compare']], label)) return;
  const from = Number(part.value);
  return { from, to: Math.min(count, from + LIMIT - 1) };
}

/** For aligned revisions use the same print coordinates on both sides. Seek a few clear
 * pixels on both pages at the edges, so a nearby heading isn't sliced through the middle. */
function detail(pages: HTMLCanvasElement[], box: Box): Box {
  const { width, height } = pages[0]!;
  const w = Math.min(width, Math.max(610, Math.ceil(width * box.width) + 108));
  const h = Math.min(height, Math.max(180, Math.ceil(height * box.height) + 130));
  const left = Math.round(Math.max(0, Math.min(width - w, width * (box.x + box.width / 2) - w / 2)));
  const top = Math.round(Math.max(0, Math.min(height - h, height * (box.y + box.height / 2) - h / 2)));
  function trim(bottom: boolean) {
    if (bottom ? top + h === height : !top) return 0;
    const band = Math.min(42, h);
    const strips = pages.map((page) => page.getContext('2d')!.getImageData(left, top + (bottom ? h - band : 0), w, band).data);
    let blank = 0;
    for (let i = 0; i < band; i++) {
      const start = (bottom ? band - 1 - i : i) * w * 4;
      const clear = strips.every((data) => {
        for (let k = start; k < start + w * 4; k += 4) {
          if (data[k]! < 243 || data[k + 1]! < 243 || data[k + 2]! < 243) return false;
        }
        return true;
      });
      blank = clear ? blank + 1 : 0;
      if (blank === 7) return i - 6;
    }
    return 0;
  }
  const above = trim(false), below = trim(true);
  return { x: left, y: top + above, width: w, height: h - above - below };
}

function frame(pages: (HTMLCanvasElement | undefined)[], a?: Focus, b?: Focus) {
  const [left, right] = pages;
  if (!left || !right || !a || !b || left.width !== right.width || left.height !== right.height ||
    Math.abs(a.box.y - b.box.y) > 0.1 || Math.abs(a.box.x - b.box.x) > 0.2) return;
  return detail([left, right], bounds([a.box, b.box]));
}

function side(name: string) {
  const figure = document.createElement('figure');
  const label = document.createElement('figcaption');
  const excerpt = document.createElement('bdi');
  const location = document.createElement('div');
  location.className = 'compare-page';
  const picture = document.createElement('canvas');
  const outline = document.createElement('span');
  location.append(picture, outline);
  label.append(Object.assign(document.createElement('strong'), { textContent: name }), excerpt);
  figure.append(label, location);
  return {
    figure,
    show(canvas: HTMLCanvasElement | undefined, target: Focus | undefined, full: boolean, text: boolean, shared?: Box) {
      excerpt.textContent = !canvas ? 'No page' : !text ? '' : target?.text || 'No matching text';
      picture.setAttribute('aria-label', name + (excerpt.textContent ? ' · ' + excerpt.textContent : ' page detail'));
      picture.setAttribute('role', 'img');
      location.hidden = !canvas;
      if (!canvas) return;
      const b = target?.box;
      const width = canvas.width, height = canvas.height;
      const { x: left, y: top, width: w, height: h } = full || !b ?
        { x: 0, y: 0, width, height } : shared ?? detail([canvas], b);
      picture.width = w;
      picture.height = h;
      picture.getContext('2d')!.drawImage(canvas, left, top, w, h, 0, 0, w, h);
      outline.hidden = !b || b.width >= 1 && b.height >= 1;
      if (!b) return;
      outline.classList.toggle('nearby', !!target?.anchor);
      outline.style.left = (width * b.x - left) / w * 100 + '%';
      outline.style.top = (height * b.y - top) / h * 100 + '%';
      outline.style.width = width * b.width / w * 100 + '%';
      outline.style.height = height * b.height / h * 100 + '%';
    },
  };
}

/** Keep at most one pair of full pages. A quick sequence of navigation keys discards stale renders. */
async function review(report: Comparison, documents: Documents, summary: string, dialog: DocumentDialog) {
  const group = Object.assign(document.createElement('div'), { className: 'compare' });
  const bar = Object.assign(document.createElement('div'), { className: 'compare-bar' });
  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Compare differences');
  if (report.words.length) select.add(new Option(`Text (${report.words.length})`, 'words'));
  select.add(new Option(`Appearance (${report.appearance.length})`, 'appearance'));
  const prev = button('←', 'Previous difference'), next = button('→', 'Next difference');
  const where = document.createElement('select');
  where.setAttribute('aria-label', 'Page with differences');
  const whole = button('Full page', 'Full page');
  whole.setAttribute('aria-pressed', 'false');
  bar.append(select, prev, where, next, whole);
  const old = side('Original'), current = side('Preview');
  const pane = Object.assign(document.createElement('div'), { className: 'compare-pair' });
  pane.append(old.figure, current.figure);
  const status = Object.assign(document.createElement('p'), { className: 'compare-status' });
  status.setAttribute('role', 'status');
  const help = Object.assign(document.createElement('p'), { className: 'ocr-help' });
  const notes = [explanation, 'Text excerpts are inferred. A dashed box points to a nearby word.'];
  if (report.skipped) notes.push(`Used appearance only on ${report.skipped} ${report.skipped === 1 ? 'page' : 'pages'} with missing, obscured or hard-to-read text.`);
  help.textContent = notes.join(' ');
  group.append(bar, status, pane, help);
  const pending = dialog.choose('Compare printed pages', [summary], [['edit', 'Edit near change']], group, 'manage');
  let list: Difference[] = [], at = 0, drawn = -1;
  let cache: (HTMLCanvasElement | undefined)[] = [];
  let render = new AbortController();
  const discard = () => {
    render.abort();
    for (const canvas of cache) if (canvas) canvas.width = 0;
    cache = [];
    drawn = -1;
  };
  dialog.signal.addEventListener('abort', discard, { once: true });
  const show = async (index: number) => {
    at = (index + list.length) % list.length;
    const change = list[at]!;
    const { page, before, after } = change;
    where.value = String(page);
    const title = `${at + 1} of ${list.length} · Page ${page}`;
    const wording = select.value === 'words';
    dialog.primary('Edit near change', false);
    prev.disabled = next.disabled = list.length === 1;
    if (drawn !== page) {
      discard();
      const { signal } = render = new AbortController();
      status.textContent = title + ' · Loading…';
      pane.hidden = true;
      try {
        for (const pdf of documents) {
          if (page > pdf.numPages) { cache.push(undefined); continue; }
          const part = await pdf.getPage(page);
          try {
            const canvas = await drawPage(part, WIDTH, signal);
            signal.throwIfAborted();
            cache.push(canvas);
          } finally { part.cleanup(); }
        }
        drawn = page;
      } catch {
        if (!signal.aborted) status.textContent = title + ' · Could not display this page.';
        return;
      }
    }
    const full = whole.getAttribute('aria-pressed') === 'true';
    const shared = full ? undefined : frame(cache, before, after);
    old.show(cache[0], before, full, wording, shared);
    current.show(cache[1], after, full, wording, shared);
    pane.hidden = false;
    const details = wording && !change.note ? `Original “${before?.text || '—'}”, preview “${after?.text || '—'}”` : '';
    status.textContent = change.note ? title + ' · ' + change.note : title;
    if (details) status.append(Object.assign(document.createElement('span'), { className: 'visually-hidden', textContent: ' · ' + details }));
    dialog.primary('Edit near change', !!after);
  };
  const chooseList = () => {
    const page = list[at]?.page;
    list = select.value === 'words' ? report.words : report.appearance;
    where.replaceChildren();
    for (const n of new Set(list.map((item) => item.page))) where.add(new Option(`Page ${n}`, String(n)));
    void show(Math.max(0, list.findIndex((item) => item.page === page)));
  };
  select.onchange = chooseList;
  where.onchange = () => void show(list.findIndex((item) => item.page === Number(where.value)));
  whole.onclick = () => {
    whole.setAttribute('aria-pressed', String(whole.getAttribute('aria-pressed') !== 'true'));
    void show(at);
  };
  prev.onclick = () => void show(at - 1);
  next.onclick = () => void show(at + 1);
  chooseList();
  try {
    if (await pending !== 'edit') return;
    const { after, page } = list[at]!;
    if (after) return { page: page - 1, phrase: after.text, fx: after.box.x + after.box.width * 0.15,
      fy: after.box.y + Math.min(after.box.height / 2, 0.02) };
  } finally { discard(); }
}

export async function compare(input: File, print: (signal: AbortSignal) => Promise<Bytes>) {
  const dialog = new DocumentDialog('Compare printed pages', input.name);
  const { signal } = dialog;
  try {
    dialog.progress('Preparing a local PDF of the current draft…');
    const printed = await print(signal);
    const original = await readPdf(new Uint8Array(await input.arrayBuffer()), signal, input, dialog);
    const preview = await readPdf(printed, signal, new File([], 'Preview.pdf'));
    const count = Math.max(original.numPages, preview.numPages);
    const selected = await range(count, dialog);
    if (!selected) return;
    const { from, to } = selected;
    const documents: Documents = [original, preview];
    const report = await comparePages(documents, from, to, signal, (message) => dialog.progress(message));
    signal.throwIfAborted();
    const scope = count > LIMIT ? `Pages ${from}–${to}. ` : '';
    if (!report.changed) {
      const result = count === 1 ? 'Both pages rendered alike.' : `All ${to - from + 1} pages rendered alike.`;
      await dialog.choose('No visible differences found', [scope + result, explanation], [], undefined, 'manage');
      return;
    }
    const pages = report.changed === 1 ? '1 page differs.' : `${report.changed} pages differ.`;
    return await review(report, documents, scope + pages, dialog);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    dialog.close();
  }
}
