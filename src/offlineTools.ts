import { DocumentDialog } from './interop/dialog';
import { type Language, languageLabels, readerFiles } from './interop/ocr/languages';
import { installOfflineFiles } from './offline';
import { offlineInventory } from './offlineInventory';
import { MODERN_FONTS, type OfflineInventory, PAPER_FONTS } from './typst/files';
import { SCRIPT_FACES, fontsFor } from './typst/scripts';

interface Choice {
  label: string;
  locale?: string;
  files: readonly string[];
}

// A Japanese scan can contain both kana and Han. Korean documents may include Hanja.
const sample: Partial<Record<Language, string>> = { ara: 'ع', hin: 'ह', chi_sim: '中', jpn: 'あ漢', kor: '한漢' };
const scans: Choice[] = languageLabels().map(({ id, label, lang }) => ({
  label, locale: lang,
  files: [...readerFiles(id), ...fontsFor(sample[id] ?? '').map((face) => face.path)],
}));
const fonts: Choice[] = SCRIPT_FACES.map(({ script, path }) => ({
  label: script === 'Han' ? 'Chinese · Han' : script === 'Bopomofo' ? 'Traditional Chinese · Bopomofo' : script, files: [path],
}));
const themes: Choice[] = [{ label: 'Paper', files: PAPER_FONTS }, { label: 'Modern', files: MODERN_FONTS }];

const format = (bytes: number) => bytes >= 1_000_000
  ? (bytes / 1_000_000).toFixed(1) + ' MB' : Math.ceil(bytes / 1000) + ' kB';

function picker(dialog: DocumentDialog, status: OfflineInventory, selected: Set<Choice>) {
  const panel = document.createElement('div');
  panel.className = 'offline-options';
  const cached = new Set(status.cached);
  const items = new Map<Choice, [HTMLInputElement, HTMLElement]>();
  const total = document.createElement('span');
  total.className = 'visually-hidden';
  total.setAttribute('role', 'status');
  const group = (name: string, choices: Choice[]) => {
    const field = document.createElement('fieldset');
    field.append(Object.assign(document.createElement('legend'), { textContent: name }));
    for (const choice of choices) {
      const row = document.createElement('label');
      const ready = choice.files.every((path) => cached.has(path));
      if (ready) selected.delete(choice);
      const input = Object.assign(document.createElement('input'), {
        type: 'checkbox', disabled: ready, checked: ready || selected.has(choice),
      });
      const caption = Object.assign(document.createElement('bdi'), { textContent: choice.label, lang: choice.locale ?? 'en' });
      const state = document.createElement('small');
      row.append(input, caption, state);
      if (ready) state.textContent = 'Ready';
      else items.set(choice, [input, state]);
      field.append(row);
      input.onchange = () => {
        if (input.checked) selected.add(choice);
        else selected.delete(choice);
        update();
      };
    }
    panel.append(field);
  };
  group('Scan languages', scans);
  group('Additional fonts', fonts);
  group('Theme fonts', themes);
  panel.append(total);

  const files = () => new Set([...status.missing, ...[...selected].flatMap((choice) => choice.files).filter((file) => !cached.has(file))]);
  const update = () => {
    const needed = files();
    for (const [choice, [input, state]] of items) {
      const implied = !selected.has(choice) && choice.files.every((path) => cached.has(path) || needed.has(path));
      input.disabled = implied;
      input.checked = implied || selected.has(choice);
      state.textContent = implied ? 'Included' : '';
    }
    let bytes = 0;
    for (const file of needed) bytes += status.bytes[file]!;
    const label = bytes ? 'Download ' + format(bytes) : 'Download';
    dialog.primary(label, bytes > 0);
    total.textContent = bytes ? label + ' selected' : 'No downloads selected';
  };
  return { panel, update, files };
}

