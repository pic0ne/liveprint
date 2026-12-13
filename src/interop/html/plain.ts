import { plainMath } from '../math/write';
import { type Block, type Inline, plain, type RichDocument } from '../rich';

/** Plain-text clipboard clients get the visible document, including tab-separated cells and numbered notes. */
export function plainText(doc: RichDocument): string {
  const ids = new Map([...doc.notes.keys()].map((id, i) => [id, i + 1]));
  const inline = (items: Inline[]) => items.map((item) =>
    'br' in item ? '\n' : 'note' in item ? '[' + (ids.get(item.note) ?? item.note) + ']' :
      'image' in item ? item.alt || '[Image]' : 'math' in item ? plainMath(item.math) : item.text,
  ).join('');
  function blocks(items: Block[], gap = '\n\n'): string {
    return items.map((b) => {
      switch (b.kind) {
        case 'paragraph': return inline(b.content);
        case 'code': return b.text;
        case 'math': return plainMath(b.tex);
        case 'rule': return '———';
        case 'quote': return blocks(b.blocks);
        case 'table': return b.rows.map((row) => row.map(inline).join('\t')).join('\n');
        case 'pagebreak': return '\f';
        case 'toc': return doc.blocks.flatMap((h) => h.kind === 'paragraph' && h.level && h.level <= 3 ? [plain(h.content)] : []).join('\n');
        case 'list': return b.entries.map((entry, i) => {
          const label = entry.checked !== undefined ? (entry.checked ? '☑' : '☐') : b.start === undefined ? '•' : b.start + i + '.';
          return label + ' ' + blocks(entry.blocks, '\n').replaceAll('\n', '\n  ');
        }).join('\n');
      }
    }).join(gap);
  }
  const header = [doc.title, ...doc.authors ?? [], doc.date].filter(Boolean).join('\n');
  const notes = [...doc.notes].map(([id, note]) => `[${ids.get(id)}] ${blocks(note)}`).join('\n');
  return [header, blocks(doc.blocks), notes].filter(Boolean).join('\n\n');
}
