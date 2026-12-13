import { traditionalChinese } from '../markdown/language';
import { fontsFor, SCRIPT_FACES, type ScriptFace } from '../typst/scripts';
import type { FontFiles } from './fonts';

const coverage = new WeakMap<Uint8Array, Uint8Array>();

/** Our regional Noto subsets have a Unicode format 12 cmap. Inspect the bundled font
 * once so a common Japanese paragraph does not also require the 8 MB fallback font. */
export function unicodeCoverage(font: Uint8Array): Uint8Array | undefined {
  const known = coverage.get(font);
  if (known) return known;
  const data = new DataView(font.buffer, font.byteOffset, font.length);
  if (font.length < 12 || data.getUint32(0) !== 0x4f54544f) return; // OTTO
  const tables = data.getUint16(4);
  if (12 + tables * 16 > font.length) return;
  for (let table = 12; table < 12 + tables * 16; table += 16) {
    if (data.getUint32(table) !== 0x636d6170) continue; // cmap
    const base = data.getUint32(table + 8);
    const end = base + data.getUint32(table + 12);
    if (end > font.length || base + 4 > end) return;
    const entries = data.getUint16(base + 2);
    if (base + 4 + entries * 8 > end) return;
    for (let entry = base + 4; entry < base + 4 + entries * 8; entry += 8) {
      if (data.getUint16(entry) !== 0) continue;
      const map = base + data.getUint32(entry + 4);
      if (map + 16 > end || data.getUint16(map) !== 12) continue;
      const count = data.getUint32(map + 12);
      if (count > 65_536 || map + 16 + count * 12 > end) return;
      const bits = new Uint8Array(0x32400);
      let last = -1;
      for (let offset = map + 16; offset < map + 16 + count * 12; offset += 12) {
        const first = data.getUint32(offset);
        const until = data.getUint32(offset + 4);
        if (first <= last || until < first) return;
        if (first >= bits.length) break;
        bits.fill(1, first + Number(!data.getUint32(offset + 8)), until + 1);
        last = until;
      }
      coverage.set(font, bits);
      return bits;
    }
  }
}

function preferred(language: string) {
  if (/^ja\b/.test(language)) return 'Japanese';
  if (/^ko\b/.test(language)) return 'Korean';
  if (traditionalChinese(language)) return 'Bopomofo';
  if (/^zh\b/.test(language)) return 'Han';
}

const han = SCRIPT_FACES.find((face) => face.script === 'Han')!;

/** An explicit language takes precedence over script heuristics for shared Han glyphs.
 * If the regional face has not loaded yet, defer the coverage check until it arrives. */
export function scriptFonts(text: string, language: string | undefined, fonts: FontFiles, failed: ReadonlySet<string>): ScriptFace[] {
  const scripts = fontsFor(text);
  if (!language) return scripts;
  // Generated contents headings need a local font even if the body contains only numbers.
  if (text.includes('[[toc]]')) {
    const script = /^ar\b|^fa\b|^ur\b/.test(language) ? 'Arabic' : /^hi\b/.test(language) ? 'Devanagari' :
      /^bn\b/.test(language) ? 'Bengali' : /^th\b/.test(language) ? 'Thai' : undefined;
    const face = script && SCRIPT_FACES.find((item) => item.script === script);
    if (face && !scripts.includes(face)) scripts.push(face);
  }
  const script = preferred(language);
  const preferredFace = SCRIPT_FACES.find((face) => face.script === script);
  if (!preferredFace || !scripts.includes(han) && !text.includes('[[toc]]')) return scripts;
  const rest = scripts.filter((face) => face !== preferredFace && face !== han);
  if (preferredFace === han) return [han, ...rest];
  const result = [preferredFace, ...rest];
  if (!scripts.includes(han)) return result;
  const has = fonts.has([preferredFace.path]);
  if (!has && !failed.has(preferredFace.path)) return result;
  const glyphs = has && unicodeCoverage(fonts.bytes([preferredFace.path])[0]!);
  if (glyphs) {
    for (const char of text) {
      const code = char.codePointAt(0)!;
      if (code >= 0x3400 && !glyphs[code] && han.match.test(char)) return [...result, han];
    }
    return result;
  }
  return [...result, han];
}
/** Match the advance measurer to the first face in the actual fallback order that can
 * draw a shared Han run. Unicode script codes alone cannot distinguish the four fonts. */
export function scriptMatch(face: ScriptFace, fonts: FontFiles) {
  const glyphs = face.path.endsWith('.otf') ? unicodeCoverage(fonts.bytes([face.path])[0]!) : undefined;
  return (value: string) => {
    if (!glyphs || !han.match.test(value)) return face.match.test(value);
    for (const char of value) if (han.match.test(char) && !glyphs[char.codePointAt(0)!]) return false;
    return true;
  };
}
