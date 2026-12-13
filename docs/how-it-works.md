# How liveprint works

The design behind liveprint and the numbers that decided it. For an overview, see the [README](../README.md).

## Speed

The original editing benchmark measured the time from each keystroke to the updated preview on [`src/sample.md`](../src/sample.md). The sample has seven A4 pages in Book, about 3,000 words, tables, code and LaTeX math. These measurements predate the document readers.

| Edit | p50 | p95 |
|---|---|---|
| Typing inside a heading | 41.3 ms | 53.1 ms |
| Adding paragraphs near the top, which reflows every later page | 24.4 ms | 60.8 ms |

Each row is the median of three runs of 60 keystrokes, 150 ms apart, in headless Chrome with software rendering. No main-thread task took over 16 ms in those runs. Use `npm run bench:browser` to measure the current build on your machine, or press **Alt+D** for live timings in the app.

In that benchmark, converting the Markdown took about 2.5 ms per edit, compiling took 5 to 10 ms, and drawing the edited page took about 23 ms. A Web Worker does all three. The main thread runs the editor and swaps finished page bitmaps into place. A separate worker handles document conversion so opening an Office file or preparing an export does not occupy the typesetter.

## The pipeline

1. The editor (CodeMirror 6) sends the full Markdown text to a worker on every change.
2. The worker keeps only the newest edit. An edit that arrives while the worker is busy replaces the one waiting.
3. [`src/convert/toTypst.ts`](../src/convert/toTypst.ts) converts the Markdown to Typst source with the same lezer parser the editor uses. Math between `$` signs goes to [mitex](https://github.com/mitex-rs/mitex), so ordinary LaTeX works.
4. typst.ts compiles the source incrementally.
5. The worker draws the pages whose content changed into `OffscreenCanvas` bitmaps, visible pages first. A newer edit interrupts background drawing.
6. The main thread puts each bitmap into its page's `<canvas>`. A visible page keeps its last bitmap during an edit. On long documents the [raster plan](../src/worker/rasterPlan.ts) keeps a window around the viewport, normally up to 16 pages and 16 million pixels. Distant pages keep their dimensions and can be drawn again when approached. The PDF always includes all pages.

liveprint converts Markdown in JavaScript rather than with the [cmarker](https://typst.app/universe/package/cmarker) Typst package. cmarker evaluates the whole document on every keystroke (19.6 ms per compile, against about 11 ms here, from `npm run bench`), and the source positions in its output do not point into your Markdown, which linking needs.

The preview is one canvas per page rather than SVG. The SVG preview put about 21,000 elements in the page, and Chrome spent about 30 ms of layout and paint on every frame, so keystroke to preview was 98.7 ms and the editor stuttered.

## Two-way linking

Click a word in the preview and the editor cursor moves into that word. Move the cursor and the preview marks the same place as a proofreader would, with a red line under the printed line and a caret under the character. The margin between the panes shows the number of the cursor's Markdown line at the cursor's height, and a thin red line leads from it to the start of the printed line. The marks show only while the editor has focus. If that line is out of sight, the preview scrolls to it, unless you scrolled the preview yourself in the last second.

A Markdown paragraph is usually one long source line, so liveprint links by character, not by line. typst.ts 0.7.0 cannot map a click to the source, so liveprint matches the printed text against the Markdown:

1. The converter returns the Typst source and every piece of Markdown text it copied into it, with each piece's offset. Math and generated text, such as list numbers, have no pieces.
2. After a compile, when a click or cursor move first needs it, the worker reads each page's text layer. typst.ts builds this HTML for text selection, with every run of text and its position. A page whose content did not change keeps its runs.
3. Both texts are reduced to lowercase letters and digits. A [bounded Myers diff](../src/linking/diff.ts) pairs runs. For large differences it finds unique matching windows, keeps a sequence that appears in order on both sides, then extends those matches. This bounds the work when repeated headers, long tables or a custom layout move a lot of text.
4. Every printed character now has a Markdown offset. A character the diff did not pair takes its share of the Markdown between its paired neighbours.

The text layer gives only where a run starts and how wide it is. To place each character, the worker measures the run in each font the theme uses, word by word so that kerning counts. It picks the font whose spaces would need the least stretching to fill the run, and gives the remaining width to the spaces, where justification put it.

Inside a formula, linking pairs each printed letter or digit with the LaTeX that prints it. The converter lists the formula's letters and digits, operator names such as `\sin`, and Greek letters such as `\alpha`. Any other symbol, such as an arrow, takes its share of the LaTeX between its neighbours.

Footnotes and table of contents entries print out of the Markdown's order: a footnote at the foot of its page, an entry before its heading. The diff needs both texts in order, so the converter marks their pieces as asides, which it leaves out. A second diff pairs the asides with the printed characters the first left unpaired. A click on footnote text then goes to its definition and a click on an entry to its heading, while a cursor in a heading still marks the heading in the text.

The worker answers linking requests after it posts the edited page. It can yield between pages to handle a new edit. The index measures individual glyph boundaries when a link needs them.

### Selecting text

Drag across the preview to select text, or double-click a word, and copy it with **Ctrl+C**. Each page has a transparent HTML text layer over its canvas. The browser does the selecting. The worker fits visible runs first. On long documents it sends the remaining text with estimated font metrics in small batches, so the browser can find distant words before every line has been measured. As pages come into view the layer refines existing nodes to preserve a selection.

A block behind the runs covers each layer. Without it, a drag passing between two lines was over the layer itself, and next to a small superscript such as a footnote number Chrome took that for a new start, so the selection stopped growing.

The text layers are hidden while you type in the editor, and show when the pointer moves in the preview or the editor loses focus. Kept visible, they added layout and paint to every redraw and produced main-thread tasks over 16 ms.

## Formulas that are not valid yet

While you type a formula, its LaTeX is often invalid for a few keys, as in `\frac{1`. That formula then shows as typed, in a grey monospace face, and the rest of the page keeps updating. A line in the corner of the preview says why, for example **A formula shows as typed: missing argument: den**.

Typst stops at the first error, and a document cannot catch one, so the worker finds the formula from the error:

1. The error points inside mitex. A hint after it points at the formula's call in the generated source, such as `mi("\\frac{1")`.
2. The worker reads the call's text at that place and marks it as rejected. The call's text is the key, so no positions need tracking.
3. The converter shows every rejected call as typed, and the worker compiles again. Each round removes one formula from the compile, so this always ends.

A rejected call stays rejected while the document still has it, so typing elsewhere costs no extra compile. A key that leaves a formula invalid costs about 7 ms more, because it compiles twice. Before this, 240 of the 694 keys that type the sample's formulas failed to compile, and the preview fell behind by 664 ms at the median. `node bench/browser.mjs --math` measures it.

## Page settings

The button left of the download buttons names the current paper, margins and theme, for example **A4 · Normal · Book**. Its menu has three choices:

- Paper: A4 or US Letter. The first visit picks US Letter in the countries that use it and A4 elsewhere.
- Margins: narrow (18 mm), normal (25 mm) or wide (35 mm).
- Theme: Book (Libertinus Serif, justified, indented paragraphs), Paper (New Computer Modern, numbered sections, like a LaTeX article), Modern (IBM Plex Sans, ragged right) or Custom, a prelude of your own.

A choice applies to the preview and to **Download .pdf**, and the browser keeps it for the next visit. An imported document keeps its own layout with the local copy. Opening one leaves the browser's preferred settings alone. The theme preludes are in [`src/typst/themes/`](../src/typst/themes), and [`src/typst/themes.ts`](../src/typst/themes.ts) lists the fonts each needs.

Book uses the fonts that load at start-up. Paper (2.2 MB of fonts) and Modern (890 KB) download their fonts when you first choose them, and the preview stays in the previous theme until they arrive, about 200 ms over loopback. If the download fails, the preview stays in the previous theme, the menu goes back to it, and a line says what failed. Choosing the theme again retries.

## Custom theme

The Custom theme typesets with a Typst prelude you load, a `.typ` file, and an optional logo. Until one is kept, the menu has a **Custom theme…** button under the themes that asks for the file, and no Custom option, so that no theme option opens a file picker. Once one is kept, Custom joins the themes, and a row under them names the prelude and the logo, with **Replace…**, **Logo…** (PNG, JPEG, GIF, WebP or SVG) and **Remove**. A prelude chosen with Replace… is shown at once, whichever theme was chosen. Removing the prelude while Custom is shown goes back to Book.

The prelude and the logo belong to the browser, like the page settings, so every document can use them. They are kept in an IndexedDB database of their own, `liveprint-theme`, so they survive a reload and work offline. A new version of the documents' database would have to wait while any tab of an older build holds it open, and a separate database needs no new version. The logo is kept as bytes, for the WebKit reason the Files section gives.

Before the worker uses a prelude, it compiles it on its own with an empty document, no front matter and, the first time, no logo. A prelude must therefore check `title`, `date` and `logo` against `none` before it prints them. If that compile fails, the preview stays in the theme it had, the menu goes back to it, and a line names the file and the first error, with the line number counted in your file, for example `Could not use company.typ: line 3: unknown variable: foo`. Choosing Custom theme… again retries. An error that only a real document triggers shows as any failed compile does.

A prelude can set text in any bundled family, so Custom loads every theme's fonts: Libertinus Serif, New Computer Modern, New Computer Modern Math, IBM Plex Sans, IBM Plex Sans SmBld, IBM Plex Mono and DejaVu Sans Mono. The first time, that downloads Paper's and Modern's fonts, 3.1 MB, and a failed download behaves as it does for those themes. The only package is `@preview/mitex`, which liveprint bundles for formulas. Any other import fails, since there is no network to fetch it from.

The prelude runs after the page settings and base.typ, and before the document. It reads the `liveprint` dictionary:

- `paper`: `"a4"` or `"us-letter"`.
- `margin`: the margin chosen, as a length.
- `title`: the front matter's title, or `none`.
- `authors`: an array of names, empty when there are none.
- `date`: a `datetime` for a calendar date, the text as written for any other, or `none`.
- `logo`: the logo's path, to pass to `image`, or `none`. Every theme gets it, so a built-in theme ignores it.

base.typ gives it these functions:

- `title-block(title:, authors:, date:)` prints the front matter at the top of the document. Redefine it with `#let` to restyle the title block.
- `running-head(format)` is the title, or the date in `format` when there is no title, or `none`.
- `date-text(date, format)` prints a `date` in `format` when it is a `datetime`, and as written otherwise.
- `typed-math(code)` shows a formula that does not compile yet, and `task(done, body)` a task list item. The document calls both, and a prelude can redefine them.
- `linked-image(img)` wraps every image with the marks that image linking reads. Leave it as it is.

The logo goes to the worker as an image at `/images/.liveprint/logo.png`, with the extension of its type. No Markdown image can name a path under `.liveprint`, so the logo is never one of a document's images, never kept with its record, saved beside its file or counted in the image notice. An SVG logo is drawn for the preview as SVG images are.

This prelude sets Plex Sans, puts the title and the logo in each page's header, and prints a plainer title block:

```typst
#set text(font: "IBM Plex Sans", size: 10.5pt)
#set page(header: {
  if liveprint.title != none { liveprint.title }
  h(1fr)
  if liveprint.logo != none { image(liveprint.logo, height: 0.8cm) }
})
#let title-block(title: none, authors: (), date: none) = block(below: 1.5em, {
  if title != none { text(size: 2em, weight: "bold", title) }
  if authors.len() > 0 { linebreak() + authors.join(", ") }
  if date != none { linebreak() + date-text(date, "[day padding:none] [month repr:long] [year]") }
})
```

## Front matter

A YAML block between `---` lines at the top of a document gives its title, authors and date:

```yaml
---
title: A field guide to the printed page
author: [Ada Byron, Robert Bringhurst]
date: 2026-10-18
---
```

Each theme prints them as a title block, and the PDF takes them as its title, author and creation date. `author` takes one name or a list. Extra fields stay in the Markdown and editable source package. The editor shows the block's rules and keys in the grey of other Markdown syntax.

The block counts as front matter only when a `---` or `...` line closes it and every line between is one YAML could hold: a key, a list item, an indented line, a comment or a blank line. A rule at the top of a document, or front matter half typed, stays a rule and the text under it stays in the preview. liveprint reads the supported fields with a small parser of its own.

A `lang` field such as `es-ES` sets the language of the editor text and pages. Typst uses the language and a two-letter region for the PDF, including hyphenation and generated headings. The PDF can lose other subtags such as scripts and numeric regions. Word, OpenDocument, HTML and EPUB carry the full supported tag. Office import checks for a declared document language and ignores template spelling preferences. Some generated labels fall back to English.

For shared Han characters, an explicit tag such as `zh-Hant-HK`, `ja` or `ko` prioritizes the corresponding regional font. The compiler checks the Unicode character map of the local font before requesting a second font for uncovered Han characters. Other scripts and fonts can still have missing glyphs.

A `date` written as `YYYY-MM-DD`, with or without a time, is printed in the theme's format and becomes the PDF's date. Typst's `date` takes only a real day, so any other date, such as `Spring 2026` or `2026-02-30`, prints as written and leaves the PDF without a date, rather than with one the page does not show.

The printed title and authors link both ways, like body text. A date printed in the theme's format is generated text, like a list number, so it has no Markdown to link to.

### Running header

From page 2 on, each theme prints the title in a running header, or the date when there is no title: Book in italics, Paper in small capitals, and Modern with the title on the left and the date on the right. Page 1 is the title page and has no header. Front matter can only open a document, so the title block is always on page 1. Page numbers stay in the footer, as each theme had them.

The header appears when the document has a title or date in its front matter. The header is generated text, so it has no Markdown to link to.

## Footnotes and contents

`[^label]` refers to a footnote whose text a `[^label]: …` line gives, anywhere in the document, as on GitHub. Later lines of the same footnote are indented four spaces. Each footnote prints at the foot of the page that refers to it first, and later references repeat its number. A reference to a footnote that has no definition shows as typed.

A `[[toc]]` line prints a table of contents of the headings to level 3, with their page numbers, where the line is. A line rather than a front matter key lets the writer place it, after an introduction for example, and a click on the **Contents** title lands on that line.

Footnote text and contents entries link both ways, as the linking section describes. A footnote first referred to in a heading prints again at its next reference: the table of contents prints the heading a second time, and Typst lets a footnote's label occur only once. For the same reason, in a document with a table of contents, an image in a heading does not link.

Put `[[pagebreak]]` on a line of its own for a manual page break. Empty breaks at the start, between breaks and after the last block produce no blank pages. Imports distinguish manual breaks from automatic pagination where the format allows it.

Headings have fragment links. For example, `[See prices](#café-prices)` jumps to `## Café prices`. The next heading with the same key gets `-1`. A missing target leaves the visible label. HTTP, HTTPS, email and phone links work in shared copies. File paths and unsupported schemes stay inactive.

## Files

**Open** (Ctrl+O) reads a Markdown file and **Save** (Ctrl+S) writes it back. **Shift+Ctrl+S**, or Shift-click on **Save**, saves under a new name. You can also drop a `.md`, `.markdown` or `.txt` file on the app, with its images. The bar shows the file's name, and **Edited** while the text differs from what was last opened or saved. **Download .pdf** names the PDF after the file.

In Chrome and Edge, liveprint uses the File System Access API and keeps the file handle, so **Save** writes to the same file without asking. Firefox and Safari do not have the API. There, **Open** uses the file dialog and **Save** downloads the file.

Replacing an ordinary text file with another asks before discarding unsaved changes. An import or a move to a recent document leaves the previous copy in its own record. If the browser could not save the latest changes, liveprint warns before leaving.

When another program changes the open file, liveprint notices when its tab comes back into view, or when the browser reports it through `FileSystemObserver`. With no unsaved changes, it takes the new text as one change that **Ctrl+Z** undoes. With unsaved changes, the bar shows **Changed on disk** and a **Reload** button, and **Save** asks before it overwrites. This needs the File System Access API.

Each tab keeps its document in IndexedDB as you type, including its text, images and any file and folder handles. A Web Lock prevents two tabs from writing to the same record. A new tab takes the newest available document. On reload, session storage identifies this tab's record and can carry pending edits through an interrupted write. WebKit private browsing can hang when storing a Blob, so image files and originals are stored as bytes.

The 10 newest records are kept. Older records with open tabs, unsaved edits or completed review checks also survive trimming. **Manage local copies…** lets you remove a document, its pictures, original and review state together without changing files on disk. Browser storage is subject to quotas and eviction. Keep your own copy of anything important.

Opening another Markdown file replaces the local text and pictures together. The worker retires the previous text before receiving the new layout and pictures. It compiles the replacement as soon as its images arrive, including any edits made during the transfer. If a reload interrupts the replacement, liveprint checks which transaction committed before restoring edits. If the replacement did not finish, it can recover the new text in a separate draft without reusing the previous file’s handle or pictures. The session fallback needs available space and cannot preserve unsaved image bytes.

If the browser blocks storage or an earlier version holds the database open during an upgrade, liveprint opens a temporary session and warns before importing. You can still edit, export and download the original. Save your changes before leaving. After saving and closing the older tabs, reload to restore local copies.

The button joined to **Open** lists the other kept documents, newest first, with each one's name, when it was last edited and its first line. It leaves out this tab's own document and empty untitled ones. A document open in another tab is listed but cannot be opened here: two tabs on one record would overwrite each other's text, and opening a copy would fork the document without saying so. Opening a listed document moves the tab onto its record and does not change when it was last edited. The document the tab leaves stays in its own record, unsaved text included, and shows in the list, so nothing is discarded and liveprint does not ask first.

## Editable copies and other documents

**Download .pdf** prints the current revision without attaching source. The arrow beside it offers **Editable PDF…** and **Markdown & images…**. Both show what will be included. A separate [Typst entry point](../src/interop/pdf/attachment.ts) attaches the package only for that editable export. A cancelled download or a later ordinary export gets its own request and revision.

The [source format](../src/interop/source.ts) is a ZIP containing `document.md`, referenced images at their relative paths, and `liveprint.json`. Version 1 records the paper, margins, built-in theme, Markdown SHA-256 and each image's path and SHA-256. It preserves the original UTF-8 byte order mark and line endings when reopening unchanged text. Missing images are reported. The file list excludes unused assets, the received original, custom prelude, logo and review state. Custom falls back to Book. Source and image metadata are readable by anyone who receives the package.

An editable PDF indexes its ZIP and carries a hash of the PDF with the digest field zeroed. Opening checks the current PDF attachment and the hashes. A changed PDF can still contain a valid ZIP. In that case the dialog defaults to reading the pages and offers the unverified source separately. Damaged or missing source falls back to the pages. A hash can detect a change but cannot authenticate a sender. Readers check paths, file types, sizes, expansion and checksums. They never install supplied Typst templates.

**Compare…** makes a source-free PDF of the current draft in memory and renders both versions at up to 1,200 pixels wide, comparing corresponding page numbers in groups of up to 100. [Appearance](../src/interop/pdf/differences.ts) groups changed pixels into regions. Text comparison looks for wording changes on visibly different pages with usable text layers. A change links back to the editor and can select a matching literal phrase. Reflow can move words across pages. Identical renderings say nothing about hidden data, source authenticity, invisible annotations or details below the comparison resolution.

### Reading a PDF or scan

[PDF.js](https://github.com/mozilla/pdf.js) supplies glyphs, coordinates, graphics, annotations and structure tags. The [build adapter](../build/pdfText.ts) exposes bounded source ranges, formula information and marked content in forms. Its checks fail the build if the expected worker code changes. The [reconstructor](../src/interop/pdf/reconstruct.ts) uses tags when possible, then page geometry to infer columns, headings, lists, tables and notes. An equation can come from matching MathML, a geometric reading of glyphs and rules, or a cropped picture. Review it against the page.

Each reconstructed block keeps a page rectangle and an editor offset. The [position field](../src/reviewPositions.ts) moves these offsets through edits and undo. **Original** shows a page at a time. **Next check** visits passages that need attention. **Capture…** lets you select an area with the pointer or keyboard, read the text layer, recognize the visible words, or insert a picture. Text can be corrected before insertion. The immutable input and review progress stay with this local copy.

For [partially ruled tables](../src/interop/pdf/openTables.ts), horizontal rules identify groups of rows and repeated positions within the body suggest the columns. The reader can combine stacked headings and keep empty cells. Check every inferred span. A value spanning adjacent columns appears only once and can be selected across the width of the inferred cell.

The [assembler](../src/interop/pdf/assemble.ts) can join tables across pages when headings and column positions match. Keeping page breaks leaves them separate. Each page keeps its own check. Where rows and columns are distinct, click a cell in **Original** or focus the page, use the arrow keys to reach it and press Enter. The link follows the row as you edit. If its column count changes, the link falls back to the row.

Text recognition runs in a separate worker with local [Tesseract](https://github.com/naptha/tesseract.js-core) models. It straightens the working image, tries alternate orientations when confidence is low and can reread uncertain numbers in aligned columns. It looks for illustrations outside the recognized words and table grids, then crops them from the color scan. Very poor readings leave the page as a picture. Check the numbers and the edges of each crop against the original. Use **Capture…** to pick up a missing detail.

Form answers are opt-in. The reader skips password and hidden widgets and tries to avoid invisible or covered text. It masks pending redaction rectangles in the review image. These checks are best effort. The original file can still reveal covered information. **Ignore the PDF text layer** lets you work from page pixels. For a password-protected PDF, the password lasts only in memory. The retained original is encrypted, but the Markdown and new exports are readable without the password.

### Office documents, the web and the clipboard

Readers and writers share a [document model](../src/interop/rich.ts) for headings, styled text, equations, notes, tables, lists and images. A [converter worker](../src/interop/document.worker.ts) loads the relevant format when needed. Word uses native Office Math, OpenDocument uses formula objects, and standalone HTML and EPUB use MathML. These exports preserve structure where possible. Use the source package when exact Markdown matters.

The HTML reader parses an inert tree and can use local companion images and packaged styles. Pasting from Office can pair HTML with pictures from the rich-text clipboard. Scripts, remote pictures and external templates never run. Word, Writer and RTF review comments can be read separately from the Markdown. A reviewer’s mark can be approximate or unlinked, especially after edits.

In DOCX, ODT, flat ODT and RTF, **Headers and footers** offers active page variants on request. The preview excludes isolated page counters and dormant variants when the document identifies them. It cannot tell which variants actually printed. Selected material appears once before or after the body. The worker re-reads only selected parts to keep the other pictures out of exports and calculate comment locations in the final text.

For spreadsheets, select a visible sheet and a table or cell range. The reader uses saved cell values and display formats. It skips hidden rows and columns and reports missing formula results. Delimited files and pasted tables use the same literal cells. Choose a smaller range for large ledgers. Reflowing thousands of rows on each edit can be expensive.

**Spreadsheet (.xlsx)…** creates a fresh workbook from selected Markdown tables. The [writer](../src/interop/sheet/write.ts) freezes each header, adds a filter and fits the columns to one page across when printing. Only visible cell content is included. Links contribute their labels, pictures their descriptions, equations their TeX and notes a placeholder. The workbook contains no original formulas or external connections. Text is the default even for digits. An explicit decimal choice converts ungrouped numbers and percentages up to 15 digits, leaving leading zeros, dates, currency symbols, formulas and longer IDs as text. Check the preview and separator before converting. A value like `1,234` can be ambiguous.

UTF-8 Markdown can open in place. UTF-16 text with a byte order mark and older text encodings open as UTF-8 copies without a write handle. For text, CSV, TSV and standalone HTML, the reader honors Unicode signatures and checks declared HTML encodings. If decoding fails without a signature, it loads [chardetng](https://github.com/hsivonen/chardetng) locally in the worker and suggests an encoding. Short samples are ambiguous. Check the preview and change the encoding if needed. The entire input must decode successfully before opening.

## Images

Paste an image, or drop an image file on the editor, and liveprint writes `![](image.png)` at the cursor. The image is in the first preview drawn after the paste. An image alone in its paragraph is centred at its natural size, scaled down to the column if wider. PNG, JPEG, GIF, WebP and SVG work.

A pasted file keeps its name, with unsafe characters changed to `-`. A different image under a taken name becomes `image-2.png`. Pasting the same bytes again reuses the first name.

### Where the image files go

The Markdown records a path relative to the `.md` file, and the image goes beside it, as VS Code does. GitHub and other Markdown tools then show the same images.

- **In this browser.** IndexedDB keeps the document's images in their own store, written only when the images change.
- **With the File System Access API** (Chrome and Edge). **Save** checks for conflicting image names before writing. It reuses identical files and refuses to replace different pictures. A file handle cannot reach its folder, so the first save with images asks for the folder that holds the file.
- **Without the API** (Firefox and Safari). For a plain document, **Save** downloads the `.md` and each new image. An imported document with images offers a portable source ZIP or the Markdown alone.

A browser lets one click open only one picker. When the first save of an untitled document uses it for the save picker, the bar says **1 image not saved beside notes.md** with a **Choose folder** button.

When the Markdown names an image liveprint does not have, the preview shows a dashed frame with its alt text, and the bar offers **Choose folder** to read the images from the file's folder. Remote images, `data:` URLs and paths that leave the folder, such as `../shared/x.png`, are not loaded.

### Linking an image

A click on an image puts the cursor inside its Markdown. With the cursor inside `![…](…)`, the preview draws the mark as a frame around the whole image.

An image prints no text, so the text layer has nothing for it. The converter wraps each image in `linked-image`, which places zero-size marks for the image's corner, its height and its natural size. The worker reads the marks with Typst's `query`, in document order, and pairs them with the images' Markdown, which the converter lists in the same order. The marks hold no offsets, so they add at most 0.5 ms to a compile.

### SVG in the preview

typst.ts draws an SVG with `new Image()`, which a worker does not have. The main thread draws each SVG and sends the bitmap to the worker. When an SVG prints larger than its drawing, the worker asks for a sharper one, in steps of 256 pixels up to 16 million pixels. Only the preview uses the drawing. The PDF keeps the SVG as vectors.

### Cost

The image benchmark types in the sample with and without a screenshot, a 4000×3000 JPEG and an SVG chart. It measures the first paint after pasting the photo separately from later edits. The photo alone needs about 48 MB when decoded. Run `node bench/browser.mjs --images --runs 1` after a build for a single comparison. Omit `--runs 1` for five alternating runs.

## Offline

After the first preview, a [service worker](../src/sw.ts) caches the page, scripts, typesetter, renderer, document converters, PDF resources, start-up fonts and mitex. The local build caches about 39 MB before compression, around 17 MB gzipped. The editor starts with two JavaScript files, about 212 KB gzipped together, in addition to its compiler worker. Readers and writers run only for document actions.

Extra fonts, the recognition engine and scan languages load on first use or through **Open ▾ → Offline tools…**. That panel asks the active worker which files are present, lists the download size for the selection and checks again after saving. A language includes the fonts its script needs. You can also prepare fonts without choosing a language. To work offline, leave the first tab open until the panel reports readiness. If the first installation fails, **Retry setup** starts it again while keeping the open document in place.

[The build](../build/serviceWorker.ts) hashes the core files, extra fonts and recognition data separately. The worker checks downloads against the release on installation and during repairs. It accepts both gzip files and their decoded contents when the host decompresses packages or language data.

Caches are scoped to this installation's path. An update waits for the last tab on the old build to close, so its modules still work offline even on the first import. If a font or language collection changes, the worker carries over individual downloads whose hashes still match. Storage pressure can interrupt saving a file even if an online preview succeeds.

Earlier measurements of navigation to the first page in headless Chrome against `vite preview`, before the document readers were added:

| Visit | 50 Mbit/s | Loopback |
|---|---|---|
| First | 7.4 s | 1.1 s |
| Second | 1.1 s | 1.1 s |
| Third and later | 0.75 s | 0.75 s |
| Offline | 0.75 s | 0.75 s |

The second visit is about 330 ms slower than later ones. It is the first to compile the compiler from the service worker's copy, and V8 stores the compiled code only after that. Making the first visit compile from the cache would cost it as much as the second saves, so the design stays. From the third visit on, the first full compile of the document, about 420 ms, is the limit.

On a first visit, the preview shows the compiler's download progress, such as **Downloading the typesetter, 4.9 of 28.3 MB**.

To measure it, run:

```bash
npm run build
node bench/load.mjs --runs 2 --warm 3 --throttle 50 --offline
```

If the system temp folder is a small `tmpfs`, Chrome can fail to cache the 28 MB WebAssembly file and the bench prints `service worker: none`. Set `TMPDIR` to a folder on disk.

## Hosting

liveprint is served at <https://liveprint.picone.dev> from GitHub Pages. The build uses `base: './'` in [`vite.config.ts`](../vite.config.ts), so one `dist/` works at a domain's root or under a path. Transfer size and startup time depend on the build and host compression. To measure a deployed build, run

```bash
LIVEPRINT_URL=https://liveprint.picone.dev/ node bench/load.mjs --runs 5 --warm 2
```

The scripts that use [`bench/cdp.mjs`](../bench/cdp.mjs) read two variables. `LIVEPRINT_URL` points them at a deployed site instead of `vite preview`, and `LIVEPRINT_BASE=/liveprint/` serves `dist/` under a path.

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs `npm test`, `npm run build` and the six `check:` scripts on every push and pull request. On `main`, a deploy job publishes `dist/` once every job passes.

## Scripts

- `npm test` runs the converter, linking, scheduler and compile tests.
- `npm run build` type-checks and builds to `dist/`.
- `npm run bench` compares the compile cost of cmarker and the JavaScript converter in Node.
- `npm run bench:browser` measures keystroke latency in headless Chrome. `node bench/browser.mjs --theme modern` measures another theme, `--switch` measures choosing a theme, `--images` compares typing with and without images, and `--math` types the sample's formulas one key at a time.
- `npm run bench:load` measures time to the first page, cold and warm.
- `node bench/wasm-cache.mjs` traces whether V8 compiles the compiler again on the second and third visits.
- `npm run check:linking` checks clicking, cursor following, text selection and formula clicks, in each theme.
- `npm run check:files` checks opening, saving, restoring and dropping files, changes on disk, several tabs and the recent documents list.
- `npm run check:images` checks pasting, dropping, restoring, saving and linking images.
- `npm run check:themes` checks theme font download failures and that an update keeps cached theme fonts.
- `npm run check:interop` checks the built app in Chrome. It covers file and clipboard conversions, source recovery, original downloads, correction and undo, sensitive content, accessibility, offline use and network requests. Set `CHROME_PATH` for another Chrome executable, or `BROWSER=firefox` or `BROWSER=webkit` for the other engines.
- `LIVEPRINT_OUTPUT=/tmp npm run check:interop` keeps a set of synthetic examples in a new directory after a successful run. Try the two Market PDFs to compare recovery and reconstruction. Returned.pdf deliberately pairs printed pages with older source. Rates.pdf and Corrected.xlsx show the price correction from 4.60 to 5.25. Only synthetic fixtures and their exports are saved.
- After a build, `LIVEPRINT_SCAN_SAMPLES=1 node bench/check-interop.mjs` adds skew, low contrast and all scan languages. `LIVEPRINT_SAMPLES=/path/to/examples node bench/check-interop.mjs` also checks local copies of the [listed public examples](../bench/compare-examples.mjs). No samples are downloaded by the checks.
- `LIVEPRINT_EXPORT_TIMES=1 node bench/check-interop.mjs` measures large exports. `LIVEPRINT_STYLES=1 npm test -- test/inlineStyles.test.ts` exercises combinations of adjacent inline styles.
- `npm run check:browsers` checks the main paths in Chrome, Firefox and WebKit. It needs `npx playwright-core install firefox webkit`, and on Linux WebKit also needs libmanette, libenchant and libhidapi.
- `npm run record:demo` records `docs/demo.gif`. It needs `ffmpeg`.

The `check:` scripts read page pixels to find where words and images print, so they test linking against the drawn page rather than against the index. Chrome's file pickers cannot be driven over the DevTools protocol, so the checks answer them with the origin private file system.

## Known limits

- A typical import is limited to 64 MiB, 2 MiB of Markdown, 128 pictures, 16 MiB per picture and 40 MiB of images in total. Individual readers apply additional limits, including 100 selected PDF pages at once. Large scans can exceed memory limits on a phone.
- Complex formulas, spanning cells, mixed reading directions, sidebars, diagrams, handwriting and low-resolution scans can lose structure. Absent or incorrect PDF tags and OCR errors can change the text. Reconstructing a PDF cannot recover all source markup.
- Shared raster images have common camera metadata removed. Embedded colour profiles, SVG content, visible document properties, existing links and other details can still disclose information. Retained originals and source packages preserve original image bytes.
- The compiler WebAssembly is 28 MB, or 10.8 MB compressed, so the first visit is slow.
- The second visit compiles the compiler again, about 330 ms on loopback.
- Firefox and WebKit are tested with Playwright's builds, not released Firefox and Safari. A real paste in Firefox is untested, and linking accuracy is measured in Chrome only.
- The real file and folder pickers and permission prompts are untested.
- Without the File System Access API, liveprint cannot notice a change on disk.
- The browser's find bar finds preview text only while the text layers show.
- The preview draws at most twice the screen's pixel density, so at high zoom it looks soft. The PDF is not affected.
- In the Paper theme, Chrome cannot load New Computer Modern Regular and Italic as web fonts, so a selected italic word can be a few points off its letters.
- A formula that shows as typed also prints as typed in **Download .pdf**.
