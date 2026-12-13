import assert from 'node:assert/strict';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

/** Exercise the real print worker. A correct font list in the editor cannot prove which
 * regional face Typst actually used in the PDF, especially once several have loaded. */
export async function checkLanguage({ page, context, pick, button, click, nameIs, text, download, original, engine, network }) {
  const languageOf = () => page.evaluate(() => [document.querySelector('.cm-content').lang, document.querySelector('#pages').lang]);
  const print = async (language, heading, faces) => {
    const file = await download(() => click('download-pdf'));
    const task = getDocument({ data: new Uint8Array(file.buffer), useSystemFonts: false, fontExtraProperties: true, verbosity: 0 });
    try {
      const first = await (await task.promise).getPage(1);
      const content = await first.getTextContent();
      assert.equal(content.lang, language);
      assert.equal(content.items.map((item) => item.str).join('').split(heading).length, 2, heading);
      await first.getOperatorList();
      const names = Object.keys(content.styles).map((id) => first.commonObjs.get(id)?.name);
      const families = names.flatMap((name) => name?.match(/NotoSans(JP|KR|SC|TC)/)?.[1] ?? []);
      assert.deepEqual([...new Set(families)].sort(), faces);
    } finally { await task.destroy(); }
    return file.buffer;
  };

  const source = '---\ntitle: Resumen mensual\nlang: es-ES\n---\n\n[[toc]]\n\n# Últimos pedidos\n\nMálaga y Bogotá.\n';
  await pick('Resumen.md', Buffer.from(source), 'text/markdown');
  await nameIs('Resumen.md');
  assert.deepEqual(await languageOf(), ['es-ES', 'es-ES']);
  const copy = await print('es-ES', 'Índice', []);
  await pick('Resumen.pdf', copy);
  await button('Reconstruct Markdown');
  await nameIs('Resumen.md');
  assert.equal(await text(), source);
  await original(copy);

  await context.setOffline(false);
  for (const [tag, locale, heading, faces, chars] of [
    ['zh-Hant-HK', 'zh-HK', '目錄', ['TC']],
    ['zh-CN', 'zh-CN', '目录', ['SC']],
    ['ko-KR', 'ko-KR', '차', ['KR', 'SC'], '骨辺'],
    ['ja-JP', 'ja-JP', '目次', ['JP']],
    ['zh-TW', 'zh-TW', '目錄', ['TC']],
  ]) {
    if (tag === 'zh-TW' && engine === 'chrome') {
      await context.setOffline(true);
      await page.reload();
      await nameIs('ja-JP.md');
    }
    const raw = '---\nlang: ' + tag + '\n---\n\n[[toc]]\n\n# ' + (chars ?? '骨 雨 夏 金') + '\n';
    // Fail the first TC download at the server while the browser stays
    // online. Only the manual Retry action should resume it.
    const retry = network && engine === 'chrome' && tag === 'zh-Hant-HK';
    if (retry) network.offline = true;
    try {
      await pick(tag + '.md', Buffer.from(raw), 'text/markdown');
      await nameIs(tag + '.md');
      if (retry) await page.getByRole('button', { name: 'Retry fonts' }).waitFor();
    } finally {
      if (retry) network.offline = false;
    }
    if (retry) await button('Retry fonts');
    await page.waitForFunction((count) => printed.final && printed.sent === printed.rev && !printed.fontNotice &&
      printed.scripts?.length === count, faces.length, { timeout: 45_000 });
    assert.deepEqual(await languageOf(), [tag, tag]);
    // Export previews and reviewer notes must also be readable without system CJK fonts.
    assert.ok(await page.evaluate(() => {
      const families = getComputedStyle(document.documentElement).getPropertyValue('--editor-fonts');
      return families && families.split(',').every((family) => getComputedStyle(document.body).fontFamily.includes(family.trim()));
    }));
    await print(locale, heading, faces);
  }
  await pick('Plain.md', Buffer.from('# Plain'), 'text/markdown');
  await nameIs('Plain.md');
  assert.deepEqual(await languageOf(), ['en', 'en']);
}
