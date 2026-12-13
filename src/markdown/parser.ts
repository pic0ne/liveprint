import { type Input, type Parser, TreeFragment } from '@lezer/common';
import { tags } from '@lezer/highlight';
import { GFM, parser as commonmark } from '@lezer/markdown';
import type { BlockContext, Element, Line, MarkdownConfig, MarkdownExtension } from '@lezer/markdown';

const DOLLAR = 36;
const BACKSLASH = 92;

const isSpace = (ch: number) => ch === 32 || ch === 9 || ch === 10 || ch === 13;
const isDigit = (ch: number) => ch >= 48 && ch <= 57;

// The same container-continuation test lezer's own FencedCode uses; these fields are not in the public typings.
const continuesContainers = (cx: BlockContext, line: Line) =>
  (line as unknown as { depth: number }).depth >= (cx as unknown as { stack: unknown[] }).stack.length;

function parseBlockMath(cx: BlockContext, line: Line): boolean {
  if (!line.text.startsWith('$$', line.pos)) return false;
  const from = cx.lineStart + line.pos;
  const open = line.pos + 2;
  const sameLineClose = line.text.indexOf('$$', open);
  if (sameLineClose >= 0 && line.skipSpace(sameLineClose + 2) < line.text.length) return false;

  const children: Element[] = [cx.elt('MathMark', from, from + 2)];
  const text = (a: number, b: number) => {
    if (a < b) children.push(cx.elt('MathText', a, b));
  };
  const close = (at: number) => children.push(cx.elt('MathMark', at, at + 2));

  if (sameLineClose >= 0) {
    text(cx.lineStart + open, cx.lineStart + sameLineClose);
    close(cx.lineStart + sameLineClose);
    cx.nextLine();
  } else {
    text(cx.lineStart + open, cx.lineStart + line.text.length);
    while (cx.nextLine() && continuesContainers(cx, line)) {
      children.push(...line.markers);
      text(cx.lineStart - 1, cx.lineStart);
      const end = line.text.indexOf('$$', line.basePos);
      if (end >= 0) {
        text(cx.lineStart + line.basePos, cx.lineStart + end);
        close(cx.lineStart + end);
        cx.nextLine();
        break;
      }
      text(cx.lineStart + line.basePos, cx.lineStart + line.text.length);
    }
  }
  cx.addElement(cx.elt('BlockMath', from, cx.prevLineEnd(), children));
  return true;
}

const MathSyntax: MarkdownConfig = {
  defineNodes: [
    { name: 'BlockMath', block: true, style: tags.monospace },
    { name: 'InlineMath', style: tags.monospace },
    { name: 'MathText' },
    { name: 'MathMark', style: tags.processingInstruction },
  ],
  parseBlock: [{ name: 'BlockMath', parse: parseBlockMath, before: 'FencedCode' }],
  parseInline: [
    {
      name: 'InlineMath',
      parse(cx, next, pos) {
        if (next !== DOLLAR) return -1;
        const width = cx.char(pos + 1) === DOLLAR ? 2 : 1;
        const start = pos + width;
        if (width === 1 && (start >= cx.end || isSpace(cx.char(start)))) return -1;
        for (let i = start; i < cx.end; i++) {
          const ch = cx.char(i);
          if (ch === BACKSLASH) {
            i++;
            continue;
          }
          if (ch !== DOLLAR || i === start) continue;
          if (width === 2) {
            if (cx.char(i + 1) !== DOLLAR) continue;
          } else if (isSpace(cx.char(i - 1)) || isDigit(cx.char(i + 1))) {
            continue;
          }
          return cx.addElement(
            cx.elt('InlineMath', pos, i + width, [
              cx.elt('MathMark', pos, start),
              cx.elt('MathText', start, i),
              cx.elt('MathMark', i, i + width),
            ]),
          );
        }
        return -1;
      },
    },
  ],
};

// The parse's whole input, which a block parser cannot see past the next line through the public API.
const inputOf = (cx: BlockContext) => (cx as unknown as { input: { read(from: number, to: number): string; length: number } }).input;

