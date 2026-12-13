import { offlineInventory } from '../offlineInventory';
import { fontFamily } from '../preview/textLayer';
import { fontsFor, SCRIPT_FACES } from '../typst/scripts';

export const LOCAL = 'This opens a Markdown copy. The original stays in this browser with the copy.';

/** A single, keyboard-accessible dialog for reading, choosing a conversion, and confirming which data leaves the editor. */
export class DocumentDialog {
  readonly #element = document.createElement('dialog');
  readonly #scroll = document.createElement('div');
  readonly #body = document.createElement('div');
  readonly #resize = new ResizeObserver(() => {
    if (this.#scroll.scrollHeight > this.#scroll.clientHeight) this.#scroll.tabIndex = 0;
    else this.#scroll.removeAttribute('tabindex');
  });
  readonly #title = document.createElement('h2');
  readonly #detail = document.createElement('div');
  readonly #extra = document.createElement('div');
  readonly #actions = document.createElement('div');
  readonly #abort = new AbortController();
  readonly signal = this.#abort.signal;
  readonly #cancel = button('Cancel', () => this.close());
  #status?: HTMLParagraphElement;
  #pending: ((answer: string | null) => void) | null = null;

  constructor(title: string, file: string, { wide, notice }: { wide?: boolean; notice?: string } = {}) {
    this.#element.className = 'document-dialog';
    if (wide) this.#element.classList.add('wide');
    this.#element.setAttribute('aria-labelledby', this.#title.id = 'document-title');
    this.#element.setAttribute('aria-describedby', 'document-name document-detail');
    this.#title.textContent = title;
    const name = document.createElement('p');
    name.id = 'document-name';
    name.className = 'document-name';
    name.textContent = file;
    name.dir = 'auto';
    // Announce progress and warnings, without reading the full preview on every range or sheet change.
    this.#detail.id = 'document-detail';
    this.#detail.setAttribute('aria-live', 'polite');
    this.#scroll.className = 'document-scroll';
    this.#scroll.setAttribute('role', 'group');
    this.#scroll.setAttribute('aria-label', 'Document details');
    this.#actions.className = 'document-actions';
    this.#actions.append(this.#cancel);
    this.#body.append(this.#title, name);
    if (notice) {
      const warning = Object.assign(document.createElement('p'), { id: 'document-warning', textContent: notice });
      this.#body.append(warning);
      this.#element.setAttribute('aria-describedby', 'document-name document-warning document-detail');
    }
    this.#body.append(this.#detail, this.#extra);
    this.#scroll.append(this.#body);
    this.#element.append(this.#scroll, this.#actions);
    this.#resize.observe(this.#body);
    this.#resize.observe(this.#scroll);
    this.#element.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.close();
    });
    document.body.append(this.#element);
    this.#element.showModal();
  }

  progress(text: string): void {
    if (this.signal.aborted) return;
    if (this.#status) {
      this.#status.textContent = text;
      return;
    }
    this.#status = Object.assign(document.createElement('p'), { textContent: text });
    this.#cancel.textContent = 'Cancel';
    this.#extra.replaceChildren();
    this.#detail.replaceChildren(this.#status);
    this.#actions.replaceChildren(this.#cancel);
    this.#cancel.focus({ preventScroll: true });
  }

  async choose<T extends string>(
    title: string, lines: string[], choices: [T, string][], extra?: HTMLElement, intent: 'normal' | 'remove' | 'manage' = 'normal',
  ): Promise<T | null> {
    if (this.signal.aborted) return null;
    this.#status = undefined;
    this.#cancel.textContent = intent === 'manage' ? 'Close' : 'Cancel';
    this.#title.textContent = title;
    this.#detail.replaceChildren(...lines.filter(Boolean).map((textContent) => Object.assign(document.createElement('p'), { textContent })));
    this.#extra.replaceChildren(...(extra ? [extra] : []));
    const buttons = choices.map(([action, label]) => button(label, () => {
      const invalid = extra?.querySelector<HTMLInputElement>('input:invalid, select:invalid');
      if (invalid) invalid.reportValidity();
      else this.#answer(action);
    }));
    buttons[0]?.classList.add(intent === 'remove' ? 'danger' : 'primary');
    this.#actions.replaceChildren(this.#cancel, ...buttons.reverse());
    this.#scroll.scrollTop = 0;
    const field = extra?.querySelector<HTMLInputElement>('input[autofocus]');
    if (field) field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        buttons.at(-1)?.click();
      }
    });
    (intent !== 'normal' ? this.#cancel : field ?? buttons.at(-1) ?? this.#cancel).focus();
    const answer = await new Promise<string | null>((resolve) => (this.#pending = resolve));
    return answer as T | null;
  }

  primary(label: string, enabled: boolean): void {
    const action = this.#actions.querySelector<HTMLButtonElement>('.primary');
    if (action) {
      action.textContent = label;
      action.disabled = !enabled;
    }
  }

  #answer(value: string | null): void {
    this.#pending?.(value);
    this.#pending = null;
  }

  close(): void {
    this.#answer(null);
    this.#resize.disconnect();
    this.#abort.abort();
    this.#element.close();
    this.#element.remove();
  }
}

/** A sample can precede the very first compile in its script. Use typefaces
 * prepared for offline use without letting an unopened document request new ones. */
export function previewFonts(box: HTMLElement): void {
  const faces = fontsFor(box.textContent ?? '');
  if (!faces.length) return;
  void offlineInventory().then((status) => {
    if (!status || !box.isConnected) return;
    const available = faces.filter(({ path }) => status.cached.includes(path));
    // A name written entirely in Han can also use a prepared Japanese, Korean or Traditional face.
    if (faces.some(({ script }) => script === 'Han') && !available.some(({ path }) => path.endsWith('.otf'))) {
      const substitute = SCRIPT_FACES.find(({ path }) => path.endsWith('.otf') && status.cached.includes(path));
      if (substitute) available.push(substitute);
    }
    if (!available.length) return;
    const current = getComputedStyle(box).fontFamily;
    const active = current.split(/,\s*/);
    const extra = available.map(({ path }) => fontFamily(path)).filter((family) => !active.includes(family));
    if (extra.length) box.style.fontFamily = [current, ...extra].join(', ');
  });
}

export function preview(text: string, label = 'Markdown preview'): HTMLElement {
  const box = document.createElement('pre');
  box.className = 'source-sample';
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', label);
  box.tabIndex = 0;
  box.dir = 'auto';
  box.textContent = text.length > 800 ? text.slice(0, 800) + '…' : text;
  previewFonts(box);
  return box;
}

function button(label: string, click: () => void): HTMLButtonElement {
  const button = Object.assign(document.createElement('button'), { type: 'button', textContent: label });
  button.addEventListener('click', click);
  return button;
}
