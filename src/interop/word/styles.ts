import type { Style } from '../rich';
import { child, type Element, named } from '../tree';

export const value = (parent: Element | undefined, key: string) => child(parent, 'w:' + key)?.attributes['w:val'];
const normalized = (name = '') => name.toLowerCase().normalize('NFD').replace(/[^\p{L}\d]/gu, '');
const on = (raw?: string) => !/^(?:off|0|false|none)$/i.test(raw ?? 'true');

export interface RunStyle extends Style {
  hidden?: boolean;
}

export interface ListStyle {
  id: string;
  depth: number;
  start?: number;
  checked?: boolean;
  continuation?: boolean;
  family?: string;
  restart?: boolean;
}

export interface Paragraph {
  indent?: number;
  pageBefore?: boolean;
  level?: number;
  quote?: boolean;
  language?: string;
  role?: 'title' | 'author' | 'date' | 'code' | 'caption' | 'toc' | 'rule';
  style: RunStyle;
  list?: ListStyle;
}

function apply(props: Element | undefined, inherited: RunStyle): RunStyle {
  if (!props) return inherited;
  const result = { ...inherited };
  for (const prop of props.children) {
    const val = prop.attributes['w:val'];
    switch (prop.name) {
      case 'w:b': result.bold = on(val); break;
      case 'w:i': result.italic = on(val); break;
      case 'w:strike': case 'w:dstrike': result.strike = on(val); break;
      case 'w:u': result.underline = val !== 'none' && on(val); break;
      case 'w:highlight': result.highlight = !!val && val !== 'none'; break;
      case 'w:shd': if (prop.attributes['w:fill']?.toLowerCase() === 'ffff00') result.highlight = true; break;
      case 'w:vanish': case 'w:webHidden': result.hidden = on(val); break;
      case 'w:vertAlign': result.script = val === 'superscript' ? 'sup' : val === 'subscript' ? 'sub' : undefined; break;
      case 'w:rFonts':
        if (/^(?:consolas|courier(?: new)?|menlo|monaco|(?:jetbrains|liberation|dejavu sans) mono)$/i.test(prop.attributes['w:ascii'] ?? '')) result.code = true;
        break;
    }
  }
  return result;
}

function roleOf(name: string): Paragraph['role'] {
  if (/^(title|titulo|titre|titel|titolo|заголовок|标题)$/.test(name)) return 'title';
  if (/^(author|autor|auteur)$/.test(name)) return 'author';
  if (/^(date|fecha|datum)$/.test(name)) return 'date';
  if (/^(sourcecode|codeblock|preformattedtext|htmlpreformatted|code)$/.test(name)) return 'code';
  if (/^(imagecaption|caption|leyenda)$/.test(name)) return 'caption';
  if (/^toc(?:heading|\d+)$/.test(name)) return 'toc';
  if (name === 'horizontalrule') return 'rule';
}

function heading(name: string): number | undefined {
  const match = /^(?:heading|titulo|encabezado|titre|uberschrift|kop|titolo|rubrik|заголовок|标题|見出し|제목)([1-9])$/u.exec(name);
  if (match) return Math.min(Number(match[1]), 6);
}

/** Style names are also present in Word's RTF interchange format. */
export function namedStyle(name: string) {
  const key = normalized(name);
  const language = /^Source Code \(([\w.+-]+)\)$/i.exec(name)?.[1];
  return {
    level: heading(key),
    role: language ? 'code' as const : roleOf(key),
    quote: /^(?:quote|intensequote|blocktext|blockquote|cita|citaintensa|zitat|citation)$/.test(key),
    language,
  };
}

/** Resolve style inheritance, direct overrides, localized heading names and the two levels of Word numbering. */
export class Styles {
  readonly #byId = new Map<string, Element>();
  readonly #abstract = new Map<string, Element>();
  readonly #nums = new Map<string, Element>();
  readonly #cache = new Map<string, Element[]>();

  constructor(styles?: Element, numbering?: Element) {
    for (const node of named(styles, 'w:style')) this.#byId.set(node.attributes['w:styleId']!, node);
    for (const node of named(numbering, 'w:abstractNum')) this.#abstract.set(node.attributes['w:abstractNumId']!, node);
    for (const node of named(numbering, 'w:num')) this.#nums.set(node.attributes['w:numId']!, node);
  }

