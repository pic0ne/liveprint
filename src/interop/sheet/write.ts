import { rightToLeft } from '../../markdown/direction';
import type { Paper } from '../../settings';
import type { Bytes } from '../../protocol';
import { XLSX } from '../detect';
import { check, encode, MAX_INPUT } from '../limits';
import { CONTENT_TYPES, mainLimit } from '../opc';
import type { Alignment, Inline } from '../rich';
import { escape, MAX_BODY_NODES, R, REL, TYPES, withinNodeLimit, X } from '../tree';
import { archive } from '../zip';
import { column } from './address';
import { asText, type Decimal, numberOf, type SourceTable } from './export';

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const TOO_LARGE = 'This workbook would be too large to reopen. Export fewer tables or reduce their size.';
const BASE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
const rel = (id: string, type: string, path: string) => `<Relationship Id="${id}" Type="${R}/${type}" Target="${path}"/>`;
const rels = (entries: string) => XML + `<Relationships xmlns="${REL}">${entries}</Relationships>`;
const part = (path: string, type: string) => `<Override PartName="/${path}" ContentType="${type}+xml"/>`;

function literal(value: string) {
  // OOXML reserves _xHHHH_ sequences for escaped code units, even inside ordinary string values.
  const text = escape(value.replace(/_(?=x[0-9a-f]{4}_)/gi, '_x005F_'));
  // Excel needs xml:space at whitespace boundaries between styled runs. The
  // base schema omits it (MS-OI29500 section 18.4.12), so limit it to those boundaries.
  const space = /^[ \t\r\n]|[ \t\r\n]$/.test(value) ? ' xml:space="preserve"' : '';
  return `<t${space}>${text}</t>`;
}

function shared(cell: Inline[], value: string) {
  const runs = cell.map((run) => {
    const props = (run.code || 'math' in run ? '<rFont val="Courier New"/>' : '') +
      (run.bold ? '<b/>' : '') + (run.italic ? '<i/>' : '') + (run.strike ? '<strike/>' : '') +
      (run.underline ? '<u/>' : '') + (run.script ? `<vertAlign val="${run.script === 'sup' ? 'superscript' : 'subscript'}"/>` : '');
    return { props, text: asText(run) };
  });
  if (!runs.some(({ props }) => props)) return literal(value);
  return runs.map(({ props, text }) => `<r>${props ? '<rPr>' + props + '</rPr>' : ''}${literal(text)}</r>`).join('');
}

function index(map: Map<string, number>, key: string) {
  if (!map.has(key)) map.set(key, map.size);
  return map.get(key)!;
}

class Styles {
  #numbers = new Map<string, number>();
  #cells = new Map([['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>', 0]]);

