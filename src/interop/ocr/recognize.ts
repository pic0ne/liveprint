import { rightToLeft } from '../../markdown/direction';
import { check } from '../limits';
import type { Box, Fragment } from '../pdf/geometry';
import { type Language, languageLabels, readerFiles } from './languages';
import { offlineInventory } from '../../offlineInventory';
import type { Rotation } from './scan';
import { boxes } from './words';
import { type Grid, onRule } from './rulings';

export type { Language } from './languages';
export interface Result {
  text: string;
  tsv: string;
  confidence: number;
  /** Stronger readings of individual cells in the TSV. The first transcript remains available. */
  rechecked?: Map<number, string>;
  grids?: Grid[];
  figures?: Box[];
  added?: Set<number>;
  rotation?: Rotation;
  enhanced?: boolean;
}

const readerRoot = () => new URL('ocr/', new URL(import.meta.env.BASE_URL, document.baseURI)).href;

/** Probe the installed app cache only. Merely exploring language choices never downloads models. */
async function available(language: Language) {
  const status = await offlineInventory();
  return status && !status.missing.length && readerFiles(language).every((file) => status.cached.includes(file));
}

export function languageChoices(mode: 'import' | 'scan' | 'region') {
  const field = document.createElement('label');
  field.className = 'ocr-language';
  const select = document.createElement('select');
  const label = document.createTextNode(mode === 'import' ? 'Image-only pages' : mode === 'region' ? 'Read text from' : 'Recognition language');
  if (mode === 'import') select.add(new Option('Keep as images', ''));
  if (mode === 'region') select.add(new Option('PDF text layer', ''));
  const prefix = mode === 'region' ? 'Image · ' : '';
  const preferred = navigator.language.toLowerCase().split('-')[0];
  for (const { id, label, lang, locale } of languageLabels()) {
    const option = new Option(prefix + label, id);
    option.lang = lang;
    select.add(option);
    if (id === 'spa') select.add(new Option(prefix + 'English + Español', 'eng+spa'));
    if (mode === 'scan' && locale === preferred) select.value = id;
  }
  field.append(label, select);
  const help = Object.assign(document.createElement('p'), { className: 'ocr-help' });
  help.setAttribute('aria-live', 'polite');
  const language = () => select.value as Language | '';
  const update = () => {
    const current = language();
    help.hidden = !current && mode === 'import';
    if (!current) {
      help.textContent = 'The PDF text layer can differ from what you see. Choose an image language to recognize the printed words instead.';
      return;
    }
    const caution = 'Check names, numbers and reading order.';
    help.textContent = 'Text recognition runs here. First use needs a connection to load the language and tools (up to 8 MB). ' + caution;
    void available(current).then((ready) => {
      if (current !== language()) return;
      if (ready) help.textContent = 'Text recognition for this language is available offline. ' + caution;
      else if (!navigator.onLine) help.textContent = 'You’re offline. Connect once to load this language and the recognition tools.';
    }).catch(() => { /* Cache storage is optional. Reading the page will report any missing data. */ });
  };
  update();
  select.onchange = update;
  const group = document.createElement('div');
  group.append(field, help);
  const allPages = (all: boolean) => { label.data = all ? 'All selected pages' : 'Image-only pages'; };
  return { group, language, allPages };
}

export class Recognition {
  readonly #signal: AbortSignal;
  readonly #language: Language;
  #worker?: Worker;

