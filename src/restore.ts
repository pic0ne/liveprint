import { type Doc, type DocFile, isEdited, type Original, untitled } from './doc';
import type { ImagePath } from './images';
import { listRecent, type Recent } from './recent';
import { defaultSettings, parseSettings } from './settings';

// The document in each tab, kept in IndexedDB to survive reloads, crashes and discarded tabs. One record
// per tab; structured clone keeps the file and folder handles, so Save still writes to the same file after a reload.
// Its images are a store of their own, keyed by record and path, written only when they change, so typing never
// writes their bytes again.
//
// A tab finds its record again by the id in its sessionStorage, which survives a reload and reopening a closed tab.
// While a tab is open it holds a Web Lock named after its record, so no other tab takes that record. A new tab takes
// the newest record no open tab holds. A tab moves to another record by holding it and letting go of its own.
const DB = 'liveprint';
const DOCS = 'docs';
const IMAGES = 'images';
/** Versions 1 and 2 kept one document, under this key of this store, and its images under their paths alone. */
const LEGACY_DOC = 'doc';
const LEGACY_KEY = 'last';
const SESSION_KEY = 'liveprint.doc';
const PENDING = 'liveprint.pending';
/** Keep this many recent documents, plus unsaved work, checked review items and documents in open tabs. */
const KEEP = 10;

/** A kept record: the document of one tab. */
export type DocId = string & { readonly __brand: 'DocId' };

export type Draft = Omit<Doc, 'images' | 'original'> & { originalName?: string };

interface Kept extends Draft {
  /** When the record was last written, in ms since the epoch. */
  keptAt: number;
  /** Identifies an atomic replacement while a page may still hold its checkpoint. */
  replacement?: string;
}

/**
 * An image as kept: its bytes and type, not a Blob, since WebKit's private browsing hangs on putting a Blob into
 * IndexedDB, and every write after it waits. Records from before this kept Blobs, which still read.
 */
interface KeptImage {
  type: string;
  bytes: ArrayBuffer;
}

interface KeptOriginal extends Omit<Original, 'input'> {
  input: KeptImage & { name: string };
}

const imageOf = (value: unknown): Blob | null =>
  value instanceof Blob ? value : value && (value as KeptImage).bytes instanceof ArrayBuffer ? new Blob([(value as KeptImage).bytes], { type: (value as KeptImage).type }) : null;

let db: Promise<IDBDatabase> | null = null;

const done = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

export const completed = (transaction: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () => reject(transaction.error);
  });

const newId = () => crypto.randomUUID() as DocId;
const lockName = (id: DocId) => `liveprint-doc-${id}`;
/** Every image key of one record. Arrays sort after strings, so `[id, []]` comes after every `[id, path]`. */
const imagesOf = (id: DocId) => IDBKeyRange.bound([id], [id, []]);
// A numeric subkey sorts before every string path. This keeps originals separate from the images that change
// on paste, without a database version upgrade that would wait indefinitely for existing editor tabs to close.
const originalOf = (id: DocId) => [id, 0];
const pathsOf = (id: DocId) => IDBKeyRange.bound([id, ''], [id, []]);

/** Version 3 moves the one document of version 1 or 2, and its images, into a record of its own. */
function upgrade(request: IDBOpenDBRequest, oldVersion: number): void {
  const database = request.result;
  const transaction = request.transaction!;
  const docs = database.createObjectStore(DOCS);
  const images = oldVersion < 2 ? database.createObjectStore(IMAGES) : transaction.objectStore(IMAGES);
  if (oldVersion < 1) return;
  const id = newId();
  transaction.objectStore(LEGACY_DOC).get(LEGACY_KEY).onsuccess = ({ target }) => {
    const value = (target as IDBRequest<Omit<Kept, 'keptAt'> | undefined>).result;
    if (value) docs.put({ ...value, keptAt: 0 }, id);
    database.deleteObjectStore(LEGACY_DOC);
  };
  if (oldVersion < 2) return;
  const legacy = IDBKeyRange.upperBound([], true);
  images.getAllKeys(legacy).onsuccess = ({ target }) => {
    const paths = (target as IDBRequest<IDBValidKey[]>).result;
    images.getAll(legacy).onsuccess = ({ target }) => {
      const blobs = (target as IDBRequest<Blob[]>).result;
      paths.forEach((path, i) => images.put(blobs[i], [id, path as string]));
      images.delete(legacy);
    };
  };
}

