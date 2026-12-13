# liveprint

A Markdown editor with a live [Typst](https://typst.app) PDF preview. Edit a passage, see the typeset page change, and click a word on the page to return to its Markdown. Files, conversion and text recognition stay on your device.

It runs at [liveprint.picone.dev](https://liveprint.picone.dev).

![Typing in liveprint: the typeset pages update on each keystroke, then a click on a heading in the preview moves the editor cursor there, the arrow keys move a highlight through the preview, and a click on the pasted image puts the cursor in its Markdown and lays the highlight over the image](docs/demo.gif)

## Open, edit and share

**Download .pdf** makes a regular PDF with no editable source attached. Use the arrow beside it for other ways to share.

- **Editable PDF…** adds the Markdown, referenced images and page settings to a readable PDF. Open it again with **Open** or Ctrl+O to continue editing. **Markdown & images…** makes the same source package as a ZIP.
- **Word**, **OpenDocument**, **Web page** and **Ebook** make new documents with editable structure, including headings, links, lists, tables, pictures, notes and supported equations. Expect different line and page breaks in another reader.
- **Spreadsheet (.xlsx)…** appears when the document has a table. Place the cursor inside one or select several, then check the preview. Each selected table becomes one worksheet. Values stay text unless you choose a decimal convention for numbers and percentages. Check recognized prices and quantities against the original before using them in calculations.
- **Copy formatted…** copies your selection, or the document if nothing is selected. Paste from a word processor or a web page to bring formatting back. **Use plain text** switches back to the clipboard text. For a single pasted table, **Adjust table…** changes the range or header. Plain tab-separated cells offer **Make table…**.

**Check before sending source.** Anyone with an editable PDF or ZIP can read the entire Markdown, including comments and unprinted fields, and extract the original referenced image files with their metadata. Review the file list and any missing images before downloading. Custom Typst code and the theme logo stay here. A Custom document reopens in Book. The package excludes the received original, review history and unreferenced images.

## Bring in a document

Open a file or drop it on the editor. An import creates a separate Markdown copy. The import details include a download of the unchanged original.

| Input | What to expect |
|---|---|
| Editable PDF or Liveprint ZIP | Recover the source. A changed PDF defaults to reading the pages. If you open its potentially outdated source, **Compare…** shows differences between the received pages and the current draft. The integrity checks cannot identify the author. |
| Other PDF | Select pages, optionally keep page breaks or include form answers, then reconstruct Markdown. Compare **Original** and **Preview**. Click a passage or a table cell to edit it, use **Next check** to review uncertain passages, or **Capture…** an area as text or an image. |
| Scans and photos | Scanned PDF pages stay as pictures by default. Choose a language to recognize text, look for tables and keep detected illustrations. **Open** a JPEG, PNG or WebP to review a scan. Dropping or pasting an image inserts it at the cursor. |
| Word, Writer and rich text | Open DOCX, ODT, flat ODT or RTF. Choose headers and footers to include once, or review linked comments separately from the text. Older binary Office files need conversion first. |
| HTML, ZIP and EPUB | Choose the document in a ZIP or the chapters in an ebook. For a saved web page, supply its local pictures if asked. External images are never fetched. |
| XLSX, ODS, flat ODS, CSV and TSV | Preview a sheet, table or range such as `B4:F30`. Check the header and separator. Formulas use saved results and never run. |

For older text files, check **Text encoding** against the preview before opening the copy. Liveprint saves Markdown in UTF-8 and keeps the original bytes with the local copy.

Reconstruction is approximate. Check reading order, columns, math, images, footnotes, tables and recognized names and figures. A PDF text layer can differ from the visible print. **Ignore the PDF text layer** works from page images instead. Keep sensitive originals private. Import and export cannot guarantee removal of hidden data.

## Writing

- Click a word or an image in the preview to move the cursor to its Markdown. Moving the cursor marks the same place in the preview.
- Select and copy text in the preview, as in a PDF viewer.
- Write LaTeX math between `$` signs. An incomplete formula shows as typed while the rest of the page keeps updating.
- Start a document with YAML front matter. Its `title`, `author` and `date` print as a title block and fill in the PDF's details.
- Set `lang: es-ES` or another language tag for screen readers, hyphenation and generated headings. Use tags such as `zh-TW` or `ja-JP` to choose regional forms of shared Han characters.
- Pages after the first carry the title or date in a running header, set in the theme's style.
- Add footnotes with `[^1]`, link to headings with `[Results](#results)`, and put `[[toc]]` or `[[pagebreak]]` on a line of its own.
- Use `<u>`, `<mark>`, `<sup>` and `<sub>` with matching closing tags for underline, highlight, superscript and subscript. Use `<br>` for a line break inside a table cell.
- Choose the Book, Paper, or Modern theme, A4 or US Letter, and narrow, normal, or wide margins.
- Load a Typst prelude of your own, with a logo, as a Custom theme. The browser keeps it for every document.
- Open and save `.md` files on disk. Pasted images are saved beside the file, as VS Code does.
- Click an imported document’s label for **Download original** or **Import again…**. Try another range or recognition language in a separate copy. The previous draft and its checks stay in Recent.
- Use the arrow beside **Open** for recent documents and **Manage local copies…**. The browser keeps the 10 newest, plus older copies still open, edited or marked checked. Save important work to disk. Removing a local copy also removes its retained original and review progress.
- Before going offline, open **Offline tools…** from the same menu. Check the editor is ready and download any extra theme fonts, scripts or scan languages you will need. If the first download was interrupted, choose **Retry setup**. Browsers can evict stored files.

## How it works

Each edit goes to a Web Worker, which converts the Markdown to Typst source, compiles it incrementally, and draws only the pages that changed, visible pages first. If the worker is busy, a newer edit replaces any edit still waiting.

There is no server and no account. Documents stay in the browser's IndexedDB and in the files you save.

[How liveprint works](docs/how-it-works.md) covers the design, the linking algorithm, and the measurements behind them.

## Run locally

Use Node.js 22.13+ or 24+.

```sh
npm ci
npm run dev     # start the dev server at http://localhost:5173
npm run build   # type-check and build the static site into dist/
```

Serve `dist/` from any path on a static host over HTTPS or localhost. Use `npm run preview` to try the built app and service worker locally. The first visit including offline preparation needs about 39 MB before compression, roughly 17 MB gzipped. Most of this is the typesetter. Extra fonts and scan languages load on demand.

## Tests

```sh
npm test                # run the unit tests
npm run check:linking   # click in the preview and follow the cursor, in each theme
npm run check:files     # open, save, restore, and drop files
npm run check:images    # paste, drop, save, and link images
npm run check:themes    # fail a theme's font download and recover
npm run check:interop   # import, edit, export, reopen, review and work offline
npm run check:browsers  # run the main paths in Chrome, Firefox, and WebKit
npm run bench:browser   # measure keystroke-to-preview latency
```

Most browser checks expect `google-chrome` on your path. For `check:interop` and `check:browsers`, set `CHROME_PATH` if Chrome is outside `/usr/bin/google-chrome`. Install Playwright's other engines with `npx playwright-core install firefox webkit`. Set `BROWSER=firefox` or `BROWSER=webkit` to run `check:interop` in either engine.

Run `LIVEPRINT_OUTPUT=/tmp npm run check:interop` to keep synthetic examples in a new directory. Try `Market.pdf` and `Market.editable.pdf` to compare reconstruction and source recovery, or `Returned.pdf` to review a source that differs from the print. See [the test options](docs/how-it-works.md#scripts) for more document and language samples.

## License

liveprint is released under the [MIT License](LICENSE). Third-party notices cover the [document fonts](public/fonts/LICENSES.md), [interface fonts](public/ui-fonts/LICENSES.md) and [Typst packages](public/packages/PROVENANCE.md). The [build](build/notices.ts) collects the licenses for the editor, document converters and their workers in `dist/document-licenses.txt`.
