import { type CustomTheme, keepCustomTheme, logoBlob, type Prelude, readCustomTheme } from './customTheme';
import { type Doc, documentTitle, editorText, imageNotice, isEdited, noticeText, pdfName, sourceText, untitled } from './doc';
import { addImages, WorkerImages } from './docImages';
import { Drafts, storageMessage } from './drafts';
import { createEditor, jumpTo, replaceText } from './editor';
import { exportMenu } from './exportMenu';
import { chooseFolder, diskText, download, droppedFile, imagesAllowed, importOriginal, openFile, pickFile, saveFile, type ToImport, watchFile } from './files';
import { IMAGE_TYPE_NAMES, IMAGE_TYPES, type ImagePath } from './images';
import { OPEN_TYPES } from './interop/detect';
import { afterNextPaint, LatencyMeter } from './metrics';
import { registerServiceWorker } from './offline';
import { FormattedPaste } from './paste';
import { Pages } from './preview/pages';
import { editorFonts } from './preview/textLayer';
import { ProofMargin } from './proofMargin';
import { type Bytes, type FromWorker, firstRev, nextRev, type RetryFonts, type Rev, type Start, type ToWorker } from './protocol';
import { copyName, previewLine, type Recent } from './recent';
import { RecentMenu } from './recentMenu';
import { claimDoc, type DocId, forgetDoc, letGo, newRecord, recentDocs, takeDoc } from './restore';
import { type CaptureRequest, Review } from './review';
import sample from './sample.md?raw';
import { defaultSettings, type PageSettings, parseSettings, sameSettings, THEME_OPTIONS } from './settings';
import { SettingsMenu } from './settingsMenu';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const SPLIT_KEY = 'liveprint.split';
const split = $('split');
const divider = $('divider');

let preferredRatio = 0.5;
const limit = () => split.hasAttribute('data-original') && innerWidth > 720 ? Math.min(0.8, 1 - (56 + 320) / innerWidth) : 0.8;
const ratio = () => Math.min(preferredRatio, limit());

// Keep review controls reachable with a wide editor. Restore the preferred split on return to preview.
function fitPanes(): void {
  const width = ratio();
  split.style.setProperty('--ratio', String(width));
  divider.setAttribute('aria-valuemax', String(Math.round(limit() * 100)));
  divider.setAttribute('aria-valuenow', String(Math.round(width * 100)));
}

new MutationObserver(fitPanes).observe(split, { attributes: true, attributeFilter: ['data-original'] });
window.addEventListener('resize', fitPanes);

function setRatio(value: number): void {
  preferredRatio = Math.min(limit(), Math.max(0.2, value));
  fitPanes();
}

function saveRatio(): void {
  try {
    localStorage.setItem(SPLIT_KEY, String(ratio()));
  } catch {}
}

try {
  const stored = Number(localStorage.getItem(SPLIT_KEY));
  if (stored > 0) setRatio(stored);
} catch {}

divider.addEventListener('pointerdown', (down) => {
  divider.setPointerCapture(down.pointerId);
  const box = split.getBoundingClientRect();
  const move = (e: PointerEvent) => setRatio((e.clientX - box.left) / box.width);
  divider.addEventListener('pointermove', move);
  divider.addEventListener(
    'lostpointercapture',
    () => {
      divider.removeEventListener('pointermove', move);
      saveRatio();
    },
    { once: true },
  );
});
divider.addEventListener('keydown', (e) => {
  const step = { ArrowLeft: -0.02, ArrowRight: 0.02 }[e.key];
  if (step === undefined) return;
  e.preventDefault();
  setRatio(ratio() + step);
  saveRatio();
});

const overlay = $('overlay');
let statsVisible = import.meta.env.DEV;
window.addEventListener('keydown', (e) => {
  if (e.altKey && e.code === 'KeyD') {
    e.preventDefault();
    statsVisible = !statsVisible;
    drawOverlay();
  }
});

const meter = new LatencyMeter();
const drafts = new Drafts(drawOverlay);
let unavailable = '';
let activity = '';
let fontNotice = '';
let canRetryFonts = false;
// Raster time and redrawn pages add up over every `pages` message of one rev.
const last = { bootMs: NaN, rev: null as Rev | null, convertMs: NaN, compileMs: NaN, rasterMs: NaN, redrawn: 0, pages: 0, math: '', failure: '', themeFailure: '', fileFailure: '' };
const ms = (n: number) => (Number.isNaN(n) ? '–' : n.toFixed(1));

/**
 * Timings only while toggled on. Why a formula shows as typed, the first diagnostic of a failed compile and a failed
 * open or save always show.
 */
