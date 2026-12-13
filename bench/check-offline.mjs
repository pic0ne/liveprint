import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { relative, join, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { samples, scanIn } from './language-scans.mjs';

/** Playwright's offline emulation doesn't always stop a service worker's own fetches. */
export async function preview() {
  if (process.env.LIVEPRINT_URL) return { url: process.env.LIVEPRINT_URL, server: null };
  const { preview } = await import('vite');
  const base = process.env.LIVEPRINT_BASE ?? '/';
  const network = { offline: false, blockInstall: false, missed: 0 };
  const server = await preview({
    base, configFile: false, logLevel: 'error', preview: { host: '127.0.0.1', port: 0 },
    plugins: [{
      name: 'liveprint:offline-test',
      configurePreviewServer(host) {
        host.middlewares.use((request, response, next) => {
          if (network.blockInstall && request.url.endsWith('/pdf-data/cmaps.zip')) {
            network.missed++;
            if (network.blockInstall === 'stale') response.writeHead(200).end('another release');
            else response.writeHead(503).end();
          } else if (network.offline) response.destroy();
          else next();
        });
      },
    }],
  });
  return { url: 'http://127.0.0.1:' + server.httpServer.address().port + base, server, network };
}

/** Check the real install, including the contents of every entry and the
 * files that should remain on the host until a language or theme is chosen.
 * The host-side reads leave the browser profile cold for the offline tests. */
export async function checkInstall(page, url) {
  const { scope, script, cached } = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const prefix = 'liveprint-' + encodeURIComponent(registration.scope) + ':';
    const keys = (await caches.keys()).filter((name) => name.startsWith(prefix));
    const cached = {};
    for (const name of keys) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        const response = await cache.match(request, { ignoreVary: true });
        const bytes = await response.arrayBuffer();
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        cached[request.url] = { hash: btoa(String.fromCharCode(...hash)), type: response.headers.get('content-type') };
      }
    }
    return { scope: registration.scope, script: registration.active.scriptURL, cached };
  });
  assert.equal(scope, url);
  assert.equal(script, url + 'sw.js');
  const digest = (data) => createHash('sha256').update(data).digest('base64');
  const entries = readdirSync('dist', { withFileTypes: true, recursive: true }).filter((f) => f.isFile());
  for (const entry of entries) {
    const path = join(entry.parentPath, entry.name);
    const file = relative('dist', path).split(sep).join('/');
    const address = file === 'index.html' ? scope : new URL(file, scope).href;
    const data = readFileSync(path);
    const hit = cached[address];
    const matches = (hash) => hash === digest(data) || (file.endsWith('.gz') && hash === digest(gunzipSync(data)));
    if (file.startsWith('ocr/')) assert.equal(hit, undefined, 'recognition tools load on request');
    let type = hit?.type;
    if (hit) {
      assert.ok(matches(hit.hash), 'cached ' + file);
      delete cached[address];
    } else {
      assert.match(file, /^(?:sw\.js$|ocr\/|fonts\/.*\.(?:otf|ttf)$)/, 'missing offline file ' + file);
      const response = await fetch(address);
      assert.ok(response.ok && response.url === address, 'direct download ' + file);
      type = response.headers.get('content-type');
      const received = digest(new Uint8Array(await response.arrayBuffer()));
      assert.ok(matches(received), 'downloaded ' + file);
    }
    if (file.endsWith('.wasm')) assert.match(type, /^application\/wasm\b/, file);
    if (file.endsWith('.js')) assert.match(type, /javascript/i, file);
  }
  assert.deepEqual(Object.keys(cached), [], 'cache entries outside this build');
  return entries.length;
}

