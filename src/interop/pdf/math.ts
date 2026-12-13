import { symbols } from '../math/symbols';
import { type Box, type Fragment, replace, right } from './geometry';

function linear(tokens: Fragment[], depth = 0): string {
  const size = Math.max(...tokens.map((t) => t.size));
  const baseline = tokens.find((t) => t.size === size)!.baseline;
  let previous: Fragment | undefined;
  let tex = '';
  function script(token: Fragment) {
    const shift = (token.baseline - baseline) / size;
    return depth < 4 && token.size < size * 0.9 && Math.abs(shift) > 0.09 ? (shift > 0 ? '_' : '^') : '';
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const mark = script(token);
    if (mark) {
      const start = i;
      while (i + 1 < tokens.length && script(tokens[i + 1]!) === mark) i++;
      tex += mark + '{' + linear(tokens.slice(start, i + 1), depth + 1) + '}';
      previous = tokens[i]!;
      continue;
    }
    const value = token.replacement && 'math' in token.replacement ? token.replacement.math :
      token.texFace === 'blackboard' && /^[A-Z]$/.test(token.text) ? '\\mathbb{' + token.text + '}' : symbols(token.text);
    // A line wrap may separate a control word and a letter with no positive
    // horizontal gap. Keep "\in R" from becoming the unknown command "\inR".
    if (previous && ((token.x - right(previous) > size * 0.12 && !tex.endsWith(' ')) ||
      (/\\[a-zA-Z]+$/.test(tex.slice(-40)) && /^[a-zA-Z]/.test(value)))) tex += ' ';
    tex += value;
    previous = token;
  }
  return tex.trim();
}

/** A radical's horizontal bar determines exactly which glyphs belong under the root. Resolve inner roots first. */
function radicals(tokens: Fragment[], rules: Box[]): Fragment[] {
  // Without marked content PDF.js may join the radical and first variable. The bar still starts at the split.
  if (tokens.some((t) => t.text.startsWith('√') && t.text.length > 1)) {
    tokens = tokens.flatMap((t) => {
      if (!t.text.startsWith('√') || t.text.length <= 1) return [t];
      const bar = rules.find((r) => r.x > t.x + t.size * 0.25 && r.x < Math.min(right(t), t.x + t.size * 1.2) &&
        r.y > t.y - t.size * 0.4 && r.y < t.baseline + t.size * 0.08);
      if (!bar) return [t];
      return [{ ...t, text: '√', width: bar.x - t.x }, { ...t, text: t.text.slice(1).trimStart(), x: bar.x, width: right(t) - bar.x }];
    });
  }
  const roots = tokens.filter((t) => t.text === '√');
  if (!roots.length || roots.length > 12 || tokens.length > 512) return tokens;
  for (const root of roots.sort((a, b) => b.x - a.x)) {
    const size = root.size;
    const bar = rules.filter((r) => Math.abs(r.x - right(root)) < size * 0.32 &&
      // In PDFs made with TeX the radical's baseline can coincide with the
      // overbar. The baseline of the expression is the one under that bar.
      r.width >= size * 0.23 && r.y > root.y - size * 0.38 && r.y < root.baseline + size * 0.08)
      .sort((a, b) => Math.abs(a.x - right(root)) - Math.abs(b.x - right(root)))[0];
    if (!bar) continue;
    const inside = tokens.filter((t) => t !== root && t.x + t.width / 2 >= bar.x - 0.4 && t.x + t.width / 2 <= right(bar) + 0.4 &&
      t.baseline > bar.y + size * 0.18 && t.baseline < bar.y + size * 1.65);
    if (!inside.length) continue;
    const base = inside.reduce((a, b) => a.size >= b.size ? a : b);
    const radical = replace([root, ...inside], { math: '\\sqrt{' + linear(inside) + '}' });
    radical.baseline = base.baseline;
    radical.size = base.size;
    const used = new Set(inside);
    tokens = tokens.filter((t) => !used.has(t)).map((t) => t === root ? radical : t);
  }
  return tokens;
}

/** Leave large operators, matrices and ambiguous radical extents available as a crop rather than guessing scope. */
export function needsCrop(tokens: Fragment[], rules: Box[]): boolean {
  return tokens.some((t) => /[∫∑∏⎛⎜⎝]/u.test(t.text)) || radicals(tokens, rules).some((t) => t.text.includes('√'));
}

/** In TeX even one decimal number can alternate between CMR digits and a
 * CMMI point. Accept short upright runs only next to actual math, never a
 * page of prose that happens to be set in Computer Modern. */
function companion(token: Fragment): boolean {
  return token.text === '_' || !!token.roman && token.text.length <= 48 &&
    (!/\p{L}/u.test(token.text) || /[=()<>]/.test(token.text) && !/\p{L}\s+\p{L}/u.test(token.text));
}

function stacked(run: Fragment[], start: number, at: number): boolean {
  let base = at - 2;
  while (base >= start && run[base]!.size < run[at]!.size * 1.15) base--;
  if (base < start) return false;
  const stem = run[base]!, top = run[at - 1]!, bottom = run[at]!;
  return top.size < stem.size * 0.9 && Math.abs(right(stem) - bottom.x) < stem.size * 0.3 &&
    (top.baseline - stem.baseline) * (bottom.baseline - stem.baseline) < 0;
}

