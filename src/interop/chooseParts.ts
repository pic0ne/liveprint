import type { Converted } from './convert';
import { type DocumentDialog, preview } from './dialog';
import type { Convert } from './jobs';

export function chooseParts(dialog: DocumentDialog, body: HTMLElement, convert: Convert) {
  const panel = Object.assign(document.createElement('details'), { className: 'page-parts' });
  const title = Object.assign(document.createElement('summary'), { textContent: 'Headers and footers' });
  const help = Object.assign(document.createElement('p'), { className: 'ocr-help', role: 'status' });
  panel.append(title, help);
  body.append(panel);
  const items = new Map<number, HTMLInputElement>();
  const selected = () => [...items].filter(([, input]) => input.checked).map(([index]) => index);
  let requested = false;
  panel.addEventListener('toggle', async () => {
    if (!panel.open || requested) return;
    requested = true;
    dialog.primary('Reading…', false);
    help.textContent = 'Reading headers and footers…';
    try {
      const result = await convert({ kind: 'pageParts', selection: 'inspect' });
      if (dialog.signal.aborted) return;
      const choices = result.pageChoices ?? [];
      help.textContent = [choices.length
        ? 'Include each selection once, above or below the body. Some variants may never print. Page numbers and exact positioning can change.'
        : 'No additional headers or footers could be read apart from page counters.', ...result.notes].join(' ');
      for (const { index, label, text, thumbnail } of choices) {
        const input = Object.assign(document.createElement('input'), { type: 'checkbox' });
        input.onchange = () => {
          const n = selected().length;
          title.textContent = 'Headers and footers' + (n ? ` (${n} selected)` : '');
        };
        items.set(index, input);
        const option = Object.assign(document.createElement('label'), { className: 'visual-import' });
        option.append(input, label);
        const sample = preview(text, label + ' preview');
        const row = document.createElement('div');
        row.append(option);
        if (thumbnail) {
          const url = URL.createObjectURL(thumbnail);
          dialog.signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true });
          row.append(Object.assign(document.createElement('img'), { src: url, alt: label + ' image' }));
        }
        row.append(sample);
        panel.append(row);
      }
    } catch { help.textContent = 'Could not preview headers or footers. You can still open the body.'; }
    finally { dialog.primary('Open Markdown copy', true); }
  });

  return (original: Converted) => {
    const selection = selected();
    if (!selection.length) return original;
    dialog.progress('Including the selected headers and footers…');
    return convert({ kind: 'pageParts', selection });
  };
}
