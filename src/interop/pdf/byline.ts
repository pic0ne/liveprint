import { type Inline, markdownInline } from '../rich';
import { bounds, type Fragment, inlines, markOf, type Passage, type Sheet } from './geometry';
import type { Row } from './layout';

const raised = (t: Fragment, row: Row) => t.size < row.size * 0.88 && row.baseline - t.baseline > row.size * 0.15;
const symbols = /^[∗*†‡\s]{1,6}$/u;
const labels: Record<string, string> = { '∗': 'star', '*': 'star', '†': 'dagger', '‡': 'double-dagger' };
const centered = (row: Row, width: number) => Math.abs(row.x + row.width / 2 - width / 2) < width * 0.07;
const email = /\S+@[\p{L}\d.-]+\.\p{L}{2,}/u;

function aligned(cells: Fragment[][], other: Fragment[][], size: number): boolean {
  return cells.length === other.length && cells.every((tokens, i) => {
    const a = bounds(tokens), b = bounds(other[i]!);
    return Math.abs(a.x + a.width / 2 - b.x - b.width / 2) < size * 1.15;
  });
}

/** Read a contact block by person rather than treating email addresses as the
 * last row of a table. Require a prominent title, names and visible mailboxes.
 * Do not turn the names into PDF metadata or derive any text from link targets. */
export function byline(rows: Row[], sheet: Sheet, body: number) {
  if (sheet.page !== 1 || sheet.recognized || !rows.slice(0, 25).some((r) => email.test(r.text))) return;
  const title = rows.slice(0, 7).findIndex((r) => r.size > body * 1.22 && r.text.length > 6 &&
    !r.table && (r.tokens.some((t) => t.bold) || r.size > body * 1.4) && centered(r, sheet.width));
  if (title < 0) return;
  let start = title + 1;
  while (start < title + 3 && rows[start]?.size === rows[title]!.size && centered(rows[start]!, sheet.width)) start++;

  const definitions = new Map<string, Row>();
  for (const row of rows) {
    const lead = row.tokens[0];
    if (row.table || row.baseline < sheet.height * 0.68 || row.size >= body || !lead || !raised(lead, row)) continue;
    const label = labels[lead.text.trim()];
    if (label && row.tokens.length > 1) definitions.set(label, row);
  }
  function names(tokens: Fragment[], row: Row): Inline[] {
    const notes: Inline[] = [];
    let end = tokens.length;
    while (end && raised(tokens[end - 1]!, row) && symbols.test(tokens[end - 1]!.text)) {
      for (const letter of [...tokens[--end]!.text.trim()].reverse()) {
        if (!letter.trim()) continue;
        const label = labels[letter]!;
        const match = definitions.get(label);
        if (!match) notes.unshift({ text: letter, script: 'sup' });
        else {
          const note = `p${sheet.page}-${label}`;
          match.symbolNote = note;
          notes.unshift({ note });
        }
      }
    }
    return [...inlines(tokens.slice(0, end)), ...notes];
  }

  const people: Passage[] = [];
  let stop = start;
  while (stop < start + 24) {
    const top = rows[stop];
    if (!top || top.table || top.baseline > sheet.height * 0.55 || !centered(top, sheet.width) ||
      top.cells.length > 8 || (!people.length && top.cells.length < 2) ||
      top.cells.some((c) => !c.some((t) => t.bold && /\p{L}{2}/u.test(t.text)))) break;
    const group = [top];
    while (group.length < 5) {
      const row = rows[stop + group.length];
      if (!row || row.table || row.baseline - group.at(-1)!.baseline > top.size * 1.65 || !centered(row, sheet.width)) break;
      group.push(row);
      if (email.test(row.text)) break;
    }
    const contact = group.at(-1)!;
    if (group.length < 2 || !email.test(contact.text)) break;
    const shared = top.cells.length > 1 && group.slice(1).every((r) => r.cells.length === 1);
    if (!shared && (!group.slice(1).every((r) => aligned(r.cells, top.cells, top.size)) ||
      !contact.cells.every((cell) => email.test(cell.map((t) => t.text).join(''))))) break;
    const issue = 'Check the names, affiliations and contact details.';
    if (shared) {
      const lines = [top.cells.map((c) => markdownInline(names(c, top))).join(' · '),
        ...group.slice(1).map((r) => markdownInline(inlines(r.tokens)))];
      people.push({ kind: 'paragraph', text: lines.join('  \n'), mark: markOf(sheet, group, issue) });
    } else {
      for (const [i, tokens] of top.cells.entries()) {
        const cells = group.slice(1).map((row) => row.cells[i]!);
        const lines = [names(tokens, top), ...cells.map((cell) => inlines(cell))];
        people.push({ kind: 'paragraph', text: lines.map((line) => markdownInline(line)).join('  \n'),
          mark: markOf(sheet, tokens.concat(...cells), issue) });
      }
    }
    stop += group.length;
  }
  if (!people.length) return;
  const preface = rows.slice(0, title);
  const statement = preface.length > 1 && preface.every((r) => !r.table && r.cells.length === 1 &&
    centered(r, sheet.width) && r.size < rows[title]!.size && r.tokens.every((t) => !t.bold)) &&
    preface.map((r) => r.text).join(' ').length > 95 && /[.!?。]$/.test(preface.at(-1)!.text);
  const notice: Passage | undefined = statement ? {
    kind: 'paragraph', text: markdownInline(inlines(preface.flatMap((r) => r.tokens))), mark: markOf(sheet, preface),
  } : undefined;
  return { start, stop, people, notice, title };
}
