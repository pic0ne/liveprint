import temml from 'temml';
import { content, type Element, escape, MATHML, named, parseXml } from '../tree';
import { alphabet, noBar, spaceGlyph, variant } from './notation';

const tags = new Set(('math mrow mi mn mo mtext ms mspace mfrac msqrt mroot mstyle mpadded msub msup msubsup munder mover munderover ' +
  'mtable mtr mtd menclose mmultiscripts mprescripts none').split(' '));
const fields = new Set(('mathvariant mathsize displaystyle scriptlevel stretchy fence separator form accent accentunder movablelimits ' +
  'largeop symmetric minsize maxsize width height depth lspace rspace linethickness rowalign columnalign columnspacing rowspacing notation').split(' '));
const combining = new Map([
  ['ˆ', '\u0302'], ['^', '\u0302'], ['˜', '\u0303'], ['~', '\u0303'], ['˙', '\u0307'], ['¨', '\u0308'],
  ['→', '\u20d7'], ['¯', '\u0304'], ['‾', '\u0304'],
]);

/** Use a bounded TeX parser, then serialize a small vocabulary of math elements ourselves. Never emit its raw HTML. */
export function formula(tex: string, display: boolean): Element | undefined {
  if (!tex.trim() || tex.length > 16_384) return;
  try {
    const markup = temml.renderToString(tex, {
      displayMode: display, throwOnError: true, trust: false, xml: true, maxSize: [100, 100], maxExpand: 500, wrap: 'none',
    });
    if (markup.length > 256_000) return;
    const root = parseXml(markup, 10_000);
    const safe = (n: Element): boolean => n.name === '#text' || tags.has(n.name) && n.children.every(safe);
    if (root.name === 'math' && safe(root)) return root;
  } catch {
    // Preserve unsupported input in a readable code run.
  }
}

// Exclude comments, macro definitions and the targets of commands the renderer may have ignored.
export function canShare(tex: string): boolean {
  return !/%|\\(?:def|gdef|let|(?:re)?newcommand|href|url|includegraphics|html\w*|phantom)\b/.test(tex);
}

export function plainMath(tex: string): string {
  if (canShare(tex)) return '$' + tex + '$';
  const tree = formula(tex, false);
  return tree ? content(tree) : '[Formula]';
}

export function htmlMath(tex: string, display: boolean): string | undefined {
  const root = formula(tex, display);
  if (!root) return;
  function serialize(n: Element): string {
    if (n.name === '#text') return escape(n.value!);
    const attrs = Object.entries(n.attributes).filter(([attr]) => fields.has(attr))
      .map(([attr, value]) => ` ${attr}="${escape(value)}"`).join('');
    return `<${n.name}${attrs}>${n.children.map(serialize).join('')}</${n.name}>`;
  }
  // An ordinary MathML semantics annotation also lets other math editors recover the notation.
  const source = canShare(tex) ? `<annotation encoding="application/x-tex">${escape(tex)}</annotation>` : '';
  const body = root.children.map(serialize).join('');
  return `<math xmlns="${MATHML}" display="${display ? 'block' : 'inline'}"><semantics><mrow>${body}</mrow>${source}</semantics></math>`;
}

