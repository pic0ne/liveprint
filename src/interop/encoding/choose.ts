import type { ImagePath } from '../../images';
import type { Bytes } from '../../protocol';
import { type DocumentDialog, LOCAL, preview } from '../dialog';
import type { Copy } from '../import';
import { documentTask } from '../jobs';
import { bom, type Decoded, encodingName } from './read';

const families = {
  Western: ['windows-1252', 'iso-8859-15', 'macintosh'],
  'Central European': ['windows-1250', 'iso-8859-2', 'iso-8859-16'],
  Cyrillic: ['windows-1251', 'koi8-r', 'koi8-u', 'ibm866', 'iso-8859-5', 'x-mac-cyrillic'],
  Japanese: ['shift_jis', 'euc-jp', 'iso-2022-jp'],
  Chinese: ['gb18030', 'gbk', 'big5'],
  Korean: ['euc-kr'],
  Arabic: ['windows-1256', 'iso-8859-6'],
  Baltic: ['windows-1257', 'iso-8859-13', 'iso-8859-4'],
  Greek: ['windows-1253', 'iso-8859-7'],
  Hebrew: ['windows-1255', 'iso-8859-8', 'iso-8859-8-i'],
  Thai: ['windows-874'],
  Turkish: ['windows-1254'],
  Vietnamese: ['windows-1258'],
  Other: ['iso-8859-3', 'iso-8859-10', 'iso-8859-14', 'utf-8'],
};

export function encodingField(encoding: string) {
  const label = Object.assign(document.createElement('label'), { textContent: 'Text encoding' });
  const select = document.createElement('select');
  for (const [family, names] of Object.entries(families)) {
    for (const name of names) {
      try { new TextDecoder(name); } catch { continue; }
      select.add(new Option((family === 'Other' ? '' : family + ' · ') + encodingName(name), name));
    }
  }
  select.value = encoding;
  if (select.selectedIndex < 0) select.add(new Option(encodingName(encoding), encoding, true, true));
  label.append(select);
  return { label, select };
}

/** When a report has a long ASCII preamble, show where the choice actually makes a difference. */
export function encodingSample(text: string): string {
  const first = text.search(/[^\x00-\x7f]/);
  if (first < 720) return text;
  const start = Math.max(first - 160, text.lastIndexOf('\n', first) + 1);
  return text.slice(0, 180).trimEnd() + '\n…\n' + text.slice(start, start + 800);
}

/** Do not submit a previous successful conversion while a new choice is being checked. */
export function encodingPreview<T extends Decoded>(
  value: T, read: (encoding: string, signal: AbortSignal) => Promise<T>,
  render: (result: T) => HTMLElement, dialog: DocumentDialog,
) {
  const fields = Object.assign(document.createElement('div'), { className: 'table-options sheet-options' });
  const sample = document.createElement('div');
  const status = Object.assign(document.createElement('p'), { className: 'table-details' });
  status.setAttribute('role', 'status');
  if (value.encoding) {
    const { select, label } = encodingField(value.encoding);
    fields.append(label);
    let active: AbortController | undefined;
    dialog.signal.addEventListener('abort', () => active?.abort(), { once: true });
    select.onchange = async () => {
      active?.abort();
      active = new AbortController();
      const { signal } = active;
      select.setCustomValidity('Wait for the preview.');
      sample.replaceChildren();
      status.textContent = 'Reading text…';
      try {
        const updated = await read(select.value, signal);
        if (signal.aborted) return;
        value = updated;
        sample.replaceChildren(render(value));
        select.setCustomValidity('');
        status.textContent = 'Preview updated.';
      } catch (error) {
        if (signal.aborted) return;
        status.textContent = error instanceof Error ? error.message : 'Try another encoding.';
        select.setCustomValidity(status.textContent);
      }
    };
  }
  sample.replaceChildren(render(value));
  const area = document.createElement('div');
  area.append(status, sample);
  fields.append(area);
  return { fields, result: () => value };
}

export async function importText(
  bytes: Bytes, images: ReadonlyMap<ImagePath, Blob>, dialog: DocumentDialog,
): Promise<Copy | null> {
  const read = (encoding?: string, signal = dialog.signal) =>
    documentTask({ kind: 'text', encoding, bytes: bytes.slice() }, signal);
  const initial = await read();
  const charset = encodingName(bom(bytes) ?? 'utf-8');
  const { fields, result } = encodingPreview(initial, read, (copy) => preview(encodingSample(copy.text)), dialog);
  const action = await dialog.choose('Open a UTF-8 copy?', [
    LOCAL, initial.encoding ? 'The text encoding is a guess. Check the preview and change it if needed.' :
      `This file uses ${charset}. The new copy will use UTF-8.`,
  ], [['open', 'Open Markdown copy']], fields);
  if (!action) return null;
  const { text, encoding } = result();
  const notes = [`Converted from ${encoding ? encodingName(encoding) : charset} to UTF-8.`];
  return { text, images, original: { format: 'Text', method: 'converted', notes } };
}
