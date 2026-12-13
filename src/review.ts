import type { Text } from '@codemirror/state';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { closestColumn, closestMark, type Doc, type Original, type PageMark } from './doc';
import { download } from './files';
import { DocumentDialog } from './interop/dialog';
import { cellStarts, positionIndex } from './reviewPositions';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => $<HTMLButtonElement>(id);

export interface CaptureRequest {
  page: number;
  loadPage?: () => Promise<PDFPageProxy>;
  canvas: HTMLCanvasElement;
  mark?: PageMark;
  offset?: number;
  width: number;
}

const label = (original: Original) => {
  if (original.format === 'Image') return 'Scanned image';
  if (original.method === 'inferred') return 'Reconstructed PDF';
  if (original.method === 'converted') return `Imported ${original.format}`;
  return original.method === 'source' ? 'Recovered source' : 'Unverified source';
};

/** One on-demand original page at a time. Never use a PDF embed or put any of its links or scripts in the DOM. */
export class Review {
  readonly #jump: (offset: number) => void;
  readonly #text: () => Text;
  readonly #paper = $('original-paper');
  readonly #mark = $('original-mark');
  readonly #scroller = $('original-scroll');
  readonly #pageField = $<HTMLInputElement>('original-page');
  #original?: Original;
  #marks: PageMark[] = [];
  #tables = new Map<number, number>();
  #column = -1;
  #checks: number[] = [];
  #comments: number[] = [];
  #page = 0;
  #width = 0;
  #index = -1;
  #open = false;
  #session = new AbortController();
  #render = new AbortController();
  #pdf: Promise<PDFDocumentProxy> | null = null;
  positions?: Uint32Array;
  checked?: Uint8Array;