function drawOverlay(): void {
  const s = meter.stats();
  const stats = statsVisible
    ? [
        `keystroke → preview  ${ms(s.last)}  p50 ${ms(s.p50)}  p95 ${ms(s.p95)} ms  (${s.count})`,
        `convert ${ms(last.convertMs)}  compile ${ms(last.compileMs)}  raster ${ms(last.rasterMs)} ms`,
        `${last.redrawn} of ${last.pages} ${last.pages === 1 ? 'page' : 'pages'} redrawn, compiler ready in ${ms(last.bootMs)} ms`,
      ]
    : [];
  const lines = stats.map((text) => Object.assign(document.createElement('div'), { textContent: text }));
  if (activity) lines.push(Object.assign(document.createElement('div'), { textContent: activity, className: 'notice' }));
  if (fontNotice) {
    const line = Object.assign(document.createElement('div'), { textContent: fontNotice, className: 'notice' });
    if (canRetryFonts) line.append(' ', Object.assign(document.createElement('button'), { textContent: 'Retry fonts', onclick: retryFonts }));
    lines.push(line);
  }
  if (last.math) lines.push(Object.assign(document.createElement('div'), { textContent: last.math, className: 'notice' }));
  for (const failure of [last.failure, last.themeFailure, last.fileFailure, unavailable, ...drafts.warnings].filter(Boolean)) {
    lines.push(Object.assign(document.createElement('div'), { textContent: failure, className: 'failure' }));
  }
  overlay.replaceChildren(...lines);
  overlay.hidden = lines.length === 0;
}
drawOverlay();

const loading = $('loading');
const mb = (bytes: number) => (bytes / 1e6).toFixed(1);
let original: Doc['original'];
let compilerError: Error | null = null;
let pdfId = 0;
let pdfRequest: { id: number; resolve: (bytes: Bytes) => void; reject: (error: Error) => void } | null = null;
const worker = new Worker(new URL('./worker/compiler.worker.ts', import.meta.url), { type: 'module', name: 'liveprint-compiler' });
worker.postMessage({ kind: 'start', publicUrl: new URL(import.meta.env.BASE_URL, document.baseURI).href } satisfies Start);
function retryFonts(): void {
  worker.postMessage({ kind: 'retryFonts' } satisfies RetryFonts);
}
window.addEventListener('online', retryFonts);
window.addEventListener('focus', () => { if (canRetryFonts && navigator.onLine) retryFonts(); });
const send = (message: ToWorker) => worker.postMessage(message);
const workerImages = new WorkerImages((message, transfer) => worker.postMessage(message, transfer));
// Before the await below, so that nothing the worker sends while the last document is read goes unheard.
worker.onmessage = fromWorker;
worker.onerror = (e) => {
  last.failure = `Compiler failed: ${e.message}. Save your Markdown and reload to try again.`;
  compilerError = new Error(last.failure);
  pdfRequest?.reject(compilerError);
  loading.remove();
  drawOverlay();
};

// Read while the compiler boots, so that restoring the last document does not hold up the first compile.
const restoring = claimDoc().catch((error) => {
  unavailable = `Local copies are unavailable. Save your work before leaving. ${storageMessage(error)}`;
  drawOverlay();
  return null;
});

const SETTINGS_KEY = 'liveprint.page';
let stored: string | null = null;
try {
  stored = localStorage.getItem(SETTINGS_KEY);
} catch {}
/** The reader's choice, which the browser keeps, except a theme whose fonts failed: then the theme on screen. */
let preferred = parseSettings(stored, defaultSettings(navigator.language));
let settings = preferred;
function keepSettings(next: PageSettings): void {
  settings = next;
  preferred = next;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch {}
}
function useSettings(next: PageSettings): void {
  keepSettings(next);
  send({ kind: 'settings', settings: next });
  if (original) keep();
}

/** The custom theme the browser keeps. Its prelude is the newest the worker took. */
let customRead = true;
let custom = await readCustomTheme().catch((error) => {
  last.fileFailure = `Could not read the custom theme: ${message(error)}`;
  customRead = false;
  return null;
});
let customId = 0;
/** Preludes sent to the worker, by id. It answers them in order, takes each that compiles, and skips any a newer one replaced. */
const asked = new Map<number, Prelude | null>();
/** The request that chooses Custom once the worker takes its prelude, and how its failure line says to retry. */
let choosing: { id: number; retry: string } | null = null;

function sendCustom(prelude: Prelude | null): number {
  asked.set(++customId, prelude);
  send({ kind: 'custom', id: customId, prelude });
  return customId;
}

/** The prelude of answered request `id`, forgetting it and the older ones the worker skipped. */
function answered(id: number): Prelude | null | undefined {
  const prelude = asked.get(id);
  for (const older of asked.keys()) if (older <= id) asked.delete(older);
  return prelude;
}

function tryPrelude(prelude: Prelude, retry: string): void {
  choosing = { id: sendCustom(prelude), retry };
}

const customFiles = (theme: CustomTheme | null) => theme && { prelude: theme.prelude.name, logo: theme.logo?.name ?? null };

/** Keeps the custom theme, shows its files in the menu, and gives the worker its logo. */
async function keepCustom(next: CustomTheme | null): Promise<void> {
  const logo = next?.logo ?? null;
  const logoChanged = logo !== (custom?.logo ?? null);
  custom = next;
  menu.customFiles(customFiles(next));
  keepCustomTheme(next).catch((error) => {
    last.fileFailure = `Could not keep the custom theme in this browser: ${message(error)}`;
    drawOverlay();
  });
  if (logoChanged) await workerImages.showLogo(logo && logoBlob(logo));
}

const pickPrelude = async (): Promise<Prelude | null> => {
  const file = await pickFile('.typ');
  return file && { name: file.name, text: await file.text() };
};

