/** Only navigable, non-executable links. No relative file, script, protocol-relative or data URLs. */
export function safeLink(raw?: string | null): string | undefined {
  const url = raw?.trim();
  if (!url || url.length > 4096 || /[\u0000-\u001f\u007f\\]/.test(url)) return;
  if (/^#[\p{L}\p{N}\p{M}_.:%-]+$/u.test(url)) return url;
  if (!/^(?:https?:\/\/|mailto:|tel:)/i.test(url)) return;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return;
    return url.replaceAll(' ', '%20').replaceAll('<', '%3C').replaceAll('>', '%3E');
  } catch {
    return;
  }
}
