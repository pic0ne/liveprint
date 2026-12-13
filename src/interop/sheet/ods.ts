import { ODS } from '../detect';
import { check, MiB } from '../limits';
import type { OdfParts } from '../odf';
import { Styles } from '../odt/styles';
import type { Inline, Style } from '../rich';
import { child, COMPLEX, type Element, first, named } from '../tree';
import { COLUMNS, nameOf, rangeOf, ROWS } from './range';
import { type Cell, Sheet, type Workbook } from './sheet';

const invalid = 'This is not a readable OpenDocument spreadsheet.';
const off = (s?: string) => s === 'false' || s === '0';
const zero = (s?: string) => !!s && /^0+(?:\.0+)?(?:mm|cm|in|pt|pc|px)?$/.test(s);
function count(s: string | undefined, max: number) {
  const n = Number(s ?? 1);
  check(Number.isSafeInteger(n) && n > 0 && n <= max, COMPLEX);
  return n;
}

/** Table visibility is a style in Calc. Repeated blank rows and columns are common even in tiny files. */
function visibility(parts: OdfParts) {
  const styles = new Map<string, Element>();
  for (const root of new Set([parts.styles, parts.document])) {
    for (const parent of [child(root, 'office:styles'), child(root, 'office:automatic-styles')]) {
      for (const style of named(parent, 'style:style')) {
        const a = style.attributes;
        if (a['style:name']) styles.set(a['style:family'] + '/' + a['style:name'], style);
      }
    }
  }
  return (node: Element, family: string) => {
    const attrs = node.attributes;
    if (off(attrs['table:display']) || ['collapse', 'filter'].includes(attrs['table:visibility'] ?? '')) return true;
    let key = attrs['table:style-name'] ?? attrs['text:style-name'];
    for (let i = 0; key; i++) {
      check(i < 32, COMPLEX);
      const style = styles.get(family + '/' + key);
      if (!style) return false;
      const props = child(style, 'style:' + family + '-properties')?.attributes;
      if (props) {
        if (off(props['table:display']) || zero(props['style:column-width']) || zero(props['style:row-height'])) return true;
        if (props['table:display'] === 'true') return false;
      }
      if (child(style, 'style:text-properties')?.attributes['text:display'] === 'none') return true;
      key = style.attributes['style:parent-style-name'];
    }
    return false;
  };
}

type Hidden = ReturnType<typeof visibility>;
function readValue(cell: Element, hidden: Hidden, styles: Styles): Cell {
  const a = cell.attributes;
  const type = a['office:value-type'];
  const formula = !!a['table:formula'];
  const paragraphs = named(cell, 'text:p');
  // Even an empty display paragraph takes precedence. Its raw value may be intentionally hidden by a format.
  let text = '';
  let rich: Inline[] | undefined;
  if (paragraphs.length) {
    const runs: Inline[] = [];
    let styled = false;
    function append(value: string, style: Style = {}) {
      if (!value) return;
      text += value;
      check(text.length <= 100_000, COMPLEX);
      if (Object.keys(style).length) styled = true;
      runs.push({ text: value.replace(/\t/g, ' '), ...style });
    }
    function visibleText(parent: Element, style: Style) {
      for (const n of parent.children) {
        if (n.name === '#text') append(n.value ?? '', style);
        else if (n.name === 'text:s') append(' '.repeat(count(n.attributes['text:c'], 4096)), style);
        else if (n.name === 'text:line-break' || n.name === 'text:tab') append('\n');
        else if (['text:span', 'text:a', 'text:date', 'text:time', 'text:ruby-base'].includes(n.name) && !hidden(n, 'text')) {
          visibleText(n, { ...style, ...styles.resolve(n, 'text').inline });
        }
      }
    }
    for (const p of paragraphs) {
      if (hidden(p, 'paragraph')) continue;
      if (text) append('\n');
      visibleText(p, {});
    }
    if (styled && !formula) rich = runs;
  } else {
    const value = a['office:value'];
    if (type === 'string') text = a['office:string-value'] ?? '';
    else if (type === 'boolean') text = a['office:boolean-value']?.toUpperCase() ?? '';
    else if (type === 'date') text = a['office:date-value'] ?? '';
    else if (type === 'time') text = a['office:time-value'] ?? '';
    else if (value !== undefined) {
      text = type === 'percentage' && Number.isFinite(Number(value)) ? Number((Number(value) * 100).toPrecision(12)) + '%' :
        type === 'currency' ? [a['office:currency'], value].filter(Boolean).join(' ') : value;
    }
  }
  const numeric = !!type && ['currency', 'float', 'percentage', 'date', 'time'].includes(type);
  if (!paragraphs.length && !text && formula) return { text: '—', formula: 'missing', numeric: true };
  const fmt = styles.resolve(cell, 'table-cell').inline;
  return { text, rich, style: Object.keys(fmt).length ? fmt : undefined, numeric,
    formula: formula ? 'cached' : undefined, approximate: !paragraphs.length && numeric };
}

