import assert from 'node:assert/strict';

/** These fixtures are native code-page bytes. Encoding the displayed strings with TextEncoder would test UTF-8. */
export async function checkEncoding({ page, dialog, pick, button, click, nameIs, text, original, download, audit }) {
  const russian = Buffer.from('2320cef2f7e5f220e7e020e4e5eae0e1f0fc0d0a0d0ac2f1f2f0e5f7e020e220f1f0e5e4f32c20e220e4e5f1fff2fc20f3f2f0e02e0d0a', 'hex');
  const raw = '# Отчет за декабрь\r\n\r\nВстреча в среду, в десять утра.\r\n';
  const japanese = Buffer.from('7365703d3b0d0a436974793b4974656d3b50726963650d0a938c8b9e3b9056914e82c882e882f182b23b333530897e0d0a', 'hex');
  const encoding = dialog.getByLabel('Text encoding');
  const sample = dialog.getByRole('region', { name: 'Markdown preview' });
  const before = await text();
  await pick('Minutes.md', russian, 'text/markdown');
  await sample.filter({ hasText: 'Встреча в среду' }).waitFor();
  assert.equal(await encoding.inputValue(), 'windows-1251');
  await encoding.selectOption('utf-8');
  await dialog.getByText(/cannot read the whole file/).waitFor();
  await button('Open Markdown copy');
  assert.equal(await text(), before);
  assert.ok(await dialog.isVisible());
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await text(), before);
  await pick('Minutes.md', russian, 'text/plain');
  await encoding.selectOption('windows-1252');
  await sample.filter({ hasText: 'Îò÷åò' }).waitFor();
  await encoding.selectOption('windows-1251');
  await sample.filter({ hasText: 'Отчет за декабрь' }).waitFor();
  await audit();
  await button('Open Markdown copy');
  await nameIs('Minutes-UTF8.md');
  assert.equal(await text(), raw.replaceAll('\r', ''));
  const saved = await download(() => click('save'));
  assert.equal(saved.name, 'Minutes-UTF8.md');
  assert.deepEqual(saved.buffer, Buffer.from(raw));
  await original(russian);

  await pick('Market.csv', japanese, 'text/csv');
  await sample.filter({ hasText: '東京' }).waitFor();
  assert.equal(await encoding.inputValue(), 'shift_jis');
  await encoding.selectOption('utf-8');
  await dialog.getByText(/cannot read the whole file/).waitFor();
  await encoding.selectOption('shift_jis');
  await sample.filter({ hasText: '新鮮なりんご' }).waitFor();
  await button('Open Markdown copy');
  await nameIs('Market.md');
  assert.match(await text(), /\| 東京 \| 新鮮なりんご \| 350円 \|/);
  await original(japanese);

  // The declared encoding is stale. A manual UTF-8 choice must survive re-reading pictures too.
  const actual = Buffer.from('<meta charset=windows-1252><h1>Reunión de otoño</h1><p>Un té.</p>');
  await pick('Details.htm', actual, 'text/html');
  await sample.filter({ hasText: 'otoÃ±o' }).waitFor();
  await encoding.selectOption('utf-8');
  await sample.filter({ hasText: 'Reunión de otoño' }).waitFor();
  await button('Open Markdown copy');
  await nameIs('Details.md');
  assert.equal((await text()).trim(), '# Reunión de otoño\n\nUn té.');
  await original(actual);

  const utf16 = Buffer.from('\ufeff# Lisboa €\r\n', 'utf16le').swap16();
  await pick('Lisboa.txt', utf16, 'text/plain');
  await sample.filter({ hasText: 'Lisboa €' }).waitFor();
  assert.equal(await encoding.count(), 0);
  await button('Open Markdown copy');
  await nameIs('Lisboa.md');
  await original(utf16);
  await pick('Cut.txt', utf16.subarray(0, -1), 'text/plain');
  await page.locator('#overlay').filter({ hasText: 'damaged or incomplete' }).waitFor();
  assert.equal(await text(), '# Lisboa €\n');
}
