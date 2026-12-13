import { documentLabels } from '../labels';
import type { ImagePath } from '../../images';
import type { Bytes } from '../../protocol';
import { MARGIN_MM, type PageSettings } from '../../settings';
import { check, encode, MAX_INPUT } from '../limits';
import { htmlMath } from '../math/write';
import { headingsOf, linkTo } from '../anchors';
import { MATH_FALLBACK, type Publication } from '../publish';
import { type Block, type Inline, plain } from '../rich';
import { escape, MAX_HTML_NODES, MAX_HTML_TAGS, REOPEN_LARGE, withinNodeLimit } from '../tree';

function base64(bytes: Bytes): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(binary);
}

/** Portable semantic HTML. No styles or executable markup from the input. */
export function htmlContent({ doc, pictures, warnings }: Publication, clipboard = false, book?: ReadonlyMap<ImagePath, string>, language = doc.language) {
  const labels = documentLabels(language);
  const ids = new Map([...doc.notes.keys()].map((id, i) => [id, i + 1]));
  const references = new Map<number, number>();
  const cited = new Map<number, { first: number; last: number }>();
  let section = 0;
  const anchors = headingsOf(doc);
  const headings = doc.blocks.flatMap((block, index) => {
    if (block.kind !== 'paragraph' || !block.level || !book && block.level > 3) return [];
    const id = 'section-' + anchors.get(block)!.number;
    return [{ id, index, level: block.level, label: plain(block.content) }];
  });
  const title = doc.title || headings[0]?.label || 'Document';
  let imageSize = 0;
  function formula(tex: string, display: boolean): string {
    const math = htmlMath(tex, display);
    if (math) return math;
    warnings.add(MATH_FALLBACK);
    return `<code>${escape((display ? '$$' : '$') + tex + (display ? '$$' : '$'))}</code>`;
  }
  function run(item: Inline): string {
    if ('br' in item) return book ? '<br/>' : '<br>';
    if ('note' in item) {
      const n = ids.get(item.note);
      if (!n) return escape('[^' + item.note + ']');
      // Browsers resolve #fragments against the current app URL when copying HTML.
      // Preserve the note relationship without ever placing that URL on the clipboard.
      if (clipboard) return `<sup aria-describedby="fn${n}">${n}</sup>`;
      const count = (references.get(n) ?? 0) + 1;
      references.set(n, count);
      if (book) cited.set(n, { first: cited.get(n)?.first ?? section, last: section });
      return `<a id="fnref${n}-${count}" href="#fn${n}" role="doc-noteref"${book ? ' epub:type="noteref"' : ''} aria-label="${labels.note} ${n}"><sup>${n}</sup></a>`;
    }
    let out: string;
    if ('image' in item) {
      const pic = pictures.get(item.image);
      if (!pic) return escape(item.alt || '[Image unavailable]');
      if (!book) imageSize += pic.bytes.length;
      check(imageSize <= 44 * 1024 * 1024, 'These images would make a very large HTML file. Try fewer pictures.');
      const size = pic.points ? ` style="width:${Number(pic.points.toFixed(2))}pt"` : '';
      const source = book ? book.get(item.image) : `data:${pic.type};base64,${base64(pic.bytes)}`;
      if (!source) return escape(item.alt || '[Image unavailable]');
      out = `<img alt="${escape(item.alt)}"${size} src="${source}"${book ? '/' : ''}>`;
    } else if ('math' in item) out = formula(item.math, false);
    else out = escape(item.text);
    if (item.code) out = '<code>' + out + '</code>';
    if (item.script) out = `<${item.script}>${out}</${item.script}>`;
    if (item.underline) out = '<u>' + out + '</u>';
    if (item.highlight) out = '<mark>' + out + '</mark>';
    if (item.strike) out = '<s>' + out + '</s>';
    if (item.italic) out = '<em>' + out + '</em>';
    if (item.bold) out = '<strong>' + out + '</strong>';
    const link = linkTo(item.href, anchors, warnings, 'section-');
    if (link && !(clipboard && link.startsWith('#'))) out = `<a href="${escape(link)}" rel="noreferrer">${out}</a>`;
    return out;
  }
  const inline = (items: Inline[]) => items.map(run).join('');
  const blocks = (items: Block[]): string => items.map(block).join('\n');
  function block(b: Block): string {
    switch (b.kind) {
      case 'pagebreak': return `<div role="separator" aria-label="${labels.pageBreak}" style="page-break-before:always;break-before:page"></div>`;
      case 'paragraph': {
        const name = b.level ? 'h' + b.level : 'p';
        const anchor = anchors.get(b);
        const id = anchor && 'section-' + anchor.number;
        return `<${name}${id ? ' id="' + id + '"' : ''} dir="auto">${inline(b.content)}</${name}>`;
      }
      case 'code': {
        const language = b.language?.replace(/[^\w.+-]/g, '');
        return `<pre><code${language ? ' class="language-' + language + '"' : ''}>${escape(b.text)}</code></pre>`;
      }
      case 'math': return `<div class="equation">${formula(b.tex, true)}</div>`;
      case 'quote': return `<blockquote>${blocks(b.blocks)}</blockquote>`;
      case 'rule': return book ? '<hr/>' : '<hr>';
      case 'list': {
        const tag = b.start === undefined ? 'ul' : 'ol';
        const start = b.start === undefined || b.start === 1 ? '' : ` start="${b.start}"`;
        const items = b.entries.map(({ blocks: body, checked }) => {
          // Office and mail clients often discard form controls and stylesheets on paste.
          const task = checked === undefined ? '' : clipboard || book ? (checked ? '☑ ' : '☐ ') :
            `<input type="checkbox" aria-label="Task" disabled${checked ? ' checked' : ''}> `;
          const item = blocks(body);
          const content = task && (clipboard || book) && item.startsWith('<p dir="auto">') ?
            item.replace('<p dir="auto">', '<p dir="auto">' + task) : task + item;
          return `<li${task ? ' class="task"' : ''}>${content}</li>`;
        });
        return `<${tag}${start}>\n${items.join('\n')}\n</${tag}>`;
      }
      case 'table': {
        const style = clipboard ? 'border:1px solid #999;padding:4px 8px;' : '';
        const rows = b.rows.map((row, i) => {
          const tag = i ? 'td' : 'th';
          const cells = row.map((cell, j) => `<${tag}${i ? '' : ' scope="col"'} style="${style}text-align:${b.align?.[j] ?? 'left'}">${inline(cell)}</${tag}>`);
          return '<tr>' + cells.join('') + '</tr>';
        });
        return `<table${clipboard ? ' style="border-collapse:collapse"' : ''}><thead>${rows.shift() ?? ''}</thead><tbody>${rows.join('\n')}</tbody></table>`;
      }
      case 'toc': {
        const links = headings.map(({ id, level, label }) => {
          const title = clipboard ? escape(label) : `<a href="#${id}">${escape(label)}</a>`;
          return `<li style="margin-inline-start:${level - 1}em">${title}</li>`;
        });
        return `<nav role="doc-toc" aria-label="${labels.contents}"><ol>${links.join('')}</ol></nav>`;
      }
    }
  }
  const header = [
    doc.title ? `<h1 class="title">${escape(doc.title)}</h1>` : '',
    ...(doc.authors ?? []).map((author) => `<p class="author">${escape(author)}</p>`),
    doc.date ? `<p class="date">${escape(doc.date)}</p>` : '',
  ].filter(Boolean);
  const sections = doc.blocks.map((part, index) => {
    section = index;
    return block(part);
  });
  const notes = [...doc.notes].map(([id, note]) => {
    const n = ids.get(id)!;
    const back = Array.from({ length: references.get(n) ?? 0 }, (_, i) =>
      `<a role="doc-backlink" href="#fnref${n}-${i + 1}" aria-label="${labels.back} ${n}.${i + 1}">↩</a>`);
    return `<li id="fn${n}"${book ? ' epub:type="endnote"' : ''}>${blocks(note)}${back.join(' ')}</li>`;
  });
  const intro = header.length ? '<header>' + header.join('\n') + '</header>' : '';
  const endnotes = notes.length ? `<section role="doc-endnotes" aria-label="${labels.notes}"${book ? ' epub:type="endnotes"' : ''}><ol>${notes.join('\n')}</ol></section>` : '';
  const fragment = [intro, ...sections, endnotes].filter(Boolean).join('\n');
  return { title, fragment, headings, intro, sections, notes, cited };
}

