import { Popover } from './popover';
import { MARGINS, MARGINS_LABEL, type PageSettings, PAPER_LABEL, PAPERS, parseSettings, THEME_IDS, THEME_OPTIONS, type ThemeId } from './settings';

interface Option<K extends keyof PageSettings> {
  value: PageSettings[K];
  label: string;
}

type Group = { [K in keyof PageSettings]: { key: K; legend: string; options: Option<K>[] } }[keyof PageSettings];

const GROUPS: Group[] = [
  { key: 'paper', legend: 'Paper', options: PAPERS.map((value) => ({ value, label: PAPER_LABEL[value] })) },
  { key: 'margins', legend: 'Margins', options: MARGINS.map((value) => ({ value, label: MARGINS_LABEL[value] })) },
  { key: 'theme', legend: 'Theme', options: THEME_IDS.map((value) => ({ value, label: THEME_OPTIONS[value].label })) },
];

const faceFamily = (theme: ThemeId) => `liveprint theme ${theme}`;

const settingsLabel = (s: PageSettings) => `${PAPER_LABEL[s.paper]} · ${MARGINS_LABEL[s.margins]} · ${THEME_OPTIONS[s.theme].label}`;

/** The names of the kept custom theme's files. */
export interface CustomFiles {
  prelude: string;
  logo: string | null;
}

/** What the reader asks of the menu. Each file action runs in the click, which a file input needs. */
export interface SettingsActions {
  change(settings: PageSettings): void;
  addPrelude(): void;
  replacePrelude(): void;
  chooseLogo(): void;
  removePrelude(): void;
  removeLogo(): void;
}

const button = (textContent: string, onClick: () => void) => {
  const element = Object.assign(document.createElement('button'), { type: 'button', className: 'quiet', textContent });
  element.addEventListener('click', onClick);
  return element;
};

/**
 * The top bar's page settings: a button that names the current choice and opens a panel of segmented radio groups.
 * A change applies at once. Each theme's name is set in its own face, loaded the first time the panel opens. Custom
 * joins the themes only once a prelude is kept, so that no radio opens a file picker; until then a button under them
 * asks for one. Once one is kept, a row there names the prelude and the logo.
 */
export class SettingsMenu {
  readonly #button: HTMLButtonElement;
  readonly #panel: HTMLElement;
  readonly #custom = Object.assign(document.createElement('div'), { className: 'custom-row', hidden: true });
  readonly #start = Object.assign(document.createElement('div'), { className: 'custom-start' });
  readonly #customOption: HTMLElement;
  readonly #preludeName = Object.assign(document.createElement('span'), { className: 'custom-name' });
  readonly #logo = Object.assign(document.createElement('span'), { className: 'custom-logo' });
  readonly #logoName = Object.assign(document.createElement('span'), { className: 'custom-name' });
  readonly #logoButton: HTMLButtonElement;
  readonly #removeLogo: HTMLButtonElement;
  #settings: PageSettings;
  #shownTheme: ThemeId | null = null;
  #facesLoaded = false;