/** The menu offers Custom only once a prelude is kept, which is used as it is. */
function chooseCustom(): void {
  if (custom) tryPrelude(custom.prelude, 'Choose Custom again');
  else menu.select(settings);
}

/** A prelude the reader picks, shown at once whichever theme was chosen. Cancelling leaves the theme as it was. */
function pickAndTryPrelude(retry: string): void {
  void pickPrelude()
    .then((prelude) => prelude && tryPrelude(prelude, retry))
    .catch(themeFileFailed);
}

const menuActions = {
  change(next: PageSettings) {
    // Choosing a theme, the failed one again included, answers a theme failure.
    if (next.theme !== settings.theme) {
      last.themeFailure = '';
      drawOverlay();
    }
    if (next.theme !== 'custom') choosing = null;
    if (next.theme !== 'custom' || settings.theme === 'custom') useSettings(next);
    else if (choosing) useSettings({ ...next, theme: settings.theme });
    else chooseCustom();
  },
  addPrelude: () => pickAndTryPrelude('Choose Custom theme… again'),
  replacePrelude: () => pickAndTryPrelude('Choose Replace… again'),
  chooseLogo() {
    void pickFile([...IMAGE_TYPES].join(','))
      .then(async (file) => {
        if (!file || !custom) return;
        if (!IMAGE_TYPES.has(file.type)) throw new Error(`liveprint shows ${IMAGE_TYPE_NAMES} images`);
        await keepCustom({ ...custom, logo: { name: file.name, type: file.type, bytes: await file.arrayBuffer() } });
      })
      .catch(themeFileFailed);
  },
  removePrelude() {
    choosing = null;
    sendCustom(null);
    void keepCustom(null);
    if (settings.theme === 'custom') useSettings({ ...settings, theme: 'book' });
    menu.select(settings);
  },
  removeLogo() {
    if (custom) void keepCustom({ ...custom, logo: null });
  },
};

function themeFileFailed(error: unknown): void {
  last.themeFailure = `Could not read the file: ${message(error)}`;
  menu.select(settings);
  drawOverlay();
}

// The worker has the logo and the prelude before settings that choose Custom, so the first compile is in it.
if (custom) {
  await workerImages.showLogo(custom.logo ? logoBlob(custom.logo) : null);
  const id = sendCustom(custom.prelude);
  if (settings.theme === 'custom') choosing = { id, retry: 'Choose Custom again' };
} else if (settings.theme === 'custom') {
  // A read that failed leaves the reader's choice stored for the next visit.
  if (customRead) keepSettings({ ...settings, theme: 'book' });
  else settings = { ...settings, theme: 'book' };
}
send({ kind: 'settings', settings });
const menu = new SettingsMenu($('settings'), settings, menuActions);
menu.customFiles(customFiles(custom));
/** Set once the editor exists, which waits for the last document to be read. */
let proof: ProofMargin | null = null;
const pages = new Pages(
  $('pages'),
  (view) => send({ kind: 'view', ...view }),
  () => proof?.draw(),
);

let rev: Rev = firstRev;
// Start of the keystroke now being handled: keydown, or beforeinput for edits without one (paste, IME).
let inputStart: number | null = null;

// Ids for linking requests. Only the newest click is acted on, and a cursor spot never replaces a newer one.
let linkId = 0;
let clicked: { id: number; revision: Rev; phrase?: string } | undefined;
let spotShown = 0;
let locateFrame = 0;
/** The newest document whose index the cursor spot was asked of. A new finished one re-asks, since its text moved. */
let located: { rev: Rev; settings: PageSettings } | null = null;

/** At most once a frame, asks where the editor's cursor renders. */
function locateCursor(): void {
  locateFrame ||= requestAnimationFrame(() => {
    locateFrame = 0;
    send({ kind: 'locate', id: ++linkId, offset: editor.state.selection.main.head });
  });
}

const claimed = await restoring;
/** A first visit shows the sample. A tab opened while every kept document is open in another starts empty. */
const start: Doc = claimed?.doc ?? untitled(claimed && !claimed.first ? '' : sample);
original = start.original;
function showLayout(doc: Doc): void {
  const layout = doc.layout ?? preferred;
  settings = layout.theme === 'custom' && !custom ? { ...layout, theme: 'book' } : layout;
  send({ kind: 'settings', settings });
  menu.select(settings);
}
if (start.layout) showLayout(start);
performance.mark('liveprint:restored');
/** The record this tab keeps its document in, which opening a recent document changes. Null when none could be read. */
let docId: DocId | null = claimed?.id ?? null;
let file = start.file;
let images = start.images;
/** The local images the newest compile's Markdown references, which the bar's notice counts. */
let referenced: readonly ImagePath[] = [];
let referencedRev: Rev | null = null;
/** Referenced images already looked for in the document's folder. */
let looked = new Set<ImagePath>();

