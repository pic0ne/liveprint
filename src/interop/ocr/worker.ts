import type { Bytes } from '../../protocol';
import type { Language, Result } from './recognize';
import { modelsFor } from './languages';
import { recognizeScan } from './prepare';

declare const self: DedicatedWorkerGlobalScope;

interface Engine {
  FS: { writeFile: (name: string, data: Uint8Array) => void; unlink: (name: string) => void };
  TessBaseAPI: new () => {
    Init: (path: null, languages: string, mode: number) => number;
    SetImageFile: () => number;
    SetSourceResolution: (ppi: number) => void;
    SetPageSegMode: (mode: number) => void;
    Recognize: (monitor: null) => number;
    GetTSVText: (page: number) => string;
    GetUTF8Text: () => string;
    MeanTextConf: () => number;
    Clear: () => void;
  };
}

function progress(status: string) { self.postMessage({ progress: status }); }

async function load(root: string, language: Language) {
  const local = async (name: string, unzip = false) => {
    const response = await fetch(root + name);
    if (!response.ok || !response.body) throw new Error('Unavailable text recognition data.');
    const bytes = new Uint8Array(await response.arrayBuffer());
    // Some hosts serve .gz with Content-Encoding: gzip. Fetch already decoded those responses.
    if (!unzip || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
    const data = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(data).arrayBuffer());
  };
  const names = modelsFor(language);
  const [module, wasm, models] = await Promise.all([
    import(/* @vite-ignore */ root + 'engine.js'),
    local('engine.wasm'),
    Promise.all(names.map((name) => local(name + '.gz', true))),
  ]);
  let report: ((percent: number) => void) | undefined;
  const engine: Engine = await module.default({
    wasmBinary: wasm, print: () => {}, printErr: () => {},
    TesseractProgress: (percent: number) => report?.(percent),
  });
  models.forEach((data, i) => engine.FS.writeFile('/' + names[i] + '.traineddata', data));
  const api = new engine.TessBaseAPI();
  if (api.Init(null, names.join('+'), 1) !== 0) throw new Error('Could not load the recognition language.');
  return (bytes: Uint8Array, ppi: number, mode: number, advance?: (percent: number) => void): Result => {
    report = advance;
    engine.FS.writeFile('/input', bytes);
    try {
      if (api.SetImageFile()) throw new Error('Could not read the page image.');
      api.SetSourceResolution(ppi);
      api.SetPageSegMode(mode);
      if (api.Recognize(null)) throw new Error('Could not recognize text on this page.');
      return { tsv: api.GetTSVText(0), text: api.GetUTF8Text().trim(), confidence: api.MeanTextConf() };
    } finally {
      report = undefined;
      api.Clear();
      engine.FS.unlink('/input');
    }
  };
}

// A session processes one document sequentially. Recognition never shares a worker with typing or typesetting.
let read: Awaited<ReturnType<typeof load>> | undefined;
self.onmessage = async ({ data }: MessageEvent<{ root: string; language: Language; bytes: Bytes; ppi: number; region: boolean }>) => {
  try {
    if (!read) progress('Loading text recognition tools…');
    read ??= await load(data.root, data.language);
    const recognize = read;
    // Only relay the primary recognition pass. Table and cell re-reads have their own counters.
    let pass = 0, checking = false;
    self.postMessage(await recognizeScan(data.bytes, data.language, (bytes, factor = 1, mode = data.region ? 6 : 3) => {
      const ppi = Math.max(70, Math.round(data.ppi * factor));
      if (mode !== 3 && mode !== 6) {
        if (!checking) progress('Checking table entries…');
        checking = true;
        return recognize(bytes, ppi, mode);
      }
      checking = false;
      const task = pass++ ? 'Checking orientation' : 'Recognizing text';
      progress(task + '…');
      let last = 0;
      return recognize(bytes, ppi, mode, (n) => {
        const value = Math.floor(n / 10) * 10;
        if (value > last && value < 100) {
          progress(`${task} · ${value}%`);
          last = value;
        }
      });
    }, data.region));
  } catch {
    self.postMessage({ error: read ? 'Text recognition failed. Try a smaller region or a sharper scan.' :
      'Text recognition tools are unavailable. Connect once to load the selected language on this device.' });
  }
};
