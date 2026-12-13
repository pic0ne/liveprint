import { MARGIN_MM, type PageSettings } from '../../settings';
import type { DocumentLocale } from '../language';
import { escape, ODF } from '../tree';

export const XML = '<?xml version="1.0" encoding="UTF-8"?>';
const namespaces = Object.entries(ODF).map(([name, uri]) => `xmlns:${name}="${uri}"`).join(' ');
export const file = (kind: 'content' | 'styles' | 'meta', body: string) =>
  XML + `<office:document-${kind} ${namespaces} office:version="1.3">${body}</office:document-${kind}>`;

export function manifest(files: ReadonlyMap<string, string>): string {
  const members = [...files].map(([path, mime]) =>
    `<manifest:file-entry manifest:full-path="${escape(path)}" manifest:media-type="${escape(mime)}"${path === '/' ? ' manifest:version="1.3"' : ''}/>`);
  return XML + `<manifest:manifest xmlns:manifest="${ODF.manifest}" manifest:version="1.3">${members.join('')}</manifest:manifest>`;
}

const list = (ordered: boolean) => {
  const levels = Array.from({ length: 10 }, (_, i) => {
    const name = ordered ? 'number' : 'bullet';
    const mark = ordered ? 'style:num-format="1" style:num-suffix="."' : `text:bullet-char="${['•', '◦', '▪'][i % 3]}"`;
    return `<text:list-level-style-${name} text:level="${i + 1}" ${mark}>
<style:list-level-properties text:space-before="${i * 18}pt" text:min-label-width="18pt"/></text:list-level-style-${name}>`;
  });
  return `<text:list-style style:name="${ordered ? 'Numbered' : 'Bullets'}">${levels.join('')}</text:list-style>`;
};

const bold = 'fo:font-weight="bold" style:font-weight-asian="bold" style:font-weight-complex="bold"';
export const mono = 'fo:font-family="Courier New" style:font-family-generic="modern" style:font-pitch="fixed"';
const size = (n: number) => `fo:font-size="${n}pt" style:font-size-complex="${n}pt" style:font-size-asian="${n}pt"`;
const center = 'fo:text-align="center"';
const keep = 'fo:keep-with-next="always"';
const paragraph = (name: string, p = '', t = '', extra = '') =>
  `<style:style style:name="${name}" style:family="paragraph" ${extra}><style:paragraph-properties ${p}/><style:text-properties ${t}/></style:style>`;

function languageStyle(details?: DocumentLocale): string {
  if (!details) return '';
  const { language, locale, asian, complex } = details;
  const values = [['rfc-language-tag', language], ['language', locale.language]];
  if (locale.region?.length === 2) values.push(['country', locale.region]);
  if (locale.script) values.push(['script', locale.script]);
  const extra = asian ? 'asian' : complex ? 'complex' : undefined;
  return values.map(([key, value]) => {
    const prefix = key === 'rfc-language-tag' ? 'style' : 'fo';
    return ` ${prefix}:${key}="${value}"` + (extra ? ` style:${key}-${extra}="${value}"` : '');
  }).join('');
}