const review = new Review(() => editor.state.doc, (offset) => jumpTo(editor, offset), keep, (request) => void capture(request));
const paste = new FormattedPaste();
const { view: editor, load } = createEditor(
  $('editor'),
  start.text,
  (markdown, changes, positions) => {
    paste.edit(changes);
    review.positions = positions;
    changed(markdown);
    meter.input(rev, inputStart ?? performance.now());
    inputStart = null;
  },
  () => {
    review.cursor(editor.state.selection.main.head);
    locateCursor();
    proof?.schedule();
  },
  (data, literal) => {
    if (busy) return false;
    if (!literal && paste.handle(editor, data, () => images, fileAction, setImages)) return true;
    if (!data.files.length) return false;
    insertImages([...data.files], null);
    return true;
  },
  start.positions,
);
review.load(start);
proof = new ProofMargin(editor, divider, $('pages'), () => pages.markedLine);
// Capture phase on the editor root runs before CodeMirror's own handlers apply the edit.
editor.dom.addEventListener(
  'keydown',
  (e) => {
    inputStart = e.timeStamp;
    pages.typing();
  },
  true,
);
editor.dom.addEventListener('focusout', () => pages.reading());
// Find can select preview text without moving focus out of CodeMirror.
// Its next layout pass would then put the browser selection back at the
// editing caret. Give the preview focus without moving the matched page.
document.addEventListener('selectionchange', () => {
  if (document.activeElement !== editor.contentDOM) return;
  const selection = getSelection();
  const preview = $('pages');
  if (selection && !selection.isCollapsed && preview.contains(selection.anchorNode) && preview.contains(selection.focusNode)) {
    preview.focus({ preventScroll: true });
  }
});
editor.dom.addEventListener('beforeinput', (e) => (inputStart ??= e.timeStamp), true);
editor.dom.addEventListener('keyup', () => (inputStart = null), true);
await workerImages.show(images);
send({ kind: 'edit', rev, markdown: start.text });

const fileName = $('file-name');
const editedMark = $('file-edited');
let shownFile = '';

function showFile(text = editor.state.doc.toString()): void {
  const edited = isEdited(text, file);
  const shown = `${edited} ${file.name}`;
  if (shown === shownFile) return;
  shownFile = shown;
  fileName.textContent = fileName.title = file.name;
  editedMark.hidden = !edited;
  document.title = documentTitle(file.name, edited);
}
showFile();

const notice = $('image-notice');
const noticeLine = $('image-notice-text');

function showNotice(): void {
  const text = noticeText(imageNotice(referenced, images, file), file.name);
  noticeLine.textContent = text;
  notice.hidden = text === '';
}

/**
 * A referenced image the document lacks is read from its folder when reading that is allowed already, once per
 * image, so that typing ![](plot.png) shows plot.png from beside the file.
 */
async function lookInFolder(): Promise<void> {
  const folder = file.folder;
  const wanted = referenced.filter((path) => !images.has(path) && !looked.has(path));
  if (!folder || wanted.length === 0) return;
  for (const path of wanted) looked.add(path);
  const found = await imagesAllowed(folder, wanted);
  if (found.size === 0 || file.folder !== folder) return;
  file = { ...file, savedImages: new Set([...file.savedImages, ...found.keys()]) };
  keep();
  await setImages(new Map([...images, ...found]));
}

// Keep copies current all along. An IndexedDB write started as the page unloads can be aborted with it.
let removing = false;
if (claimed?.resumed && docId) {
  if (claimed.detached) {
    last.fileFailure = 'Recovered unsaved text as a new draft. The file and its pictures had not finished saving. Check missing pictures before sharing.';
    drawOverlay();
  }
  const { images: _, original: received, ...draft } = start;
  drafts.resumed(docId, { ...draft, originalName: received?.input.name });
}
function keep(): void {
  if (!docId || removing) return;
  drafts.keep(docId, {
    text: editor.state.doc.toString(), file, layout: original ? settings : undefined,
    originalName: original?.input.name,
    positions: review.positions, checked: review.checked, reviewing: original ? review.reviewing : undefined,
  });
}
window.addEventListener('beforeunload', (e) => {
  drafts.checkpoint();
  if (isEdited(editor.state.doc.toString(), file) || (docId && drafts.failed(docId))) e.preventDefault();
});
window.addEventListener('pagehide', () => drafts.checkpoint());

/** While an opened document's images go to the worker, its edits wait, so the worker never compiles it without them. */
let opening = false;
function compile(markdown: string): void {
  rev = nextRev(rev);
  if (!opening) send({ kind: 'edit', rev, markdown });
}

function changed(markdown: string): void {
  compile(markdown);
  showFile(markdown);
  keep();
}

/** The worker gets the images before any edit that references them. */
async function showImages(next: ReadonlyMap<ImagePath, Blob>): Promise<void> {
  images = next;
  showNotice();
  await workerImages.show(next);
}

/** Keep the bytes alongside the draft before inserting the Markdown that names them. */
async function setImages(next: ReadonlyMap<ImagePath, Blob>): Promise<void> {
  const kept = docId && !removing ? drafts.images(docId, file.name, next, images) : undefined;
  await Promise.all([showImages(next), kept]);
}

function capture(request: CaptureRequest): Promise<void> {
  return fileAction('capture this region', async () => {
    const { captureRegion } = await import('./interop/pdf/capture');
    await captureRegion(request, editor, images, setImages);
  });
}

/**
 * Shows `doc` in the editor at once, so a key pressed while its images go to the worker types into it, not into the
 * document it replaced. The worker gets the editor's text once it has the images. A document `kept` is the one just
 * read from this tab's record, so nothing is written back, and its time of last edit stays.
 */
