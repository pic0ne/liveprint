import type { ImagePath } from '../images';
import { safeLink } from '../markdown/links';

export { safeLink };

/** Common, editable structure between the Markdown parser, document readers and writers. No raw HTML or Typst. */
export interface Style {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  underline?: boolean;
  highlight?: boolean;
  code?: boolean;
  href?: string;
  script?: 'sub' | 'sup';
}

export type Inline = Style & ({ text: string } | { image: ImagePath; alt: string } | { math: string } | { note: string } | { br: true; page?: true });
export interface ListEntry {
  blocks: Block[];
  checked?: boolean;
}
export type Alignment = 'left' | 'center' | 'right';
export type Block =
  | { kind: 'paragraph'; content: Inline[]; level?: number }
  | { kind: 'code'; text: string; language?: string }
  | { kind: 'math'; tex: string }
  | { kind: 'table'; rows: Inline[][][]; align?: Alignment[]; generatedHeader?: boolean }
  | { kind: 'list'; entries: ListEntry[]; start?: number }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'rule' }
  | { kind: 'toc' }
  | { kind: 'pagebreak' };

export interface RichDocument {
  blocks: Block[];
  notes: Map<string, Block[]>;
  title?: string;
  authors?: string[];
  date?: string;
  language?: string;
}

export function visitInlines(blocks: Block[], visit: (runs: Inline[]) => void): void {
  for (const block of blocks) {
    switch (block.kind) {
      case 'paragraph': visit(block.content); break;
      case 'quote': visitInlines(block.blocks, visit); break;
      case 'list': for (const entry of block.entries) visitInlines(entry.blocks, visit); break;
      case 'table': for (const row of block.rows) for (const cell of row) visit(cell); break;
    }
  }
}

export { languageTag } from '../markdown/language';

export const paragraph = (content: Inline[], level?: number): Block => ({ kind: 'paragraph', content, level });
export const plain = (content: Inline[]) => content.map((run) =>
  'text' in run ? run.text : 'image' in run ? run.alt : 'math' in run ? run.math : 'br' in run ? '\n' : '',
).join('');

/** Office sometimes generates picture descriptions from a local path, a
 * temporary URL or a URL containing a private access token. These are not
 * useful descriptions. Keep the written title if one precedes the path. */