  #chain(id: string | undefined): Element[] {
    if (!id) return [];
    const chain = this.#cache.get(id);
    if (chain) return chain;
    const result: Element[] = [];
    let item = this.#byId.get(id);
    while (item && result.length < 24 && !result.includes(item)) {
      result.unshift(item);
      item = this.#byId.get(value(item, 'basedOn') ?? '');
    }
    this.#cache.set(id, result);
    return result;
  }

  run(props: Element | undefined, inherited: RunStyle): RunStyle {
    if (!props) return inherited;
    const id = value(props, 'rStyle');
    for (const style of this.#chain(id)) inherited = apply(child(style, 'w:rPr'), inherited);
    const result = apply(props, inherited);
    if (/^(?:verbatimchar|code|codechar|htmlcode|sourcecode)$/i.test(normalized(id))) result.code = true;
    return result;
  }

  paragraph(props?: Element): Paragraph {
    const id = value(props, 'pStyle');
    const chain = this.#chain(id);
    const names = [normalized(id), ...chain.map((s) => normalized(value(s, 'name'))).reverse()];
    const options = [props, ...chain.map((s) => child(s, 'w:pPr')).reverse()];
    const boundary = options.map((p) => child(p, 'w:pageBreakBefore')).find(Boolean);
    const outline = options.map((e) => value(e, 'outlineLvl')).find((v) => v !== undefined);
    const level = outline !== undefined && Number(outline) < 9 ? Math.min(Number(outline) + 1, 6) : names.map(heading).find(Boolean);
    const role = names.map(roleOf).find(Boolean);
    const language = role === 'code' ? /^Source Code \(([\w.+-]+)\)$/i.exec(value(chain.at(-1), 'name') ?? '')?.[1] : undefined;
    const quote = names.some((n) => namedStyle(n).quote);
    const list = this.#list(options, names);
    const ind = options.map((p) => child(p, 'w:ind')).find(Boolean)?.attributes;
    const indent = Number(ind?.['w:start'] ?? ind?.['w:left'] ?? 0);
    let style: RunStyle = {};
    for (const item of chain) style = apply(child(item, 'w:rPr'), style);
    // Headings, quotes and captions already have a semantic marker, so do not bake the template's font into them.
    if (level || quote || role || names.includes('tableheading')) style = { hidden: style.hidden };
    return { level, quote, role, list, style, language, indent, pageBefore: !!boundary && on(boundary.attributes['w:val']) };
  }

  #list(options: (Element | undefined)[], names: string[]): ListStyle | undefined {
    const specs = options.map((e) => child(e, 'w:numPr'));
    const id = specs.map((s) => value(s, 'numId')).find(Boolean);
    if (id === '0') return;
    if (!id) {
      const continuation = names.map((name) => /^listcontinue([1-9])?$/.exec(name)).find(Boolean);
      if (continuation) return { id: '', depth: Number(continuation[1] ?? 1) - 1, continuation: true };
      const match = names.map((name) => /^(listbullet|listnumber|listabala|listanumerica)([1-9])?$/.exec(name)).find(Boolean);
      if (match) return { id: match[1]!, depth: Number(match[2] ?? 1) - 1, start: /num/.test(match[1]!) ? 1 : undefined };
      return;
    }
    const num = this.#nums.get(id);
    const family = value(num, 'abstractNumId');
    const abstract = this.#abstract.get(family ?? '');
    const depth = Number(specs.map((s) => value(s, 'ilvl')).find(Boolean) ?? 0);
    const at = (n: Element) => Number(n.attributes['w:ilvl'] ?? 0) === depth;
    const override = named(num, 'w:lvlOverride').find(at);
    const lvl = child(override, 'w:lvl') ?? named(abstract, 'w:lvl').find(at);
    const format = value(lvl, 'numFmt') ?? 'bullet';
    const marker = value(lvl, 'lvlText')?.trim();
    // Writer can encode a blank Symbol-font bullet as its private-use space.
    if (format === 'none' || marker === '' || format === 'bullet' && marker === '\uf020') return { id, depth, continuation: true };
    if (format === 'bullet' && marker && /^[☐☑☒✅✔]$/u.test(marker)) return { id: 'tasks', depth, checked: marker !== '☐' };
    const start = Number(value(override, 'startOverride') ?? value(lvl, 'start') ?? 1);
    return { id, depth, family, restart: !!override,
      start: format === 'bullet' ? undefined : Number.isSafeInteger(start) && start >= 0 && start < 1e9 ? start : 1 };
  }
}
