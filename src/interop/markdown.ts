import type { SyntaxNode } from '@lezer/common';
import { editorText } from '../doc';
import { imagePath } from '../images';
import { markdownParser } from '../markdown/parser';
import {
  alignments, childrenOf, collectDefinitions, entity, FOOTNOTE_LABEL, frontFields, linkTarget, MARKS, MAX_TABLE_CELLS,
  normalizeLabel, TABLE_LIMIT, tableCells,
} from '../markdown/structure';
import { check, encode, MAX_TEXT } from './limits';
import { type Block, type Inline, languageTag, normalizePages, paragraph, plain, type RichDocument, type Style, trimInline } from './rich';

/**
 * Read the same syntax tree as the editor and compiler. Share visible front matter, references and table rules.
 * Comments, unused footnotes, reference definitions and arbitrary front matter do not belong in a published copy.
 */
export function readMarkdown(markdown: string, onTable?: (table: Extract<Block, { kind: 'table' }>, from: number, to: number) => void): RichDocument {
  const src = editorText(markdown).replace(/\0/g, '\uFFFD');
  check(encode(src).length <= MAX_TEXT, 'This Markdown is too large to convert.');
  const root = markdownParser.parse(src).topNode;
  let tableCellsTotal = 0;
  const { refs, footnotes } = collectDefinitions(root, src);
  const doc: RichDocument = { blocks: [], notes: new Map() };
  const slice = (n: SyntaxNode) => src.slice(n.from, n.to);
  const joined = (n: SyntaxNode, part: string) => n.getChildren(part).map(slice).join('');
  const math = (n: SyntaxNode) => n.getChildren('MathMark').length === 2 ? joined(n, 'MathText').trim() : '';

  function inline(n: SyntaxNode, style: Style = {}, from = n.from, to = n.to): Inline[] {
    const runs: Inline[] = [];
    let pos = from;
    const add = (value: string, attrs = style) => { if (value) runs.push({ text: value, ...attrs }); };
    const between = (end: number) => { if (end > pos) add(src.slice(pos, end).replace(/[ \t]*\n[ \t]*/g, ' ')); };
    for (const child of childrenOf(n)) {
      if (child.to <= from || child.from >= to) continue;
      between(child.from);
      pos = child.to;
      if (child.name === 'QuoteMark' && src[pos] === ' ') pos++;
      if (child.name === 'HardBreak' && src[pos - 1] === '\n') {
        while (pos < to && (src[pos] === ' ' || src[pos] === '\t')) pos++;
      }
      if (MARKS.has(child.name)) continue;
      const raw = slice(child);
      switch (child.name) {
        case 'Comment': case 'ProcessingInstruction': break;
        case 'Escape': add(raw.slice(1)); break;
        case 'Entity': add(entity(raw)); break;
        case 'HardBreak': runs.push({ br: true }); break;
        case 'StrongEmphasis': runs.push(...inline(child, { ...style, bold: true })); break;
        case 'Emphasis': runs.push(...inline(child, { ...style, italic: true })); break;
        case 'Strikethrough': runs.push(...inline(child, { ...style, strike: true })); break;
        case 'Underline': runs.push(...inline(child, { ...style, underline: true })); break;
        case 'Highlight': runs.push(...inline(child, { ...style, highlight: true })); break;
        case 'Superscript': case 'Subscript':
          runs.push(...inline(child, { ...style, script: child.name === 'Superscript' ? 'sup' : 'sub' }));
          break;
        case 'InlineCode': {
          const [open, close] = child.getChildren('CodeMark');
          const body = src.slice(open?.to ?? child.from, close?.from ?? child.to).replaceAll('\n', ' ');
          add(/^ .*[^ ].* $/.test(body) ? body.slice(1, -1) : body, { ...style, code: true });
          break;
        }
        case 'URL': case 'Autolink': {
          const label = raw.replace(/^<|>$/g, '');
          add(label, { ...style, href: linkTarget(label) });
          break;
        }
        case 'Image': case 'Link': {
          const [open, close] = child.getChildren('LinkMark');
          const a = open?.to ?? child.from, b = close?.from ?? child.to;
          const url = child.getChild('URL'), label = child.getChild('LinkLabel');
          const target = url ? slice(url).replace(/^<|>$/g, '') :
            refs.get(normalizeLabel(label ? slice(label) : '[' + src.slice(a, b) + ']'))?.url;
          if (target === undefined) { add(raw); break; }
          if (child.name === 'Image') {
            const path = imagePath(target);
            const alt = plain(inline(child, {}, a, b));
            if (path) runs.push({ image: path, alt, ...style });
            else add(alt || '[Image]');
          } else runs.push(...inline(child, { ...style, href: linkTarget(target) }, a, b));
          break;
        }
        case 'FootnoteReference': {
          const id = FOOTNOTE_LABEL.exec(raw)?.[1]?.toLowerCase();
          if (id && footnotes.has(id)) {
            if (!doc.notes.has(id)) doc.notes.set(id, []);
            runs.push({ note: id, ...style });
          } else add(raw);
          break;
        }
        case 'InlineMath': {
          const tex = math(child);
          if (tex) runs.push({ math: tex, ...style });
          else add(raw);
          break;
        }
        default: add(raw);
      }
    }
    between(to);
    return runs;
  }

  function blocks(parent: SyntaxNode): Block[] {
    const result: Block[] = [];
    for (const node of childrenOf(parent)) {
      if (MARKS.has(node.name)) continue;
      switch (node.name) {
        case 'FrontMatter': {
          const fields = frontFields(node, src);
          doc.title = fields.get('title')?.map(slice).join(' ');
          doc.authors = fields.get('author')?.map(slice);
          doc.date = fields.get('date')?.map(slice)[0];
          doc.language = languageTag(fields.get('lang')?.map(slice)[0]);
          break;
        }
        case 'CommentBlock': {
          const body = slice(node).replace(/<!--[\s\S]*?-->/g, '').trim();
          if (body && !body.startsWith('<!--')) result.push(paragraph([{ text: body }]));
          break;
        }
        case 'LinkReference': case 'FootnoteDefinition': case 'ProcessingInstructionBlock': break;
        case 'HorizontalRule': result.push({ kind: 'rule' }); break;
        case 'TableOfContents': result.push({ kind: 'toc' }); break;
        case 'PageBreak': result.push({ kind: 'pagebreak' }); break;
        case 'BulletList': case 'OrderedList': {
          const items = node.getChildren('ListItem');
          const marker = items[0]?.getChild('ListMark');
          result.push({
            kind: 'list',
            start: node.name === 'OrderedList' && marker ? parseInt(slice(marker), 10) : undefined,
            entries: items.map((item) => {
              const task = item.getChild('Task')?.getChild('TaskMarker');
              return { checked: task ? /x/i.test(slice(task)) : undefined, blocks: blocks(item) };
            }),
          });
          break;
        }
        case 'Blockquote': result.push({ kind: 'quote', blocks: blocks(node) }); break;
        case 'FencedCode': case 'CodeBlock': {
          const info = node.getChild('CodeInfo');
          result.push({ kind: 'code', text: joined(node, 'CodeText').replace(/\n+$/, ''), language: info ? slice(info).split(/\s/)[0] : undefined });
          break;
        }
        case 'BlockMath': {
          const tex = math(node);
          result.push(tex ? { kind: 'math', tex } : paragraph([{ text: slice(node), code: true }]));
          break;
        }
        case 'Table': {
          const header = node.getChild('TableHeader'), rule = node.getChild('TableDelimiter');
          if (!header || !rule) { result.push(paragraph([{ text: slice(node) }])); break; }
          const align = alignments(slice(rule));
          const records = [header, ...node.getChildren('TableRow')];
          const count = records.length * align.length;
          check(count <= MAX_TABLE_CELLS && (tableCellsTotal += count) <= MAX_TABLE_CELLS * 5, TABLE_LIMIT);
          const rows = records.map((row) => {
            const cells = tableCells(row);
            return align.map((_, i) => cells[i] ? trimInline(inline(cells[i])) : []);
          });
          const table = { kind: 'table' as const, rows, align };
          onTable?.(table, node.from, node.to);
          result.push(table);
          break;
        }
        default: {
          const level = /^(?:ATX|Setext)Heading([1-6])$/.exec(node.name)?.[1];
          const content = trimInline(inline(node));
          if (content.length) result.push(paragraph(content, level ? Number(level) : undefined));
        }
      }
    }
    return result;
  }

  doc.blocks = blocks(root);
  if (doc.blocks.some((block) => block.kind === 'pagebreak')) normalizePages(doc);
  // Only print definitions that are referenced. A self-reference never recurses into itself.
  for (const id of doc.notes.keys()) doc.notes.set(id, blocks(footnotes.get(id)!));
  return doc;
}
