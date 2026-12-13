import { languageTag } from '../markdown/language';
import { decodeXml } from './opc';
import { child, content, type Element, named, parseXml } from './tree';
import type { Archive } from './zip';

/** Only the document's declared language. A proofing preference in a generic office
 * template is often the author's computer locale, even for an unrelated language. */
export async function readDocumentLanguage(source: Archive | Element, path?: string, odf = false) {
  try {
    let properties: Element | undefined;
    if ('children' in source) properties = child(source, 'office:meta');
    else {
      if (!path || !source.has(path)) return;
      const root = parseXml(decodeXml(await source.read(path, 256 * 1024)), 2048);
      if (root.name !== (odf ? 'office:document-meta' : 'cp:coreProperties')) return;
      properties = odf ? child(root, 'office:meta') : root;
    }
    const tags = named(properties, 'dc:language');
    if (tags.length !== 1 || tags[0]!.children.some((part) => part.name !== '#text')) return;
    return languageTag(content(tags[0]));
  } catch { /* Optional, malformed metadata cannot block the visible body. */ }
}

export type DocumentLocale = NonNullable<ReturnType<typeof documentLocale>>;

export function documentLocale(input?: string) {
  const language = languageTag(input);
  if (!language || language === 'und') return;
  const locale = new Intl.Locale(language);
  if (!locale.language) return;
  const script = locale.maximize().script ?? '';
  const asian = /^(Hani|Hans|Hant|Jpan|Kore|Hang|Bopo)$/.test(script);
  const complex = /^(Arab|Hebr|Syrc|Thaa|Nkoo|Deva|Beng|Guru|Gujr|Orya|Taml|Telu|Knda|Mlym|Sinh|Thai|Laoo|Tibt|Mymr|Khmr)$/.test(script);
  return { language, locale, asian, complex };
}