  get reviewing(): boolean { return this.#open; }
  get #items() { return this.#original?.feedback ?? this.#marks; }
  get #owner() { return this.#tables.get(this.#marks[this.#index]?.table ?? -1) ?? this.#index; }

  constructor(text: () => Text, jump: (offset: number) => void, save: () => void, capture: (request: CaptureRequest) => void) {
    this.#text = text;
    this.#jump = jump;
    const note = $('review-note');
    new ResizeObserver(() => {
      if (note.scrollHeight > note.clientHeight) note.tabIndex = 0;
      else note.removeAttribute('tabindex');
    }).observe(note);
    new ResizeObserver(() => {
      if (this.#open && !this.#paper.hidden) this.#reveal();
    }).observe(this.#scroller);
    button('show-original').onclick = () => { this.#show(!this.#original?.feedback || !this.#open); save(); };
    button('show-preview').onclick = () => { this.#show(false); save(); };
    button('previous-page').onclick = () => this.#navigate(this.#page - 1);
    button('next-page').onclick = () => this.#navigate(this.#page + 1);
    this.#pageField.onchange = () => this.#navigate(this.#pageField.valueAsNumber || this.#page);
    this.#pageField.onkeydown = (event) => {
      if (event.key === 'Enter') this.#pageField.blur();
    };
    button('next-check').onclick = () => {
      const remaining = this.#checks.filter((i) => !this.checked?.[i]);
      this.#go(remaining.find((i) => i > this.#index) ?? remaining[0] ?? -1);
    };
    button('previous-comment').onclick = () => {
      const current = this.#comments.indexOf(this.#index);
      this.#go(this.#comments[current - 1] ?? this.#comments.at(-1) ?? -1);
    };
    button('next-comment').onclick = () => {
      const current = this.#comments.indexOf(this.#index);
      this.#go(this.#comments[current + 1] ?? this.#comments[0] ?? -1);
    };
    button('comment-link').onclick = () => this.#go(this.#index);
    button('check-toggle').onclick = () => {
      const owner = this.#owner;
      if (!this.checked || !this.#items[owner]?.issue) return;
      this.checked[owner] = this.checked[owner] ? 0 : 1;
      this.#highlight();
      save();
    };
    button('capture').onclick = () => {
      const canvas = this.#paper.querySelector('canvas');
      const pdf = this.#pdf, page = this.#page;
      if (!canvas || !pdf && this.#original?.format !== 'Image' || this.#paper.hidden) return;
      capture({
        canvas, page, mark: this.#marks[this.#owner], offset: this.positions?.[this.#owner], width: this.#width,
        loadPage: pdf ? () => pdf.then((doc) => doc.getPage(page)) : undefined,
      });
    };
    button('zoom-original').onclick = () => {
      const zoomed = this.#paper.classList.toggle('zoomed');
      button('zoom-original').setAttribute('aria-pressed', String(zoomed));
      this.#reveal();
    };
    this.#paper.addEventListener('click', (event) => {
      const box = this.#paper.getBoundingClientRect();
      const x = (event.clientX - box.left) / box.width, y = (event.clientY - box.top) / box.height;
      const index = closestMark(this.#marks, this.#page, x, y);
      this.#go(index, closestColumn(this.#marks[index], x, y));
    });
    this.#paper.onkeydown = (event) => {
      if (!this.positions?.length) return;
      if (event.key === 'Enter') {
        event.preventDefault(); // Focus moves to the editor. Do not insert a newline there.
        this.#go(this.#index, this.#column);
      } else if (['ArrowLeft', 'ArrowRight'].includes(event.key)) {
        const cells = this.#cells(this.#index);
        if (!cells) return;
        event.preventDefault();
        const next = this.#column + (event.key === 'ArrowLeft' ? -1 : 1);
        this.#select(this.#index, Math.min(cells.length - 1, Math.max(-1, next)));
      } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        const index = this.#index + (event.key === 'ArrowDown' ? 1 : -1);
        if (this.#marks[index]) this.#select(index, this.#marks[index]?.row ? this.#column : -1);
      }
    };
  }

  load({ original, positions, checked, reviewing }: Doc, show = false): void {
    this.#closeSession();
    this.#original = original;
    this.positions = positions;
    this.#marks = original?.marks ?? [];
    this.#column = -1;
    this.#tables.clear();
    this.#marks.forEach(({ table, row }, i) => { if (table && !row) this.#tables.set(table, i); });
    this.#checks = this.#marks.flatMap((mark, i) => mark.issue && !mark.comment ? [i] : []);
    this.#comments = original?.feedback?.map((_, i) => i) ?? this.#marks.flatMap((mark, i) => mark.comment ? [i] : []).sort((a, b) => {
      const left = this.#marks[a]!, right = this.#marks[b]!;
      return left.page - right.page || left.y - right.y || left.x - right.x;
    });
    const count = this.#items.length;
    this.checked = this.#checks.length || this.#comments.length ? checked?.length === count ? checked : new Uint8Array(count) : undefined;
    this.#index = count ? 0 : -1;
    if (original?.feedback && this.checked) {
      const next = this.checked.indexOf(0);
      if (next >= 0) this.#index = next;
    }
    this.#page = this.#marks[0]?.page ?? 1;
    $('review-tools').hidden = !original;
    $('compare-pages').hidden = original?.format !== 'PDF' || original.method === 'inferred';
    $('review-info').textContent = original ? label(original) : '';
    $('review-info').title = original ? `Import details and original file · ${original.input.name}` : '';
    $('review-info').setAttribute('aria-label', `${original ? label(original) : ''} · Import details and original file`);
    $('next-check').hidden = !this.#checks.length;
    $('previous-comment').hidden = !original?.feedback || this.#comments.length < 2;
    $('next-comment').hidden = this.#comments.length < (original?.feedback ? 2 : 1);
    this.#pageField.max = String(original?.pages ?? 1);
    $('page-count').textContent = `of ${original?.pages ?? 1}`;
    this.#paper.tabIndex = this.#marks.length ? 0 : -1;
    this.#paper.classList.remove('zoomed');
    button('zoom-original').setAttribute('aria-pressed', 'false');
    this.#show(!!reviewing && (!!original?.feedback || original?.format === 'Image' || original?.format === 'PDF' && (!original.locked || show)));
  }

  cursor(offset: number): void {
    if (!this.positions?.length || this.#original?.feedback) return;
    if (this.positions[this.#index] === offset && this.#column < 0) return;
    let index = positionIndex(this.positions, offset);
    while (this.#marks[index]?.comment) {
      if (this.#marks[index]?.comment !== 'unlinked' && this.positions[index] === offset) break;
      if (--index < 0) return;
    }
    const cells = this.#cells(index);
    let column = -1;
    if (cells && this.#text().lineAt(offset).from === this.positions[index]) {
      while (column + 1 < cells.length && cells[column + 1]! <= offset) column++;
    }
    if (index !== this.#index || this.#column !== column) this.#select(index, column);
  }

  #cells(index: number) {
    const count = this.#marks[index]?.row?.cells?.length;
    const start = this.positions?.[index];
    if (!count || start === undefined) return;
    const doc = this.#text();
    if (start > doc.length) return;
    const line = doc.lineAt(start);
    if (line.from !== start) return;
    return cellStarts(line.text, count)?.map((at) => at + start);
  }

  async info(canRepeat: boolean): Promise<boolean> {
    const original = this.#original;
    if (!original) return false;
    const dialog = new DocumentDialog(label(original), original.input.name);
    try {
      const actions: ['download' | 'repeat', string][] = [['download', 'Download original']];
      if (canRepeat) actions.push(['repeat', 'Import again…']);
      const action = await dialog.choose(label(original), [
        original.format === 'Image' ? 'This copy comes from a scan. Check it against the original before sharing.' :
          original.method === 'inferred' ? 'Markdown was inferred from the printed pages. Compare it with the original before sharing.' :
          original.method === 'converted' ? 'The document was converted to Markdown. Some layout and styles may differ.' :
            original.method === 'unverified' ? 'This source could not be verified against the printed pages. It may include different or unprinted material.' :
              'The Markdown came from a source package. It may include unprinted material.',
        ...original.notes,
        canRepeat ? 'Import again starts a separate copy from the original. This draft and its checks stay in Recent.' : '',
        canRepeat ? 'To remove this copy and its original, use Recent → Manage local copies.' : 'Download the original before leaving this tab.',
      ], actions);
      if (action === 'download') download(original.input.name, original.input);
      return action === 'repeat';
    } finally { dialog.close(); }
  }

  #show(open: boolean): void {
    const comments = this.#original?.feedback;
    const original = open && !comments;
    this.#open = open;
    $('original-view').toggleAttribute('data-comments', !!comments);
    const image = this.#original?.format === 'Image';
    $('original-view').setAttribute('aria-label', comments ? 'Reviewer comments' : image ? 'Original image' : 'Original PDF');
    $('original-view').hidden = !open;
    $('pages').inert = original;
    $('split').toggleAttribute('data-original', original);
    $('show-original').textContent = comments ? `Comments (${comments.length})` : 'Original';
    $('show-original').setAttribute('aria-pressed', String(open));
    $('show-preview').hidden = !!comments;
    $('show-preview').setAttribute('aria-pressed', String(!open));
    $('show-original').parentElement!.hidden = !comments && !image && this.#original?.format !== 'PDF';
    if (original) void this.#draw();
    else {
      this.#closeSession();
      if (open) this.#highlight();
    }
  }

  #closeSession(): void {
    this.#render.abort();
    this.#session.abort();
    this.#pdf = null;
    this.#paper.querySelector('canvas')?.remove();
    this.#paper.hidden = true;
  }

  #go(index: number, column = -1): void {
    const offset = this.positions?.[index];
    if (offset === undefined) return;
    const cell = column >= 0 ? this.#cells(index)?.[column] : undefined;
    this.#select(index, cell === undefined ? -1 : column);
    if (this.#items[index]?.comment !== 'unlinked') this.#jump(cell ?? offset);
  }

  #select(index: number, column = -1): void {
    this.#column = column;
    this.#index = index;
    const page = this.#marks[index]?.page ?? this.#page;
    if (page !== this.#page) this.#navigate(page, index);
    else if (this.#open && (this.#original?.feedback || !this.#paper.hidden)) this.#highlight();
  }

  #navigate(page: number, index = -1): void {
    this.#page = Math.max(1, Math.min(this.#original?.pages ?? 1, Math.round(page)));
    this.#index = index;
    if (this.#open) void this.#draw();
  }

  async #draw(): Promise<void> {
    const original = this.#original;
    if (!original || !this.#open) return;
    const n = this.#page;
    this.#pageField.value = String(n);
    button('previous-page').disabled = n <= 1;
    button('next-page').disabled = n >= (original.pages ?? 1);
    this.#render.abort();
    const { signal } = this.#render = new AbortController();
    this.#paper.hidden = true;
    $('check-toggle').hidden = true;
    $('comment-link').hidden = true;
    button('capture').disabled = true;
    this.#navigation(true);
    $('review-note').removeAttribute('data-comment');
    $('review-note').removeAttribute('tabindex');
    $('review-note').textContent = `Loading page ${n}…`;
    try {
      if (original.format === 'Image') {
        const { photoPage } = await import('./interop/ocr/photo');
        const canvas = await photoPage(new Uint8Array(await original.input.arrayBuffer()), signal);
        signal.throwIfAborted();
        this.#showPage(canvas, 792 * canvas.width / Math.max(canvas.width, canvas.height));
        return;
      }
      const { readPdf, drawPage } = await import('./interop/pdf/reader');
      signal.throwIfAborted();
      if (!this.#pdf) {
        const session = this.#session = new AbortController();
        this.#pdf = original.input.arrayBuffer().then((buffer) => readPdf(new Uint8Array(buffer), session.signal, original.input)).catch((error) => {
          if (!session.signal.aborted) this.#pdf = null;
          throw error;
        });
      }
      const pdf = await this.#pdf;
      signal.throwIfAborted();
      const page = await pdf.getPage(n);
      try {
        const canvas = await drawPage(page, 1700, signal);
        signal.throwIfAborted();
        this.#showPage(canvas, page.getViewport({ scale: 1 }).width);
      } finally { page.cleanup(); }
    } catch (error) {
      if (!signal.aborted) $('review-note').textContent = error instanceof Error ? error.message : 'Could not display this page.';
    }
  }

  #showPage(canvas: HTMLCanvasElement, width: number): void {
    this.#width = width;
    this.#paper.replaceChildren(canvas, this.#mark);
    this.#paper.setAttribute('aria-label', `Original page ${this.#page}. ${this.#marks.length ? 'Use up and down arrows for passages, left and right for table cells, and Enter to edit linked text.' : ''}`);
    this.#paper.hidden = false;
    button('capture').disabled = false;
    this.#scroller.scrollTop = this.#scroller.scrollLeft = 0;
    this.#highlight();
  }

  #navigation(loading: boolean): number {
    const comment = this.#comments.indexOf(this.#index);
    button('next-comment').disabled = loading;
    $('next-comment').textContent = comment < 0 ? `Comments (${this.#comments.length})` : this.#comments.length > 1 ? 'Next comment' : 'Comment';
    $('next-comment').title = `${this.#comments.filter((i) => !this.checked?.[i]).length} unchecked comments`;
    const remaining = this.#checks.filter((i) => !this.checked?.[i]).length;
    button('next-check').disabled = loading || !remaining;
    $('next-check').textContent = remaining ? 'Next check' : 'All checked';
    $('next-check').title = `${remaining} remaining`;
    return comment;
  }

  #highlight(): void {
    const mark = this.#items[this.#index];
    const owner = this.#owner;
    const row = this.#marks[this.#index]?.row;
    const where = row ? `Row ${row.number}${this.#column >= 0 ? `, column ${this.#column + 1}` : ''} · ` : '';
    const span = row?.cells?.[this.#column]?.span;
    const message = span ? where + `The print may span columns ${span.first + 1}–${span.last + 1}. Imported into column ${span.first + 1} only.`
      : where + (this.#items[owner]?.issue || (this.#marks.length > this.#comments.length ? 'Select a passage on the page to edit its Markdown.' : 'Original PDF · read only'));
    const number = this.#checks.indexOf(owner);
    const comment = this.#navigation(false);
    const checked = !!this.checked?.[owner];
    $('check-toggle').hidden = number < 0 && comment < 0;
    $('comment-link').hidden = !mark?.comment || mark.comment === 'unlinked';
    $('check-toggle').setAttribute('aria-pressed', String(checked));
    $('check-toggle').textContent = checked ? '✓ Checked' : 'Mark checked';
    const note = $('review-note');
    note.toggleAttribute('data-comment', comment >= 0);
    note.removeAttribute('tabindex');
    if (comment >= 0) {
      const link = mark?.comment === 'unlinked' ? ' · No text match' : mark?.comment === 'nearby' ? ' · Nearby passage' : '';
      note.textContent = `Comment ${comment + 1} of ${this.#comments.length}${link} · ${message}`;
    } else note.textContent = number < 0 ? message : `${number + 1} of ${this.#checks.length} · ${message}`;
    if (note.scrollHeight > note.clientHeight) note.tabIndex = 0;
    note.scrollTop = 0;
    this.#mark.hidden = !mark || !('page' in mark);
    this.#mark.replaceChildren();
    if (!mark || !('page' in mark)) return;
    const area = row?.cells?.[this.#column] ?? mark;
    this.#mark.toggleAttribute('data-row', !!row);
    this.#mark.style.cssText = `left:${area.x * 100}%;top:${area.y * 100}%;width:${area.width * 100}%;height:${area.height * 100}%`;
    for (const word of mark.uncertain ?? []) {
      const box = document.createElement('span');
      box.style.left = (word.x - mark.x) / mark.width * 100 + '%';
      box.style.top = (word.y - mark.y) / mark.height * 100 + '%';
      box.style.width = word.width / mark.width * 100 + '%';
      box.style.height = word.height / mark.height * 100 + '%';
      this.#mark.append(box);
    }
    this.#reveal();
  }

  #reveal(): void {
    if (this.#mark.hidden) return;
    const rect = (this.#mark.firstElementChild ?? this.#mark).getBoundingClientRect(), view = this.#scroller.getBoundingClientRect();
    if (rect.top < view.top || rect.bottom > view.bottom) this.#scroller.scrollTop += rect.top - view.top - 32;
    if (rect.left < view.left || rect.right > view.right) this.#scroller.scrollLeft += rect.left - view.left - 20;
  }
}