async function openDoc(doc: Doc, kept = false, compare = false): Promise<void> {
  paste.hide();
  send({ kind: 'opening' });
  if (doc.original || original) showLayout(doc);
  original = doc.original;
  review.load(doc, compare);
  file = doc.file;
  showDiskChange(false);
  watchDisk();
  referenced = [];
  looked = new Set();
  opening = true;
  // Pages of the document it replaces, still on their way, are then a rev behind.
  rev = nextRev(rev);
  const shown = showImages(doc.images);
  load(doc.text, doc.positions);
  $('pages').scrollTop = 0;
  showFile(doc.text);
  const written = !kept && docId ? drafts.replace(docId, { text: doc.text, file }, doc.images) : undefined;
  try {
    await shown;
  } finally {
    opening = false;
    // Disk storage can be waiting on another tab. Only the image transfer
    // to the compiler belongs in the path to the first painted page.
    compile(editor.state.doc.toString());
  }
  await written;
}

/** Inserts `![](path)` for each image file at `at`, or over the selection. Other files are named in the failure line. */
function insertImages(files: File[], at: number | null): void {
  const refused = files.filter((f) => !IMAGE_TYPES.has(f.type)).map((f) => f.name);
  const names = (refused.length > 0 ? refused : files.map((f) => f.name)).join(', ');
  void fileAction(`insert ${names}`, async () => {
    const added = await addImages(files, images);
    if (added.paths.length > 0) {
      await setImages(added.images);
      const text = added.paths.map((path) => `![](${path})`).join(' ');
      const pos = at === null ? null : Math.min(at, editor.state.doc.length);
      const { from, to } = pos === null ? editor.state.selection.main : { from: pos, to: pos };
      editor.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, scrollIntoView: true });
      editor.focus();
    }
    if (refused.length > 0) throw new Error(`liveprint shows ${IMAGE_TYPE_NAMES} images`);
  });
}

/**
 * Pin to the text at the time of the save. Use the compiler's list only when it is
 * current. A keystroke or paste ahead of it needs a fresh read in the converter
 * worker. Defer that work until after any picker that needs the user's click.
 */
function imageReferences(text: string): () => Promise<readonly ImagePath[]> {
  const known = referencedRev === rev ? referenced : !text.includes('!') ? [] : null;
  let pending: Promise<readonly ImagePath[]> | undefined;
  return () => pending ??= known ? Promise.resolve(known) :
    import('./interop/jobs').then(({ documentTask }) => documentTask({ kind: 'paths', text }));
}

const mayDiscard = () => !isEdited(editor.state.doc.toString(), file) || confirm(`Discard unsaved changes to ${file.name}?`);

let busy = false;
const actions = document.querySelector<HTMLElement>('.actions')!;
const commands = document.querySelectorAll<HTMLButtonElement>('#recent > button, #export > button, #save, #choose-folder, #reload, #compare-pages, #review-info');
function fileBusy(value: boolean): void {
  busy = value;
  actions.setAttribute('aria-busy', String(value));
  // Keep the focused button available for focus restoration when a file picker or dialog closes.
  for (const command of commands) {
    if (value) command.setAttribute('aria-disabled', 'true');
    else command.removeAttribute('aria-disabled');
  }
}

/** One open or save at a time. A failure shows under the preview until the next attempt. */
async function fileAction(verb: string, action: () => Promise<void>): Promise<void> {
  if (busy) return;
  fileBusy(true);
  if (last.fileFailure) {
    last.fileFailure = '';
    drawOverlay();
  }
  const progress = setTimeout(() => {
    if (document.querySelector('dialog[open]') || verb.startsWith('paste ')) return;
    activity = verb.startsWith('download ') ? 'Preparing PDF…'
      : verb.startsWith('save ') ? 'Saving…'
      : verb.startsWith('insert ') ? 'Adding images…'
      : verb.startsWith('open ') ? 'Opening document…' : 'Working…';
    drawOverlay();
  }, 400);
  try {
    await action();
  } catch (error) {
    if (error !== exportCancelled) last.fileFailure = `Could not ${verb}: ${message(error)}`;
  } finally {
    clearTimeout(progress);
    activity = '';
    fileBusy(false);
    drawOverlay();
  }
}

async function mayLeave(id: DocId, images: boolean): Promise<boolean> {
  await drafts.flush(images);
  if (!drafts.failed(id)) return true;
  if (!confirm(`The browser could not keep the latest changes to ${file.name}. Leave anyway and lose those changes?`)) return false;
  return true;
}

/** Keep an imported copy in its own recent record. Only leave once its original and images are safely written. */
async function openPicked(picked: Doc | ToImport, repeat = false): Promise<void> {
  const incoming = 'input' in picked;
  const doc = incoming ? await (await import('./interop/import')).importFile(picked, !!docId) : picked;
  if (!doc) return;
  if (!docId || (!incoming && !original)) {
    if (mayDiscard()) await openDoc(doc, false, incoming);
    return;
  }
  const left = docId;
  if (repeat) {
    // Keep even an old, previously unedited copy at the top of Recent. Never discard changes if
    // there is not enough local storage for this operation.
    keep();
    await drafts.flush();
    if (drafts.failed(left)) throw new Error('The browser could not keep the current draft. Save your changes first.');
    const names = (await recentDocs(left)).map((item) => item.name);
    doc.file.name = copyName(doc.file.name, [file.name, ...names]);
  } else if (!await mayLeave(left, true)) return;
  if (doc.original) doc.layout ??= preferred;
  docId = await newRecord(doc).catch((error) => { throw new Error(storageMessage(error)); });
  try {
    await openDoc(doc, true, incoming);
    editor.focus();
  } finally {
    drafts.clear(left);
    await drafts.flush();
    letGo(left);
  }
}

