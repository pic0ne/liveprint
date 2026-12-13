type Sequence = ArrayLike<number>;
interface Match {
  a: number;
  b: number;
  length: number;
  anchor?: boolean;
}

/**
 * When a large part of the preview differs (for example a generated index or a long
 * formula), look for stretches of text we can still place in reading order. Hashes
 * are only candidates. Skip ambiguous hits and compare every character we use.
 */
function anchors(a: Sequence, b: Sequence, aLo: number, aHi: number, bLo: number, bHi: number, out: Match[]): void {
  const width = 12;
  if (aHi - aLo < width || bHi - bLo < width) return;
  function hash(s: Sequence, start: number): number {
    let value = 0;
    for (let i = 0; i < width; i++) value = Math.imul(value, 16777619) ^ s[start + i]!;
    return value;
  }
  const first = aLo;
  const stride = 4;
  const size = Math.floor((aHi - aLo - width) / stride) + 1;
  const starts = new Map<number, number>();
  const positions = new Int32Array(size).fill(-1);
  for (let sample = 0; sample < size; sample++) {
    const key = hash(a, first + sample * stride);
    starts.set(key, starts.has(key) ? -1 : sample);
  }
  for (let j = bLo; j <= bHi - width; j++) {
    const sample = starts.get(hash(b, j));
    if (sample === undefined || sample < 0) continue;
    positions[sample] = positions[sample] === -1 ? j : -2;
  }
  // A phrase in a running header can also occur much later in the book. Take
  // the longest increasing subsequence so that one hit cannot skip a chapter.
  const tail = new Int32Array(size);
  const parent = new Int32Array(size);
  let length = 0;
  samples: for (let sample = 0; sample < size; sample++) {
    const j = positions[sample]!;
    if (j < 0) continue;
    const i = first + sample * stride;
    for (let k = 0; k < width; k++) if (a[i + k] !== b[j + k]) continue samples;
    let lo = 0;
    let hi = length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (positions[tail[mid]!]! < j) lo = mid + 1;
      else hi = mid;
    }
    if (lo) parent[sample] = tail[lo - 1]!;
    tail[lo] = sample;
    if (lo === length) length++;
  }
  for (let k = length - 1; k > 0; k--) tail[k - 1] = parent[tail[k]!]!;
  for (let k = 0; k < length; k++) {
    const sample = tail[k]!;
    const i = first + sample * stride;
    const j = positions[sample]!;
    if (i < aLo || j < bLo) continue;
    let count = width;
    while (i + count < aHi && j + count < bHi && a[i + count] === b[j + count]) count++;
    let back = 0;
    while (i - back > aLo && j - back > bLo && a[i - back - 1] === b[j - back - 1]) back++;
    out.push({ a: i - back, b: j - back, length: count + back, anchor: true });
    aLo = i + count;
    bLo = j + count;
  }
}

/**
 * The positions a longest common subsequence pairs up, as `[i0, j0, i1, j1, …]` with `a[i] === b[j]`, both
 * increasing. Myers' O((N+M)D) diff in linear space: each step finds the middle snake of the shortest edit script
 * and recurses on both halves, so a document's worth of characters needs no D² trace.
 */
export function matchPairs(a: Sequence, b: Sequence): number[] {
  const out: number[] = [];
  for (const run of matches(a, b, Infinity)) {
    for (let i = 0; i < run.length; i++) out.push(run.a + i, run.b + i);
  }
  return out;
}