/** Convert the presentation tree to editable OMML instead of pasting a picture of the formula. */
export function officeMath(tex: string, display: boolean): string | undefined {
  const root = formula(tex, display);
  if (!root) return;
  const part = (tag: string, body: string) => `<m:${tag}>${body}</m:${tag}>`;
  const property = (tag: string, value: string) => `<m:${tag} m:val="${escape(value)}"/>`;
  const literal = (text: string, props = '') => part('r', (props ? part('rPr', props) : '') + `<m:t xml:space="preserve">${escape(text)}</m:t>`);
  // A scripted operator and the following operand are siblings in MathML. Word expects
  // the argument inside the n-ary element. Never move a relation or separator into it.
  function sequence(kids: Element[]) {
    let result = '';
    for (let i = 0; i < kids.length; i++) {
      let n = kids[i]!;
      while (n.name === 'mrow' && n.children.length === 1) n = n.children[0]!;
      const base = n.children[0];
      if (base?.name !== 'mo' || !/^(?:msub|msup|msubsup|munder|mover|munderover)$/.test(n.name) ||
        !/^[∑∏∐∫∬∭∮⋂⋃⋀⋁]$/u.test(content(base))) {
        result += convert(n);
        continue;
      }
      const limits = /under|over/.test(n.name);
      const sub = /under|sub/.test(n.name) ? n.children[1] : undefined;
      const sup = /over|sup/.test(n.name) ? n.children[sub ? 2 : 1] : undefined;
      const next = kids[i + 1];
      const argument = next && /^(mi|mn|mrow|msqrt|mroot|mfrac|msub|msup|msubsup)$/.test(next.name) ? convert(kids[++i]!) : '';
      const props = property('chr', content(base)) + property('limLoc', limits ? 'undOvr' : 'subSup') +
        property('subHide', sub ? '0' : '1') + property('supHide', sup ? '0' : '1');
      result += part('nary', part('naryPr', props) + part('sub', sub ? convert(sub) : '') +
        part('sup', sup ? convert(sup) : '') + part('e', argument));
    }
    return result;
  }
  function convert(n: Element): string {
    const kids = n.children;
    const at = (i: number) => kids[i] ? convert(kids[i]!) : '';
    const all = () => sequence(kids);
    const base = () => part('e', at(0));
    const text = () => content(n).replace(/[\u2061\u2062]/g, '');
    switch (n.name) {
      case '#text': return literal(n.value!);
      case 'mi': case 'mo': case 'mn': {
        const value = text();
        if (!value) return '';
        const style = n.attributes.mathvariant ?? ([...value].length === 1 ? variant(value) : undefined);
        if (style && alphabet(style)) {
          const props = style === 'bold' || style === 'bold-italic' ? property('sty', style === 'bold' ? 'b' : 'bi') :
            property('scr', style) + property('sty', 'p');
          // Keep the Unicode mathematical glyph as well. Writer can drop the run properties on save.
          return literal(value, props);
        }
        return literal(value,
          n.name !== 'mi' || value.length > 1 || style === 'normal' ? property('sty', 'p') : '');
      }
      case 'mtext': case 'ms': return literal(text(), '<m:nor/>');
      case 'mspace': return literal(spaceGlyph(n.attributes.width));
      case 'mfrac': return part('f', (noBar(n.attributes.linethickness) ? part('fPr', property('type', 'noBar')) : '') +
        part('num', at(0)) + part('den', at(1)));
      case 'msqrt': return part('rad', part('radPr', property('degHide', '1')) + '<m:deg/>' + part('e', all()));
      case 'mroot': return part('rad', part('deg', at(1)) + base());
      case 'msub': return part('sSub', base() + part('sub', at(1)));
      case 'msup': return part('sSup', base() + part('sup', at(1)));
      case 'msubsup': return part('sSubSup', base() + part('sub', at(1)) + part('sup', at(2)));
      case 'munder':
      case 'mover': {
        const mark = content(kids[1]);
        const top = n.name === 'mover';
        const position = property('pos', top ? 'top' : 'bot');
        if (mark === '‾' && n.attributes.accent === 'true' || !top && mark === '_') {
          return part('bar', part('barPr', position) + base());
        }
        if (mark === '⏞' || mark === '⏟') {
          return part('groupChr', part('groupChrPr', property('chr', mark) + position) + base());
        }
        if (top && (n.attributes.accent === 'true' || combining.has(mark) || /^[\u0300-\u036f]$/u.test(mark))) {
          return part('acc', part('accPr', property('chr', combining.get(mark) ?? mark)) + base());
        }
        return part(top ? 'limUpp' : 'limLow', base() + part('lim', at(1)));
      }
      case 'munderover': return part('limUpp', part('e', part('limLow', base() + part('lim', at(1)))) + part('lim', at(2)));
      case 'mtable': {
        const rows = named(n, 'mtr').map((row) => named(row, 'mtd'));
        if (n.attributes.class === 'tml-jot' && rows.every((row) => row.length === 2 &&
          row[0]!.attributes.class === 'tml-right' && row[1]!.attributes.class === 'tml-left')) {
          return part('eqArr', rows.map((row) => part('e', row.map(convert).join(literal('&')))).join(''));
        }
        return part('m', rows.map((row) => part('mr', row.map((cell) => part('e', convert(cell))).join(''))).join(''));
      }
      case 'mrow': {
        const left = kids[0], right = kids.at(-1);
        // The application operator marks a function name. Its thin margins are supplied by
        // the typesetter and would accumulate as explicit TeX spacing on every round trip.
        if (kids.some((c) => c.name === 'mo' && content(c) === '\u2061')) {
          return sequence(kids.filter((c) => c.name !== 'mspace' || c.attributes.width !== '0.1667em'));
        }
        if (kids.length > 2 && left?.attributes.fence === 'true' && right?.attributes.fence === 'true') {
          return part('d', part('dPr', property('begChr', content(left)) + property('endChr', content(right))) +
            part('e', sequence(kids.slice(1, -1))));
        }
        return all();
      }
      case 'mmultiscripts': case 'menclose': throw new Error('Unsupported Office Math notation');
      default: return all();
    }
  }
  try {
    const body = part('oMath', convert(root));
    return display ? part('oMathPara', body) : body;
  } catch {
    return;
  }
}
