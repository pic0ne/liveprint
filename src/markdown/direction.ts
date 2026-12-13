/** Use a paragraph's first strong letter, ignoring Markdown marks, whitespace and leading digits. */
export function rightToLeft(text: string): boolean {
  const first = /\p{L}/u.exec(text);
  return !!first && /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/.test(first[0]);
}
