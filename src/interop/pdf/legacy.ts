import { convert } from '../../convert/toTypst';
import type { ImagePath } from '../../images';
import type { Bytes } from '../../protocol';
import { BUILT_IN_THEMES, MARGINS, PAPERS, type PageSettings } from '../../settings';
import { checkedImage } from '../assets';
import { check, decode, inflate, MAX_ASSETS, MAX_IMAGE, MAX_IMAGES, MAX_TEXT, MiB } from '../limits';
import type { Recovered } from '../source';

/**
 * The early standalone Typst experiment attached loose files. Only recognize that writer's direct, adjacent stream
 * and Filespec pair. PDF.js has no limit parameter for getAttachmentContent, so never decompress arbitrary streams.
 * A loose source is offered only as an explicitly unverified alternative to reading the pages.
 */
export async function legacySource(bytes: Bytes, names: string[]): Promise<Recovered> {
  const invalid = 'Unrecognized or damaged older source.';
  check(bytes.length <= 16 * MiB && names.length <= MAX_IMAGES + 2 && new Set(names).size === names.length, invalid);
  const raw = new TextDecoder('latin1').decode(bytes);
  const header = /\n(\d{1,9}) 0 obj\n<<\n  \/Length (\d{1,9})\n  \/Type \/EmbeddedFile\n(  \/Filter \/FlateDecode\n)?  \/Params <<\n    \/Size (\d{1,9})\n(?:    \/ModDate \([^\n]{1,40}\)\n)?  >>\n>>\nstream\n/g;
  const files = new Map<string, (limit: number) => Promise<Bytes>>();
  for (const match of raw.matchAll(header)) {
    const from = match.index + match[0].length;
    const end = from + Number(match[2]);
    const file = /^\nendstream\nendobj\n\n\d+ 0 obj\n<<\n  \/Type \/Filespec\n  \/F \(([^()\n]{1,512})\)\n  \/UF \(\1\)\n  \/EF <<\n    \/F (\d+) 0 R\n    \/UF \2 0 R\n  >>\n>>\nendobj/.exec(raw.slice(end, end + 1400));
    if (!file || file[2] !== match[1] || !names.includes(file[1]!)) continue;
    check(!files.has(file[1]!), invalid);
    files.set(file[1]!, async (limit) => {
      const size = Number(match[4]);
      check(size <= limit && (match[3] || size === end - from), invalid);
      const data = bytes.subarray(from, end);
      return match[3] ? inflate(data, 'deflate', size) : data;
    });
  }
  check(files.has('source.md') && files.has('settings.json'), invalid);
  const text = decode(await files.get('source.md')!(MAX_TEXT));
  const s = JSON.parse(decode(await files.get('settings.json')!(1024))) as PageSettings;
  check(s && s.theme !== 'custom' && BUILT_IN_THEMES.includes(s.theme) && PAPERS.includes(s.paper) && MARGINS.includes(s.margins), invalid);
  const images = new Map<ImagePath, Blob>();
  let total = 0;
  const paths = convert(text).images;
  for (const path of paths) {
    const read = files.get(path);
    if (!read) continue;
    const data = await read(Math.min(MAX_IMAGE, MAX_ASSETS - total));
    total += data.length;
    images.set(path, await checkedImage(data, path));
  }
  return { text, missing: paths.length - images.size, settings: { theme: s.theme, paper: s.paper, margins: s.margins }, images };
}
