import type { PDFPageProxy } from 'pdfjs-dist';
import { markdownBlock, markdownInline, paragraph } from '../rich';
import { annotationBox } from './annotations';
import { bottom, type Box, commonSize, inlines, markOf, type Passage, right, type Sheet } from './geometry';

interface Widget {
  subtype: string;
  annotationFlags?: number;
  fieldFlags?: number;
  fieldType?: string;
  hasStoredValue?: boolean;
  fieldValue?: unknown;
  password?: boolean;
  hidden?: boolean;
  checkBox?: boolean;
  radioButton?: boolean;
  pushButton?: boolean;
  exportValue?: string;
  buttonValue?: string;
  options?: { displayValue?: string; exportValue?: string }[];
  rect: number[];
}
type Answer = NonNullable<Sheet['answers']>[number];
type Viewport = ReturnType<PDFPageProxy['getViewport']>;
const sensitive = 4 | (1 << 13) | (1 << 20); // NoExport, Password, FileSelect
const unshown = 1 | 2 | 32; // Invisible, Hidden, NoView

function clean(value: unknown) {
  return typeof value === 'string' && value.length <= 8192 ?
    value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim() : '';
}

function answerOf(item: Widget, box: Box): Answer | undefined {
  const { fieldValue, fieldType } = item;
  if (fieldType === 'Btn' && !item.pushButton && (item.checkBox || item.radioButton)) {
    const on = item.radioButton ? item.buttonValue : item.exportValue;
    if (!on || typeof fieldValue !== 'string') return;
    if (!item.radioButton && fieldValue !== on && fieldValue !== 'Off' && fieldValue) return;
    const checked = fieldValue === on && on !== 'Off';
    return { ...box, value: checked ? '☑' : '☐', checked };
  }
  if (fieldType === 'Tx') {
    const value = clean(fieldValue);
    if (value) return { ...box, value };
  }
  if (fieldType === 'Ch') {
    // Choice export IDs need not resemble their printed labels. Never emit an unmatched internal code.
    const options = new Map<string, string>();
    if (!Array.isArray(item.options) || item.options.length > 2000) return;
    for (const { displayValue, exportValue } of item.options) {
      if (displayValue && exportValue) options.set(exportValue, clean(displayValue));
    }
    const selected = Array.isArray(fieldValue) ? fieldValue.slice(0, 100) : [fieldValue];
    const value = selected.map((key) => options.get(key)).filter(Boolean).join(', ');
    if (value && value.length <= 8192) return { ...box, value };
  }
}

/** Explicit opt-in. Field names, tooltips, actions, signatures and private widgets are never labels or answers. */
export function formAnswers(viewport: Viewport, annotations: Widget[]): Answer[] {
  const values: Answer[] = [];
  let size = 0;
  for (const item of annotations.slice(0, 2000)) {
    if (item.subtype !== 'Widget' || !item.hasStoredValue || item.hidden || item.password ||
        (item.fieldFlags ?? 0) & sensitive || (item.annotationFlags ?? 0) & unshown) continue;
    const box = annotationBox(viewport, item.rect);
    if (!box || box.width < 2 || box.height < 2) continue;
    const answer = answerOf(item, box);
    if (!answer) continue;
    if (values.length >= 400 || (size += answer.value.length) > 128_000) break;
    values.push(answer);
  }
  return values;
}

/** Prefer a short printed label on the same line. A second line of instructions can extend under the field. */
function distance(label: Box, field: Answer, em: number) {
  const y = field.y + Math.min(field.height / 2, em * 1.5);
  const mid = label.y + Math.min(label.height / 2, em * 0.6);
  if (Math.abs(mid - y) <= em && label.height < 4 * em) {
    const left = field.x - right(label), after = label.x - right(field);
    const gap = Math.max(left, after);
    if (gap >= -em * 0.4 && gap < 12 * em) {
      const wrongSide = field.checked === undefined ? after > left : left > after;
      return Math.abs(y - mid) + Math.abs(gap) * 0.2 + (wrongSide ? em * 0.6 : 0);
    }
    if (label.height > 1.6 * em && label.x + em < field.x && right(label) < right(field) + em) return 2 * em;
  }
  const gap = field.y - bottom(label);
  if (gap >= -2 && gap < em * 1.6 && Math.abs(label.x - field.x) < 1.7 * em) return 1.8 * em + Math.max(0, gap);
  return Infinity;
}

function addAnswer(label: string, value: string, box: Box, field: Answer, sheet: Sheet, em: number) {
  let detail = '';
  if (box.height > em * 1.6 && box.x < field.x) {
    // Tagged PDFs can group the separate line of instructions below a field with its label.
    const printed = sheet.fragments.filter((t) => t.x >= box.x - 1 && right(t) <= field.x + 1 &&
      t.y >= box.y - 1 && t.y < Math.min(box.y + em, bottom(field)));
    const prefix = markdownInline(inlines(printed));
    if (prefix && label.startsWith(prefix + ' ')) {
      detail = '  \n' + label.slice(prefix.length + 1);
      label = prefix;
    }
  }
  if (label === value || label.endsWith(': ' + value) || label.endsWith('：' + value)) return label + detail;
  return label + (/[:：]$/.test(label) ? ' ' : ' — ') + value + detail;
}

export function linkAnswers(sheet: Sheet, blocks: Passage[]): Passage[] {
  if (!sheet.answers?.length || sheet.recognized) return blocks;
  const em = commonSize(sheet.fragments);
  const boxes = blocks.map(({ mark: b }) => ({
    x: b.x * sheet.width, y: b.y * sheet.height, width: b.width * sheet.width, height: b.height * sheet.height,
  }));
  const taken = new Set<number>();
  const extra = new Map<number, Passage[]>();
  for (const field of [...sheet.answers].sort((a, b) => a.y - b.y || a.x - b.x)) {
    let best = Infinity, at = -1;
    for (let i = 0; i < blocks.length; i++) {
      const label = blocks[i]!;
      if (taken.has(i) || label.kind !== 'paragraph' || label.text.length > 250 ||
          /!\[|\[\^|```/.test(label.text) || /[.!?]$/.test(label.text) && boxes[i]!.height < 1.6 * em) continue;
      const score = distance(boxes[i]!, field, em);
      if (score < best) { best = score; at = i; }
    }
    const issue = 'Check this saved form answer and its label against the original.';
    const content = [{ text: field.value }];
    if (at >= 0) {
      const label = blocks[at]!;
      taken.add(at);
      if (field.checked !== undefined) {
        label.text = `- [${field.checked ? 'x' : ' '}] ${label.text}`;
        label.kind = 'list';
      } else {
        label.text = addAnswer(label.text, markdownInline(content), boxes[at]!, field, sheet, em);
      }
      label.mark = markOf(sheet, [boxes[at]!, field], issue);
    } else {
      const index = sheet.scan ? -1 : boxes.findIndex((box) => box.y > field.y + field.height / 2);
      const group = extra.get(index) ?? [];
      group.push({ text: markdownBlock(paragraph(content)), mark: markOf(sheet, [field], 'Form answer. Check where it belongs.') });
      extra.set(index, group);
    }
  }
  return [...blocks.flatMap((block, i) => [...extra.get(i) ?? [], block]), ...extra.get(-1) ?? []];
}