function open(): Promise<IDBDatabase> {
  db ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 3);
    // A tab with an earlier database version can otherwise stall startup forever.
    // Keep this session temporary. Let a fresh load migrate the old records.
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Close older liveprint tabs and reload to restore local copies.'));
    };
    request.onupgradeneeded = ({ oldVersion }) => {
      if (blocked) request.transaction?.abort();
      else upgrade(request, oldVersion);
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
  return db;
}

/** A version 1 record has no folder and no saved images. */
function parse(value: unknown, images: ReadonlyMap<ImagePath, Blob>): Doc | null {
  const doc = value as Partial<Kept> | undefined;
  const file = doc?.file as Partial<DocFile> | undefined;
  const valid =
    typeof doc?.text === 'string' &&
    typeof file?.name === 'string' &&
    typeof file.saved === 'string' &&
    (file.handle === null || file.handle?.kind === 'file');
  if (!valid) return null;
  const folder = file.folder?.kind === 'directory' ? file.folder : null;
  const savedImages = file.savedImages instanceof Set ? file.savedImages : new Set<ImagePath>();
  const layout = doc.layout && parseSettings(doc.layout, defaultSettings(navigator.language));
  const positions = doc.positions instanceof Uint32Array ? doc.positions : undefined;
  const checked = doc.checked instanceof Uint8Array ? doc.checked : undefined;
  const reviewing = typeof doc.reviewing === 'boolean' ? doc.reviewing : undefined;
  return { text: doc.text!, file: { name: file.name!, handle: file.handle!, saved: file.saved!, folder, savedImages }, images, layout, positions, checked, reviewing };
}

async function read(id: DocId): Promise<Doc | null> {
  const transaction = (await open()).transaction([DOCS, IMAGES]);
  const images = transaction.objectStore(IMAGES);
  const [record, keys, values, original] = await Promise.all([
    done(transaction.objectStore(DOCS).get(id)),
    done(images.getAllKeys(pathsOf(id))),
    done(images.getAll(pathsOf(id))),
    done<KeptOriginal | undefined>(images.get(originalOf(id))),
  ]);
  const kept = new Map<ImagePath, Blob>();
  keys.forEach((key, i) => {
    const path = (key as [DocId, string])[1];
    const image = imageOf(values[i]);
    if (typeof path === 'string' && image) kept.set(path as ImagePath, image);
  });
  const doc = parse(record, kept);
  if (doc && original?.input?.bytes instanceof ArrayBuffer) {
    const { input, ...details } = original;
    doc.original = { ...details, input: new File([input.bytes], input.name, { type: input.type }) };
  }
  return doc;
}

/** Every record, unparsed. */
async function records(): Promise<{ id: DocId; value: unknown }[]> {
  const transaction = (await open()).transaction(DOCS);
  const store = transaction.objectStore(DOCS);
  const [ids, values] = await Promise.all([done(store.getAllKeys()), done(store.getAll())]);
  return ids.map((id, i) => ({ id: id as DocId, value: values[i] }));
}

const keptAt = (value: unknown) => (value as Partial<Kept> | undefined)?.keptAt ?? 0;

function disposable(value: unknown): boolean {
  const doc = parse(value, new Map());
  return !!doc && !isEdited(doc.text, doc.file) && !doc.checked?.some(Boolean);
}

async function newestFirst(own?: DocId | null) {
  const all = (await records()).sort((a, b) => keptAt(b.value) - keptAt(a.value));
  const past = all.slice(KEEP).flatMap(({ id, value }) => disposable(value) ? [{ id, at: keptAt(value) }] : []);
  const record = own ? all.find(({ id }) => id === own)?.value as Kept | undefined : undefined;
  return { ids: all.map(({ id }) => id), past, written: keptAt(record), replacement: record?.replacement };
}

