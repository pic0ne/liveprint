import { format, getFormatDateInfo, getFormatFromId } from 'numfmt';
import type { Inline, Style } from '../rich';
import { XLSX } from '../detect';
import { check, MiB } from '../limits';
import { decodeXml, mainLimit, officeDocument, related, relatedLimit, relationships } from '../opc';
import { child, COMPLEX, content, type Element, MAX_BODY_NODES, named, parseXml } from '../tree';
import type { Archive } from '../zip';
import { COLUMNS, nameOf, rangeOf, ROWS } from './range';
import { type Cell, Sheet, type Workbook } from './sheet';

const invalid = 'This Excel workbook or sheet is incomplete or damaged.';
const yes = (s?: string) => s === '1' || s === 'true';
const no = (s?: string) => s === '0' || s === 'false';
const text = (value: string) => value.replace(/_x([0-9a-f]{4})_/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');

function fontStyle(props: Element | undefined): Style | undefined {
  if (!props) return;
  const style: Style = {};
  for (const [key, name] of [['bold', 'b'], ['italic', 'i'], ['strike', 'strike'], ['underline', 'u']] as const) {
    const prop = child(props, 'x:' + name);
    if (prop && !no(prop.attributes.val) && prop.attributes.val !== 'none') style[key] = true;
  }
  const align = child(props, 'x:vertAlign')?.attributes.val;
  if (align === 'superscript') style.script = 'sup';
  if (align === 'subscript') style.script = 'sub';
  if (Object.keys(style).length) return style;
}

/** Use the actual runs. Phonetic annotations, author names and XML extensions are not cell text. */
function stringValue(item?: Element): Pick<Cell, 'text' | 'rich'> {
  const runs: Inline[] = [];
  let styled = false, value = '';
  for (const n of item?.children ?? []) {
    if (n.name !== 'x:t' && n.name !== 'x:r') continue;
    const s = text(content(n.name === 'x:t' ? n : child(n, 'x:t')));
    if (!s) continue;
    const style = fontStyle(child(n, 'x:rPr'));
    if (style) styled = true;
    value += s;
    runs.push({ text: s.replace(/\t/g, ' '), ...style });
  }
  return { text: value, rich: styled ? runs : undefined };
}

function formats(styles: Element | undefined, oldCalendar: boolean) {
  const codes = new Map<number, string>();
  for (const { attributes: a } of named(child(styles, 'x:numFmts'), 'x:numFmt')) {
    if (a.formatCode === undefined) continue;
    check(codes.size < 4096 && a.formatCode.length <= 256, COMPLEX);
    // Modern Spanish uses the same date and decimal symbols as the traditional Spanish LCID.
    codes.set(Number(a.numFmtId), a.formatCode.replace(/-0?c0a\]/gi, '-40A]'));
  }
  const parents = named(child(styles, 'x:cellStyleXfs'), 'x:xf');
  const xfs = named(child(styles, 'x:cellXfs'), 'x:xf');
  const fonts = named(child(styles, 'x:fonts'), 'x:font').map(fontStyle);
  const cellFonts = xfs.map(({ attributes: xf }) => {
    const parent = parents[Number(xf.xfId)]?.attributes.fontId;
    return fonts[Number(no(xf.applyFont) ? parent : xf.fontId ?? parent)];
  });
  const stylesByIndex = xfs.map(({ attributes: xf }) => {
    const parent = parents[Number(xf.xfId)]?.attributes.numFmtId;
    return Number((no(xf.applyNumberFormat) ? parent : xf.numFmtId ?? parent) ?? 0);
  });
  const calendar = new Map<string, boolean>();
  function display(value: string, style: number, numeric: boolean): Cell {
    const id = stylesByIndex[style] ?? 0;
    const pattern = codes.get(id) ?? (id >= 0 && id <= 58 ? getFormatFromId(id) : undefined);
    const plain = { text: value, numeric };
    if (pattern === undefined) return { ...plain, approximate: true };
    if (!pattern) return { text: '' };
    if (!numeric && !/[;@]/.test(pattern)) return plain;
    if (pattern === ';;;') return { text: '' };
    if (pattern === 'General' || pattern === '@') return plain;
    try {
      let number = Number(value);
      if (numeric && !Number.isFinite(number)) return { ...plain, approximate: true };
      if (numeric && oldCalendar) {
        if (!calendar.has(pattern)) calendar.set(pattern, /^date/.test(getFormatDateInfo(pattern).type));
        // Excel's two serial origins differ by 1462 days. Never shift elapsed hours or pure times.
        if (calendar.get(pattern)) number += 1462;
      }
      const result = format(pattern, numeric ? number : value, { dateErrorThrows: true }).trim();
      return { text: result, numeric };
    } catch {
      return { ...plain, approximate: true };
    }
  }
  return (value: string, index: number, numeric: boolean): Cell => {
    const result = display(value, index, numeric);
    result.style = cellFonts[index];
    const align = child(xfs[index], 'x:alignment')?.attributes.horizontal;
    if (align === 'left' || align === 'center' || align === 'right') result.align = align;
    return result;
  };
}