export function imageDescription(value?: string): string {
  const text = value?.trim().slice(0, 2048) ?? '';
  const location = /(?:^|[\s"'(])(?:[a-z]:[\\/]|\\\\|(?:file|blob|cid):\S|data:[\w.+-]+\/|https?:\/\/|\/(?:home|Users|private|var|tmp|Volumes|mnt)\/|[^:/\\\r\n]{1,48}:Users:)/i.exec(text);
  if (!location) return text;
  const title = text.slice(0, location.index).trim().replace(/(?:^|\s+[-–—]\s+)(?:description|path|file|source):\s*$/i, '');
  return title.replace(/^title:\s*/i, '').trim();
}

/** Trim just the ends of the paragraph, keeping the spaces between adjacent styles intact. */
export function trimInline(content: Inline[]): Inline[] {
  let from = 0, to = content.length;
  const space = (run: Inline) => 'text' in run && !run.text.trim();
  while (from < to && space(content[from]!)) from++;
  while (to > from && space(content[to - 1]!)) to--;
  const result = content.slice(from, to);
  const first = result[0];
  if (first && 'text' in first) result[0] = { ...first, text: first.text.trimStart() };
  const last = result.at(-1);
  if (last && 'text' in last) result[result.length - 1] = { ...last, text: last.text.trimEnd() };
  return result;
}

export function normalizePages(doc: RichDocument): void {
  // Office suites can mark both sides of one boundary. Never generate an extra empty page.
  const blocks: Block[] = [];
  let breakBefore = false;
  const add = (block: Block) => {
    if (block.kind === 'pagebreak') {
      breakBefore = !!(blocks.length || doc.title || doc.authors?.length || doc.date);
      return;
    }
    if (breakBefore) blocks.push({ kind: 'pagebreak' });
    breakBefore = false;
    blocks.push(block);
  };
  for (const block of doc.blocks) {
    if (block.kind !== 'paragraph' || !block.content.some((run) => 'br' in run && run.page)) {
      add(block);
      continue;
    }
    // Native w:br and Word's HTML page breaks can occur mid-paragraph. The first non-empty
    // segment keeps the heading and any bookmark associated with this block's identity.
    const runs = block.content;
    let first = true, from = 0;
    for (let i = 0; i <= runs.length; i++) {
      const run = runs[i];
      if (run && !('br' in run && run.page)) continue;
      const content = trimInline(runs.slice(from, i));
      if (content.length) {
        if (first) { block.content = content; add(block); }
        else add({ kind: 'paragraph', content });
        first = false;
      }
      if (run) add({ kind: 'pagebreak' });
      from = i + 1;
    }
  }
  doc.blocks = blocks;
}

/** A checkbox can occupy several styled runs, e.g. a Word content control between two literal brackets. */
export function taskMarker(content: Inline[]): { checked: boolean; body: Inline[] } | undefined {
  let head = '';
  for (const run of content) {
    if (!('text' in run) || head.length >= 16) break;
    head += run.text.slice(0, 16);
  }
  const marker = /^(?:([☑☐☒])|\[([ xX\u00a0]?)\](?=\s|$))\s*/u.exec(head);
  if (!marker) return;
  const checked = marker[1] ? marker[1] !== '☐' : !!marker[2]?.trim();
  return { checked, body: skipText(content, marker[0].length) };
}

/** Strip a printed marker that may be split across runs, without disturbing the rest of the first word. */
export function skipText(content: Inline[], skip: number): Inline[] {
  const body: Inline[] = [];
  for (const run of content) {
    if (!skip || !('text' in run)) body.push(run);
    else {
      if (run.text.length > skip) body.push({ ...run, text: run.text.slice(skip) });
      skip = Math.max(0, skip - run.text.length);
    }
  }
  return trimInline(body);
}

export function codeFence(code: string, block: boolean, language = ''): string {
  let length = block ? 3 : 1;
  for (const match of code.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const mark = '`'.repeat(length);
  if (block) return mark + language.replace(/[^\w.+-]/g, '') + '\n' + code.replace(/\n$/, '') + '\n' + mark;
  const pad = /^`|`$|^ .* $/.test(code) ? ' ' : '';
  return mark + pad + code.replace(/\n/g, ' ') + pad + mark;
}

const escape = (text: string) => text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').replace(/[\\`*_[\]~$<>]|&(?=#?\w+;)/g, '\\$&');
const protectStart = (line: string) => line
  .replace(/^(#{1,6}|[+>-])(?=\s|$)/, '\\$1')
  .replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2')
  .replace(/^(={2,}|-{3,})$/, '\\$1');

/** Keep spaces outside emphasis marks. Merge adjacent equal styles, including a bold run split for italics by Word. */
function wrapped(value: string, start: string, end = start): string {
  const content = value.trim();
  if (!content) return value;
  return value.slice(0, value.indexOf(content)) + start + content + end + value.slice(value.trimEnd().length);
}

const styles = ['href', 'highlight', 'underline', 'script', 'bold', 'italic', 'strike', 'code'] as const;
const emphasis = (r: Inline) => (r.bold ? 1 : 0) | (r.italic ? 2 : 0) | (r.strike ? 4 : 0);

/** Intraword changes between styles and punctuation can turn adjacent
 * Markdown delimiters into literal asterisks. Use unambiguous pairs in
 * those cases. The usual spaced emphasis stays ordinary Markdown. */
function paired(runs: Inline[]) {
  for (let i = 1; i < runs.length; i++) {
    const a = runs[i - 1]!, b = runs[i]!;
    const left = emphasis(a), right = emphasis(b);
    if (left === right || 'text' in a && /\s$/.test(a.text) || 'text' in b && /^\s/.test(b.text)) continue;
    if (left && right) return true;
    const punctuationBefore = !('text' in a) || a.code || a.href || /[\p{P}\p{S}]$/u.test(a.text);
    const punctuationAfter = !('text' in b) || b.code || b.href || /^[\p{P}\p{S}]/u.test(b.text);
    if (left && !punctuationAfter && (left > 2 || punctuationBefore)) return true;
    if (right && !punctuationBefore && (right > 2 || punctuationAfter)) return true;
  }
  return false;
}

function inline(runs: Inline[], at = 0, pairs = paired(runs)): string {
  const key = styles[at];
  if (!key) return runs.map((run, i) => {
    if ('text' in run) return escape(run.text);
    if ('image' in run) return `![${escape(run.alt.replace(/\s+/g, ' '))}](${run.image.split('/').map(encodeURIComponent).join('/')})`;
    if ('math' in run) {
      // The editor treats a dollar sign directly before a digit as currency.
      // Without a separator it would swallow prose up to the next formula.
      const next = runs[i + 1];
      const space = next && 'text' in next && /^\d/.test(next.text);
      return '$' + run.math.trim().replace(/\s*\n\s*/g, ' ') + (space ? '$ ' : '$');
    }
    if ('note' in run) return `[^${run.note}]`;
    return '  \n';
  }).join('');

  let out = '';
  for (let i = 0, j; i < runs.length; i = j) {
    const value = runs[i]![key] || undefined;
    j = i + 1;
    while (j < runs.length && (runs[j]![key] || undefined) === value) j++;
    const part = runs.slice(i, j);
    if (value && key === 'code' && part.every((r) => 'text' in r)) {
      out += codeFence(plain(part), false);
      continue;
    }
    const body = inline(part, at + 1, pairs);
    if (!value) out += body;
    else if (key === 'href') {
      const url = safeLink(String(value))?.replaceAll('(', '%28').replaceAll(')', '%29');
      out += url ? wrapped(body, '[', `](${url})`) : body;
    } else if (key === 'underline' && part[0]!.href) {
      out += body; // An automatic hyperlink underline is already part of the link style.
    } else if (key === 'script' || key === 'underline' || key === 'highlight' || pairs && key !== 'code') {
      const tag = key === 'script' ? value : key === 'underline' ? 'u' : key === 'highlight' ? 'mark'
        : key === 'bold' ? 'strong' : key === 'italic' ? 'em' : 's';
      out += wrapped(body, `<${tag}>`, `</${tag}>`);
    } else out += wrapped(body, key === 'bold' ? '**' : key === 'italic' ? '*' : '~~');
  }
  return out;
}

export const markdownInline = (content: Inline[]) => inline(content);
const prefix = (text: string, mark: string) => text.split('\n').map((line) => line ? mark + line : mark.trimEnd()).join('\n');

export function markdownBlock(block: Block): string {
  switch (block.kind) {
    case 'paragraph': {
      const body = inline(block.content).trim().split('\n').map(protectStart).join('\n');
      return block.level ? '#'.repeat(Math.max(1, Math.min(6, block.level))) + ' ' + body : body;
    }
    case 'quote': return prefix(markdownBlocks(block.blocks), '> ');
    case 'code': return codeFence(block.text, true, block.language);
    case 'math': return '$$' + block.tex.trim() + '$$';
    case 'rule': return '---';
    case 'toc': return '[[toc]]';
    case 'pagebreak': return '[[pagebreak]]';
    case 'list': return block.entries.map(({ blocks, checked }, i) => {
      const mark = block.start === undefined ? '- ' : `${block.start + i}. `;
      const task = checked === undefined ? '' : checked ? '[x] ' : '[ ] ';
      const body = blocks.map((child, j) => (j && child.kind !== 'list' ? '\n' : '') + markdownBlock(child)).join('\n');
      return mark + task + body.replaceAll('\n', '\n' + ' '.repeat(mark.length));
    }).join('\n');
    case 'table': {
      const cols = block.rows.reduce((max, row) => Math.max(max, row.length), 0);
      if (!cols) return '';
      const row = (cell: (i: number) => string) => '| ' + Array.from({ length: cols }, (_, i) => cell(i)).join(' | ') + ' |';
      const lines = block.rows.map((cells) => row((i) => {
        const value = inline(cells[i] ?? []);
        // A pipe row must stay on one physical Markdown line. The inline writer already escaped literal tags.
        const cell = /[\n\r]/.test(value) ? value.split(/\r\n?|\n/).map((part) => part.trim()).join('<br>') : value.trim();
        return cell.replace(/\|/g, '\\|');
      }));
      lines.splice(1, 0, row((i) => block.align?.[i] === 'right' ? '---:' : block.align?.[i] === 'center' ? ':---:' : '---'));
      return lines.join('\n');
    }
  }
}

export const markdownBlocks = (blocks: Block[]) => blocks.map(markdownBlock).filter(Boolean).join('\n\n');

export const markdownNote = (id: string, body: Block[]) => `[^${id}]: ${markdownBlocks(body).replaceAll('\n', '\n    ')}`;

/** Only explicitly visible title-block fields. Never copy properties such as the file's last editor. */
export function frontMatter({ title, authors, date, language }: Pick<RichDocument, 'title' | 'authors' | 'date' | 'language'>): string {
  const lines = [];
  const scalar = (raw: string) => {
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!/^[\s"'!%&*@|[\]{}#>:>`-]|:\s|\s#|\s$/.test(text)) return text;
    if (!text.includes("'")) return "'" + text + "'";
    if (!text.includes('"') && !text.includes('\\')) return '"' + text + '"';
    return '|-\n  ' + text;
  };
  if (title?.trim()) lines.push('title: ' + scalar(title));
  if (authors?.length) {
    const names = authors.filter((author) => author.trim()).map(scalar);
    if (names.length === 1) lines.push('author: ' + names[0]);
    else if (names.length) lines.push('author:', ...names.map((name) => '  - ' + name.replace('|-\n  ', '')));
  }
  if (date?.trim()) lines.push('date: ' + scalar(date));
  if (language && language !== 'und') lines.push('lang: ' + language);
  return lines.length ? ['---', ...lines, '---'].join('\n') : '';
}

export function markdown(doc: RichDocument): string {
  const sections = [frontMatter(doc), markdownBlocks(doc.blocks), ...[...doc.notes].map(([id, blocks]) => markdownNote(id, blocks))];
  return sections.filter(Boolean).join('\n\n').trim() + '\n';
}