/** How to let go of each record this tab holds. */
const releases = new Map<DocId, () => void>();

/**
 * Holds the lock on a record until `letGo`, if no other tab holds it. True when this tab now holds it. Without Web
 * Locks, every record is free.
 */
function hold(id: DocId): Promise<boolean> {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    navigator.locks
      .request(lockName(id), { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        return lock ? new Promise<void>((release) => releases.set(id, release)) : undefined;
      })
      .catch(() => resolve(false));
  });
}

/** Lets another tab take the record. */
export function letGo(id: DocId): void {
  releases.get(id)?.();
  releases.delete(id);
}

/** A synchronous failure to enqueue the last image must also roll back earlier puts and deletes. */
async function write(stores: string[], enqueue: (transaction: IDBTransaction) => void): Promise<void> {
  const transaction = (await open()).transaction(stores, 'readwrite');
  const committed = completed(transaction);
  try { enqueue(transaction); }
  catch (error) {
    transaction.abort();
    await committed.catch(() => {});
    throw error;
  }
  await committed;
}

function erase(transaction: IDBTransaction, id: DocId): void {
  transaction.objectStore(DOCS).delete(id);
  transaction.objectStore(IMAGES).delete(imagesOf(id));
}

/** Recheck under the same lock as Open. Both the list and the draft can have changed in another tab. */
async function trim(current: DocId, past: { id: DocId; at: number }[]): Promise<void> {
  for (const { id, at } of past) {
    if (id === current || !(await hold(id))) continue;
    try {
      await write([DOCS, IMAGES], (transaction) => {
        const read = transaction.objectStore(DOCS).get(id);
        read.onsuccess = () => {
          if (keptAt(read.result) !== at || !disposable(read.result)) return;
          const file = (read.result as Kept).file;
          if (!file.handle) return erase(transaction, id);
          // A Markdown save and the separate write of sibling pictures can have different outcomes.
          const paths = transaction.objectStore(IMAGES).getAllKeys(pathsOf(id));
          paths.onsuccess = () => {
            const saved = file.savedImages;
            if (paths.result.every((key) => Array.isArray(key) && typeof key[1] === 'string' &&
              saved instanceof Set && saved.has(key[1] as ImagePath))) erase(transaction, id);
          };
        };
      });
    } finally { letGo(id); }
  }
}

/** Explicit local removal never deletes a file on disk. Check for changes since the list was shown. */
export async function forgetDoc(current: DocId, { id, keptAt: listed }: Recent): Promise<void> {
  if (current !== id && !(await hold(id))) throw new Error('This document is open in another tab.');
  try {
    let changed = false;
    await write([DOCS, IMAGES], (transaction) => {
      const read = transaction.objectStore(DOCS).get(id);
      read.onsuccess = () => {
        if (id !== current && read.result && keptAt(read.result) !== listed) changed = true;
        else erase(transaction, id);
      };
    });
    if (changed) throw new Error('This document has changed. Check the latest copy before removing it.');
  } finally {
    if (current !== id) letGo(id);
  }
}

export interface Claimed {
  /** The record this tab keeps its document in. */
  id: DocId;
  /** The document to show, or null for a new one. */
  doc: Doc | null;
  /** Whether nothing was kept before: a first visit. */
  first: boolean;
  /** A pending edit from the previous page still needs to reach IndexedDB. */
  resumed?: boolean;
  /** Recovered text whose replacement file and images did not finish saving. */
  detached?: boolean;
}

// Even explicitly committed transactions can be aborted when another tab holds the store during navigation.
// Only write this tab's in-flight text and review state, never handles, source files, images or passwords.
export function checkpoint(id: DocId, { file, text, originalName, layout, positions, checked, reviewing }: Draft, replacement?: string): void {
  try {
    sessionStorage.setItem(PENDING, JSON.stringify({
      id, at: Date.now(), name: file.name, text, originalName, layout, reviewing, replacement,
      positions: positions && [...positions], checked: checked && [...checked],
    }));
  } catch {} // Private browsing and storage quotas can rule out the fallback.
}

