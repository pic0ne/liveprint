import type { OfflineInventory, Precache } from './typst/files';

declare const self: ServiceWorkerGlobalScope;
declare const __PRECACHE: Precache;

const { version, files, fontsVersion, ocrVersion, resources } = __PRECACHE;
const scope = self.registration.scope;
// CacheStorage is shared by the origin. A copy installed at /work/ must not
// evict another installation, or its downloaded languages, at /notes/.
const prefix = `liveprint-${encodeURIComponent(scope)}:`;
const CACHE = `${prefix}${version}`;
const FONT_CACHE = `${prefix}fonts-${fontsVersion}`;
const OCR_CACHE = `${prefix}ocr-${ocrVersion}`;
const FONTS = new URL('fonts/', scope).href;
const OCR = new URL('ocr/', scope).href;
/** The HTML entry is stored under the scope URL, which is what a navigation to the app asks for. */
const urlOf = (file: string) => new URL(file === 'index.html' ? '' : file, scope).href;
const precached = new Set(files.map(urlOf));
const paths = new Map(Object.keys(resources).map((file) => [urlOf(file), file]));

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // Revalidate the page's downloads and reject a partial release, even
      // when a stale asset or HTML fallback comes back with a 200 status.
      await cache.addAll(files.map((file) => new Request(urlOf(file), {
        cache: 'no-cache', integrity: resources[file]!.integrity,
      })));
      // Wait for the last tab on the old build to close. Its first import,
      // export or paste may still need any of that build's hashed modules.
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await Promise.all((await caches.keys()).map(retire));
      await self.clients.claim();
    })(),
  );
});

/** Adding a typeface changes the collection's hash. Carry forward each
 * unchanged download so a saved theme still works on the next offline boot. */
async function carryDownload(cache: Cache, request: Request): Promise<void> {
  const file = paths.get(request.url);
  if (!file || precached.has(request.url)) return;
  const response = await cache.match(request, { ignoreVary: true });
  if (!response?.ok) return;
  const hash = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer());
  const integrity = 'sha256-' + btoa(String.fromCharCode(...new Uint8Array(hash)));
  if (!resources[file]!.integrity.split(' ').includes(integrity)) return;
  const next = await caches.open(request.url.startsWith(FONTS) ? FONT_CACHE : OCR_CACHE);
  await next.put(request, response);
}

async function retire(name: string): Promise<void> {
  if ([CACHE, FONT_CACHE, OCR_CACHE].includes(name)) return;
  const scoped = name.startsWith(prefix);
  // Older builds had no scope in their names. Only clear their cache if
  // its entry page (or all of its optional assets) belongs to this app.
  const previous = scoped ? name.slice(prefix.length) : /^liveprint-((?:fonts-|ocr-)?[a-f0-9]{12})$/.exec(name)?.[1];
  if (!previous) return;
  const optional = /^(fonts|ocr)-/.test(previous);
  if (optional || !scoped) {
    const cache = await caches.open(name);
    const entries = await cache.keys();
    if (optional) {
      if (!scoped && (!entries.length || !entries.every(({ url }) => url.startsWith(FONTS) || url.startsWith(OCR)))) return;
      // Copy one at a time. Storage pressure must not prevent activation.
      for (const entry of entries) await carryDownload(cache, entry).catch(() => {});
    } else if (!entries.some(({ url }) => url === scope) || entries.some(({ url }) => url !== scope && url.endsWith('/'))) return;
  }
  await caches.delete(name);
}

async function inventory(): Promise<OfflineInventory> {
  const keys = async (name: string) => new Set((await (await caches.open(name)).keys()).map((entry) => entry.url));
  const [core, fonts, ocr] = await Promise.all([CACHE, FONT_CACHE, OCR_CACHE].map(keys));
  const status: OfflineInventory = { missing: [], cached: [], bytes: {} };
  for (const [url, file] of paths) {
    if (precached.has(url)) {
      if (core!.has(url)) continue;
      status.missing.push(file);
    } else if ((url.startsWith(FONTS) ? fonts! : ocr!).has(url)) status.cached.push(file);
    status.bytes[file] = resources[file]!.bytes;
  }
  return status;
}

self.addEventListener('message', (event) => {
  const port = event.ports[0];
  if (event.data?.kind !== 'offlineInventory' || !port) return;
  event.waitUntil(inventory().then((status) => port.postMessage(status), () => port.postMessage(null)));
});

/** Repair missing assets only with the bytes of this release, even during an update. */
async function cacheFirst(request: Request, cacheName: string, file: string): Promise<Response> {
  const cache = await caches.open(cacheName).catch(() => undefined);
  // vite preview sends `Vary: Origin`, and module scripts ask with an Origin the install's requests had not.
  const hit = await cache?.match(request, { ignoreVary: true }).catch(() => undefined);
  if (hit) return hit;
  let response: Response;
  try {
    response = await fetch(request, { cache: 'no-cache', integrity: resources[file]!.integrity });
  } catch {
    // Keep an interrupted optional download a normal, retryable HTTP failure. WebKit also
    // reports a rejected respondWith promise as a page error, even if the client handled it.
    return new Response('Unavailable offline', { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
  // Storage pressure must not prevent online editing. The offline panel verifies actual writes.
  if (cache && response.ok) await cache.put(request, response.clone()).catch(() => {});
  return response;
}

async function shell(request: Request): Promise<Response> {
  return (await caches.match(urlOf('index.html'), { cacheName: CACHE, ignoreVary: true }).catch(() => undefined)) ?? fetch(request);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || !request.url.startsWith(scope)) return;
  if (request.mode === 'navigate') event.respondWith(shell(request));
  else {
    const file = paths.get(request.url);
    if (!file) return;
    const cache = precached.has(request.url) ? CACHE : request.url.startsWith(FONTS) ? FONT_CACHE : OCR_CACHE;
    event.respondWith(cacheFirst(request, cache, file));
  }
});
