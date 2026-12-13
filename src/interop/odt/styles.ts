import type { PageSettings } from '../../settings';
import { alignment } from '../convert';
import { check } from '../limits';
import type { Placement } from '../placement';
import type { Alignment, Style } from '../rich';
import { child, type Element, first, named } from '../tree';

const pointsPer = { in: 72, cm: 72 / 2.54, mm: 72 / 25.4, pt: 1, pc: 12, px: 0.75 };
export function points(length?: string): number {
  const match = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(in|cm|mm|pt|pc|px)$/.exec(length ?? '');
  return match ? Number(match[1]) * pointsPer[match[2] as keyof typeof pointsPer] : NaN;
}

export function pageSettings(styles?: Element): PageSettings | undefined {
  const pages = named(child(styles, 'office:automatic-styles'), 'style:page-layout');
  const active = first(styles, 'style:master-page')?.attributes['style:page-layout-name'];
  const page = pages.find((item) => item.attributes['style:name'] === active) ?? pages[0];
  const props = child(page, 'style:page-layout-properties')?.attributes;
  if (!props) return;
  const width = Math.min(points(props['fo:page-width']), points(props['fo:page-height']));
  if (!Number.isFinite(width)) return;
  const margin = points(props['fo:margin-left'] ?? props['fo:margin']) * 25.4 / 72;
  return { paper: Math.abs(width - 612) < 6 ? 'us-letter' : 'a4', margins: margin < 21 ? 'narrow' : margin > 30 ? 'wide' : 'normal', theme: 'book' };
}

interface Applied {
  master?: string;
  role?: 'title' | 'author' | 'date' | 'quote' | 'code' | 'rule';
  language?: string;
  level?: number;
  align?: Alignment;
  pageBefore?: boolean;
  pageAfter?: boolean;
  hidden?: boolean;
  inline: Style;
}

const nameOf = (name: string) => name.replace(/_([a-f0-9]{2})_/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16))).replaceAll('_', ' ').trim().toLowerCase();

/** Style ids are scoped to a family. Writer frequently assigns an automatic style whose *parent* carries the role. */
export class Styles {
  readonly #styles = new Map<string, Element>();
  readonly #lists = new Map<string, Element>();
  readonly #applied = new Map<string, Applied>();

  constructor(styles: Element | undefined, document: Element) {
    for (const owner of [child(styles, 'office:styles'), child(styles, 'office:automatic-styles'), child(document, 'office:automatic-styles')]) {
      for (const n of owner?.children ?? []) {
        const name = n.attributes['style:name'];
        if (!name) continue;
        if (n.name === 'text:list-style') this.#lists.set(name, n);
        if (n.name === 'style:style') this.#styles.set(n.attributes['style:family'] + ':' + name, n);
      }
    }
  }