export function clearCheckpoint(): void {
  try { sessionStorage.removeItem(PENDING); } catch {}
}

function resume(id: DocId, doc: Doc | null, written: number, replacement?: string): { doc: Doc; detached?: boolean } | null {
  try {
    const raw = sessionStorage.getItem(PENDING);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (saved?.id !== id || !Number.isFinite(saved.at) || saved.at < written || typeof saved.text !== 'string') return null;
    // Filename equality cannot tell two different drops of "report.md" apart.
    // Only reattach a pending edit to the matching transaction and its pictures.
    if (saved.replacement && saved.replacement !== replacement) {
      return { doc: { ...untitled(''), text: saved.text }, detached: true };
    }
    if (!doc) return { doc: { ...untitled(''), text: saved.text } };
    if (doc.file.name !== saved.name || doc.original?.input.name !== saved.originalName) return null;
    const restored = { ...doc, text: saved.text };
    if (!doc.original) return { doc: restored };
    if (doc.layout) restored.layout = parseSettings(saved.layout, doc.layout);
    const count = doc.original.marks?.length ?? doc.original.feedback?.length ?? 0;
    if (Array.isArray(saved.positions) && saved.positions.length === count &&
        saved.positions.every((n: number) => Number.isInteger(n) && n >= 0 && n <= saved.text.length)) {
      restored.positions = Uint32Array.from(saved.positions);
    }
    if (Array.isArray(saved.checked) && saved.checked.length === count &&
        saved.checked.every((n: number) => n === 0 || n === 1)) restored.checked = Uint8Array.from(saved.checked);
    if (typeof saved.reviewing === 'boolean') restored.reviewing = saved.reviewing;
    return { doc: restored };
  } catch { return null; }
}

/**
 * Finds this tab's document: its own record after a reload, a copy of it in a duplicated tab, or else the newest
 * record no open tab holds. Trim older saved copies while preserving in-progress reviews and drafts.
 */
export async function claimDoc(): Promise<Claimed> {
  let own: DocId | null = null;
  try {
    own = sessionStorage.getItem(SESSION_KEY) as DocId | null;
  } catch {}
  const { ids, past, written, replacement } = await newestFirst(own);
  const claim = (id: DocId, doc: Doc | null): Claimed => {
    try {
      sessionStorage.setItem(SESSION_KEY, id);
    } catch {}
    void trim(id, past).catch(() => {});
    return { id, doc, first: ids.length === 0 };
  };

  if (own && await hold(own)) {
    const exists = ids.includes(own);
    const doc = exists ? await read(own) : null;
    const recovered = resume(own, doc, written, replacement);
    if (recovered?.detached) {
      const copy = newId();
      await hold(copy);
      letGo(own);
      checkpoint(copy, recovered.doc);
      return { ...claim(copy, recovered.doc), resumed: true, detached: true };
    }
    if (recovered) return { ...claim(own, recovered.doc), resumed: true };
    clearCheckpoint();
    if (exists) return claim(own, doc);
    letGo(own);
  } else if (own && ids.includes(own)) {
    clearCheckpoint();
    // A duplicated tab copies its sessionStorage, so the tab it came from holds the record: take a copy.
    const copy = newId();
    await hold(copy);
    const doc = await read(own);
    if (doc) await keepAll(copy, doc);
    return claim(copy, doc);
  }
  clearCheckpoint();
  for (const id of ids) {
    if (await hold(id)) return claim(id, await read(id));
  }
  const id = newId();
  await hold(id);
  return claim(id, null);
}