/** Resolve only local named data ranges, never a named expression or an external data source. */
function dataRanges(body: Element) {
  const byName = new Map<string, Sheet['tables']>();
  const address = /^\$?(?:'((?:[^']|'')+)'|([^'.:$]+))?\.(\$?[A-Za-z]{1,3}\$?\d{1,7})$/;
  for (const range of named(child(body, 'table:database-ranges'), 'table:database-range')) {
    const a = range.attributes;
    const target = a['table:target-range-address'], name = a['table:name'];
    if (!name || !target || target.length > 512) continue;
    const [start, end, extra] = target.split(':');
    if (!start || !end || extra !== undefined) continue;
    const from = address.exec(start), to = address.exec(end);
    if (!from || !to) continue;
    const sheet = from[1]?.replaceAll("''", "'") ?? from[2];
    const other = to[1]?.replaceAll("''", "'") ?? to[2];
    const box = rangeOf(from[3] + ':' + to[3]);
    if (!sheet || !box || other && sheet !== other) continue;
    const list = byName.get(sheet) ?? [];
    if (list.length < 128) list.push({ name: name.slice(0, 100), range: nameOf(box), header: !off(a['table:contains-header']) });
    byName.set(sheet, list);
  }
  return byName;
}

function worksheet(table: Element, hidden: Hidden, styles: Styles) {
  const sheet = new Sheet();
  let row = 1, col = 1, size = 0;
  function rows(parent: Element, skip = false) {
    for (const item of parent.children) {
      const a = item.attributes;
      if (item.name === 'table:table-column') {
        const repeat = count(a['table:number-columns-repeated'], COLUMNS);
        check(col + repeat - 1 <= COLUMNS, COMPLEX);
        if (skip || hidden(item, 'table-column')) sheet.hiddenColumns.add(col, col + repeat - 1);
        col += repeat;
      } else if (item.name === 'table:table-row') {
        const times = count(a['table:number-rows-repeated'], ROWS);
        check(row + times - 1 <= ROWS, COMPLEX);
        if (skip || hidden(item, 'table-row')) sheet.hiddenRows.add(row, row + times - 1);
        else {
          let at = 1;
          for (const cell of item.children) {
            if (cell.name !== 'table:table-cell' && cell.name !== 'table:covered-table-cell') continue;
            const attrs = cell.attributes;
            const n = count(attrs['table:number-columns-repeated'], COLUMNS);
            check(at + n - 1 <= COLUMNS, COMPLEX);
            if (cell.name === 'table:table-cell' && !hidden(cell, 'table-cell')) {
              const w = count(attrs['table:number-columns-spanned'], COLUMNS);
              const h = count(attrs['table:number-rows-spanned'], ROWS);
              if (w > 1 || h > 1) sheet.merges.push({ top: row, left: at, bottom: row + h - 1, right: at + w - 1 });
              const value = readValue(cell, hidden, styles);
              check((size += value.text.length) <= 12 * MiB, COMPLEX);
              sheet.put(row, at, value, times, n);
            }
            at += n;
          }
        }
        row += times;
      } else if (/^table:table-(?:header-)?(?:rows|columns|row-group|column-group)$/.test(item.name)) {
        rows(item, skip || off(a['table:display']));
      }
    }
  }
  rows(table);
  if (first(table, 'draw:frame') || first(table, 'office:annotation')) sheet.notes.add('Pictures, charts and notes stay in the original.');
  return sheet;
}

export function ods(parts: OdfParts): Workbook {
  const body = child(child(parts.document, 'office:body'), 'office:spreadsheet');
  check(body && parts.type === ODS, invalid);
  const hidden = visibility(parts);
  const sheets = named(body, 'table:table').filter((n) => !hidden(n, 'table'));
  check(sheets.length, 'This workbook has no readable visible sheets.');
  check(sheets.length <= 512, COMPLEX);
  const tables = dataRanges(body);
  return {
    format: parts.zip ? 'ODS' : 'FODS',
    names: sheets.map((n) => (n.attributes['table:name'] ?? 'Sheet').slice(0, 100)),
    async load(index) {
      const page = sheets[index];
      check(page, invalid);
      const sheet = worksheet(page, hidden, new Styles(parts.styles, parts.document));
      sheet.tables.push(...tables.get(page.attributes['table:name'] ?? '') ?? []);
      return sheet;
    },
  };
}
