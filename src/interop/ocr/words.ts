import type { Box } from '../pdf/geometry';

export interface Word extends Box {
  row: number;
  key: string;
  text: string;
  word: boolean;
  confidence: number;
}

/** A TSV line or word returned by Tesseract. Keep the row number for targeted re-reads on the same scan. */
export function* boxes(tsv: string, scale = 1): Generator<Word> {
  const rows = tsv.split('\n');
  for (const [row, line] of rows.entries()) {
    if (!line.startsWith('5\t') && !line.startsWith('4\t')) continue;
    const fields = line.split('\t');
    const text = fields.slice(11).join(' ').trim();
    const word = fields[0] === '5';
    if (word && !text) continue;
    const [x, y, width, height] = fields.slice(6, 10).map((value) => Number(value) * scale) as [number, number, number, number];
    if (!(height > 0 && (!word || width > 0) && Number.isFinite(x + y + width + height))) continue;
    yield { row, word, key: fields.slice(2, 5).join(':'), text, confidence: Number(fields[10]), x, y, width, height };
  }
}
