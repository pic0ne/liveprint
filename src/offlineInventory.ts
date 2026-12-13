import type { OfflineInventory } from './typst/files';

/** Asking the worker avoids searching caches from a waiting release or a neighboring app. */
export function offlineInventory(signal?: AbortSignal): Promise<OfflineInventory | null> {
  let worker: ServiceWorker | null | undefined;
  try { worker = navigator.serviceWorker?.controller; } catch { return Promise.resolve(null); }
  const base = new URL(import.meta.env.BASE_URL, document.baseURI);
  if (!worker || worker.scriptURL !== new URL('sw.js', base).href || signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const cancel = () => finish(null);
    const timer = window.setTimeout(cancel, 4000);
    const finish = (status: OfflineInventory | null) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      channel.port1.close();
      resolve(status);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    channel.port1.onmessage = (event: MessageEvent<OfflineInventory | null>) => finish(event.data);
    try {
      worker.postMessage({ kind: 'offlineInventory' }, [channel.port2]);
    } catch { cancel(); }
  });
}