  cell(header: boolean, alignment: Alignment | undefined, format?: string) {
    const id = format ? 164 + index(this.#numbers, format) : 49;
    const h = alignment ?? (format ? 'right' : 'left');
    return index(this.#cells, `<xf numFmtId="${id}" fontId="${header ? 1 : 0}" fillId="${header ? 2 : 0}" borderId="1" xfId="0"` +
      ` applyFont="1" applyFill="1" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="${h}"${h === 'center' ? '' : ' indent="1"'} vertical="center" wrapText="1"/></xf>`);
  }

  xml() {
    const formats = [...this.#numbers].map(([code, i]) => `<numFmt numFmtId="${164 + i}" formatCode="${code}"/>`).join('');
    return XML + `<styleSheet xmlns="${X}">` +
      (formats ? `<numFmts count="${this.#numbers.size}">${formats}</numFmts>` : '') +
      '<fonts count="2"><font><sz val="11"/><name val="Arial"/></font>' +
      '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Arial"/></font></fonts>' +
      '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FF253441"/><bgColor indexed="64"/></patternFill></fill></fills>' +
      '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
      '<border><left/><right/><top/><bottom style="thin"><color rgb="FFD7DFE4"/></bottom><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      `<cellXfs count="${this.#cells.size}">${[...this.#cells.keys()].join('')}</cellXfs>` +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
  }
}

function chars(text: string) {
  let n = 0;
  for (const c of text) n += /[\u2e80-\u9fff\uac00-\ud7ff\uff01-\uff60]|\p{Extended_Pictographic}/u.test(c) ? 2 : 1;
  return n;
}

/** All unconverted values use shared strings, never formulas, active hyperlinks,
 * external cell references, internal number formats from the source or macros. */
export function writeWorkbook(tables: SourceTable[], decimal: Decimal, paper: Paper = 'a4'): Bytes {
  check(tables.length && tables.length <= 512, 'Select one or more tables.');
  const files = new Map<string, Bytes>();
  let total = 0;
  function add(name: string, xml: string) {
    const bytes = encode(xml);
    total += bytes.length;
    check(bytes.length <= mainLimit && total <= MAX_INPUT && withinNodeLimit(xml, MAX_BODY_NODES), TOO_LARGE);
    files.set(name, bytes);
  }
  const styles = new Styles();
  const strings = new Map<string, number>();
  let sharedCount = 0;
  const worksheets: string[] = [], links: string[] = [], types: string[] = [];
  for (const [k, table] of tables.entries()) {
    const number = k + 1, path = `worksheets/sheet${number}.xml`;
    const columns = table.rows[0]!.length;
    check(columns > 0 && columns <= 16384, TOO_LARGE);
    const ref = `A1:${column(columns)}${table.rows.length}`;
    const widths = Array<number>(columns).fill(10);
    let populated = false;
    const data = table.rows.map((row, i) => row.map((cell, j) => {
      const value = cell.map(asText).join('');
      if (value.trim()) populated = true;
      check(value.length <= 32_767, `Table ${number}, cell ${column(j + 1)}${i + 1} exceeds Excel’s 32,767 character limit.`);
      const lines = value.split('\n').map(chars);
      const longest = Math.max(...lines);
      widths[j] = Math.max(widths[j]!, Math.min(50, Math.ceil(longest * 1.16) + (i ? 6 : 10)));
      const n = i ? numberOf(cell, decimal) : undefined;
      const style = styles.cell(!i, table.align?.[j], n?.format);
      const attrs = `r="${column(j + 1)}${i + 1}" s="${style}"`;
      if (!value) return { lines, xml: `<c ${attrs}/>` };
      if (n) return { lines, xml: `<c ${attrs}><v>${n.value}</v></c>` };
      sharedCount++;
      return { lines, xml: `<c ${attrs} t="s"><v>${index(strings, shared(cell, value))}</v></c>` };
    }));
    check(populated, `Table ${number} has no visible values. Fill in a cell or deselect this table.`);
    const rows = data.map((row, i) => {
      let count = 1;
      for (const [j, { lines }] of row.entries()) {
        const space = widths[j]! - (i ? 5 : 8);
        count = Math.max(count, lines.reduce((s, w) => s + Math.max(1, Math.ceil(w * 1.1 / space)), 0));
      }
      const height = Math.min(408, count * 16 + (i ? 5 : 10));
      return `<row r="${i + 1}" ht="${height}" customHeight="1">${row.map((c) => c.xml).join('')}</row>`;
    });
    const dir = rightToLeft(table.rows[0]!.flat().map(asText).join(' ')) ? ' rightToLeft="1"' : '';
    const cols = widths.map((w, j) => `<col min="${j + 1}" max="${j + 1}" width="${w}" customWidth="1"/>`).join('');
    const orientation = widths.reduce((a, b) => a + b) > 85 ? 'landscape' : 'portrait';
    add('xl/' + path, XML + `<worksheet xmlns="${X}"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="${ref}"/>` +
      `<sheetViews><sheetView workbookViewId="0"${dir}><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>` +
      '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>' +
      `<cols>${cols}</cols><sheetData>${rows.join('')}</sheetData><autoFilter ref="${ref}"/>` +
      '<pageMargins left="0.5" right="0.5" top="0.5" bottom="0.5" header="0.25" footer="0.25"/>' +
      `<pageSetup orientation="${orientation}" paperSize="${paper === 'a4' ? 9 : 1}" fitToWidth="1" fitToHeight="0"/></worksheet>`);
    types.push(part('xl/' + path, BASE + 'worksheet'));
    links.push(rel('s' + number, 'worksheet', path));
    worksheets.push(`<sheet name="Table ${number}" sheetId="${number}" r:id="s${number}"/>`);
  }
  add('xl/styles.xml', styles.xml());
  add('xl/sharedStrings.xml', XML + `<sst xmlns="${X}" count="${sharedCount}" uniqueCount="${strings.size}">` +
    [...strings.keys()].map((s) => '<si>' + s + '</si>').join('') + '</sst>');
  add('xl/workbook.xml', XML + `<workbook xmlns="${X}" xmlns:r="${R}"><bookViews><workbookView/></bookViews>` +
    '<sheets>' + worksheets.join('') + '</sheets></workbook>');
  add('_rels/.rels', rels(rel('book', 'officeDocument', 'xl/workbook.xml')));
  add('xl/_rels/workbook.xml.rels', rels(links.join('') + rel('style', 'styles', 'styles.xml') + rel('text', 'sharedStrings', 'sharedStrings.xml')));
  add(CONTENT_TYPES, XML + `<Types xmlns="${TYPES}">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' + part('xl/workbook.xml', XLSX + '.main') +
    part('xl/sharedStrings.xml', BASE + 'sharedStrings') + part('xl/styles.xml', BASE + 'styles') + types.join('') + '</Types>');
  return archive(files, 6);
}
