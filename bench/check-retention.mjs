import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { unzipSync } from 'fflate';
import { ledgerPdf, reviewedPdf } from './document-fixtures.mjs';

// Real switches, holds and cleanup transactions. Nothing is written to storage outside the editor.
export async function checkRetention({ page, pick, button, click, nameIs, done, text, original, localData }, source) {
  const opening = async (label) => {
    const bytes = Buffer.from('<h1>' + label + '</h1><p>First line.</p>');
    await pick(label + '.html', bytes, 'text/html');
    await button('Open Markdown copy');
    await nameIs(label + '.md');
    return bytes;
  };
  const reviewed = reviewedPdf(source);
  await pick('Keep review.pdf', reviewed);
  await button('Use unverified source');
  await nameIs('Keep review.md');
  await page.locator('#original-paper canvas').waitFor();
  await click('check-toggle');
  const review = (await localData()).current;
  const input = await opening('Keep edits');
  const draft = (await localData()).current;
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('My unsaved addition.');
  await done();
  const updated = await text();
  assert.match(updated, /My unsaved addition/);
  await opening('Other tab');
  const held = (await localData()).current;
  await opening('Old unchanged');
  const old = (await localData()).current;

  const other = await page.context().newPage();
  const menu = page.locator('.recent-toggle');
  const copy = (name) => page.locator('.recent-row').filter({ has: page.getByText(name + '.md', { exact: true }) });
  try {
    await other.goto(page.url());
    await other.getByText('Other tab.md', { exact: true }).waitFor();
    assert.equal(await other.evaluate(() => sessionStorage.getItem('liveprint.doc')), held);
    await page.bringToFront();
    for (let i = 1; i <= 12; i++) await opening('Keep newest ' + i);
    await page.reload();
    await nameIs('Keep newest 12.md');
    const data = await localData();
    for (const id of [held, review, draft]) {
      assert.ok(data.docs.includes(id));
      assert.ok(data.images.some(([key, path]) => key === id && path === 0));
    }
    assert.ok(!data.docs.includes(old) && !data.images.some(([key]) => key === old));
    await menu.click();
    assert.equal(await copy('Other tab').getAttribute('aria-disabled'), 'true');
    assert.match(await copy('Keep edits').innerText(), /Unsaved edits/);
    assert.match(await copy('Keep review').innerText(), /1 checked/);
    await copy('Keep edits').click();
    await nameIs('Keep edits.md');
    assert.equal(await text(), updated);
    await original(input);
    await menu.click();
    await copy('Keep review').click();
    await nameIs('Keep review.md');
    await page.locator('#original-paper canvas').waitFor();
    assert.equal(await page.locator('#check-toggle').getAttribute('aria-pressed'), 'true');
    await original(reviewed);

    // Keep the database busy across an immediate reload. Even a transaction with an explicit commit
    // can still be queued when the browser discards the connection of the previous page.
    await other.evaluate(() => new Promise((resolve, reject) => {
      const request = indexedDB.open('liveprint');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const store = db.transaction('docs', 'readwrite').objectStore('docs');
        const until = performance.now() + 450;
        const hold = () => {
          if (performance.now() > until) db.close();
          else store.count().onsuccess = hold;
        };
        store.count().onsuccess = () => { hold(); resolve(); };
      };
    }));
    const final = await page.evaluate(() => {
      const editor = document.querySelector('.cm-content').cmTile.view;
      for (const insert of ['One ', 'two ', 'three.']) {
        editor.dispatch({ changes: { from: editor.state.doc.length, insert } });
      }
      document.querySelector('#check-toggle').click();
      return editor.state.doc.toString();
    });
    await page.reload();
    await nameIs('Keep review.md');
    await page.locator('#original-paper canvas').waitFor();
    assert.equal(await text(), final);
    assert.equal(await page.locator('#check-toggle').getAttribute('aria-pressed'), 'false');
    await page.waitForFunction(() => !sessionStorage.getItem('liveprint.pending'));
    // A later reload uses the durable copy. A stale or malformed fallback cannot override it.
    await page.evaluate(() => sessionStorage.setItem('liveprint.pending', JSON.stringify({
      id: sessionStorage.getItem('liveprint.doc'), name: 'Keep review.md', originalName: 'Keep review.pdf',
      text: 'Obsolete', at: 1,
    })));
    await page.reload();
    await nameIs('Keep review.md');
    assert.equal(await text(), final);
    assert.equal(await page.evaluate(() => sessionStorage.getItem('liveprint.pending')), null);
    await original(reviewed);
  } finally { await other.close(); }
}

