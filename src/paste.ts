import { isolateHistory } from '@codemirror/commands';
import { type ChangeSet, EditorSelection, type SelectionRange } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { freeName, IMAGE_TYPES, type ImagePath } from './images';
import { formatted, isRtf } from './interop/detect';

type Images = ReadonlyMap<ImagePath, Blob>;
type Action = (verb: string, work: () => Promise<void>) => Promise<void>;

function separated(view: EditorView, from: number, to: number, insert: string): string {
  const doc = view.state.doc;
  const before = doc.sliceString(Math.max(0, from - 2), from);
  const after = doc.sliceString(to, to + 2);
  if (before) insert = (before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n') + insert;
  if (after) insert += after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n';
  return insert;
}

/** A single undoable replacement. A keystroke during a lazy import stays after the inserted material. */
export class FormattedPaste {
  readonly #notice = document.getElementById('paste-notice')!;
  readonly #summary = document.getElementById('paste-summary')!;
  readonly #table = document.getElementById('paste-table')!;
  readonly #plain = document.getElementById('paste-plain')!;
  readonly #dismiss = document.getElementById('paste-dismiss')!;
  #range?: SelectionRange;
  #pending?: AbortController;
  #timer = 0;

  hide(): void {
    clearTimeout(this.#timer);
    this.#notice.hidden = true;
    this.#table.hidden = true;
    this.#table.onclick = this.#plain.onclick = this.#dismiss.onclick = null;
    this.#plain.textContent = 'Use plain text';
    this.#dismiss.setAttribute('aria-label', 'Dismiss paste options');
  }

  #offer(view: EditorView, summary: string, label: string, click?: () => void): void {
    this.#summary.textContent = summary;
    this.#notice.hidden = false;
    this.#plain.hidden = !click;
    this.#plain.textContent = label;
    this.#plain.onclick = click ?? null;
    this.#dismiss.onclick = () => { this.hide(); view.focus(); };
    this.#expiry();
  }

  #expiry(): void {
    this.#timer = window.setTimeout(() => {
      if (!this.#notice.matches(':focus-within,:hover')) this.hide();
    }, 12_000);
  }

  /** Leave a plain paste to the editor. Only offer conversion when it really inserted a range of tabbed rows. */
  #cells(view: EditorView, plain: string, action: Action): void {
    if (plain.length > 2_000_000 || !plain.includes('\t') || !plain.includes('\n')) return;
    // A quoted cell may have a line break before its tab. Ignore indentation-only tabs.
    const sample = plain.slice(0, 8192).split('\n', 12);
    if (sample.filter((line) => line.slice(0, Math.max(0, line.lastIndexOf('\t'))).trim()).length < 2) return;
    const { doc, selection } = view.state;
    const { from, to } = selection.main;
    queueMicrotask(() => {
      const current = view.state.doc, end = from + plain.length;
      if (doc === current || current.length !== doc.length + plain.length - (to - from) || current.sliceString(from, end) !== plain) return;
      this.#offer(view, 'Pasted tab-separated text', 'Make table…', () => void action('format the table', async () => {
        this.hide();
        const { pastedTable } = await import('./interop/tablePreview');
        const table = await pastedTable(plain);
        if (table && view.state.doc === current) {
          const insert = separated(view, from, end, table);
          view.dispatch({ changes: { from, to: end, insert }, selection: { anchor: from + insert.length },
            annotations: isolateHistory.of('full'), userEvent: 'input.paste', scrollIntoView: true });
        }
        view.focus();
      }));
    });
  }

  copied(): void {
    this.hide();
    this.#plain.hidden = true;
    this.#dismiss.setAttribute('aria-label', 'Dismiss notification');
    this.#dismiss.onclick = () => this.hide();
    this.#summary.textContent = 'Copied formatted text';
    this.#notice.hidden = false;
    this.#timer = window.setTimeout(() => this.hide(), 4000);
  }

  edit(changes: ChangeSet): void {
    if (!this.#pending && !this.#notice.hidden) this.hide();
    const range = this.#range;
    if (!range) return;
    let replaced = false;
    if (!range.empty) changes.iterChangedRanges((from, to) => {
      if (from <= range.from && to >= range.to) replaced = true;
      else if (from < range.to && to > range.from) this.#pending?.abort();
    });
    // Typing over a selection while the reader starts already removed the selected text. Do not select or
    // delete the new keystrokes, even when mapping both ends of the old range would put them in reverse order.
    this.#range = replaced ? EditorSelection.cursor(changes.mapPos(range.from, -1)) : range.map(changes, -1);
  }

  handle(view: EditorView, data: DataTransfer, images: () => Images, action: Action, set: (images: Images) => Promise<void>): boolean {
    const candidate = data.getData('text/html');
    const html = formatted(candidate) ? candidate : '';
    const rich = data.getData('text/rtf') || data.getData('application/rtf');
    const rtf = isRtf(rich) ? rich : undefined;
    const plain = data.getData('text/plain').replace(/\r\n?/g, '\n');
    if (!html && !rtf) {
      if (!data.files.length) this.#cells(view, plain, action);
      return false;
    }
    const files = new Map<ImagePath, File>();
    for (const file of data.files) {
      if (IMAGE_TYPES.has(file.type)) files.set(freeName(file.name, (path) => files.has(path)), file);
    }
    if (files.size && !plain && !/<(?:p|li|table|h[1-6]|div)\b/i.test(html)) return false;
    this.#range = view.state.selection.main;
    this.hide();
    void action('paste the document', async () => {
      const initial = view.state.doc;
      const reader = this.#pending = new AbortController();
      const { signal } = reader;
      view.dom.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') { event.preventDefault(); reader.abort(); }
      }, { capture: true, signal });
      this.#timer = window.setTimeout(() => {
        this.#summary.textContent = 'Reading formatted text…';
        this.#plain.hidden = true;
        this.#dismiss.setAttribute('aria-label', 'Cancel paste');
        this.#dismiss.onclick = () => { reader.abort(); view.focus(); };
        this.#notice.hidden = false;
      }, 400);
      let insert = plain, message = '';
      let added: Images | undefined;
      let tableHeader: boolean | undefined;
      try {
        try {
          const { documentTask } = await import('./interop/jobs');
          const reservedNotes = new Set(Array.from(view.state.doc.toString().matchAll(/\[\^(\d+)\]/g), (match) => match[1]!));
          const spacing = plain.length <= 2_000_000 && /Apple-converted-space|\bMso\w+/i.test(html) ? plain : undefined;
          const result = await documentTask({ kind: 'paste', html, rtf, options: { used: images(), files, clipboard: true, reservedNotes, spacing } }, signal);
          insert = result.text.trimEnd();
          added = result.images;
          tableHeader = result.tableHeader;
          message = result.notes[0] ?? 'Pasted as Markdown';
        } catch (error) {
          if (signal.aborted) return;
          if (!plain) throw error;
          insert = plain;
          message = 'Formatting unavailable. Pasted plain text.';
        } finally {
          reader.abort();
          this.#pending = undefined;
          this.hide();
        }
        if (added?.size) {
          const current = images();
          if ([...added.keys()].some((path) => current.has(path))) throw new Error('An image with this name just loaded. Paste again to keep both.');
          await set(new Map([...current, ...added]));
        }
        const { from, to } = this.#range!;
        const doc = view.state.doc;
        const pasted = insert;
        if (insert !== plain && (/^#{1,6} |^> |^[*-] |^\d+\. |^```/m.test(insert) || insert.includes('\n'))) {
          insert = separated(view, from, to, insert);
        }
        const replace = (value: string, end: number, select = true) => view.dispatch({
          changes: { from, to: end, insert: value },
          selection: select ? { anchor: from + value.length } : undefined,
          annotations: isolateHistory.of('full'), userEvent: 'input.paste', scrollIntoView: select,
        });
        const select = doc === initial && view.state.selection.main.eq(this.#range!);
        this.#range = undefined;
        replace(insert, to, select);
        if (insert === plain && message === 'Pasted as Markdown') return;
        this.#offer(view, message, 'Use plain text', !plain || insert === plain ? undefined : () => {
          replace(plain, from + insert.length);
          view.focus();
        });
        if (tableHeader !== undefined) {
          const current = view.state.doc;
          this.#table.hidden = false;
          this.#table.onclick = () => void action('adjust the table', async () => {
            clearTimeout(this.#timer);
            try {
              const { pastedTable } = await import('./interop/tablePreview');
              const table = await pastedTable(pasted, tableHeader);
              if (table && table !== pasted && view.state.doc === current) {
                const end = from + insert.length;
                replace(separated(view, from, end, table), end);
              }
            } finally {
              if (!this.#notice.hidden) this.#expiry();
              view.focus();
            }
          });
        }
      } finally { this.#range = undefined; }
    });
    return true;
  }
}