// CMEX's large operators start at the top. In papers without a Unicode map
// the text layer can expose the ASCII slot instead (AMS cmex10.afm 80–82
// and 88–90). Keep this correction specific to that TeX font.
function operators(fragments: Fragment[]): Fragment[] {
  if (!fragments.some((t) => t.texFace === 'extension')) return fragments;
  return fragments.map((token) => {
    if (token.texFace !== 'extension' || !/^[PQRXYZ∑∏∫]$/u.test(token.text)) return token;
    const i = 'PQRXYZ'.indexOf(token.text);
    const text = i < 0 ? token.text : '∑∏∫'[i % 3]!;
    const height = token.size * (i >= 3 ? 1.4 : 1);
    return { ...token, text, y: token.baseline, height, baseline: token.baseline + height / 2 + token.size * 0.25 };
  });
}

/** Reunite math glyphs in paint order before the page sorter separates scripts, numerators and denominators. */
export function groupMath(fragments: Fragment[], rules: Box[]): Fragment[] {
  if (!fragments.some((t) => t.mathFont)) return fragments;
  fragments = operators(fragments);
  const grouped: Fragment[] = [];
  for (let i = 0; i < fragments.length;) {
    const first = fragments[i]!;
    if (!first.mathFont && !companion(first)) { grouped.push(first); i++; continue; }
    const start = i++;
    while (i < fragments.length && i - start < 256) {
      const a = fragments[i - 1]!, b = fragments[i]!;
      const stack = stacked(fragments, start, i);
      const sub = a.mathFont && b.size < a.size * 0.9 && b.baseline > a.baseline + a.size * 0.08 &&
        b.baseline < a.baseline + a.size * 0.5 && Math.abs(b.x - right(a)) < a.size * 0.22;
      if (!b.mathFont && !companion(b) && !((stack || sub) && /^\p{L}{1,14}$/u.test(b.text))) break;
      const size = Math.max(a.size, b.size);
      if (Math.abs(a.baseline - b.baseline) > size * 2.35 || b.x - right(a) > size * 2.8) break;
      if (b.x < a.x - size * 0.4 && !stack && !rules.some((r) => r.x <= Math.min(a.x, b.x) + 1 && right(r) >= Math.max(a.x, b.x) &&
        r.y >= Math.min(a.baseline, b.baseline) && r.y <= Math.max(a.baseline, b.baseline))) break;
      i++;
    }
    const run = fragments.slice(start, i);
    if (run.length === 1 || !run.some((t) => t.mathFont)) { grouped.push(...run); continue; }
    const resolved = radicals(run, rules);
    const result = replace(run, { math: equation(resolved, rules) });
    const base = resolved.reduce((a, b) => a.size >= b.size ? a : b);
    const fraction = rules.find((r) => Math.abs(r.x - result.x) < base.size * 0.35 &&
      Math.abs(right(r) - right(result)) < base.size * 0.35 && r.y >= result.y && r.y <= result.y + result.height &&
      resolved.some((t) => t.baseline < r.y) && resolved.some((t) => t.baseline > r.y + base.size * 0.35));
    result.mathFont = true;
    result.baseline = fraction ? fraction.y + base.size * 0.25 : base.baseline;
    result.size = base.size;
    // Both halves of a compact inline fraction can be in a smaller script
    // face. Borrow the surrounding line's baseline when they straddle it.
    if (fraction) {
      const line = [grouped.at(-1), fragments[i]].find((t) => t && !t.mathFont && t.size > base.size &&
        t.baseline > fraction.y && t.baseline < fraction.y + t.size * 0.5);
      if (line) { result.baseline = line.baseline; result.size = line.size; }
    }
    grouped.push(result);
  }
  return grouped;
}

/**
 * A tagged equation identifies the glyphs, rarely their TeX. Pair numerator and denominator only around a
 * measured bar, then recover simple scripts from the baseline. All inferred math stays flagged for review.
 */
export function equation(tokens: Fragment[], rules: Box[]): string {
  if (!tokens.length) return '';
  tokens = radicals(tokens, rules);
  const size = Math.max(...tokens.map((t) => t.size));
  const parts: { x: number; tex: string }[] = [];
  let remaining = tokens;
  for (const bar of rules.slice(0, 100).sort((a, b) => b.width - a.width)) {
    if (bar.width < size * 0.35) continue;
    const near = remaining.filter((t) => t.x + t.width / 2 >= bar.x - 0.5 && t.x + t.width / 2 <= right(bar) + 0.5 &&
      Math.abs(t.baseline - bar.y) < size * 1.65);
    const above = near.filter((t) => t.baseline < bar.y);
    const below = near.filter((t) => t.baseline > bar.y + size * 0.35);
    if (!above.length || !below.length || above.length + below.length !== near.length) continue;
    parts.push({ x: bar.x, tex: `\\frac{${linear(above)}}{${linear(below)}}` });
    const used = new Set(near);
    remaining = remaining.filter((t) => !used.has(t));
  }
  if (!parts.length) return linear(tokens);
  parts.sort((a, b) => a.x - b.x);
  const output: string[] = [];
  for (const part of parts) {
    const before = remaining.filter((t) => t.x < part.x);
    if (before.length) output.push(linear(before));
    output.push(part.tex);
    remaining = remaining.filter((t) => t.x >= part.x);
  }
  if (remaining.length) output.push(linear(remaining));
  return output.join(' ');
}
