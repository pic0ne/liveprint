type ThemeId = import('../settings').ThemeId;

export interface ScriptFace {
  script: string;
  path: string;
  family: string;
  match: RegExp;
}

const face = (script: string, family: string, match: RegExp, ext = 'ttf'): ScriptFace =>
  ({ script, family, match, path: 'fonts/' + family.replaceAll(' ', '') + '-Regular.' + ext });

/** Ordered explicitly. An earlier document's installed fonts must not determine a new document's glyphs. */
export const SCRIPT_FACES = [
  face('Arabic', 'Noto Naskh Arabic', /[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\ufb50-\ufdff\ufe70-\ufefc]/),
  face('Devanagari', 'Noto Sans Devanagari', /[\u0900-\u097f]/),
  face('Bengali', 'Noto Sans Bengali', /[\u0980-\u09ff]/),
  face('Thai', 'Noto Sans Thai', /[\u0e01-\u0e5b]/),
  face('Japanese', 'Noto Sans JP', /[\u3041-\u30ff\uff66-\uff9f]/, 'otf'),
  face('Korean', 'Noto Sans KR', /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/, 'otf'),
  face('Bopomofo', 'Noto Sans TC', /[\u3100-\u312f\u31a0-\u31bf]/, 'otf'),
  face('Han', 'Noto Sans SC', /[\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{323af}]/u, 'otf'),
];

export const fontsFor = (text: string) => SCRIPT_FACES.filter(({ match }) => match.test(text));

/** Keep the theme's Latin type and measure; use script-specific type only for characters it cannot set. */
export function scriptFallback(theme: ThemeId, active: ScriptFace[]): string {
  if (!active.length || theme === 'custom') return '';
  const main = { book: 'Libertinus Serif', paper: 'New Computer Modern', modern: 'IBM Plex Sans' }[theme];
  return '\n#set text(font: (' + [main, ...active.map((item) => item.family)].map((font) => '"' + font + '"').join(', ') + '))\n';
}
