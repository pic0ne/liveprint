import { Popover } from './popover';

export type ExportKind = 'editable' | 'zip' | 'xlsx' | 'docx' | 'odt' | 'html' | 'epub' | 'clipboard';

export function exportMenu(root: HTMLElement, hasTables: () => boolean, onExport: (kind: ExportKind) => void): void {
  const toggle = root.querySelector<HTMLButtonElement>('.export-toggle')!;
  const panel = root.querySelector<HTMLElement>('.export-panel')!;
  const buttons = [...panel.querySelectorAll<HTMLButtonElement>('button')];
  const spreadsheet = buttons.find((b) => b.dataset.format === 'xlsx')!;
  const popover = new Popover(root, toggle, panel, () => {
    spreadsheet.hidden = !hasTables();
    return buttons[0]!;
  });
  for (const button of buttons) {
    button.addEventListener('click', () => {
      popover.close();
      toggle.focus();
      onExport(button.dataset.format as ExportKind);
    });
  }
  toggle.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      popover.open();
    }
  });
  panel.addEventListener('keydown', (event) => {
    const visible = buttons.filter((b) => !b.hidden);
    const index = visible.indexOf(document.activeElement as HTMLButtonElement);
    const to = ({ ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: visible.length - 1 } as Record<string, number>)[event.key];
    if (to === undefined) return;
    event.preventDefault();
    visible[(to + visible.length) % visible.length]!.focus();
  });
}