export async function checkRepeat({ page, dialog, pick, button, click, nameIs, done, text, original, audit }) {
  const bytes = ledgerPdf();
  const id = () => page.evaluate(() => sessionStorage.getItem('liveprint.doc'));
  const ready = () => page.waitForFunction(() => document.querySelector('.actions').getAttribute('aria-busy') !== 'true');
  const range = async (n) => {
    await dialog.getByLabel('From page').fill(String(n));
    await dialog.getByLabel('To page').fill(String(n));
  };
  const again = async () => {
    await click('review-info');
    await button('Import again…');
  };
  await pick('Orders by day.pdf', bytes);
  await range(1);
  await button('Reconstruct Markdown');
  await nameIs('Orders by day.md');
  await page.locator('#original-paper canvas').waitFor();
  await click('next-check');
  await click('check-toggle');
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Control+Home');
  await page.keyboard.insertText('First draft only\n\n');
  await done();
  const draft = await text(), first = await id();
  assert.ok(draft.startsWith('First draft only'));
  assert.ok(draft.includes('MK00001') && !draft.includes('MK00081'));
  await page.reload();
  await nameIs('Orders by day.md');
  await click('review-info');
  await dialog.getByText(/separate copy from the original/).waitFor();
  await audit();
  await button('Import again…');
  await range(2);
  await page.keyboard.press('Escape');
  await ready();
  assert.equal(await text(), draft);
  assert.equal(await id(), first);

  // The new copy and its original must commit together before the previous record is released.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'images' && key?.[1] === 0) throw new DOMException('Injected storage failure', 'QuotaExceededError');
      return put.apply(this, arguments);
    };
    window.restorePut = () => { IDBObjectStore.prototype.put = put; };
  });
  await again();
  await range(3);
  await button('Reconstruct Markdown');
  await page.locator('#overlay').filter({ hasText: 'Local storage is full' }).waitFor();
  assert.equal(await text(), draft);
  assert.equal(await id(), first);
  await page.evaluate(() => window.restorePut());

  await again();
  await range(3);
  await button('Reconstruct Markdown');
  await nameIs('Orders by day-2.md');
  assert.notEqual(await id(), first);
  const next = await text();
  assert.equal(next.match(/MK\d{5}/g)?.length, 40);
  assert.ok(next.includes('MK00081') && !next.includes('MK00001') && !next.includes('First draft only'));
  await original(bytes);
  const menu = page.locator('.recent-toggle');
  const row = (name) => page.locator('.recent-row').filter({ has: page.getByText(name, { exact: true }) });
  await menu.click();
  const prior = row('Orders by day.md');
  await prior.waitFor();
  assert.match(await prior.innerText(), /Unsaved edits/);
  assert.match(await prior.innerText(), /1 checked/);
  await prior.click();
  await nameIs('Orders by day.md');
  assert.equal(await text(), draft);
  assert.equal(await id(), first);
  assert.equal((await page.locator('#next-check').textContent())?.trim(), 'All checked');
  await page.locator('#original-paper canvas').waitFor();
  assert.equal(await page.locator('#next-check').isDisabled(), true);
  await original(bytes);
  await again();
  await range(4);
  await button('Reconstruct Markdown');
  await nameIs('Orders by day-3.md');
  assert.ok((await text()).includes('MK00160'));
  await menu.click();
  await row('Orders by day-2.md').click();
  await nameIs('Orders by day-2.md');
  assert.equal(await text(), next);
}
/** Exercise a blocked upgrade with a separate database. A temporary session must
 * never overwrite the existing record if the older window happens to close. */
