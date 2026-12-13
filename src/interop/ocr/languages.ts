/** Model ids and native names. The build, language picker and reader share one allowlist. */
export const MODELS = [
  ['eng', 'English', 'en'],
  ['spa', 'Español', 'es'],
  ['cat', 'Català', 'ca'],
  ['deu', 'Deutsch', 'de'],
  ['eus', 'Euskara', 'eu'],
  ['fra', 'Français', 'fr'],
  ['glg', 'Galego', 'gl'],
  ['ita', 'Italiano', 'it'],
  ['por', 'Português', 'pt'],
  ['rus', 'Русский', 'ru'],
  ['ara', 'العربية', 'ar'],
  ['hin', 'हिन्दी', 'hi'],
  ['kor', '한국어', 'ko'],
  ['chi_sim', '简体中文', 'zh'],
  ['jpn', '日本語', 'ja'],
] as const;

export type Language = (typeof MODELS)[number][0] | 'eng+spa';

/** A system picker can't use the optional PDF fonts. Keep names readable on minimal installations. */
export function languageLabels() {
  const context = document.createElement('canvas').getContext('2d');
  if (context) context.font = '36px system-ui, sans-serif';
  const glyph = (letter: string) => {
    const m = context?.measureText(letter);
    return m && [m.width, m.actualBoundingBoxLeft, m.actualBoundingBoxRight, m.actualBoundingBoxAscent, m.actualBoundingBoxDescent].join(',');
  };
  const missing = glyph('\u0378');
  const english = new Intl.DisplayNames(['en'], { type: 'language' });
  return MODELS.map(([id, name, locale]) => {
    const fallback = /[^\p{Script=Latin}]/u.test(name) && [...name].every((letter) => glyph(letter) === missing);
    const label = fallback ? english.of(id === 'chi_sim' ? 'zh-Hans' : locale) ?? name : name;
    return { id, locale, lang: fallback ? 'en' : locale, label: id === 'eus' ? name + ' + Español' : label };
  });
}

export function modelsFor(language: Language) {
  if (language === 'eng+spa') return ['spa', 'eng'];
  // The standalone Basque recognizer can reject even clear Latin type. Let the Spanish model
  // offer additional candidates, as in Tesseract's multilingual mode.
  if (language === 'eus') return ['eus', 'spa'];
  if (!MODELS.some(([id]) => id === language)) throw new Error('Unsupported recognition language.');
  return [language];
}

export function readerFiles(language: Language): string[] {
  return ['ocr/engine.js', 'ocr/engine.wasm', ...modelsFor(language).map((id) => 'ocr/' + id + '.gz')];
}