  constructor(language: Language, signal: AbortSignal) {
    this.#language = language;
    this.#signal = signal;
    signal.addEventListener('abort', () => this.#worker?.terminate(), { once: true });
  }

  async read(image: Blob, ppi: number, region = false, report?: (status: string) => void): Promise<Result> {
    const bytes = new Uint8Array(await image.arrayBuffer());
    this.#signal.throwIfAborted();
    const root = readerRoot();
    const worker = this.#worker ??= new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    return new Promise<Result>((resolve, reject) => {
      const finish = (error?: Error, result?: Result) => {
        worker.onmessage = worker.onerror = null;
        clearTimeout(timer);
        this.#signal.removeEventListener('abort', abort);
        if (error) {
          worker.terminate();
          this.#worker = undefined;
          reject(error);
        } else resolve(result!);
      };
      const abort = () => finish(this.#signal.reason);
      const timer = window.setTimeout(() => finish(new Error('Text recognition timed out. Try selecting a smaller region.')), 90_000);
      worker.onmessage = ({ data }: MessageEvent<Result | { error: string } | { progress: string }>) => {
        if ('progress' in data) report?.(data.progress);
        else if ('error' in data) finish(new Error(data.error));
        else finish(undefined, data);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        finish(new Error('Could not start text recognition on this device.'));
      };
      this.#signal.addEventListener('abort', abort, { once: true });
      worker.postMessage({ root, language: this.#language, bytes, ppi: Math.max(70, Math.min(600, Math.round(ppi))), region }, [bytes.buffer]);
    });
  }
}

/** Map OCR word boxes to the same page coordinates as PDF glyphs. Use one baseline and size per line. */
export function ocrFragments(result: Result, scale: number): Fragment[] {
  const lines = new Map<string, Fragment[]>();
  const paragraphs = new Map<string, number[]>();
  const counts = new Map<string, number>();
  const lineBoxes = new Map<string, { top: number; height: number }>();
  check(result.tsv.length < 4_000_000 && result.text.length < 500_000, 'Too much text was found on this page.');
  for (const box of boxes(result.tsv, scale)) {
    const { x, y, width, height, key } = box;
    if (!box.word) {
      lineBoxes.set(key, { top: y, height });
      continue;
    }
    const text = result.rechecked?.get(box.row) ?? box.text;
    if (result.grids && /^[|¦]$/.test(text) && onRule(result.grids, { x: x / scale, y: y / scale, width: width / scale, height: height / scale })) continue;
    const paragraph = key.slice(0, key.lastIndexOf(':'));
    if (!lines.has(key)) {
      lines.set(key, []);
      counts.set(paragraph, (counts.get(paragraph) ?? 0) + 1);
    }
    if (!paragraphs.has(paragraph)) paragraphs.set(paragraph, []);
    paragraphs.get(paragraph)!.push(height);
    lines.get(key)!.push({ text, x, y, width, height, size: height, baseline: y + height, rtl: rightToLeft(text),
      ocrParagraph: paragraph, uncertain: box.confidence < 70 || result.added?.has(box.row) });
  }
  const fragments: Fragment[] = [];
  const transcripts = result.text.split('\n').map((s) => s.trim()).filter(Boolean);
  // The box is measured around the ink. A line with more descenders is rarely a larger type size.
  const sizes = new Map([...paragraphs].map(([key, heights]) => [key, median(heights)]));
  let line = 0;
  for (const [key, words] of lines) {
    const transcript = transcripts[line++];
    const box = lineBoxes.get(key);
    // Ideographic word boxes can grow across the entire line or include synthetic spaces.
    // The parent line still gives the correct height. Korean syllables may be separate TSV
    // entries even inside a single word, so restore its spaces from the matching transcript.
    if (box && words.some((w) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(w.text))) {
      const size = Math.max(1, Math.round(box.height * 1.12));
      const matched = transcript && transcript.replace(/\s+/g, '') === words.map((w) => w.text).join('');
      let offset = 0;
      for (const [i, word] of words.entries()) {
        const joined = matched && i && !/\s/.test(transcript[offset]!);
        while (matched && offset < transcript.length && /\s/.test(transcript[offset]!)) offset++;
        offset += word.text.length;
        const prior = fragments.at(-1);
        if (joined && prior && /\p{Script=Hangul}$/u.test(prior.text) && /^\p{Script=Hangul}/u.test(word.text)) {
          prior.text += word.text;
          prior.width = Math.max(prior.width, word.x + word.width - prior.x);
        } else {
          fragments.push({ ...word, y: box.top, height: box.height, baseline: box.top + box.height, size });
        }
      }
      continue;
    }
    const baseline = median(words.map((w) => w.baseline));
    const height = median(words.map((w) => w.height));
    const paragraph = words[0]!.ocrParagraph!;
    const typical = sizes.get(paragraph)!;
    // A line full of ascenders and descenders can have a third more ink than the next line.
    // Repeated lines of prose give better evidence of a shared type size than a single label.
    const tolerance = counts.get(paragraph)! >= 3 ? 0.36 : 0.18;
    const size = Math.max(1, Math.round((Math.abs(height - typical) < typical * tolerance ? typical : height) * 1.28));
    for (const item of words) fragments.push({ ...item, baseline, size });
  }
  return fragments;
}

function median(values: number[]) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
}