/** Exercise the active service worker in the test's isolated profile, including a partial cache loss. */
export async function checkOffline({ page, context, pick, button, nameIs, done, text, original, audit, network }) {
  const panel = page.locator('.offline-options');
  const dialog = page.getByRole('dialog', { name: 'Offline tools' });
  const scans = panel.getByRole('group', { name: 'Scan languages' });
  const arabic = scans.getByRole('checkbox', { name: /Arabic|العربية/ });
  const action = dialog.locator('.primary');
  const open = async () => {
    await page.locator('.recent-toggle').click();
    await page.locator('.offline-tools').waitFor();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await panel.waitFor();
  };
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  network.offline = true;
  await context.setOffline(true);
  const bytes = scanIn('ara');
  await page.evaluate(async () => {
    const other = await caches.open('fixture-inactive-version');
    for (const file of ['ocr/ara.gz', 'ocr/engine.js', 'ocr/engine.wasm']) {
      await other.put(new URL(file, location.href), new Response('stale'));
    }
    for (const name of await caches.keys()) {
      if (!name.startsWith('liveprint-')) continue;
      const cache = await caches.open(name);
      for (const path of ['document-licenses.txt', 'packages/mitex-0.2.6.tar.gz', 'fonts/NotoNaskhArabic-Regular.ttf', 'ocr/ara.gz']) {
        await cache.delete(new URL(path, location.href), { ignoreVary: true });
      }
    }
  });
  const loaded = [];
  const listener = (r) => {
    // Resizing can redisplay the logo in the preinstalled Book font. Track only optional downloads.
    if (/\/(?:ocr\/|fonts\/(?:Noto|NewCM10|IBMPlex))/.test(r.url())) loaded.push(r.url().split('/').at(-1));
  };
  page.on('request', listener);
  await page.setViewportSize({ width: 320, height: 480 });
  await open();
  assert.match(await dialog.innerText(), /editor files are missing/);
  assert.ok(await arabic.isEnabled(), 'another cache must not supply readiness');
  await arabic.check();
  assert.ok(await panel.getByRole('checkbox', { name: 'Arabic Included' }).isDisabled());
  assert.match(await action.innerText(), /Download [\d.]+ MB/);
  const footer = await action.boundingBox();
  assert.ok(footer.y + footer.height < 480 && footer.x + footer.width < 320);
  assert.deepEqual(loaded, [], 'browsing choices should make no font or model requests');
  await audit();
  await action.click();
  await dialog.getByText('Download interrupted.', { exact: false }).waitFor();
  assert.ok(await arabic.isChecked());
  network.offline = false;
  await context.setOffline(false);
  await action.click();
  await dialog.getByText('Your selection is ready offline.').waitFor();
  await dialog.getByText(/Editing, import and export are ready offline/).waitFor();
  assert.ok(await arabic.isDisabled() && await arabic.isChecked());
  assert.ok(await action.isDisabled());
  assert.equal(loaded.filter((file) => file === 'ara.gz').length, 1);
  assert.equal(loaded.filter((file) => file === 'NotoNaskhArabic-Regular.ttf').length, 1);
  assert.deepEqual(loaded.filter((file) => !['ara.gz', 'engine.js', 'engine.wasm', 'NotoNaskhArabic-Regular.ttf'].includes(file)), []);
  page.off('request', listener);
  await button('Close');
  await page.setViewportSize({ width: 1370, height: 900 });
  network.offline = true;
  await context.setOffline(true);
  await page.reload();
  await done();
  await open();
  assert.ok(await arabic.isDisabled() && await arabic.isChecked());
  await audit();
  await button('Close');
  // The font is cached but no Arabic file has reached the compiler since reload.
  // The user needs to be able to read a proposed conversion before accepting it.
  await pick('Names.csv', Buffer.from('City,Count\nالقاهرة,15'), 'text/csv');
  await page.locator('.source-sample').filter({ hasText: 'القاهرة' }).waitFor();
  await page.waitForFunction(() => {
    const sample = document.querySelector('.source-sample');
    const font = sample && getComputedStyle(sample).fontFamily.match(/liveprint-layer-\d+/)?.[0];
    return font && [...document.fonts].some((face) => face.family === font && face.status === 'loaded');
  });
  await button('Cancel');
  await pick('Arabic.pdf', bytes);
  await page.getByLabel('Image-only pages').selectOption('ara');
  await page.locator('.ocr-help').filter({ hasText: 'available offline' }).waitFor();
  await button('Reconstruct Markdown');
  await nameIs('Arabic.md');
  assert.equal((await text()).replace(/^#+ /gm, '').replace(/\s+/g, ' ').trim(), samples.ara.join(' '));
  await page.waitForFunction(() => printed.scripts?.length && !printed.fontNotice && printed.final);
  await original(bytes);
  network.offline = false;
}
/** A failed first precache can remove the registration completely. Test real
 * installation in a separate context, even when the main profile is warm. */
export async function checkFirstInstall({ browser, url, network }) {
  const clean = await browser.newContext();
  const tab = await clean.newPage();
  const errors = [];
  tab.on('pageerror', (error) => errors.push(error.message));
  tab.on('dialog', (event) => event.accept());
  clean.on('request', (req) => {
    if (/^https?:/.test(req.url()) && (req.method() !== 'GET' || !req.url().startsWith(url))) errors.push(req.url());
  });
  network.blockInstall = 'unavailable';
  try {
    await tab.goto(url);
    const editor = tab.locator('.cm-content');
    await editor.focus();
    await tab.keyboard.press('Control+Home');
    await tab.keyboard.insertText('An unfinished edit.\n\n');
    const value = () => editor.evaluate((e) => e.cmTile.view.state.doc.toString());
    const before = await value();
    assert.match(before, /An unfinished edit/);
    const deadline = Date.now() + 30_000;
    while (!network.missed && Date.now() < deadline) await tab.waitForTimeout(100);
    assert.ok(network.missed);
    await tab.waitForFunction(async () => !(await navigator.serviceWorker.getRegistration()));
    const dialog = tab.getByRole('dialog', { name: 'Offline tools' });
    await tab.locator('.recent-toggle').click();
    await tab.locator('.offline-tools').click();
    // The host recovers but still serves stale bytes at the stable URL.
    // Don't report offline readiness or replace the current edit.
    network.blockInstall = 'stale';
    await dialog.getByRole('button', { name: 'Retry setup' }).click();
    await dialog.getByText(/Offline setup failed/).waitFor();
    assert.ok(network.missed >= 2);
    assert.equal(await value(), before);
    network.blockInstall = false;
    await dialog.getByRole('button', { name: 'Retry setup' }).click();
    await dialog.locator('.offline-options').waitFor({ timeout: 50_000 });
    assert.match(await dialog.innerText(), /ready offline with the Book theme/);
    assert.equal(await value(), before);
    await dialog.getByRole('button', { name: 'Close' }).click();
    network.offline = true;
    await clean.setOffline(true);
    await tab.reload();
    assert.equal(await value(), before);
    assert.deepEqual(errors, []);
  } finally {
    network.offline = network.blockInstall = false;
    await clean.close();
  }
}