  /** ODF clip values are physical distances from top, right, bottom and left of the original. */
  placement(frame: Element): Placement {
    let name = frame.attributes['draw:style-name'];
    let clip: string | undefined, mirror: string | undefined;
    for (let i = 0; name && i < 24; i++) {
      const style = this.#styles.get('graphic:' + name);
      const attrs = child(style, 'style:graphic-properties')?.attributes;
      clip ??= attrs?.['fo:clip'];
      mirror ??= attrs?.['style:mirror'];
      name = style?.attributes['style:parent-style-name'];
    }
    const transform = frame.attributes['draw:transform'] ?? '';
    const angle = /rotate\s*\(\s*([^\s)]+)/.exec(transform)?.[1];
    const placement: Placement = {
      width: points(frame.attributes['svg:width']), height: points(frame.attributes['svg:height']),
      angle: -Number(angle ?? 0),
      flipX: mirror?.includes('horizontal'), flipY: mirror?.includes('vertical'),
    };
    if (clip && clip !== 'auto') {
      const values = /^rect\s*\(([^)]+)\)/.exec(clip)?.[1]?.trim().split(/[,\s]+/).map((v) => v === 'auto' || v === '0' ? 0 : points(v));
      check(values?.length === 4 && values.every(Number.isFinite), 'Invalid frame clipping.');
      placement.crop = [values[3]!, values[0]!, values[1]!, values[2]!];
      placement.cropInPoints = true;
    }
    return placement;
  }

  resolve(n: Element, family = 'paragraph'): Applied {
    let name = (family === 'table' || family === 'table-cell' ? n.attributes['table:style-name'] : n.attributes['text:style-name']) ?? '';
    const key = family + ':' + name;
    const known = this.#applied.get(key);
    if (known) return known;
    const chain = [];
    for (let i = 0; name && i < 24; i++) {
      const style = this.#styles.get(family + ':' + name);
      chain.unshift({ name: nameOf(style?.attributes['style:display-name'] ?? name), style });
      name = style?.attributes['style:parent-style-name'] ?? '';
    }
    const result: Applied = { inline: {} };
    for (const { name, style } of chain) {
      const p = child(style, 'style:paragraph-properties')?.attributes;
      const t = child(style, 'style:text-properties')?.attributes;
      const fmt = result.inline;
      if (style?.attributes['style:master-page-name']) result.master = style.attributes['style:master-page-name'];
      const code = /^(?:preformatted text|source code|code block|code)(?: \(([\w.+-]+)\))?$/.exec(name);
      if (family === 'paragraph') {
        if (p?.['fo:break-before']) result.pageBefore = p['fo:break-before'] === 'page';
        if (p?.['fo:break-after']) result.pageAfter = p['fo:break-after'] === 'page';
        if (name === 'title' || name === 'author' || name === 'date') result.role = name;
        if (/^(?:quote|block text|quotations?|block quotation)$/.test(name)) result.role = 'quote';
        if (name === 'horizontal line' || name === 'horizontal rule') result.role = 'rule';
        if (code) {
          result.role = 'code';
          result.language = code[1];
        }
        const level = Number(style?.attributes['style:default-outline-level'] ?? /^heading\s*(\d+)$/.exec(name)?.[1]);
        if (level > 0) result.level = Math.min(level, 6);
        result.align = alignment(p?.['fo:text-align']) ?? result.align;
      } else {
        if (/^(?:source text|inline code|code|code char|verbatim char)$/.test(name)) fmt.code = true;
        if (/^(?:strong|strong emphasis)$/.test(name)) fmt.bold = true;
        if (name === 'emphasis') fmt.italic = true;
      }
      if (!t) continue;
      if (t['text:display']) result.hidden = t['text:display'] === 'none';
      if (t['fo:font-weight']) fmt.bold = /^(bold|[6-9]00)$/.test(t['fo:font-weight']);
      if (t['fo:font-style']) fmt.italic = /italic|oblique/.test(t['fo:font-style']);
      if (t['style:text-line-through-style']) fmt.strike = t['style:text-line-through-style'] !== 'none';
      if (t['style:text-underline-style']) fmt.underline = t['style:text-underline-style'] !== 'none';
      if (t['fo:background-color']) fmt.highlight = t['fo:background-color'].toLowerCase() === '#ffff00';
      const pos = t['style:text-position'];
      if (pos) fmt.script = /^(sub|-)/.test(pos) ? 'sub' : /^(super|[1-9])/.test(pos) ? 'sup' : undefined;
    }
    this.#applied.set(key, result);
    return result;
  }

  /** null means an explicit bullet, which overrides even a spurious start value from a Word import. */
  numbering(id: string, depth: number): number | null | undefined {
    const list = this.#lists.get(id);
    const style = list?.children.find((node) => Number(node.attributes['text:level']) === depth)
      ?? list?.children.find((node) => node.name.startsWith('text:list-level-style-'));
    if (style?.name === 'text:list-level-style-bullet' || style?.name === 'text:list-level-style-image') return null;
    if (style?.name === 'text:list-level-style-number') return start(style.attributes['text:start-value']) ?? 1;
  }
}

export const start = (value?: string) => value && /^\d{1,8}$/.test(value) ? Number(value) : undefined;