/** The picker comes before the question: it needs the click or key that asked for it, and a dialog can outlast that. */
const open = () =>
  fileAction('open the file', async () => {
    const doc = await openFile();
    if (doc) await openPicked(doc);
  });

$('review-info').addEventListener('click', () => void fileAction('open the original', async () => {
  if (original && await review.info(!!docId) && docId) await openPicked(await importOriginal(original.input), true);
}));

/**
 * Moves this tab onto another kept document. The one it leaves stays in its own record, unsaved text included, so
 * nothing is discarded and nothing asks. Its file can have changed on disk while it was not open.
 */
const openRecent = ({ id, name }: Recent) =>
  fileAction(`open ${name}`, async () => {
    const left = docId;
    if (!left || !await mayLeave(left, !!original)) return;
    const doc = await takeDoc(id);
    if (!doc) throw new Error('it is open in another tab');
    docId = id;
    try {
      await openDoc(doc, true);
    } finally {
      drafts.clear(left);
      await drafts.flush();
      letGo(left);
    }
  }).then(checkDisk);
const manageCopies = () => fileAction('remove the local copy', async () => {
  if (!docId) return;
  const { chooseRemoval } = await import('./manageCopies');
  const text = editor.state.doc.toString();
  const copy = await chooseRemoval({
    id: docId, name: file.name, preview: previewLine(text), keptAt: 0, elsewhere: false,
    originalName: original?.input.name, edited: isEdited(text, file),
    checked: review.checked?.reduce((total, value) => total + Number(!!value), 0),
  });
  if (!copy) return;
  removing = copy.id === docId;
  try {
    if (removing) {
      split.inert = true;
      await drafts.flush();
    }
    await forgetDoc(docId, copy);
    drafts.clear(copy.id);
    if (removing) await openDoc(untitled(''), true);
  } finally {
    split.inert = removing = false;
  }
  if (copy.id === docId) editor.focus();
});
new RecentMenu($('recent'), () => (docId ? recentDocs(docId) : Promise.resolve([])), (recent) => void openRecent(recent),
  () => void fileAction('prepare offline tools', async () => (await import('./offlineTools')).offlineTools()),
  docId ? () => void manageCopies() : undefined);

const save = (as: boolean) =>
  fileAction(`save ${file.name}`, async () => {
    const text = editor.state.doc.toString();
    const source = sourceText(text, file);
    const paths = images.size ? imageReferences(text) : async () => [];
    if (original && !file.handle && !window.showSaveFilePicker && (await paths()).some((path) => images.has(path))) {
      const { savePackage } = await import('./interop/export');
      if (await savePackage({ text: source, images, settings, name: file.name }, undefined, true)) {
        file = { ...file, saved: source };
        showFile();
        keep();
      }
      return;
    }
    const overwrite = () => confirm(`${file.name} has changed on disk since it was opened. Overwrite it with the text here?`);
    const saved = await saveFile(source, file, images, paths, as, overwrite);
    if (!saved) return void checkDisk();
    file = saved;
    showDiskChange(false);
    watchDisk();
    showFile();
    showNotice();
    keep();
  });

const diskNotice = $('disk-notice');
const showDiskChange = (changed: boolean) => (diskNotice.hidden = !changed);

/**
 * Compares the file on disk with the text last opened or saved there. When another program changed it, a clean
 * document takes the new text, as one change the reader can undo, and an edited one says so in the bar, where Reload
 * takes it. Asked when the tab comes back into view and when the browser reports a change to the file.
 */
async function checkDisk(): Promise<void> {
  const checked = file;
  const disk = await diskText(checked).catch(() => null);
  if (file !== checked || busy || disk === null) return;
  const changed = disk !== checked.saved;
  if (changed && !isEdited(editor.state.doc.toString(), checked)) reloadFrom(disk);
  else showDiskChange(changed);
}

function reloadFrom(text: string): void {
  file = { ...file, saved: text };
  showDiskChange(false);
  replaceText(editor, editorText(text));
  showFile();
  keep();
}

const reload = () =>
  fileAction(`reload ${file.name}`, async () => {
    const disk = await diskText(file);
    if (disk === null) throw new Error('liveprint cannot read it');
    reloadFrom(disk);
  });

let unwatch = () => {};
let watched: FileSystemFileHandle | null = null;
function watchDisk(): void {
  if (file.handle === watched) return;
  unwatch();
  watched = file.handle;
  unwatch = watched ? watchFile(watched, () => void checkDisk()) : () => {};
}
watchDisk();
window.addEventListener('focus', () => void checkDisk());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void checkDisk();
  else drafts.checkpoint();
});

