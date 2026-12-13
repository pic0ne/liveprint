export const ROWS = 1048576;
export const COLUMNS = 16384;

export interface Range { top: number; left: number; bottom: number; right: number }

export function column(n: number) {
  let name = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
  return name;
}

export function nameOf({ left, top, right, bottom }: Range): string {
  const start = column(left) + top;
  return left === right && top === bottom ? start : start + ':' + column(right) + bottom;
}

function position(address: string) {
  const parts = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/.exec(address.trim().toUpperCase());
  if (!parts) return;
  let col = 0;
  for (const letter of parts[1]!) col = 26 * col + letter.charCodeAt(0) - 64;
  const row = Number(parts[2]);
  if (col <= COLUMNS && row <= ROWS) return { col, row };
}

/** A single cell or rectangle on this sheet. Never parse names, formulas or references to other files. */
export function rangeOf(address: string | undefined): Range | undefined {
  if (!address || address.length > 50) return;
  const [a, b = a, extra] = address.split(':');
  if (extra !== undefined) return;
  const first = position(a!), last = position(b!);
  if (!first || !last || last.col < first.col || last.row < first.row) return;
  return { top: first.row, left: first.col, bottom: last.row, right: last.col };
}
/** Keep large ranges explicit. Offer a small, editable starting selection without silently truncating. */
export function shorterRange(address: string) {
  const box = rangeOf(address);
  if (!box) return;
  const cols = box.right - box.left + 1, rows = box.bottom - box.top + 1;
  if (rows * cols <= 3000 && cols <= 256) return;
  const width = Math.min(cols, 256);
  const height = Math.min(rows, 100, Math.floor(1000 / width));
  return nameOf({ ...box, bottom: box.top + height - 1, right: box.left + width - 1 });
}
