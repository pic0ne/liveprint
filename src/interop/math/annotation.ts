import { content, type Element, named } from '../tree';
import { noBar } from './notation';
import { cleanTex, readMathML } from './read';
import { canShare, formula } from './write';

/** Compare the notation, not just the letters. A stale numerator, swapped exponent or
 * missing fraction bar changes the meaning. Ignore wrappers and decorative spacing. */
function notation(tree: Element): string {
  const parts: string[] = [];
  function visit(n: Element) {
    if (n.name === '#text' || n.name === 'mspace') return;
    if (/^(mi|mn|mo|ms|mtext)$/.test(n.name)) {
      const text = content(n).normalize('NFC').replace(/[\u2061\u2062]/g, '').replace(/\s+/g, ' ');
      if (text) parts.push(n.name, n.attributes.mathvariant ?? '', text);
      return;
    }
    const group = n.name !== 'math' && n.name !== 'mrow' && n.name !== 'mstyle';
    if (group) parts.push(n.name === 'mfrac' && noBar(n.attributes.linethickness) ? 'stack' : n.name);
    for (const c of n.children) {
      if (c.name === '#text' || c.name === 'mspace') continue;
      // The slot boundary still matters when a row groups several symbols in a numerator or script.
      if (group) parts.push('|');
      visit(c);
    }
    if (group) parts.push('/');
  }
  visit(tree);
  return parts.length ? JSON.stringify(parts) : '';
}

/** A secondary TeX annotation is useful in Office and web documents if it actually
 * describes the presentation. Reparse it with the same bounded, inert export parser. */
export function readAnnotatedMath(node: Element): string {
  const [semantic, extra] = node.children.filter((c) => c.name !== '#text');
  if (semantic?.name === 'semantics' && !extra) {
    const presentation = semantic.children.find((c) => c.name !== '#text');
    const annotation = named(semantic, 'annotation').find((c) =>
      /^(?:application|text)\/(?:x-)?(?:la)?tex$/i.test(c.attributes.encoding ?? ''));
    if (presentation && annotation) {
      const source = cleanTex(content(annotation));
      if (source && canShare(source)) {
        const rendered = formula(source, node.attributes.display === 'block');
        const visible = rendered && notation(presentation);
        if (rendered && visible && visible === notation(rendered)) return source;
      }
    }
  }
  return readMathML(node);
}
