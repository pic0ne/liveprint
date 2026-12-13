import type { PageSettings } from '../../settings';
import type { DocumentLocale } from '../language';
import { escape, W } from '../tree';

export const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function level(depth: number, ordered: boolean, continuation: boolean): string {
  const marker = continuation ? ' ' : ordered ? '%' + (depth + 1) + '.' : ['•', '◦', '▪'][depth % 3];
  const left = 400 * (depth + 1);
  return `<w:lvl w:ilvl="${depth}"><w:start w:val="1"/><w:numFmt w:val="${ordered ? 'decimal' : 'bullet'}"/>
<w:lvlText w:val="${marker}"/><w:lvlJc w:val="left"/>
<w:pPr><w:tabs><w:tab w:val="num" w:pos="${left}"/></w:tabs><w:ind w:left="${left}" w:hanging="360"/></w:pPr>
</w:lvl>`;
}

export function numbering(instances: string[], continuation: boolean): string {
  const formats = Array.from({ length: continuation ? 3 : 2 }, (_, id) => `<w:abstractNum w:abstractNumId="${id}">
<w:multiLevelType w:val="multilevel"/>${Array.from({ length: 9 }, (_, i) => level(i, id === 1, id === 2)).join('')}</w:abstractNum>`);
  return XML + `<w:numbering xmlns:w="${W}">${formats.join('')}${instances.join('')}</w:numbering>`;
}

const spacing = (before: number, after: number) => `<w:spacing w:before="${before}" w:after="${after}"/>`;
const size = (points: number) => `<w:sz w:val="${Math.round(2 * points)}"/><w:szCs w:val="${Math.round(2 * points)}"/>`;
const face = (font: string) => `<w:rFonts w:ascii="${font}" w:hAnsi="${font}"/>`;
const align = (pos: string) => `<w:jc w:val="${pos}"/>`;
const color = (hex: string) => `<w:color w:val="${hex}"/>`;
const bold = '<w:b/><w:bCs/>';
const keep = '<w:keepNext/><w:keepLines/>';
const mono = face('Courier New') + size(10);
const bar = (side: string) => `<w:pBdr><w:${side} w:val="single" w:sz="8" w:space="8" w:color="8995A1"/></w:pBdr>`;
const shade = '<w:shd w:val="clear" w:fill="F2F4F6"/>';

export function styles(settings: PageSettings, languages: Map<string, string>, locale?: DocumentLocale): string {
  const { theme } = settings;
  const modern = theme === 'modern', paper = theme === 'paper';
  const base = face(modern ? 'Arial' : 'Times New Roman');
  const lang = locale ? `<w:lang w:val="${locale.language}"${locale.asian ? ` w:eastAsia="${locale.language}"` :
    locale.complex ? ` w:bidi="${locale.language}"` : ''}/>` : '';
  function paragraph(id: string, label: string, p: string, r = '', parent = 'Normal'): string {
    return `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${escape(label)}"/>
<w:basedOn w:val="${parent}"/><w:next w:val="Normal"/><w:qFormat/><w:pPr>${p}</w:pPr><w:rPr>${r}</w:rPr></w:style>`;
  }
  function character(id: string, label: string, r: string): string {
    return `<w:style w:type="character" w:styleId="${id}"><w:name w:val="${label}"/><w:rPr>${r}</w:rPr></w:style>`;
  }
  const headings = [19, 15, 13, 12, 11, 11].map((pt, i) => paragraph('Heading' + (i + 1), 'heading ' + (i + 1),
    keep + spacing(i ? 240 : 360, 100) + `<w:outlineLvl w:val="${i}"/>`,
    base + bold + (i >= 4 ? '<w:i/>' : '') + color(modern ? '254562' : '1C2227') + size(pt)));
  const titleAlign = align(paper ? 'center' : 'left');
  return XML + `<w:styles xmlns:w="${W}">
<w:docDefaults><w:rPrDefault><w:rPr>${base}${size(11)}${lang}</w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:widowControl/><w:spacing w:after="140" w:line="284" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/></w:style>
${paragraph('Title', 'Title', keep + spacing(0, 160) + titleAlign, base + bold + size(paper ? 20 : 26))}
${paragraph('Author', 'Author', keep + spacing(0, 60) + titleAlign, size(12))}
${paragraph('Date', 'Date', spacing(0, 280) + titleAlign, color('4C5963') + size(11))}
${headings.join('')}
${paragraph('ListParagraph', 'List Paragraph', spacing(0, 60))}
${paragraph('Quote', 'Quote', bar('left') + spacing(80, 160) + '<w:ind w:left="420" w:right="240"/>', color('344253'))}
${paragraph('SourceCode', 'Source Code', shade + spacing(80, 120) + '<w:ind w:left="140" w:right="140"/>', mono)}
${[...languages].map(([lang, id]) => paragraph(id, 'Source Code (' + lang + ')', '', '', 'SourceCode')).join('')}
${paragraph('HorizontalRule', 'Horizontal Rule', bar('bottom') + spacing(0, 200))}
${paragraph('FootnoteText', 'footnote text', spacing(0, 40), size(9))}
${paragraph('TableText', 'Table Text', spacing(65, 65), size(10.5))}
${paragraph('TableHeading', 'Table Heading', spacing(65, 65), bold + size(10.5))}
${paragraph('TOCHeading', 'TOC Heading', keep + spacing(160, 80), bold + size(14))}
${character('Hyperlink', 'Hyperlink', color('174F91') + '<w:u w:val="single"/>')}
${character('FootnoteReference', 'footnote reference', '<w:vertAlign w:val="superscript"/>')}
${character('VerbatimChar', 'Verbatim Char', mono)}
</w:styles>`;
}
