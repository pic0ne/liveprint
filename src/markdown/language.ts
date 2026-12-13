/** A language, optional script/region and variants. Exclude private and locale-specific extensions. */
export function languageTag(input?: string): string | undefined {
  const tag = input?.trim();
  if (!tag || tag.length > 48 || !/^[a-z]{2,3}(?:-[a-z\d]{2,8})*$/i.test(tag)) return;
  try { return Intl.getCanonicalLocales(tag)[0]; } catch { return; }
}

export const traditionalChinese = (tag: string) => /^zh-(?:Hant|TW|HK|MO)\b/.test(tag);
