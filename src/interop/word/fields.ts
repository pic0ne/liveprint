import { CHECK_LINK } from '../anchors';
import { check } from '../limits';
import { safeLink } from '../rich';
import { COMPLEX, content, type Element } from '../tree';

const INCOMPLETE = 'Some Word fields were incomplete. Check the displayed text.';
const FIXED = 'Word fields such as dates and page numbers are kept as displayed text. They will not update.';
const wrappers = new Set(['w:r', 'w:hyperlink', 'w:ins', 'w:moveTo', 'w:smartTag', 'w:customXml', 'w:dir', 'w:bdo', 'w:sdt', 'w:sdtContent']);
const output = new Set(['w:t', 'w:tab', 'w:br', 'w:cr', 'w:drawing', 'w:pict', 'w:object', 'm:oMath', 'w:footnoteReference', 'w:endnoteReference']);

interface Field {
  start: Element;
  simple?: boolean;
  instruction: string;
  separated: boolean;
  result: Element[];
  before: Element[];
}

interface Display {
  href?: string;
  note?: string;
  omit?: boolean;
}

/** Interpret a small set of navigational fields. All other fields are inert cached text, even nested ones. */
function hyperlink(instruction: string): string | undefined {
  const tokens = instruction.match(/"[^"]*"|[^\s"]+/g)?.map((word) => word.replace(/^"|"$/g, '')) ?? [];
  const [name, first] = tokens;
  if (!name || !first) return;
  if (/^(?:REF|PAGEREF)$/i.test(name)) {
    if (tokens.some((s) => /^\\h$/i.test(s))) return safeLink('#' + first);
    return;
  }
  if (!/^HYPERLINK$/i.test(name)) return;
  const target = first.startsWith('\\') ? '' : first;
  const at = tokens.findIndex((s) => /^\\l$/i.test(s));
  const bookmark = at < 0 ? undefined : tokens[at + 1];
  if (bookmark && !target.includes('#')) return safeLink(target + '#' + bookmark);
  return safeLink(target);
}

export class Fields {
  readonly display = new WeakMap<Element, Display>();
  readonly contents = new WeakSet<Element>();
  readonly #warnings: Set<string>;

  constructor(warnings: Set<string>) { this.#warnings = warnings; }

  /** Match complete fields before suppressing any cached text. A lost end marker must not swallow the document. */
  index(parent: Element) {
    const stack: Field[] = [];
    const begin = (start: Element, instruction = '', simple = false) => {
      check(stack.length < 16, COMPLEX);
      stack.push({ start, instruction, simple, separated: simple, result: [], before: [] });
    };
    const close = () => {
      const field = stack.pop()!;
      this.#finish(field);
      const outer = stack.at(-1);
      if (outer) {
        const to = outer.separated ? outer.result : outer.before;
        for (const item of field.result) to.push(item);
      }
    };
    const visit = (n: Element, p: Element) => {
      const field = stack.at(-1);
      if (n.name === 'w:fldSimple') {
        begin(p, n.attributes['w:instr'] ?? '', true);
        for (const c of n.children) visit(c, p);
        while (stack.length && !stack.at(-1)!.simple) stack.pop();
        close();
      } else if (n.name === 'w:fldChar') {
        const marker = n.attributes['w:fldCharType'];
        if (marker === 'begin') begin(p);
        else if (!field || field.simple) this.#warnings.add(INCOMPLETE);
        else if (marker === 'separate') field.separated = true;
        else if (marker === 'end') close();
      } else if (n.name === 'w:instrText') {
        if (field && !field.separated && field.instruction.length <= 8192) field.instruction += content(n);
      } else if (wrappers.has(n.name)) {
        for (const c of n.children) visit(c, p);
      } else if (field && output.has(n.name)) (field.separated ? field.result : field.before).push(n);
    };
    for (const p of parent.children) if (p.name === 'w:p') for (const c of p.children) visit(c, p);
    if (stack.length) this.#warnings.add(INCOMPLETE);
  }

  #finish({ start, instruction, result, before }: Field) {
    const skip = { omit: true };
    for (const item of before) this.display.set(item, skip);
    const code = instruction.trim();
    if (/^TOC\b/i.test(code)) {
      this.contents.add(start);
      for (const item of result) this.display.set(item, skip);
      return;
    }
    const note = /^NOTEREF\s+"?LPNote(\d+)\b/i.exec(code)?.[1];
    if (note) {
      const marker = result.find((item) => item.name === 'w:t');
      for (const item of result) this.display.set(item, item === marker ? { note } : skip);
      return;
    }
    const href = code.length <= 8192 ? hyperlink(code) : undefined;
    if (href) {
      for (const item of result) if (!this.display.has(item)) this.display.set(item, { href });
    } else if (/^HYPERLINK\b/i.test(code)) this.#warnings.add(CHECK_LINK);
    else if (code && result.length) this.#warnings.add(FIXED);
  }
}
