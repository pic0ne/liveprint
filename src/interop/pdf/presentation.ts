import { decode, inflate } from '../limits';
import { readMathML } from '../math/read';
import { content, type Element, element, literal, parseXml } from '../tree';
import type { Tag } from './geometry';

const token = /^(mi|mn|mo|ms|mtext)$/;
const container = /^(math|mrow|mstyle|msqrt|mspace|mtable|mtr|mtd)$/;
const pair = /^(mroot|msub|msup|mover|munder|mfrac)$/;
const triple = /^(msubsup|munderover)$/;
const MAX_FORMULA = 32_768;

/** A PDF 2 structure tree can itself contain MathML elements whose leaves are
 * marked glyphs. In that case the printed string is already the source of each token. */
function taggedMath(node: Tag, operator?: (id: string) => string | undefined) {
  let remaining = 1024;
  let drawn = '';
  function read(tag: Tag): Element {
    if (--remaining < 0) throw new Error('Large math tree.');
    if (!token.test(tag.role)) {
      // Fraction rules and radical strokes can have their own content IDs.
      // They are part of the notation, not an additional operand.
      const kids = /^(mfrac|msqrt|mroot)$/.test(tag.role)
        ? tag.children.filter((c) => c.role !== 'content' || c.fragments.length)
        : tag.children;
      return element(tag.role, kids.map(read));
    }
    let value = tag.fragments.map((f) => f.text).join('');
    if (!value && tag.role === 'mo') {
      // Some producers draw tall brackets, integral and sum signs as paths.
      // Require a marked path and a single operator from that exact stream.
      const id = tag.children[0]?.contentId;
      const symbol = id && operator?.(id);
      if (!symbol) throw new Error('Unknown drawn operator.');
      value = symbol;
      drawn += symbol;
    }
    return element(tag.role, [literal(value)]);
  }
  return { math: read(node), drawn };
}

const normalize = (s: string) => s.normalize('NFKC').replace(/[\s\u2061\u2062\ufe0e\ufe0f]/gu, '')
  .replaceAll('−', '-').replaceAll('∣', '|').replaceAll('⋅', '·');
const signature = (s: string) => [...s].sort().join('');

/** Never use an embedded TeX annotation, a figure description, alternate XML
 * or a hidden phantom to populate the equation. Even presentation MathML is
 * only a hint. Word often paints the limits of sums last, so compare the set
 * of printed symbols *with multiplicity* and require each whole term as well. */
export function presentation(math: Element, printed: string): string | undefined {
  if (math.name !== 'math' || !printed || printed.length > 4096) return;
  const visible = normalize(printed);
  let glyphs = '', radicals = 0;
  function verify(n: Element, depth: number): boolean {
    if (depth > 32) return false;
    const kids = n.children.filter((c) => c.name !== '#text');
    if (token.test(n.name)) {
      if (kids.length) return false;
      const text = content(n);
      if (/[\p{Cc}\p{Cf}]/u.test(text.replace(/[\n\r\t\u2061\u2062]/g, ''))) return false;
      const term = normalize(text);
      if (!visible.includes(term)) return false;
      glyphs += term;
      return true;
    }
    if (n.name === 'semantics') {
      if (!kids[0]) return false;
      n.children = [kids[0]];
      return verify(kids[0], depth + 1);
    }
    if (pair.test(n.name) ? kids.length !== 2 : triple.test(n.name) ? kids.length !== 3 : !container.test(n.name)) return false;
    if (n.name === 'mroot' || n.name === 'msqrt') radicals++;
    return kids.every((c) => verify(c, depth + 1));
  }
  if (!verify(math, 0) || !glyphs) return;
  // Some producers draw radicals as paths, others include the radical sign as text.
  if (signature(glyphs) !== signature(visible) &&
    (!radicals || signature(glyphs + '√'.repeat(radicals)) !== signature(visible))) return;
  const tex = readMathML(math);
  return tex && tex.length <= 4096 ? tex : undefined;
}

/** Nothing supplied by the PDF's formula metadata is required for conversion.
 * Corruption, encryption, disagreement with the printed text and over-budget
 * content all fall back to layout inference or a crop of the printed formula. */
export async function readPresentations(sources: Map<Tag, unknown>, signal: AbortSignal, operator?: (id: string) => string | undefined) {
  let remaining = 512 * 1024;
  for (const [tag, source] of sources) {
    signal.throwIfAborted();
    if (remaining <= 0) return;
    try {
      let math: Element, drawn = '';
      if (tag.children.length === 1 && tag.children[0]?.role === 'math') {
        ({ math, drawn } = taggedMath(tag.children[0], operator));
      } else {
        const value = source instanceof Uint8Array && source.length <= MAX_FORMULA
          ? decode(await inflate(source.slice(), 'deflate', { max: Math.min(MAX_FORMULA, remaining) }))
          : source;
        if (typeof value !== 'string' || value.length > MAX_FORMULA) continue;
        remaining -= value.length;
        if (remaining < 0) return;
        math = parseXml(value, 1024);
      }
      tag.tex = presentation(math, tag.fragments.map((t) => t.text).join('') + drawn);
    } catch { /* Optional, untrusted information. */ }
  }
  signal.throwIfAborted();
}