export function styles(settings: PageSettings, languages: ReadonlyMap<string, string>, locale?: DocumentLocale): string {
  const [width, height] = settings.paper === 'a4' ? [210, 297] : [215.9, 279.4];
  const margin = MARGIN_MM[settings.margins];
  const face = settings.theme === 'modern' ? 'Arial' : 'Times New Roman';
  const headings = [19, 16, 14, 12, 11, 11].map((s, i) => paragraph('Heading' + (i + 1),
    keep + ' fo:margin-top="10pt" fo:margin-bottom="5pt"', size(s) + ' ' + bold,
    `style:display-name="Heading ${i + 1}" style:default-outline-level="${i + 1}"`));
  const table = ['left', 'center', 'right'].flatMap((a) => ['Cell', 'Header'].map((role) =>
    paragraph(role + a, `fo:text-align="${a}" fo:margin-bottom="0pt"`, size(10.5) + (role === 'Header' ? ' ' + bold : ''))));
  return file('styles', `<office:styles>
<style:default-style style:family="paragraph">
<style:paragraph-properties fo:margin-bottom="5pt" fo:line-height="115%" fo:orphans="2" fo:widows="2"/>
<style:text-properties fo:font-family="${face}" ${size(11)} fo:color="#1e2732"${languageStyle(locale)}/></style:default-style>
${paragraph('Standard')}
${paragraph('Figure', center + ' fo:margin-top="6pt" fo:margin-bottom="6pt"')}
${paragraph('Title', center + ' ' + keep, size(23) + ' ' + bold)}
${paragraph('Author', center + ' ' + keep, size(12))}
${paragraph('Date', center, size(11) + ' fo:color="#4c5963"')}
${headings.join('')}
${paragraph('Quote', 'fo:margin-top="6pt" fo:margin-left="18pt" fo:margin-right="12pt" fo:padding-left="8pt" fo:border-left="1.5pt solid #788998"')}
${paragraph('Contents', keep + ' fo:margin-top="8pt"', size(13) + ' ' + bold)}
${paragraph('Code', 'fo:background-color="#f2f4f6" fo:padding="5pt"', mono + ' ' + size(10), 'style:display-name="Source Code"')}
${[...languages].map(([lang, id]) => paragraph(id, '', '', `style:display-name="Source Code (${escape(lang)})" style:parent-style-name="Code"`)).join('')}
${paragraph('HorizontalRule', 'fo:border-bottom="0.75pt solid #778899"', '', 'style:display-name="Horizontal Rule"')}
${paragraph('PageBreak', 'fo:break-after="page" fo:margin="0pt" fo:line-height="1pt"', 'fo:font-size="1pt"')}
${paragraph('Equation', center)}
${paragraph('List', 'fo:margin-bottom="3pt"')}
${paragraph('Footnote', 'fo:margin-bottom="2pt"', size(9))}
${table.join('')}
<style:style style:name="Link" style:family="text"><style:text-properties fo:color="#174f91" style:text-underline-style="solid"/></style:style>
<style:style style:name="Verbatim" style:family="text" style:display-name="Source Text"><style:text-properties ${mono}/></style:style>
<style:style style:name="NoteRef" style:family="text"><style:text-properties style:text-position="super 66%"/></style:style>
<text:notes-configuration text:note-class="footnote" text:citation-body-style-name="NoteRef" text:default-style-name="Footnote" style:num-format="1"/>
${list(false)}${list(true)}
</office:styles>
<office:automatic-styles><style:page-layout style:name="Page">
<style:page-layout-properties fo:page-width="${width}mm" fo:page-height="${height}mm" style:print-orientation="portrait"
fo:margin-left="${margin}mm" fo:margin-right="${margin}mm" fo:margin-top="${margin}mm" fo:margin-bottom="${margin}mm"/>
</style:page-layout></office:automatic-styles>
<office:master-styles><style:master-page style:name="Standard" style:page-layout-name="Page"/></office:master-styles>`);
}

export const automatic = `<style:style style:name="Inline" style:family="graphic"><style:graphic-properties style:vertical-rel="text" style:vertical-pos="middle"/></style:style>
<style:style style:name="Table" style:family="table"><style:table-properties table:align="margins" fo:margin-bottom="6pt"/></style:style>
<style:style style:name="Column" style:family="table-column"><style:table-column-properties style:rel-column-width="1*"/></style:style>
<style:style style:name="Cell" style:family="table-cell"><style:table-cell-properties fo:padding="4pt" fo:border-bottom="0.5pt solid #aeb8c2"/></style:style>
<style:style style:name="Header" style:family="table-cell"><style:table-cell-properties fo:padding="4pt" fo:background-color="#eef1f4" fo:border-bottom="0.8pt solid #728190"/></style:style>`;