/** The kept documents other than `current`, newest first, each saying whether another tab holds it. */
export async function recentDocs(current: DocId): Promise<Recent[]> {
  const [all, locks] = await Promise.all([records(), navigator.locks?.query()]);
  const held = new Set(locks?.held?.map((lock) => lock.name));
  return listRecent(
    all.flatMap(({ id, value }) => {
      const doc = parse(value, new Map());
      const originalName = (value as Partial<Kept>)?.originalName;
      return doc ? [{
        id, text: doc.text, file: doc.file, keptAt: keptAt(value), elsewhere: held.has(lockName(id)),
        originalName: typeof originalName === 'string' ? originalName : undefined, edited: isEdited(doc.text, doc.file),
        checked: doc.checked?.reduce((total, value) => total + Number(!!value), 0),
      }] : [];
    }),
    current,
  );
}

/**
 * Moves this tab onto the record `id`: holds it, reads it and names it in sessionStorage, so a reload comes back to
 * it. Null when another tab holds it. The record the tab leaves stays held until `letGo`, so the writes still on their
 * way to it land before another tab can take it.
 */
export async function takeDoc(id: DocId): Promise<Doc | null> {
  if (!(await hold(id))) return null;
  const doc = await read(id).catch((error: unknown) => {
    letGo(id);
    throw error;
  });
  if (!doc) {
    letGo(id);
    throw new Error('it is no longer kept in this browser');
  }
  try {
    sessionStorage.setItem(SESSION_KEY, id);
  } catch {}
  return doc;
}

/** Keeps the text and where it lives. Images are kept apart, so typing never writes their bytes again. */
export async function keepDoc(id: DocId, doc: Draft): Promise<void> {
  const record: Kept = { ...doc, keptAt: Date.now() };
  await write([DOCS], (transaction) => {
    transaction.objectStore(DOCS).put(record, id);
    // Send the commit with the write. On a quick reload the old page may never receive the put's success event.
    transaction.commit?.();
  });
}

const imageBytes = async (blob: Blob): Promise<KeptImage> => ({ type: blob.type, bytes: await blob.arrayBuffer() });
const entries = (images: ReadonlyMap<ImagePath, Blob>) => Promise.all([...images].map(async ([path, blob]) => [path, await imageBytes(blob)] as const));

/** Replace an entire record in one transaction. A failed replacement must never
 * pair new text with the previous document's same-named pictures. */
export async function keepAll(id: DocId, { original, images, ...draft }: Doc, replacement?: string): Promise<void> {
  const kept = await entries(images);
  const input = original && { ...await imageBytes(original.input), name: original.input.name };
  await write([DOCS, IMAGES], (transaction) => {
    transaction.objectStore(DOCS).put({ ...draft, keptAt: Date.now(), originalName: original?.input.name, replacement } satisfies Kept, id);
    const store = transaction.objectStore(IMAGES);
    store.delete(pathsOf(id));
    store.delete(originalOf(id));
    if (input && original) store.put({ ...original, input } satisfies KeptOriginal, originalOf(id));
    for (const [path, image] of kept) store.put(image, [id, path]);
    transaction.commit?.();
  });
}

export async function newRecord(doc: Doc): Promise<DocId> {
  const id = newId();
  if (!(await hold(id))) throw new Error('Could not reserve a new document in this browser.');
  try {
    await keepAll(id, doc);
  } catch (error) {
    letGo(id);
    throw error;
  }
  try {
    sessionStorage.setItem(SESSION_KEY, id);
  } catch {}
  void newestFirst().then(({ past }) => trim(id, past)).catch(() => {});
  return id;
}

/** Replacing a document resets its entire picture store. An insertion only writes new or changed blobs. */
export async function keepImages(id: DocId, images: ReadonlyMap<ImagePath, Blob>, before?: ReadonlyMap<ImagePath, Blob>): Promise<void> {
  const kept = await entries(before ? new Map([...images].filter(([path, blob]) => before.get(path) !== blob)) : images);
  const removed = before && [...before.keys()].filter((path) => !images.has(path));
  if (removed && !removed.length && !kept.length) return;
  await write([IMAGES], (transaction) => {
    const store = transaction.objectStore(IMAGES);
    if (!removed) store.delete(pathsOf(id));
    else for (const path of removed) store.delete([id, path]);
    for (const [path, image] of kept) store.put(image satisfies KeptImage, [id, path]);
    transaction.commit?.();
  });
}