export async function checkTemporary({ page, url, pick, button, click, dialog, done, nameIs, text, editable, attachments, original }) {
  const name = 'liveprint-held-version';
  const older = await page.context().newPage();
  try {
    await older.goto(url);
    await older.evaluate((id) => new Promise((resolve, reject) => {
      const request = indexedDB.open(id, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('doc');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        window.holding = request.result;
        const t = window.holding.transaction('doc', 'readwrite');
        const text = '# Older draft\n';
        t.objectStore('doc').put({ text, file: { name: 'Old.md', handle: null, saved: text } }, 'last');
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
      };
    }), name);
    await page.addInitScript((name) => {
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (id, ...params) {
        return open.call(this, id === 'liveprint' ? name : id, ...params);
      };
    }, name);
    await page.reload();
    await done();
    assert.match(await page.locator('#overlay').innerText(), /Close older liveprint tabs/);
    await older.evaluate(() => window.holding.close());
  } finally { await older.close(); }
  await page.reload();
  await nameIs('Old.md');
  assert.equal(await text(), '# Older draft\n');

  await page.addInitScript(() => {
    for (const key of ['indexedDB', 'localStorage', 'sessionStorage']) Object.defineProperty(window, key, {
      configurable: true, get() { throw new DOMException('Storage blocked for test', 'SecurityError'); },
    });
  });
  await page.reload();
  await done();
  assert.match(await page.locator('#overlay').innerText(), /Local copies are unavailable/);
  const bytes = Buffer.from('<h1>January</h1><p>First line.</p>');
  await pick('Transient.html', bytes, 'text/html');
  await dialog.getByRole('button', { name: 'Open Markdown copy' }).waitFor();
  assert.match(await dialog.innerText(), /only in this tab/);
  await button('Open Markdown copy');
  await nameIs('Transient.md');
  await click('review-info');
  assert.equal(await dialog.getByRole('button', { name: 'Import again…' }).count(), 0);
  await page.keyboard.press('Escape');
  await original(bytes);
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('Important late change');
  await done();
  const exact = await text();
  assert.match(exact, /First line\.\s*Important late change/);
  const doc = await editable();
  const saved = await attachments(doc.buffer);
  assert.equal(Buffer.from(unzipSync(saved.get('liveprint.zip'))['document.md']).toString(), exact);
}
/** Different documents and different pictures can each have the same name.
 * Compare the actual bytes from re-export, not just filenames in IndexedDB. */
export async function checkPairedDrops({ page, drop, text, done, nameIs, editable, attachments }) {
  const first = readFileSync('public/icon-192.png'), second = readFileSync('public/icon-512.png');
  const id = () => page.evaluate(() => sessionStorage.getItem('liveprint.doc'));
  const draft = (title) => '# ' + title + '\n\n![](sample.png)\n';
  const send = async (title, picture) => {
    await drop([
      { name: 'Meeting.md', type: 'text/markdown', buffer: Buffer.from(draft(title)) },
      { name: 'sample.png', type: 'image/png', buffer: picture },
    ]);
    await page.waitForFunction((title) => document.querySelector('.cm-content').cmTile.view.state.doc.toString().startsWith('# ' + title), title);
  };
  const verify = async (expected, picture) => {
    assert.equal(await text(), expected);
    const files = await attachments((await editable()).buffer);
    const source = unzipSync(files.get('liveprint.zip'));
    assert.equal(Buffer.from(source['document.md']).toString(), expected);
    if (picture) assert.ok(picture.equals(source['sample.png']));
    else assert.deepEqual(Object.keys(source).sort(), ['document.md', 'liveprint.json']);
  };
  await send('First record', first);
  await nameIs('Meeting.md');
  const previous = await id();
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'images' && key?.[1] === 'sample.png') throw new DOMException('Injected storage failure', 'QuotaExceededError');
      return put.call(this, value, key);
    };
  });
  await send('Other record', second);
  await nameIs('Meeting.md');
  assert.match(await page.locator('#overlay').innerText(), /Local storage is full/);
  await verify(draft('Other record'), second);
  await page.reload();
  await nameIs('Meeting.md');
  assert.equal(await id(), previous);
  await verify(draft('First record'), first);

  // Hold a real read before the replacement can commit. Text input remains
  // possible here even though file operations are still busy.
  await page.evaluate((size) => {
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function () {
      if (this.size === size) await new Promise(() => {});
      return read.call(this);
    };
  }, second.length);
  await send('New timetable', second);
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('Important late change');
  const exact = await text();
  assert.match(exact, /Important late change/);
  await page.reload();
  await done();
  assert.notEqual(await id(), previous);
  assert.match(await page.locator('#overlay').innerText(), /Recovered unsaved text/);
  await verify(exact);
  await page.reload();
  await done();
  await verify(exact);
  await page.locator('.recent-toggle').click();
  await page.locator('.recent-row').filter({ has: page.getByText('Meeting.md', { exact: true }) }).first().click();
  await nameIs('Meeting.md');
  assert.equal(await id(), previous);
  await verify(draft('First record'), first);
  await send('New timetable', second);
  await nameIs('Meeting.md');
  await page.reload();
  await nameIs('Meeting.md');
  await verify(draft('New timetable'), second);

  // The text may still fit in session storage when the durable store is full.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'docs') throw new DOMException('Injected storage failure', 'QuotaExceededError');
      return put.call(this, value, key);
    };
  });
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('An edit after quota failure');
  await page.locator('#overlay').filter({ hasText: 'storage is full' }).waitFor();
  const pending = await text();
  assert.match(pending, /An edit after quota failure/);
  await page.reload();
  await nameIs('Meeting.md');
  await verify(pending, second);
  await page.waitForFunction(() => !sessionStorage.getItem('liveprint.pending'));
}
