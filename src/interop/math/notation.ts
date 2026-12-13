/** MathML producers use both unitless zero and CSS lengths for the same barless fraction. */
export const noBar = (value?: string) => /^(?:0+(?:\.0*)?|\.0+)(?:px|em|ex|pt|mm|cm|in|pc|%)?$/i.test(value?.trim() ?? '');

const alphabets = new Map([
  ['double-struck', 'mathbb'], ['script', 'mathcal'], ['fraktur', 'mathfrak'],
  ['sans-serif', 'mathsf'], ['monospace', 'mathtt'], ['bold', 'mathbf'], ['bold-italic', 'mathbf'],
]);

export const alphabet = (name?: string) => alphabets.get(name ?? '');

/** The mathematical alphabets are separate letters in Unicode. NFKC alone would silently
 * turn the real numbers into a variable R, or a bold vector into an ordinary scalar. */
export function variant(c: string) {
  if (c.length > 2) return;
  if (/[ℂℍℕℙℚℝℤ\u{1d538}-\u{1d56b}\u{1d7d8}-\u{1d7e1}]/u.test(c)) return 'double-struck';
  if (/[ℬℰℱℋℐℒℳℛℯℊℴ\u{1d49c}-\u{1d503}]/u.test(c)) return 'script';
  if (/[ℭℌℑℜℨ\u{1d504}-\u{1d537}\u{1d56c}-\u{1d59f}]/u.test(c)) return 'fraktur';
  if (/[\u{1d5a0}-\u{1d66f}\u{1d7e2}-\u{1d7f5}]/u.test(c)) return 'sans-serif';
  if (/[\u{1d670}-\u{1d6a3}\u{1d7f6}-\u{1d7ff}]/u.test(c)) return 'monospace';
  if (/[\u{1d400}-\u{1d433}\u{1d6a8}-\u{1d6e1}\u{1d7ce}-\u{1d7d7}]/u.test(c)) return 'bold';
  if (/[\u{1d468}-\u{1d49b}\u{1d71c}-\u{1d755}]/u.test(c)) return 'bold-italic';
}

/** Word stores formula spaces as characters. Only infer TeX glue for explicit math spaces. */
export function spaceGlyph(width?: string): string {
  if (!width?.endsWith('em')) return ' ';
  const em = parseFloat(width);
  if (em <= 0) return '';
  if (em < 0.19) return '\u2009';
  if (em < 0.25) return '\u205f';
  if (em < 0.35) return '\u2005';
  if (em < 0.75) return '\u2002';
  if (em < 1.5) return '\u2003';
  return '\u2003\u2003';
}

const spaces = new Map([
  ['\u2009', '\\,'], ['\u205f', '\\:'], ['\u2005', '\\;'], ['\u2002', '\\enspace '],
  ['\u2001', '\\quad '], ['\u2003', '\\quad '],
]);
export const spaceCommand = (char: string) => spaces.get(char);