  constructor(root: HTMLElement, settings: PageSettings, actions: SettingsActions) {
    this.#button = root.querySelector('button')!;
    this.#panel = root.querySelector('.settings-panel')!;
    this.#settings = settings;
    this.#panel.append(...GROUPS.map((group) => this.#group(group)));
    this.#logoButton = button('Logo…', actions.chooseLogo);
    this.#removeLogo = button('×', () => {
      this.#logoButton.focus();
      actions.removeLogo();
    });
    this.#removeLogo.classList.add('remove-logo');
    this.#logo.append(this.#logoName, this.#removeLogo);
    const names = Object.assign(document.createElement('span'), { className: 'custom-files' });
    names.append(this.#preludeName, this.#logo);
    const remove = button('Remove', () => {
      actions.removePrelude();
      this.#panel.querySelector<HTMLInputElement>('input[name=theme]:checked')?.focus();
    });
    this.#custom.setAttribute('role', 'group');
    this.#custom.append(names, button('Replace…', actions.replacePrelude), this.#logoButton, remove);
    const add = button('Custom theme…', actions.addPrelude);
    const hint = Object.assign(document.createElement('span'), { className: 'custom-hint', id: 'custom-hint', textContent: 'A Typst prelude of your own, a .typ file' });
    add.setAttribute('aria-describedby', hint.id);
    this.#start.append(add, hint);
    this.#customOption = this.#panel.querySelector<HTMLElement>('input[name=theme][value=custom]')!.parentElement!;
    this.#panel.querySelector('fieldset:last-child')!.append(this.#custom, this.#start);
    this.customFiles(null);
    this.#render();

    this.#panel.addEventListener('change', (e) => {
      const input = e.target as HTMLInputElement;
      this.#settings = parseSettings({ ...this.#settings, [input.name]: input.value }, this.#settings);
      this.#render();
      actions.change(this.#settings);
    });
    new Popover(root, this.#button, this.#panel, () => this.#open());
  }

  /** Names the kept custom theme's files and offers Custom, or else offers to add a prelude. */
  customFiles(files: CustomFiles | null): void {
    this.#custom.hidden = this.#customOption.hidden = files === null;
    this.#start.hidden = files !== null;
    if (!files) return;
    this.#custom.setAttribute('aria-label', `Custom theme: ${files.prelude}${files.logo ? `, logo ${files.logo}` : ''}`);
    this.#preludeName.textContent = this.#preludeName.title = files.prelude;
    this.#logo.hidden = files.logo === null;
    this.#logoName.textContent = this.#logoName.title = files.logo ?? '';
    this.#removeLogo.setAttribute('aria-label', `Remove the logo ${files.logo ?? ''}`);
  }

  /** Shows `settings` as the choice, without calling back: the page's own correction, not the reader's. */
  select(settings: PageSettings): void {
    this.#settings = settings;
    this.#render();
  }

  /** The theme the preview is typeset in. A chosen theme that differs is still loading its fonts. */
  showing(theme: ThemeId): void {
    if (theme === this.#shownTheme) return;
    this.#shownTheme = theme;
    this.#render();
  }

  #group({ key, legend, options }: Group): HTMLFieldSetElement {
    const fieldset = document.createElement('fieldset');
    const row = Object.assign(document.createElement('div'), { className: 'segments' });
    row.append(
      ...options.map(({ value, label }) => {
        const option = document.createElement('label');
        const input = Object.assign(document.createElement('input'), { type: 'radio', name: key, value });
        const text = Object.assign(document.createElement('span'), { textContent: label });
        if (key === 'theme' && THEME_OPTIONS[value as ThemeId].face) text.style.fontFamily = `"${faceFamily(value as ThemeId)}", serif`;
        option.append(input, text);
        return option;
      }),
    );
    fieldset.append(Object.assign(document.createElement('legend'), { textContent: legend }), row);
    return fieldset;
  }

  #render(): void {
    this.#button.textContent = settingsLabel(this.#settings);
    this.#button.setAttribute('aria-label', `Layout · ${this.#button.textContent}`);
    for (const input of this.#panel.querySelectorAll('input')) {
      input.checked = this.#settings[input.name as keyof PageSettings] === input.value;
      const loading = input.name === 'theme' && input.checked && this.#shownTheme !== null && input.value !== this.#shownTheme;
      input.parentElement!.toggleAttribute('data-loading', loading);
      input.setAttribute('aria-busy', String(loading));
    }
  }

  /** Loads the theme faces the first time, and focuses the checked choice. */
  #open(): HTMLInputElement | null {
    if (!this.#facesLoaded) {
      this.#facesLoaded = true;
      const rules = THEME_IDS.flatMap((id) => {
        const { face } = THEME_OPTIONS[id];
        return face ? [`@font-face { font-family: "${faceFamily(id)}"; src: url("${import.meta.env.BASE_URL}${face}"); font-display: swap; }`] : [];
      });
      document.head.append(Object.assign(document.createElement('style'), { textContent: rules.join('\n') }));
    }
    return this.#panel.querySelector<HTMLInputElement>('input:checked');
  }
}
