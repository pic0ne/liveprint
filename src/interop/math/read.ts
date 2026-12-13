import { child, content, type Element, named } from '../tree';
import { alphabet, noBar, spaceCommand, spaceGlyph, variant } from './notation';
import { symbols } from './symbols';

const arg = (value: string) => '{' + value.trim() + '}';
const script = (value: string, mark: string) => value.trim() ? mark + arg(value) : '';
const operators = /^(sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|lim|ln|log|exp|det|min|max|arg|gcd|sup|inf|Pr)$/;
function run(value: string, style?: string) {
  const command = alphabet(style);
  if (command) return '\\' + command + arg(symbols(value));
  if (operators.test(value)) return '\\' + value + ' ';
  if (value === '\u2003\u2003' || value === '\u2001\u2001') return '\\qquad ';
  return [...value].map((c) => {
    const font = alphabet(variant(c));
    if (c === '‖') return '\\Vert ';
    return font ? '\\' + font + arg(symbols(c)) : spaceCommand(c) ?? symbols(c);
  }).join('');
}
const words = (value: string) => /^[+\-−=×÷≠≈≤≥<>*/]+$/u.test(value) ? symbols(value) :
  value.trim() ? '\\text{' + symbols(value).replace(/\s+$/, value.endsWith(' ') || value.endsWith('\u00a0') ? ' ' : '') + '}' : ' ';
const matrix = (rows: string[][]) => '\\begin{matrix}' + rows.map((row) => row.map((field) => field.trim()).join(' & ')).join(' \\\\ ') + '\\end{matrix}';
const radical = (body: string, index = '') => '\\sqrt' + (index.trim() ? '[' + index.trim() + ']' : '') + arg(body);
const fraction = (top: string, bottom: string, bar = true) => (bar ? '\\frac' : '\\binom') + arg(top) + arg(bottom);
function fenced(left: string, contents: string, right: string, only?: Element): string {
  if (left === '(' && right === ')' && (only?.name === 'm:f' || only?.name === 'mfrac') &&
    contents.startsWith('\\binom{')) return contents;
  if (left === '{' && !right && (only?.name === 'mtable' || only?.name === 'm:m')) {
    return contents.replace(/^\\begin\{matrix\}/, '\\begin{cases}').replace(/\\end\{matrix\}$/, '\\end{cases}');
  }
  if (/^[∥‖]$/.test(left) && /^[∥‖]$/.test(right)) return '\\lVert ' + contents + '\\rVert ';
  if (only?.name === 'm:eqArr' && left === '(' && right === ')') return '\\left(' + contents + '\\right)';
  return symbols(left) + contents + symbols(right);
}
const accents = new Map([
  ['ˆ', 'hat'], ['^', 'hat'], ['\u0302', 'hat'], ['\u0303', 'tilde'], ['~', 'tilde'], ['˜', 'tilde'],
  ['\u0305', 'overline'], ['‾', 'overline'], ['\u0304', 'bar'], ['¯', 'bar'], ['→', 'vec'], ['\u20d7', 'vec'],
  ['\u0307', 'dot'], ['\u0308', 'ddot'], ['˙', 'dot'], ['¨', 'ddot'], ['⏞', 'overbrace'], ['⏟', 'underbrace'],
]);
const accent = (mark: string, body: string) => accents.has(mark) ? '\\' + accents.get(mark) + arg(body) : body + script(symbols(mark), '^');

/** A math annotation is useful editable text, never a way to introduce blocks, a closing math fence, or a program. */
export function cleanTex(value: string): string {
  const tex = value.replace(/\s+/g, ' ').trim();
  return tex.length <= 16_384 && !/(^|[^\\])(?:\\\\)*\$|[\x00-\x08\x0e-\x1f]/.test(tex) ? tex : '';
}