function valueOf(cell: Element, strings: Cell[], style: number, display: ReturnType<typeof formats>): Cell {
  const type = cell.attributes.t ?? 'n';
  const formula = !!child(cell, 'x:f');
  const raw = content(child(cell, 'x:v'));
  if (!raw && type !== 'inlineStr') {
    // Never use the formula itself as a fallback. It can contain private text or references to other files.
    return formula && type !== 'str' ? { text: '—', formula: 'missing', numeric: true } : { text: '' };
  }
  let value: string, original: Cell | undefined;
  switch (type) {
    case 's':
      check(/^\d+$/.test(raw) && strings[Number(raw)] !== undefined, invalid);
      original = strings[Number(raw)]!;
      value = original.text;
      break;
    case 'inlineStr': original = stringValue(child(cell, 'x:is')); value = original.text; break;
    case 'b': value = yes(raw) ? 'TRUE' : 'FALSE'; break;
    case 'd': value = raw.replace(/T00:00:00(?:\.0+)?Z?$/, ''); break;
    default: value = text(raw);
  }
  const result = display(value, style, type === 'n');
  if (original?.rich && result.text === original.text && !formula) result.rich = original.rich;
  if (formula) result.formula = 'cached';
  return result;
}

async function tables(zip: Archive, path: string, root: Element, sheet: Sheet) {
  const list = named(child(root, 'x:tableParts'), 'x:tablePart');
  if (!list.length) return;
  check(list.length <= 128, COMPLEX);
  const rels = await relationships(zip, path);
  let read = 0;
  for (const item of list) {
    const part = rels.get(item.attributes['r:id'] ?? '');
    if (!part || part.type !== 'table' || part.external || !zip.has(part.target)) continue;
    const data = await zip.read(part.target, MiB);
    check((read += data.length) <= relatedLimit, COMPLEX);
    const table = parseXml(decodeXml(data));
    const box = rangeOf(table.attributes.ref);
    if (!box || table.name !== 'x:table') continue;
    const name = table.attributes.displayName ?? table.attributes.name;
    if (name) sheet.tables.push({ name: name.slice(0, 100), range: nameOf(box), header: table.attributes.headerRowCount !== '0' });
  }
}