export function writeHtml(pub: Publication, settings: PageSettings, mathFont?: { bytes: Bytes; license: string }): Bytes {
  const { title, fragment } = htmlContent(pub);
  const html = `<!doctype html>
<html${pub.doc.language ? ` lang="${pub.doc.language}"` : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<title>${escape(title)}</title>
<style>
${mathFont ? `/* ${mathFont.license.replaceAll('*/', '* /').replaceAll('<', '')} */
@font-face{font-family:LiveprintMath;src:url(data:font/woff2;base64,${base64(mathFont.bytes)}) format("woff2")}
math{font-family:LiveprintMath,math}` : ''}
@page {size:${settings.paper === 'a4' ? 'A4' : 'letter'};margin:${MARGIN_MM[settings.margins]}mm}
body{max-width:42rem;margin:auto;padding:2rem;color:#1b2229;font:1.13rem/1.6 ${settings.theme === 'modern' ? 'system-ui,sans-serif' : 'Georgia,serif'};overflow-wrap:anywhere}
header{margin-bottom:2em}header p{margin:0}h1,h2,h3,h4,h5,h6{line-height:1.2;break-after:avoid}
h1,h2,h3{margin-top:1.5em}a{color:#154f95;text-underline-offset:.14em}a[role=doc-noteref]{text-decoration:none}
img{max-width:100%;height:auto;vertical-align:middle}p:has(>img:only-child){text-align:center}
pre,.equation{overflow:auto}pre{padding:1em;background:#f2f4f6;white-space:pre-wrap}code{font-size:.9em}
blockquote{border-inline-start:.18em solid #738091;padding-inline-start:1em;margin-inline:1em}
li>p:first-child,.task>p:nth-child(2){display:inline}.task{list-style:none}li>p{margin:.5em 0}
table{width:100%;border-collapse:collapse;font-size:.95em}th,td{padding:.35em .6em;border-bottom:1px solid #bdc5cc}
th{border-block:1.5px solid currentColor}tr,figure{break-inside:avoid}
section[role=doc-endnotes]{border-top:1px solid #9aa8b2;margin-top:3em;font-size:.9em}
@media print{body{padding:0;font-size:11pt}a{color:inherit}pre,.equation{overflow:visible}}
</style>
</head>
<body><main dir="auto">
${fragment}
</main></body>
</html>
`;
  const bytes = encode(html);
  if (!withinNodeLimit(html, MAX_HTML_NODES - 1, MAX_HTML_TAGS)) pub.warnings.add(REOPEN_LARGE);
  check(bytes.length <= MAX_INPUT, 'This HTML copy is too large to download.');
  return bytes;
}
