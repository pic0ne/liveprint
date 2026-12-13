import type { Bytes } from '../../protocol';
import { check, MAX_IMAGE, MiB } from '../limits';
import { COMPLEX } from '../tree';

interface Control { word: string; n?: number; data?: Bytes }
export interface Group { kind: string; optional: boolean; items: Token[] }
export type Token = Control | Group | string;

export const isGroup = (token: Token): token is Group => typeof token !== 'string' && 'items' in token;
export const groups = (node: Group, kind?: string) => node.items.filter((item): item is Group => isGroup(item) && (!kind || item.kind === kind));
export const control = (node: Group, word: string) => node.items.find((item): item is Control => typeof item !== 'string' && 'word' in item && item.word === word);
export const textOf = (node: Group): string => node.items.map((item) => typeof item === 'string' ? item :
  isGroup(item) && !item.optional ? textOf(item) : '').join('');

const INVALID = 'This RTF file is damaged or incomplete.';
const charset: Record<number, number> = {
  77: 10000, 128: 932, 129: 949, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258,
  177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250,
};
const labels: Record<number, string> = {
  65001: 'utf-8', 10000: 'macintosh', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5',
};
const special: Record<string, string> = {
  lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”', endash: '–', emdash: '—', bullet: '•',
  emspace: ' ', enspace: ' ', qmspace: ' ', tab: '\t', '~': '\u00a0', '_': '‑', '\\': '\\', '{': '{', '}': '}',
};

function binary(bytes: Bytes): string {
  const parts: string[] = [];
  for (let at = 0; at < bytes.length; at += 16_384) parts.push(String.fromCharCode(...bytes.subarray(at, at + 16_384)));
  return parts.join('');
}
const bytesOf = (input: string) => Uint8Array.from(input, (char) => char.charCodeAt(0));

/**
 * RTF is byte-oriented. A bin payload can contain unbalanced braces. Keep runs of escaped bytes together for
 * multibyte code pages, and count the ANSI fallback after each UTF-16 code unit in RTF characters, not JS words.
 */
export function parseRtf(input: Bytes | string, warnings: Set<string>): Group {
  check(input.length <= 32 * MiB, 'Choose an RTF file up to 32 MB.');
  const raw = typeof input === 'string' ? input : binary(input);
  const head = /^(?:\uFEFF|\xef\xbb\xbf)?\s*\{\\rtf1(?!\d)/.exec(raw);
  check(head, INVALID);
  let at = raw.indexOf('{'), count = 0, page = 1252;
  const fonts = new Map<number, number>();
  const decoders = new Map<number, TextDecoder>();
  const word = /([a-zA-Z]{1,48})(-?\d{1,10})? ?/y;
  const chunk = /[^{}\\\r\n]+/y;
  function decode(value: string, code: number): string {
    if (!/[\x80-\xff]/.test(value)) return value;
    try {
      let decoder = decoders.get(code);
      if (!decoder) {
        decoder = new TextDecoder(labels[code] ?? 'windows-' + code, { fatal: true });
        decoders.set(code, decoder);
      }
      return decoder.decode(bytesOf(value));
    } catch {
      warnings.add('Check characters in legacy fonts and unsupported encodings.');
      return value;
    }
  }

  function group(depth: number, inherited: number, uc: number): Group {
    check(depth < 96 && ++count < 500_000, COMPLEX);
    const items: Token[] = [];
    let font = inherited, skip = 0, pending = '', text = '', optional = false;
    const flushBytes = () => {
      if (!pending) return;
      text += decode(pending, fonts.get(font) ?? page);
      pending = '';
    };
    const flush = () => {
      flushBytes();
      if (text) items.push(text);
      text = '';
    };
    at++;
    while (at < raw.length) {
      const current = raw[at]!;
      if (current === '}') {
        at++;
        flush();
        const first = items[0];
        return { items, optional, kind: first && typeof first !== 'string' && 'word' in first ? first.word : '' };
      }
      if (current === '{') {
        flush();
        skip = 0;
        items.push(group(depth + 1, font, uc));
        continue;
      }
      if (current === '\n' || current === '\r') { at++; continue; }
      if (current !== '\\') {
        chunk.lastIndex = at;
        const value = chunk.exec(raw)![0];
        at += value.length;
        const keep = value.slice(skip);
        skip = Math.max(0, skip - value.length);
        if (typeof input === 'string') { flushBytes(); text += keep; }
        else pending += keep;
        continue;
      }
      check(++count < 500_000, COMPLEX);
      at++;
      check(at < raw.length, INVALID);
      if (raw[at] === "'") {
        const pair = raw.slice(at + 1, at + 3);
        check(/^[0-9a-f]{2}$/i.test(pair), INVALID);
        at += 3;
        if (skip) skip--;
        else pending += String.fromCharCode(parseInt(pair, 16));
        continue;
      }
      word.lastIndex = at;
      const match = word.exec(raw);
      const key = match ? match[1]! : raw[at]!;
      at += match ? match[0].length : 1;
      const n = match?.[2] == null ? undefined : Number(match[2]);
      let data: Bytes | undefined;
      if (key === 'bin') {
        check(n !== undefined && n >= 0 && n <= MAX_IMAGE && at + n <= raw.length, INVALID);
        data = bytesOf(raw.slice(at, at + n));
        at += n;
      }
      if (skip) { skip--; continue; }
      flushBytes();
      if (key === 'u' && n !== undefined) {
        check(n >= -32768 && n <= 65535, INVALID);
        text += String.fromCharCode(n & 65535);
        skip = uc;
      } else if (key === 'uc' && n !== undefined) {
        check(n >= 0 && n <= 64, INVALID);
        uc = n;
      } else if (Object.hasOwn(special, key)) text += special[key];
      else if (key === '*' && !items.length && !text) optional = true;
      else {
        flush();
        if (key === 'ansicpg' && n) page = n;
        if (key === 'mac') page = 10000;
        if (key === 'f' && n !== undefined) font = n;
        if (key === 'fcharset' && n && charset[n]) fonts.set(font, charset[n]);
        if (key === 'cpg' && n) fonts.set(font, n);
        items.push({ word: key, n, data });
      }
    }
    throw new Error(INVALID);
  }

  const root = group(0, 0, 1);
  check(root.kind === 'rtf' && /^[\s\0]*$/.test(raw.slice(at)), INVALID);
  return root;
}