const chooseImageFolder = () =>
  fileAction('read the folder', async () => {
    const chosen = await chooseFolder(file, images, imageReferences(editor.state.doc.toString()));
    if (!chosen) return;
    file = chosen.file;
    keep();
    await setImages(chosen.images);
  });

window.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return;
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const key = e.key.toLowerCase();
  if (key === 'o' && !e.shiftKey) {
    e.preventDefault();
    void open();
  } else if (key === 's') {
    e.preventDefault();
    void save(e.shiftKey);
  }
});

// A Markdown file dropped anywhere opens, with the images dropped beside it. Images dropped on their own are inserted
// where they land in the editor, or at the cursor. Every file drop is cancelled, so the browser never navigates away.
window.addEventListener('dragover', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = busy ? 'none' : 'copy';
});
window.addEventListener('drop', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  if (busy) return;
  const dropped = droppedFile(e.dataTransfer);
  if (dropped) {
    void fileAction('open the dropped file', async () => {
      await openPicked(await dropped);
    });
    return;
  }
  const onEditor = e.target instanceof Node && editor.dom.contains(e.target);
  insertImages([...e.dataTransfer.files], onEditor ? editor.posAtCoords({ x: e.clientX, y: e.clientY }) : null);
});

const mac = /Mac|iPhone|iPad/.test(navigator.platform);
$('open').title = `Open ${OPEN_TYPES} (${mac ? '⌘O' : 'Ctrl+O'})`;
$('save').title = `Save (${mac ? '⌘S' : 'Ctrl+S'}). Shift-click or press ${mac ? '⇧⌘S' : 'Shift+Ctrl+S'} to save as`;
$('open').addEventListener('click', () => void open());
$('choose-folder').addEventListener('click', () => void chooseImageFolder());
$('reload').addEventListener('click', () => void reload());
$('save').addEventListener('click', (e) => void save(e.shiftKey));

// A click links to the editor. A drag or double click that selected text does not, so the selection stays.
$('pages').addEventListener('click', (e) => {
  const point = pages.selecting ? null : pages.pointAt(e);
  if (point) jumpFromPage(point);
});

function jumpFromPage({ page, fx, fy, phrase }: { page: number; fx: number; fy: number; phrase?: string }): void {
  clicked = { id: ++linkId, revision: rev, phrase };
  send({ kind: 'source', id: clicked.id, page, fx, fy });
}

const exportCancelled = new Error('Cancelled');
async function requestPdf(attachment?: Bytes, signal?: AbortSignal): Promise<Bytes> {
  if (compilerError) throw compilerError;
  signal?.throwIfAborted();
  const allowMissingFonts = last.rev === rev && !!fontNotice;
  if (allowMissingFonts && !confirm(fontNotice + ' Download the PDF anyway? Some characters may be missing.')) throw exportCancelled;
  const id = ++pdfId;
  const cancel = () => pdfRequest?.reject(signal!.reason);
  const timeout = setTimeout(() => pdfRequest?.reject(new Error('The PDF took too long to prepare. Try again once the preview is ready.')), 120_000);
  signal?.addEventListener('abort', cancel);
  try {
    return await new Promise<Bytes>((resolve, reject) => {
      pdfRequest = { id, resolve, reject };
      worker.postMessage({ kind: 'pdf', id, rev, settings, attachment, allowMissingFonts } satisfies ToWorker, attachment ? [attachment.buffer] : []);
    });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
    pdfRequest = null;
  }
}

$('download-pdf').addEventListener('click', () => void fileAction('download the PDF', async () => {
  const name = pdfName(file.name);
  const bytes = await requestPdf();
  download(name, new Blob([bytes], { type: 'application/pdf' }));
}));

$('compare-pages').addEventListener('click', () => void fileAction('compare the printed pages', async () => {
  if (original?.format !== 'PDF') return;
  const { compare } = await import('./interop/pdf/compare');
  const revision = rev;
  const point = await compare(original.input, (signal) => {
    if (last.rev === rev && fontNotice) throw new Error(fontNotice);
    return requestPdf(undefined, signal);
  });
  if (point && revision === rev) {
    if (review.reviewing) $('show-preview').click();
    jumpFromPage(point);
  }
}));

let tablesRev: Rev | undefined, hasTables = false;
function offersTables() {
  // If the user opens the menu ahead of the preview, look for a possible GFM delimiter row.
  return rev === tablesRev ? hasTables : /^[ \t>]*(?:\|[ \t]*:?-+:?|:?-+:?[ \t]*\|)/m.test(editor.state.doc.toString());
}

exportMenu($('export'), offersTables, (kind) => void fileAction(kind === 'clipboard' ? 'copy formatted text' : 'export the document', async () => {
  const snapshot = { text: sourceText(editor.state.doc.toString(), file), images, settings, name: file.name };
  if (kind === 'xlsx') {
    const { from, to } = editor.state.selection.main;
    const { saveTables } = await import('./interop/sheet/save');
    return saveTables(snapshot, from, to);
  }
  if (kind === 'clipboard') {
    const { state } = editor;
    const ranges = state.selection.ranges.filter((range) => !range.empty);
    if (ranges.length) snapshot.text = ranges.map(({ from, to }) => state.sliceDoc(from, to)).join('\n\n');
    const { copyFormatted } = await import('./interop/clipboard');
    if (await copyFormatted(snapshot, ranges.length > 0)) {
      editor.focus();
      paste.copied();
    }
    return;
  }
  const revision = rev;
  const { exportCopy } = await import('./interop/export');
  await exportCopy(kind, snapshot, (zip, signal) => {
    if (rev !== revision || images !== snapshot.images || !sameSettings(settings, snapshot.settings)) {
      throw new Error('The document changed. Download again to include your edits.');
    }
    return requestPdf(zip, signal);
  });
}));