async function download(dialog: DocumentDialog, files: Set<string>) {
  const base = new URL(import.meta.env.BASE_URL, document.baseURI);
  let i = 0;
  for (const file of files) {
    dialog.signal.throwIfAborted();
    dialog.progress(`Downloading file ${++i} of ${files.size}…${i > 1 ? ' Finished files stay available if you cancel.' : ''}`);
    // Fetch through the current worker. Only built-in asset names come from its inventory.
    const response = await fetch(new URL(file === 'index.html' ? '' : file, base), { signal: dialog.signal });
    if (!response.ok) throw new Error('Unavailable offline file');
    await response.body?.cancel();
  }
}

/** A failed first install leaves no controller to query, even after the connection
 * returns. Retry explicitly, without reloading the document or replacing an active build. */
async function retrySetup(signal: AbortSignal): Promise<string> {
  const failed = 'Offline setup failed. Check the connection, free space and site storage permissions, then try again.';
  const update = 'Save your work, then close all liveprint tabs and reopen to use the latest offline files.';
  if (signal.aborted) return '';
  return new Promise((resolve) => {
    const listeners = new AbortController();
    const finish = (message: string) => {
      listeners.abort();
      clearTimeout(timer);
      signal.removeEventListener('abort', stopped);
      resolve(message);
    };
    const stopped = () => finish('');
    const timer = window.setTimeout(() => finish('Setup is taking a while. Leave this tab open while connected and check again.'), 45_000);
    signal.addEventListener('abort', stopped, { once: true });
    installOfflineFiles().then((registration) => {
      if (listeners.signal.aborted) return;
      const installing = registration.installing;
      const check = () => {
        if (registration.active && registration.waiting) return finish(update);
        if (navigator.serviceWorker.controller?.scriptURL === new URL('sw.js', registration.scope).href) return finish('');
        if (installing?.state === 'redundant' || !installing && !registration.active && !registration.waiting) return finish(failed);
        if (registration.active?.state === 'activated') finish(update);
      };
      const options = { signal: listeners.signal };
      navigator.serviceWorker.addEventListener('controllerchange', check, options);
      installing?.addEventListener('statechange', check, options);
      check();
    }).catch(() => finish(failed));
  });
}

export async function offlineTools(): Promise<void> {
  const title = 'Offline tools';
  const dialog = new DocumentDialog(title, 'Saved in this browser on this device');
  const selected = new Set<Choice>();
  try {
    let requested: Set<string> | undefined;
    let interrupted = false;
    let setup = '';
    while (!dialog.signal.aborted) {
      dialog.progress('Checking offline files…');
      const status = await offlineInventory(dialog.signal);
      if (!status) {
        const supported = import.meta.env.PROD && 'serviceWorker' in navigator;
        const why = supported ? 'Offline files aren’t ready. Leave this tab open while connected, then check again. If an update is waiting, close all Liveprint tabs and reopen.' :
          'Offline tools need the built app and a browser with service workers enabled.';
        if (!await dialog.choose(title, [setup || why], supported ? [['check', 'Retry setup']] : [], undefined, 'manage')) return;
        dialog.progress('Preparing offline editing…');
        setup = await retrySetup(dialog.signal);
        continue;
      }
      const message = interrupted ? 'Download interrupted. Check your connection and retry the remaining files.' :
        requested && [...requested].some((file) => status.missing.includes(file) || (file in status.bytes && !status.cached.includes(file))) ?
        'Some files could not be saved. Check free space and site storage permissions, then try again.' :
        requested ? 'Your selection is ready offline.' : '';
      const { panel, update, files } = picker(dialog, status, selected);
      const pending = dialog.choose(title, [
        message,
        status.missing.length ? 'Some editor files are missing. The download includes these repairs.' :
          'Editing, import and export are ready offline with the Book theme.',
        'Choose extras to keep here. Scan languages include the recognition tools and matching fonts. Shared files download once.',
      ], [['get', 'Download']], panel, 'manage');
      update();
      if (!await pending) return;
      requested = files();
      interrupted = false;
      try { await download(dialog, requested); } catch { interrupted = true; }
    }
  } finally { dialog.close(); }
}