/** Only the presentation branch. In particular, never take alternate text from a PDF. */
export function readMathML(node: Element): string {
  function tex(n?: Element): string {
    if (!n) return '';
    const kids = n.children.filter((c) => c.name !== '#text');
    const a = (i: number) => tex(kids[i]);
    const all = () => kids.map(tex).join('');
    switch (n.name) {
      case 'semantics': return a(0);
      case 'annotation': case 'annotation-xml': case 'mphantom': return '';
      case 'mi': case 'mo': case 'mn': return run(content(n), n.attributes.mathvariant);
      case 'ms': case 'mtext': return words(content(n));
      case 'mrow': {
        const [left, middle, right] = kids;
        if (kids.length === 3 && left?.name === 'mo' && right?.name === 'mo' &&
          (middle?.name === 'mfrac' || middle?.name === 'mtable' || /^[∥‖]$/.test(content(left)))) {
          return fenced(content(left), a(1), content(right), middle);
        }
        return all();
      }
      case 'mspace': return run(spaceGlyph(n.attributes.width));
      case 'msqrt': return radical(all());
      case 'mroot': return radical(a(0), a(1));
      case 'mfrac': return fraction(a(0), a(1), !noBar(n.attributes.linethickness));
      case 'munder':
        if (/^[\u0332_¯‾]$/.test(content(kids[1]))) return '\\underline' + arg(a(0));
        if (content(kids[1]) === '⏟') return accent('⏟', a(0));
        return a(0) + script(a(1), '_');
      case 'msub': return a(0) + script(a(1), '_');
      case 'msup': return a(0) + script(a(1), '^');
      case 'mover': return accents.has(content(kids[1])) ? accent(content(kids[1]), a(0)) : a(0) + script(a(1), '^');
      case 'msubsup': case 'munderover': return a(0) + script(a(1), '_') + script(a(2), '^');
      case 'mfenced': return fenced(n.attributes.open ?? '(', kids.map(tex).join(symbols(n.attributes.separators?.[0] ?? ',')),
        n.attributes.close ?? ')', kids.length === 1 ? kids[0] : undefined);
      case 'mtable': return matrix(named(n, 'mtr').map((row) => named(row, 'mtd').map(tex)));
      default: return all();
    }
  }
  return cleanTex(tex(node));
}

/** Read native Office Math structures, without depending on Word's optional fallback bitmap. */
export function readOfficeMath(node: Element): string {
  function tex(n?: Element): string {
    if (!n) return '';
    const part = (name: string) => tex(child(n, 'm:' + name));
    const option = (name: string) => child(child(n, n.name + 'Pr'), 'm:' + name);
    const property = (name: string) => option(name)?.attributes['m:val'];
    const hidden = (name: string) => !!option(name) && !/^(?:off|0|false)$/i.test(property(name) ?? '');
    const base = () => part('e');
    const sub = () => script(part('sub'), '_');
    const sup = () => script(part('sup'), '^');
    switch (n.name) {
      case 'm:t': case 'w:t': return run(content(n));
      case 'm:r': {
        const props = child(n, 'm:rPr');
        const vanish = child(child(n, 'w:rPr'), 'w:vanish');
        if (vanish && !/^(?:off|0|false)$/i.test(vanish.attributes['w:val'] ?? '')) return '';
        const text = n.children.filter((c) => c.name === 'm:t' || c.name === 'w:t').map(content).join('');
        if (child(props, 'm:nor')) return words(text);
        const scr = child(props, 'm:scr')?.attributes['m:val'];
        const bold = /^(b|bi)$/.test(child(props, 'm:sty')?.attributes['m:val'] ?? '');
        return run(text, alphabet(scr) ? scr : bold ? 'bold' : undefined);
      }
      case 'm:f': return fraction(part('num'), part('den'), property('type') !== 'noBar');
      case 'm:rad': return radical(base(), hidden('degHide') ? '' : part('deg'));
      case 'm:sSub': return base() + sub();
      case 'm:sSup': return base() + sup();
      case 'm:sSubSup': return base() + sub() + sup();
      case 'm:sPre': return '{}' + sub() + sup() + base();
      case 'm:d': {
        const parts = named(n, 'm:e');
        const items = parts.length === 1 ? parts[0]!.children.filter((k) => k.name !== '#text' && !k.name.endsWith('Pr')) : [];
        return fenced(property('begChr') ?? '(', parts.map(tex).join(symbols(property('sepChr') ?? '|')),
          property('endChr') ?? ')', items.length === 1 ? items[0] : undefined);
      }
      case 'm:nary': return symbols(property('chr') || '∫') + (hidden('subHide') ? '' : sub()) +
        (hidden('supHide') ? '' : sup()) + ' ' + base();
      case 'm:func': return part('fName') + ' ' + base();
      case 'm:limLow': case 'm:limUpp': return base() + script(part('lim'), n.name === 'm:limLow' ? '_' : '^');
      case 'm:acc': return accent(property('chr') ?? '\u0302', base());
      case 'm:bar': return (property('pos') === 'bot' ? '\\underline' : '\\overline') + arg(base());
      case 'm:groupChr': return (property('pos') === 'top' ? '\\overbrace' : '\\underbrace') + arg(base());
      case 'm:m': return matrix(named(n, 'm:mr').map((row) => named(row, 'm:e').map(tex)));
      case 'm:eqArr': return '\\begin{aligned}' + named(n, 'm:e').map((row) =>
        row.children.map((entry) => entry.name === 'm:r' && content(entry) === '&' ? ' & ' : tex(entry)).join(''),
      ).join(' \\\\ ') + '\\end{aligned}';
      case 'm:phant': case 'w:del': case 'w:moveFrom': return '';
      default: return n.name.endsWith('Pr') ? '' : n.children.map(tex).join('');
    }
  }
  return cleanTex(tex(node));
}