function fromWorker({ data }: MessageEvent<FromWorker>): void {
  switch (data.kind) {
    case 'ready':
      last.bootMs = data.bootMs;
      drawOverlay();
      break;
    case 'loading':
      showLoading(data.loaded, data.total);
      break;
    case 'pages': {
      loading.remove();
      if (data.rev === rev) {
        tablesRev = data.rev;
        hasTables = !!data.hasTables;
        fontNotice = data.fontNotice ?? '';
        canRetryFonts = !!data.canRetryFonts;
        editorFonts(data.scriptFonts);
        const language = data.language ?? document.documentElement.lang;
        if (editor.contentDOM.lang !== language) {
          editor.contentDOM.lang = language;
          $('pages').lang = language;
        }
      }
      pages.show(data.sizes, data.bitmaps);
      if (data.final && data.rev === rev) {
        referenced = data.images;
        referencedRev = data.rev;
        showNotice();
        void lookInFolder().catch(() => {});
      }
      registerServiceWorker();
      menu.showing(data.settings.theme);
      if (data.final && !(located?.rev === data.rev && sameSettings(located.settings, data.settings))) {
        located = { rev: data.rev, settings: data.settings };
        locateCursor();
      }
      const sameRev = data.rev === last.rev;
      Object.assign(last, {
        rev: data.rev,
        convertMs: data.convertMs,
        compileMs: data.compileMs,
        rasterMs: (sameRev ? last.rasterMs : 0) + data.rasterMs,
        redrawn: (sameRev ? last.redrawn : 0) + data.bitmaps.length,
        pages: data.sizes.length,
        math: mathNotice(data.mathErrors),
        failure: '',
      });
      afterNextPaint(() => {
        meter.painted(data.rev, performance.now());
        drawOverlay();
      });
      break;
    }
    case 'failed':
      last.failure = data.diagnostics[0] ?? 'Compile failed';
      drawOverlay();
      break;
    case 'themeFailed': {
      const { reason } = data;
      if (reason.kind === 'fonts') {
        // The reader has moved on to another theme since.
        if (data.theme !== settings.theme) break;
        const name = THEME_OPTIONS[data.theme].label;
        last.themeFailure = `Could not download the ${name} fonts: ${reason.message}. Choose ${name} again to retry.`;
      } else {
        answered(reason.id);
        if (reason.id !== choosing?.id) break;
        last.themeFailure = `Could not use ${reason.name}: ${reason.error}. ${choosing.retry} to retry.`;
        choosing = null;
      }
      if (data.theme === settings.theme) keepSettings({ ...settings, theme: data.showing });
      menu.select(settings);
      drawOverlay();
      break;
    }
    case 'custom': {
      const prelude = answered(data.id);
      if (prelude === undefined) break;
      // The worker typesets Custom with it now, whoever asked, so the browser keeps the same.
      if (prelude !== (custom?.prelude ?? null)) void keepCustom(prelude && { prelude, logo: custom?.logo ?? null });
      // The same document and settings can print differently now, so the cursor's spot is asked again.
      located = null;
      if (data.id !== choosing?.id) break;
      choosing = null;
      last.themeFailure = '';
      if (settings.theme !== 'custom') useSettings({ ...settings, theme: 'custom' });
      menu.select(settings);
      drawOverlay();
      break;
    }
    case 'pdfFailed':
    case 'pdf':
      if (data.id !== pdfRequest?.id) break;
      if (data.kind === 'pdf') pdfRequest.resolve(data.bytes);
      else pdfRequest.reject(new Error(data.message));
      break;
    case 'sourced':
      if (data.id === clicked?.id && clicked.revision === rev && data.offset !== null && !pages.selecting) {
        jumpTo(editor, data.offset, clicked.phrase);
      }
      if (data.id === clicked?.id) clicked = undefined;
      break;
    case 'text':
      pages.showText(data.pages);
      break;
    case 'svgWanted':
      void workerImages.sharpen(data.path, data.longSide).catch(() => {});
      break;
    case 'located':
      if (data.id < spotShown) break;
      spotShown = data.id;
      pages.showSpot(data.spot);
      break;
  }
}

/** The first visit's download of the typesetter, which a fast connection finishes before it is worth showing. */
function showLoading(loaded: number, total: number | null): void {
  if (!loading.isConnected || performance.now() < 400) return;
  loading.textContent = `Downloading the typesetter, ${mb(loaded)}${total ? ` of ${mb(total)}` : ''} MB`;
  loading.hidden = false;
}

function mathNotice(errors: string[]): string {
  if (errors.length === 0) return '';
  return errors.length === 1 ? `A formula shows as typed: ${errors[0]}` : `${errors.length} formulas show as typed. The first: ${errors[0]}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
