/** Optional main-thread probe for a long document with tables and equations. Run check:interop with LIVEPRINT_EXPORT_TIMES=1. */
export async function measureExports({ page, pick, nameIs, more, dialog, button, download, text }) {
  const demo = Array.from({ length: 400 }, (_, i) =>
    `## Section ${i}\n\nThis **review** in *Málaga* costs 5 euros. Review the [report](https://example.com/document) and solve $x^2 + ${i}$.\n\n` +
    'Numbers: 12, 14 and 20. A short descriptive paragraph with a conclusion and more text. The cost may change.\n\n' +
    '| Product | Cost |\n| --- | ---: |\n| Coffee | 3.40 |\n| Tea | 2.75 |\n\n',
  ).join('');
  await pick('Large.md', Buffer.from(demo), 'text/markdown');
  await nameIs('Large.md');
  if (await text() !== demo) throw new Error('The performance fixture did not load');
  console.log(`\nExporting ${demo.length} characters, 400 tables and 400 equations in Chromium`);
  for (const kind of ['docx', 'odt', 'html', 'clipboard', 'zip']) {
    await page.evaluate(() => {
      const tasks = [];
      const observer = new PerformanceObserver((entries) => tasks.push(...entries.getEntries()));
      observer.observe({ entryTypes: ['longtask'] });
      const start = performance.now();
      let last = start, gap = 0;
      const timer = setInterval(() => {
        const now = performance.now();
        gap = Math.max(gap, now - last);
        last = now;
      }, 8);
      window.endMeasurement = () => {
        clearInterval(timer);
        tasks.push(...observer.takeRecords());
        observer.disconnect();
        const durations = tasks.map((task) => task.duration);
        return {
          elapsed: Math.round(performance.now() - start),
          maxGap: Math.round(gap),
          longTasks: durations.length,
          longestTask: Math.round(Math.max(0, ...durations)),
        };
      };
    });
    if (kind === 'clipboard') {
      await more(kind);
      await dialog.getByRole('button', { name: 'Copy to clipboard' }).waitFor();
      await button('Cancel');
    } else await download(async () => {
      await more(kind);
      if (kind === 'zip') await button('Download ZIP');
    });
    const data = await page.evaluate(() => window.endMeasurement());
    console.log(`${kind.padEnd(10)} ${data.elapsed} ms total, longest 8 ms timer interval ${data.maxGap} ms, ` +
      `${data.longTasks} long tasks, longest ${data.longestTask} ms`);
  }
}
