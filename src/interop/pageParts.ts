import type { Conversion, Converted } from './convert';
import { check } from './limits';
import { type Block, markdownBlocks, visitInlines } from './rich';

export type PageRequest = 'inspect' | number[];
export interface PageChoice {
  index: number;
  label: string;
  text: string;
  thumbnail?: Blob;
}
export interface PagePart {
  label: string;
  footer: boolean;
  read: () => Promise<Block[]>;
}

const MAX_PARTS = 24;
const MAX_PREVIEW = 800;
export const pageLabel = (kind: 'header' | 'footer', variant: string, section: number) => {
  const title = variant === 'first' ? 'First page ' + kind : variant === 'even' ? 'Even page ' + kind :
    variant === 'odd' ? 'Odd page ' + kind : kind === 'header' ? 'Header' : 'Footer';
  return title + (section > 1 ? ` · Section ${section}` : '');
};

/** Only for paragraphs containing a real page field, never an address or phone number alone. */
export function pageCounter(text: string): boolean {
  const words = text.toLowerCase().replace(/[\p{N}\p{P}\p{Z}\s]/gu, '');
  return /^(?:(?:page|página|pàgina|seite|pagina|pág|pg|p|страница|стр|第)?(?:of|de|sur|von|di|из|页|頁)?)$/u.test(words);
}

async function thumbnail(file: Blob): Promise<Blob | undefined> {
  if (!/^image\/(?:png|jpeg|gif|webp)$/.test(file.type)) return;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 240 / bitmap.width, 120 / bitmap.height);
    const canvas = new OffscreenCanvas(Math.ceil(bitmap.width * scale), Math.ceil(bitmap.height * scale));
    const pen = canvas.getContext('2d');
    if (!pen) return;
    pen.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await canvas.convertToBlob();
  } catch { return; }
  finally { bitmap?.close(); }
}

/** Only short excerpts and a raster thumbnail leave this disposable preview pass. */
export async function inspectParts(ctx: Conversion, parts: PagePart[]): Promise<Converted> {
  const choices: PageChoice[] = [];
  const notes = new Set<string>();
  const seen = new Set<string>();
  const pictures = new Map<Blob, Blob | undefined>();
  if (parts.length > MAX_PARTS) notes.add(`Only the first ${MAX_PARTS} headers and footers were inspected.`);
  for (const [index, part] of parts.slice(0, MAX_PARTS).entries()) {
    try {
      const blocks = await part.read();
      const text = markdownBlocks(blocks).trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      let file: Blob | undefined;
      visitInlines(blocks, (runs) => {
        for (const run of runs) if ('image' in run) file ??= ctx.assets.images.get(run.image);
      });
      if (file && !pictures.has(file) && pictures.size < 12) pictures.set(file, await thumbnail(file));
      choices.push({ index, label: part.label, thumbnail: file && pictures.get(file), text: text.length > MAX_PREVIEW ? text.slice(0, MAX_PREVIEW) + '…' : text });
    } catch { notes.add('Some headers or footers could not be read.'); }
  }
  return { text: '', images: new Map(), notes: [...notes], pageChoices: choices };
}

/** Re-read only the requested parts, using the same conversion state as the actual body. */
export async function includeParts(ctx: Conversion, parts: PagePart[], indices: number[]): Promise<void> {
  const before: Block[] = [], after: Block[] = [];
  check(indices.length <= MAX_PARTS, 'Too many headers or footers.');
  for (const index of new Set(indices)) {
    const part = parts[index];
    check(part && index < MAX_PARTS, 'This header or footer was not found.');
    const blocks = await part.read();
    check(markdownBlocks(blocks).trim(), 'The selected header or footer could not be read.');
    for (const block of blocks) (part.footer ? after : before).push(block);
  }
  ctx.doc.blocks = before.concat(ctx.doc.blocks, after);
  ctx.warnings.add('Selected headers and footers were included once. Check any dates, page numbers and other fields against the original.');
}