function matches(a: Sequence, b: Sequence, remaining: number): Match[] {
  const out: Match[] = [];
  function emit(x: number, y: number, length: number): void {
    if (length === 0) return;
    const last = out[out.length - 1];
    if (last && last.a + last.length === x && last.b + last.length === y) last.length += length;
    else out.push({ a: x, b: y, length });
  }
  // Reaching distance d visits at least d² diagonals in the two frontiers.
  const offset = Math.min(Math.ceil((a.length + b.length) / 2), Math.floor(Math.sqrt(remaining))) + 2;
  const size = 2 * offset + 1;
  const forward = new Int32Array(size);
  const backward = new Int32Array(size);

  function snake(aLo: number, aHi: number, bLo: number, bHi: number): [number, number, number, number] | null {
    const n = aHi - aLo;
    const m = bHi - bLo;
    const delta = n - m;
    if (delta * delta > 4 * remaining) return null;
    const odd = (delta & 1) === 1;
    forward[offset + 1] = 0;
    backward[offset + 1] = 0;
    const most = Math.ceil((n + m) / 2);
    for (let d = 0; d <= most; d++) {
      remaining -= 2 * (d + 1);
      if (remaining < 0) return null;
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && forward[offset + k - 1]! < forward[offset + k + 1]!) ? forward[offset + k + 1]! : forward[offset + k - 1]! + 1;
        const x0 = x;
        while (x < n && x - k < m && a[aLo + x] === b[bLo + x - k]) x++;
        if ((remaining -= x - x0) < 0) return null;
        forward[offset + k] = x;
        const back = delta - k;
        if (odd && back >= -(d - 1) && back <= d - 1 && x + backward[offset + back]! >= n) return [aLo + x0, bLo + x0 - k, aLo + x, bLo + x - k];
      }
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && backward[offset + k - 1]! < backward[offset + k + 1]!) ? backward[offset + k + 1]! : backward[offset + k - 1]! + 1;
        const x0 = x;
        while (x < n && x - k < m && a[aHi - 1 - x] === b[bHi - 1 - x + k]) x++;
        if ((remaining -= x - x0) < 0) return null;
        backward[offset + k] = x;
        const ahead = delta - k;
        if (!odd && ahead >= -d && ahead <= d && x + forward[offset + ahead]! >= n) return [aHi - x, bHi - x + k, aHi - x0, bHi - x0 + k];
      }
    }
    throw new Error('unreachable: every pair of sequences has a middle snake');
  }

  function align(aLo: number, aHi: number, bLo: number, bHi: number): void {
    const first = aLo;
    while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) {
      aLo++;
      bLo++;
    }
    emit(first, bLo - (aLo - first), aLo - first);
    let aEnd = aHi;
    let bEnd = bHi;
    while (aEnd > aLo && bEnd > bLo && a[aEnd - 1] === b[bEnd - 1]) {
      aEnd--;
      bEnd--;
    }
    if (aLo < aEnd && bLo < bEnd) {
      const middle = snake(aLo, aEnd, bLo, bEnd);
      if (middle) {
        const [x, y, u, v] = middle;
        align(aLo, x, bLo, y);
        emit(x, y, u - x);
        align(u, aEnd, v, bEnd);
      } else {
        anchors(a, b, aLo, aEnd, bLo, bEnd, out);
      }
    }
    emit(aEnd, bEnd, aHi - aEnd);
  }

  align(0, a.length, 0, b.length);
  return out;
}

/**
 * `matchPairs(a, b)` without its strays, the runs kept grown over equal neighbours. A longest common subsequence
 * pairs as many elements as it can, not neighbours with neighbours, so text that one side has and the other lacks can
 * take a letter that belongs elsewhere: the `i` of a name paired with the `i` of a contents entry further down the
 * page. A run of consecutive pairs is a stray when it is shorter than the jump on both sides of it: how much further
 * one sequence moved than the other since the run before, or until the run after. Dropping a stray frees the letters
 * it took, and the runs beside them take them back.
 */
export function matchRuns(a: Sequence, b: Sequence): Match[] {
  // Keep the worker responsive even if a template prints entirely different text.
  // A single shared budget covers the whole diff, including repeated equal substrings.
  const runs = matches(a, b, 1_000_000 + 5 * (a.length + b.length));
  const end = { a: a.length, b: b.length, length: 0 };
  const start = { a: 0, b: 0, length: 0 };
  const jump = (from: Match, to: Match) => Math.abs(to.a - from.a - (to.b - from.b));
  const kept = runs.filter((run, r) => run.anchor || run.length >= jump(runs[r - 1] ?? start, run) || run.length >= jump(run, runs[r + 1] ?? end));
  kept.forEach((run, r) => {
    const next = kept[r + 1] ?? end;
    let length = run.length;
    while (run.a + length < next.a && run.b + length < next.b && a[run.a + length] === b[run.b + length]) length++;
    let back = 0;
    const previous = kept[r - 1] ?? start;
    while (run.a - back > previous.a + previous.length && run.b - back > previous.b + previous.length && a[run.a - back - 1] === b[run.b - back - 1]) back++;
    run.a -= back;
    run.b -= back;
    run.length = length + back;
  });
  return kept;
}
