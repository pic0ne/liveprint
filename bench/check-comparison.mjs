import assert from 'node:assert/strict';

/** Install a valid, same-length package from a different revision. The PDF remains readable
 * with the same offsets, as if someone had changed its pages without replacing the attachment. */
export async function checkComparison({ page, cm, pick, button, click, nameIs, done, text, original, editable, attachments, audit }) {
  const actual = '# Shipping agreement\n\nThe order costs **36.75** euros.\n\nDelivery expected on Friday in Málaga.\n\n' +
    '[[pagebreak]]\n\n# Details\n\nContact the export team.\n\n<!-- Only inside the private source -->\n';
  const draft = actual.replace('36.75', '49.95').replace('Friday', 'Monday').replace('export', 'import');
  const source = async (name, md) => {
    await pick(name + '.md', Buffer.from(md), 'text/markdown');
    await nameIs(name + '.md');
    const printed = (await editable()).buffer;
    return { printed, zip: (await attachments(printed)).get('liveprint.zip') };
  };
  const a = await source('Printed', actual), b = await source('Draft', draft);
  const proof = Buffer.from(a.printed);
  assert.equal(b.zip.length, a.zip.length);
  const pos = proof.indexOf(a.zip);
  assert.ok(pos > 0);
  proof.set(b.zip, pos);
  await pick('Returned.pdf', proof);
  await page.getByText('Source may be out of date', { exact: true }).waitFor();
  await button('Use unverified source');
  await nameIs('Returned.md');
  assert.equal(await text(), draft);
  const view = page.locator('.compare');
  const pair = view.locator('.compare-pair:not([hidden])');
  const excerpts = pair.locator('figcaption bdi');
  const ready = async (a, b) => {
    await pair.waitFor();
    assert.deepEqual(await excerpts.allTextContents(), [a, b]);
    assert.doesNotMatch(await view.innerText(), /Only inside the private source/);
  };
  const correct = async (from, to) => {
    await button('Edit near change');
    await page.waitForFunction(`${cm}.state.selection.main.empty === false`);
    assert.equal(await page.evaluate(`(() => {const v=${cm}; const s=v.state.selection.main;return v.state.sliceDoc(s.from,s.to)})()`), from);
    await page.keyboard.insertText(to);
    await done();
  };
  await click('compare-pages');
  await ready('36.75', '49.95');
  for (const canvas of await pair.locator('canvas').all()) {
    assert.ok(await canvas.evaluate((el) => el.getContext('2d').getImageData(0, 0, el.width, 2).data.every((n) => n >= 243)),
      'The heading above the change was cut off');
  }
  await audit();
  await button('Next difference');
  await ready('Friday', 'Monday');
  const offsets = await pair.locator('.compare-page span').evaluateAll((spans) => spans.map((s) => s.style.left));
  assert.ok(Math.abs(parseFloat(offsets[0]) - parseFloat(offsets[1])) < 0.15, 'A longer replacement must not shift the page excerpt');
  const size = page.viewportSize();
  await page.setViewportSize({ width: 375, height: 667 });
  await audit();
  const short = await pair.locator('canvas').first().boundingBox();
  await button('Full page');
  const full = await pair.locator('canvas').first().boundingBox();
  assert.ok(full.height > short.height * 2);
  await button('Full page');
  await button('Next difference');
  await ready('export', 'import');
  await correct('import', 'export');
  await page.setViewportSize(size);
  await click('compare-pages');
  await ready('36.75', '49.95');
  await correct('49.95', '36.75');
  await click('compare-pages');
  await ready('Friday', 'Monday');
  await correct('Monday', 'Friday');
  assert.equal(await text(), actual);
  await click('compare-pages');
  await page.getByText('No visible differences found', { exact: true }).waitFor();
  await button('Close');
  await original(proof);
  await page.locator('.cm-content').focus();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('\n\n[[pagebreak]]\n\n# A new page');
  await done();
  await click('compare-pages');
  await view.getByLabel('Compare differences').selectOption('appearance');
  await view.getByLabel('Page with differences').selectOption('3');
  await view.getByText(/only in the preview/).waitFor();
  await ready('No page', '');
  await page.keyboard.press('Escape');
  await view.waitFor({ state: 'hidden' });
  assert.match(await text(), /# A new page/);
  await original(proof);
  return proof;
}