/** Front matter longer than this is not looked for. */
const FRONT_MATTER_MAX = 64 * 1024;
const FRONT_MATTER = /^---[ \t]*\n(?![ \t]*\n)((?:.*\n)+?)(?:---|\.\.\.)[ \t]*(?:\n|$)/;
/** A line YAML could hold: blank, a comment, indented, a list item, or a key. Prose is none of these. */
const YAML_LINE = /^(?:[ \t]*(?:#.*)?|[ \t].*|- .*|-|[\w-][\w -]*:(?:[ \t].*)?)$/;
const KEY_LINE = /^([\w-][\w -]*?)[ \t]*:(?:[ \t]+(.*?))?[ \t]*$/;
const ITEM_LINE = /^[ \t]*- (.*?)[ \t]*$/;
/** `|` or `>`: the value is on the indented lines below. */
const BLOCK_SCALAR = /^[|>][+-]?$/;
/** A list item that is a mapping, as Pandoc and Quarto write an author: `- name: Ada`. */
const NAMED_ITEM = /^name:[ \t]+(.*)$/;
/** An indented line that goes on with the value above, and is not a key of a nested mapping. */
const CONTINUATION = /^[ \t]+(?![\w-]+:(?:[ \t]|$))(\S.*?)[ \t]*$/;

/**
 * A YAML block that opens the document between `---` lines, as Pandoc and static site generators read it. A closing
 * `---` or `...` line is required, and every line between must be one YAML could hold, so a thematic break at the
 * top of a document, or one being typed, is never taken for it.
 */
function parseFrontMatter(cx: BlockContext, line: Line): boolean {
  if (cx.lineStart !== 0 || line.pos !== 0 || !line.text.startsWith('---')) return false;
  const input = inputOf(cx);
  const match = FRONT_MATTER.exec(input.read(0, Math.min(input.length, FRONT_MATTER_MAX)));
  const body = match?.[1]!.slice(0, -1).split('\n') ?? [];
  if (!match || !body.every((text) => YAML_LINE.test(text))) return false;

  const children: Element[] = [cx.elt('FrontMatterMark', 0, 3)];
  let at = line.text.length + 1;
  // Whether the last key's value goes on in the indented lines below it.
  let below = false;
  for (const text of body) {
    const key = KEY_LINE.exec(text);
    const item = key ? null : ITEM_LINE.exec(text);
    const continuation = key || item ? null : CONTINUATION.exec(text);
    if (key) {
      children.push(cx.elt('FrontMatterKey', at, at + key[1]!.length));
      below = !key[2] || BLOCK_SCALAR.test(key[2]);
      if (!below) children.push(...values(cx, key[2]!, at + text.indexOf(key[2]!, key[1]!.length + 1)));
    } else if (item?.[1]) {
      const raw = NAMED_ITEM.exec(item[1])?.[1] ?? item[1];
      children.push(...values(cx, raw, at + text.lastIndexOf(raw)));
    } else if (below && continuation) {
      const from = at + text.indexOf(continuation[1]!);
      children.push(cx.elt('FrontMatterValue', from, from + continuation[1]!.length));
    }
    at += text.length + 1;
  }
  children.push(cx.elt('FrontMatterMark', at, at + 3));
  const end = match[0].replace(/\n$/, '').length;
  while (cx.lineStart < end && cx.nextLine());
  cx.addElement(cx.elt('FrontMatter', 0, end, children));
  return true;
}

/** The values of a scalar at `from`, or of each item of a `[flow, list]`, without quotes or a trailing comment. */
function values(cx: BlockContext, raw: string, from: number): Element[] {
  const flow = /^\[(.*)\]$/.exec(raw);
  const parts = flow ? [...flow[1]!.matchAll(/(?:"[^"]*"|'[^']*'|[^,])+/g)].map((m) => ({ text: m[0], at: from + 1 + m.index })) : [{ text: raw, at: from }];
  return parts.flatMap(({ text, at }) => {
    const lead = text.length - text.trimStart().length;
    let value = text.trim();
    at += lead;
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) {
      value = quoted[2]!;
      at += 1;
    } else {
      value = value.replace(/\s+#.*$/, '');
    }
    return value === '' ? [] : [cx.elt('FrontMatterValue', at, at + value.length)];
  });
}

/**
 * How far the text that decides whether a document opens with front matter reaches: to the end of its closing line
 * or of the first line YAML could not hold. 0 when the document does not open with `---`.
 */
function frontMatterReach(input: Input): number {
  const head = input.read(0, Math.min(input.length, FRONT_MATTER_MAX));
  if (!head.startsWith('---')) return 0;
  let at = head.indexOf('\n') + 1;
  if (at === 0) return head.length;
  while (at < head.length) {
    const end = head.indexOf('\n', at);
    const text = head.slice(at, end < 0 ? head.length : end);
    if (end < 0 || /^(?:---|\.\.\.)[ \t]*$/.test(text) || !YAML_LINE.test(text)) return end < 0 ? head.length : end + 1;
    at = end + 1;
  }
  return head.length;
}

/**
 * The editor parses again only what an edit touched, so it kept the rule a first `---` was parsed as while the closing
 * line was typed far below. The front matter's first line depends on all of that text, so no tree is reused over it.
 */
function reparseFrontMatter(inner: ReturnType<Parser['createParse']>, input: Input, fragments: readonly TreeFragment[], ranges: readonly { from: number; to: number }[]) {
  const reach = frontMatterReach(input);
  const parser = (inner as unknown as { parser?: Parser }).parser;
  if (reach === 0 || !parser || !fragments.some((f) => f.from < reach)) return inner;
  const kept = fragments.flatMap((f) => (f.to <= reach ? [] : f.from >= reach ? [f] : [new TreeFragment(reach, f.to, f.tree, f.offset, true, f.openEnd)]));
  return parser.createParse(input, kept, ranges);
}

const FrontMatterSyntax: MarkdownConfig = {
  wrap: reparseFrontMatter,
  defineNodes: [
    { name: 'FrontMatter', block: true },
    { name: 'FrontMatterMark', style: tags.processingInstruction },
    { name: 'FrontMatterKey', style: tags.propertyName },
    { name: 'FrontMatterValue', style: tags.string },
  ],
  parseBlock: [{ name: 'FrontMatter', parse: parseFrontMatter, before: 'HorizontalRule' }],
};

const FOOTNOTE_LABEL = /^\[\^([^\]\s]+)\]/;
/** The label of a footnote definition that `text` opens. A definition ends the paragraph before it. */
/** Indented this far, a line is code. */
const isCode = (line: Line) => line.indent >= line.baseIndent + 4;

function isFootnoteDefinition(text: string): RegExpExecArray | null {
  const label = FOOTNOTE_LABEL.exec(text);
  return label && text[label[0].length] === ':' ? label : null;
}
/** A definition's text continues on lines indented this far, as in GitHub's footnotes. */
const FOOTNOTE_INDENT = 4;

/**
 * GitHub's footnotes: `[^label]` refers to a definition `[^label]: text`, whose later lines are indented. A
 * definition is a block of its own, like a list item, so it can hold several paragraphs.
 */
const FootnoteSyntax: MarkdownConfig = {
  defineNodes: [
    {
      name: 'FootnoteDefinition',
      block: true,
      composite(_cx, line, value) {
        if (line.indent < line.baseIndent + value && line.next > -1) return false;
        line.moveBaseColumn(line.baseIndent + value);
        return true;
      },
    },
    { name: 'FootnoteReference', style: tags.labelName },
    { name: 'FootnoteLabel', style: tags.labelName },
  ],
  parseBlock: [
    {
      name: 'FootnoteDefinition',
      parse(cx, line) {
        const label = isCode(line) ? null : isFootnoteDefinition(line.text.slice(line.pos));
        if (!label) return false;
        const from = cx.lineStart + line.pos;
        cx.startComposite('FootnoteDefinition', line.pos, FOOTNOTE_INDENT);
        cx.addElement(cx.elt('FootnoteLabel', from, from + label[0].length + 1));
        line.moveBase(line.skipSpace(line.pos + label[0].length + 1));
        return null;
      },
      endLeaf: (_cx, line) => !isCode(line) && isFootnoteDefinition(line.text.slice(line.pos)) !== null,
      before: 'LinkReference',
    },
  ],
  parseInline: [
    {
      name: 'FootnoteReference',
      parse(cx, next, pos) {
        if (next !== 91 /* [ */ || cx.char(pos + 1) !== 94 /* ^ */) return -1;
        const label = FOOTNOTE_LABEL.exec(cx.slice(pos, cx.end));
        return label ? cx.addElement(cx.elt('FootnoteReference', pos, pos + label[0].length)) : -1;
      },
      before: 'Link',
    },
  ],
};

/** A `[[toc]]` line, where the table of contents goes. */
const TOC_LINE = /^\[\[toc\]\][ \t]*$/i;
const TocSyntax: MarkdownConfig = {
  defineNodes: [{ name: 'TableOfContents', block: true, style: tags.processingInstruction }],
  parseBlock: [
    {
      name: 'TableOfContents',
      parse(cx, line) {
        if (isCode(line) || !TOC_LINE.test(line.text.slice(line.pos))) return false;
        cx.addElement(cx.elt('TableOfContents', cx.lineStart + line.pos, cx.lineStart + line.text.length));
        cx.nextLine();
        return true;
      },
      endLeaf: (_cx, line) => !isCode(line) && TOC_LINE.test(line.text.slice(line.pos)),
      before: 'LinkReference',
    },
  ],
};

/** A deliberate page boundary belongs to the document, never a quote, code block, list item or footnote. */
const pageLine = (cx: BlockContext, line: Line) => !isCode(line) && cx.parentType().name === 'Document' &&
  /^\[\[pagebreak\]\][ \t]*$/i.test(line.text.slice(line.pos));
const PageBreakSyntax: MarkdownConfig = {
  defineNodes: [{ name: 'PageBreak', block: true, style: tags.processingInstruction }],
  parseBlock: [{
    name: 'PageBreak',
    parse(cx, line) {
      if (!pageLine(cx, line)) return false;
      cx.addElement(cx.elt('PageBreak', cx.lineStart + line.pos, cx.lineStart + line.text.length));
      cx.nextLine();
      return true;
    },
    endLeaf: pageLine, before: 'LinkReference',
  }],
};

// Only line breaks and paired, attribute-free inline formatting. Other HTML syntax
// remains literal. There is no DOM, CSS, image or script evaluation here.
const inlineTags = new Map(Object.entries({
  u: 'Underline', mark: 'Highlight', sup: 'Superscript', sub: 'Subscript',
  strong: 'StrongEmphasis', em: 'Emphasis', s: 'Strikethrough',
}).map(([name, resolve]) => [name, { resolve, mark: 'FormatMark' }]));

const Formatting: MarkdownConfig = {
  defineNodes: [
    { name: 'Underline' }, { name: 'Highlight' }, { name: 'Superscript' }, { name: 'Subscript' },
    { name: 'FormatMark', style: tags.processingInstruction },
  ],
  parseInline: [{
    name: 'InlineFormatting', before: 'HTMLTag',
    parse(cx, next, pos) {
      if (next !== 60) return -1;
      const start = cx.slice(pos, pos + 9);
      const br = /^<br[ \t]*\/?>/i.exec(start);
      if (br) return cx.addElement(cx.elt('HardBreak', pos, pos + br[0].length));
      const match = /^<(\/?)([a-z]{1,6})>/i.exec(start);
      const type = match && inlineTags.get(match[2]!.toLowerCase());
      if (!type) return -1;
      return cx.addDelimiter(type, pos, pos + match[0].length, !match[1], !!match[1]);
    },
  }],
};

/** The editor and both converters use the same CommonMark + GFM dialect. */
export const markdownExtensions: MarkdownExtension = [GFM, MathSyntax, FrontMatterSyntax, FootnoteSyntax, TocSyntax, PageBreakSyntax, Formatting];

export const markdownParser = commonmark.configure(markdownExtensions);