async function worksheet(zip: Archive, path: string, strings: Cell[], display: ReturnType<typeof formats>) {
  const root = parseXml(decodeXml(await zip.read(path, mainLimit)), MAX_BODY_NODES);
  const data = child(root, 'x:sheetData');
  check(root.name === 'x:worksheet' && data, invalid);
  const sheet = new Sheet();
  sheet.filter = rangeOf(child(root, 'x:autoFilter')?.attributes.ref);
  const columns = new Uint32Array(COLUMNS + 1);
  let styled = 0;
  for (const { attributes: a } of named(child(root, 'x:cols'), 'x:col')) {
    const min = Number(a.min), max = Number(a.max);
    check(Number.isInteger(min) && Number.isInteger(max) && min >= 1 && max <= COLUMNS && min <= max, invalid);
    if (yes(a.hidden) || Number(a.width) === 0) sheet.hiddenColumns.add(min, max);
    if (a.style) {
      check((styled += max - min + 1) <= 8 * COLUMNS, COMPLEX);
      columns.fill(Number(a.style), min, max + 1);
    }
  }
  let row = 0, size = 0;
  const defaultHidden = yes(child(root, 'x:sheetFormatPr')?.attributes.zeroHeight);
  for (const line of named(data, 'x:row')) {
    const a = line.attributes;
    const next = a.r === undefined ? row + 1 : Number(a.r);
    check(Number.isInteger(next) && next > row && next <= ROWS, invalid);
    if (defaultHidden && next > row + 1) sheet.hiddenRows.add(row + 1, next - 1);
    row = next;
    if (yes(a.hidden) || Number(a.ht) === 0 || (defaultHidden && a.hidden === undefined && !a.ht)) {
      sheet.hiddenRows.add(row, row);
      continue;
    }
    let col = 0;
    for (const cell of named(line, 'x:c')) {
      const ref = cell.attributes.r;
      const at = ref === undefined ? { top: row, left: col + 1 } : rangeOf(ref);
      check(at && at.top === row && at.left > col && at.left <= COLUMNS && !ref?.includes(':'), invalid);
      col = at.left;
      if (sheet.hiddenColumns.first(col) !== col) continue;
      const s = Number(cell.attributes.s ?? a.s ?? columns[col]);
      const value = valueOf(cell, strings, s, display);
      check((size += value.text.length) <= mainLimit, COMPLEX);
      sheet.put(row, col, value);
    }
  }
  if (defaultHidden && row < ROWS) sheet.hiddenRows.add(row + 1, ROWS);
  for (const item of named(child(root, 'x:mergeCells'), 'x:mergeCell')) {
    const box = rangeOf(item.attributes.ref);
    if (box) sheet.merges.push(box);
  }
  await tables(zip, path, root, sheet);
  if (child(root, 'x:drawing') || child(root, 'x:legacyDrawing')) sheet.notes.add('Pictures, charts and notes stay in the original.');
  return sheet;
}

export async function xlsx(zip: Archive, registered?: Awaited<ReturnType<typeof officeDocument>>): Promise<Workbook> {
  const { type, path } = registered ?? await officeDocument(zip);
  check(type === XLSX + '.main+xml', invalid);
  const root = parseXml(decodeXml(await zip.read(path, relatedLimit)));
  check(root.name === 'x:workbook', invalid);
  const rels = await relationships(zip, path);
  const sheets: { name: string; path: string }[] = [];
  for (const { attributes: a } of named(child(root, 'x:sheets'), 'x:sheet')) {
    if (a.state !== undefined && a.state !== 'visible') continue;
    const part = rels.get(a['r:id'] ?? '');
    if (!part || part.type !== 'worksheet' || part.external || !zip.has(part.target)) continue;
    check(sheets.length < 512, COMPLEX);
    sheets.push({ name: text(a.name ?? 'Sheet').slice(0, 100), path: part.target });
  }
  check(sheets.length, 'This workbook has no readable visible sheets.');
  const shared = related(rels, 'sharedStrings');
  const styles = related(rels, 'styles');
  const strings = shared ? named(parseXml(decodeXml(await zip.read(shared, mainLimit)), MAX_BODY_NODES), 'x:si').map(stringValue) : [];
  const display = formats(styles ? parseXml(decodeXml(await zip.read(styles, relatedLimit))) : undefined,
    yes(child(root, 'x:workbookPr')?.attributes.date1904));
  return {
    format: 'XLSX', names: sheets.map((s) => s.name),
    async load(index) {
      const sheet = sheets[index];
      check(sheet, invalid);
      return worksheet(zip, sheet.path, strings, display);
    },
  };
}
