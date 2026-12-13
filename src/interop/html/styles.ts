import type { DefaultTreeAdapterTypes as Html } from 'parse5';
import { check, MiB } from '../limits';
import { COMPLEX, type Element } from '../tree';

type Properties = Record<string, string>;
const empty: Properties = Object.freeze(Object.create(null));
const computed = new WeakMap<Element, Properties>();
export const styles = (node: Element) => computed.get(node) ?? empty;

const accepted = new Set(('font-weight font-style font-family text-decoration text-decoration-line vertical-align ' +
  'page-break-before page-break-after break-before break-after background-color background mso-highlight ' +
  'display visibility opacity width height margin margin-left margin-top overflow overflow-x overflow-y ' +
  'object-fit object-position transform clip clip-path border-radius text-align mso-hide mso-list mso-element mso-outline-level ' +
  'mso-special-character white-space').split(' '));

function declarations(input: string): Properties {
  const values: Properties = Object.create(null);
  for (const pair of input.split(';')) {
    if (pair.length > 512) continue;
    const colon = pair.indexOf(':');
    if (colon < 1) continue;
    const name = pair.slice(0, colon).trim().toLowerCase();
    if (!accepted.has(name)) continue;
    const value = pair.slice(colon + 1).replace(/!important\s*$/i, '').trim().toLowerCase();
    if (value && (!/[(){}\\]/.test(value) || ['transform', 'clip', 'clip-path'].includes(name) ||
      /^background(?:-color)?$/.test(name) && /^rgb\([\d,\s]+\)$/.test(value))) values[name] = value;
  }
  return values;
}

/**
 * Office suites and ebooks move styles into class rules. Use inline styles and explicitly packaged sheets
 * only. Never hand a sheet to the browser or resolve @import, URLs, generated content or conditional rules.
 */
export type LocalStyles = (href: string) => Promise<string | undefined>;

export async function stylesheet(doc: Html.Node, load?: LocalStyles): Promise<(node: Element) => Properties> {
  const rules = new Map<string, { order: number; values: Properties }[]>();
  let order = 0, bytes = 0, matches = 0;

  function add(text: string): void {
    bytes += text.length;
    check(bytes <= 4 * MiB, COMPLEX);
    let at = 0, level = 0, selectors = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '/' && text[i + 1] === '*') {
        i = text.indexOf('*/', i + 2);
        if (i === -1) return;
        i++;
        if (!level) at = i + 1;
      } else if (ch === ';' && !level) at = i + 1;
      else if (ch === '{') {
        selectors = !level ? text.slice(at, i).replace(/^\s*<!--/, '') : '';
        level++;
        at = i + 1;
      } else if (ch === '}' && level) {
        level--;
        if (!level && selectors && !selectors.trimStart().startsWith('@')) {
          const values = declarations(text.slice(at, i));
          if (Object.keys(values).length) {
            for (const raw of selectors.split(',')) {
              const selector = raw.trim();
              const simple = /^([a-zA-Z][\w-]*)?([.#][\w-]+)?$/.exec(selector);
              if (!selector || !simple) continue;
              const key = (simple[1] ?? '').toLowerCase() + (simple[2] ?? '');
              const list = rules.get(key) ?? [];
              check(++order < 20_000, COMPLEX);
              list.push({ order, values });
              rules.set(key, list);
            }
          }
        }
        at = i + 1;
      }
    }
  }

  const sheets: Html.Element[] = [];
  function collect(n: Html.Node, depth: number): void {
    if (!('childNodes' in n)) return;
    check(depth < 100, COMPLEX);
    if ('tagName' in n && (n.tagName === 'style' || load && n.tagName === 'link')) {
      sheets.push(n);
    } else for (const item of n.childNodes) collect(item, depth + 1);
  }
  collect(doc, 0);
  for (const sheet of sheets) {
    const attr = (name: string) => sheet.attrs.find((a) => a.name === name)?.value;
    const media = attr('media');
    if (media && !/^(?:screen|all)$/i.test(media.trim())) continue;
    if (sheet.tagName === 'style') {
      for (const part of sheet.childNodes) if ('value' in part) add(part.value);
    } else if (load && attr('rel')?.trim().toLowerCase() === 'stylesheet' && attr('disabled') === undefined) {
      const href = attr('href');
      if (href && href.length <= 2048) {
        const css = await load(href);
        if (css) add(css);
      }
    }
  }

  return (node) => {
    const { name, attributes } = node;
    if (!rules.size && !attributes.style) return empty;
    const props: Properties = Object.create(null);
    const apply = (keys: string[]) => {
      const rows = keys.flatMap((key) => {
        const list = rules.get(key) ?? [];
        matches += list.length;
        check(matches <= 1_000_000, COMPLEX);
        return list;
      });
      for (const rule of rows.sort((a, b) => a.order - b.order)) Object.assign(props, rule.values);
    };
    if (rules.size) {
      apply([name]);
      if (attributes.class) {
        const ids = attributes.class.split(/\s+/).map((value) => '.' + value);
        check(ids.length < 256, COMPLEX);
        apply(ids);
        apply(ids.map((id) => name + id));
      }
      if (attributes.id) {
        const id = '#' + attributes.id;
        apply([id]);
        apply([name + id]);
      }
    }
    if (attributes.style) Object.assign(props, declarations(attributes.style));
    computed.set(node, props);
    return props;
  };
}
