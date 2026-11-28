// A faster drop-in for makefun-diff 1.0.0.
//
// It returns exactly makefun-diff 1.0.0's patch for every input: the same
// line splitting, the same common prefix/suffix trim, the same Myers greedy
// search (deletion wins a tie, no edge-diagonal pruning, a move past either
// text's end is no candidate), and the same patch format. What changes is
// how the search runs: the reference keeps a linked-list path object per
// (d, diagonal) and walks it to rebuild the script; this keeps one integer
// per (d, diagonal) — the furthest old line reached after the snake — in a
// flat history, then walks that history backwards to rebuild the same
// script. Lines are interned to small integers first, so the hot loop
// compares ints, not strings, and no line string is ever concatenated:
// a line is its split part plus whether it ends in "\n". No input is
// cached between cases: run() is pure per call.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * A text's split parts: lines 0..last-1 each end in "\n"; the part at last
 * is a final line only when it is not empty, and it ends without "\n".
 */
function splitLines(text) {
  const parts = text.split('\n');
  return { parts, last: parts.length - 1 };
}

/** The number of lines a split text holds. */
function lineCount(s) {
  return s.last + (s.parts[s.last] !== '' ? 1 : 0);
}

/**
 * Both split texts interned to integer ids. A line with "\n" and the same
 * characters without it are different lines, so two maps are kept: one for
 * parts that end in "\n", one for the final part that does not.
 */
function intern(a, b) {
  const withNl = new Map();
  const withoutNl = new Map();
  let next = 0;
  const ids = (s) => {
    const n = lineCount(s);
    const out = new Int32Array(n);
    for (let i = 0; i < s.last; i++) {
      const part = s.parts[i];
      let id = withNl.get(part);
      if (id === undefined) {
        id = next++;
        withNl.set(part, id);
      }
      out[i] = id;
    }
    if (s.parts[s.last] !== '') {
      const part = s.parts[s.last];
      let id = withoutNl.get(part);
      if (id === undefined) {
        id = next++;
        withoutNl.set(part, id);
      }
      out[s.last] = id;
    }
    return out;
  };
  return { a: ids(a), b: ids(b) };
}

/**
 * The edit script of the middle slices a and b as merged runs
 * [{ kind, count }] in order (kind 0 keep, 1 delete, 2 insert), by the
 * reference's rule. a and b are Int32Arrays of interned line ids.
 *
 * The history buffer is kept across calls: every cell a run reads was
 * written by that same run, so reuse is exact.
 */
let hist = new Int32Array(1 << 20);
function editRuns(a, b) {
  const N = a.length;
  const M = b.length;
  if (N === 0 && M === 0) return [];
  const maxD = N + M;
  // History: row d starts at flat index d*d, holds 2d+1 entries, diagonal k
  // at d*d + (k + d). A stored value is x + 2, x the last old line consumed
  // (-1 when none); 0 means the diagonal held no path at that d.
  const ensure = (d) => {
    if ((d + 1) * (d + 1) > hist.length) {
      const grown = new Int32Array(hist.length * 4);
      grown.set(hist);
      hist = grown;
    }
  };

  // d = 0: the snake from (-1, -1).
  let x = -1;
  let y = -1;
  while (x + 1 < N && y + 1 < M && a[x + 1] === b[y + 1]) {
    x++;
    y++;
  }
  hist[0] = x + 2;
  if (x + 1 >= N && y + 1 >= M) return [];

  let D = -1;
  let kEnd = 0;
  for (let d = 1; d <= maxD; d++) {
    ensure(d);
    const rowBase = d * d;
    const prevBase = (d - 1) * (d - 1);
    // One cell: the furthest x after the edit and the snake, or 0 when the
    // diagonal holds no path. The loop is split in three so the middle
    // cells — the overwhelming majority — take no bounds branches: the
    // first diagonal reads only the insertion candidate, the last only
    // the deletion candidate.
    const cell = (k, rmV, adV) => {
      const rm = rmV - 2;
      const ad = adV - 2;
      const canRm = rmV !== 0 && rm + 1 < N;
      const canAd = adV !== 0 && ad - k < M;
      if (!canRm && !canAd) return 0;
      // The reference's tie-break: the deletion when both reach one point.
      const byDel = canRm ? rm + 1 : -2;
      const byIns = canAd ? ad : -2;
      let nx = byDel >= byIns ? byDel : byIns;
      let ny = nx - k;
      while (nx + 1 < N && ny + 1 < M && a[nx + 1] === b[ny + 1]) {
        nx++;
        ny++;
      }
      if (nx + 1 >= N && ny + 1 >= M) {
        D = d;
        kEnd = k;
      }
      return nx + 2;
    };
    // k = -d: only the insertion candidate (from diagonal 0 of row d-1).
    hist[rowBase] = cell(-d, 0, hist[prevBase]);
    if (D >= 0) break;
    // Middle diagonals: both candidates in range.
    let ri = prevBase - 2;
    let ai = prevBase;
    let wi = rowBase;
    for (let k = -d + 2; k <= d - 2; k += 2) {
      ri += 2;
      ai += 2;
      wi += 2;
      hist[wi] = cell(k, hist[ri], hist[ai]);
      if (D >= 0) break;
    }
    if (D >= 0) break;
    // k = d: only the deletion candidate (from diagonal d-1 of row d-1).
    hist[rowBase + 2 * d] = cell(d, hist[prevBase + 2 * (d - 1)], 0);
    if (D >= 0) break;
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the history backwards from (D, kEnd); kEnd is N - M, the only
  // diagonal that can hold both ends. Collect runs in reverse.
  const rev = [];
  x = N - 1;
  let k = kEnd;
  for (let d = D; d >= 1; d--) {
    const prevBase = (d - 1) * (d - 1);
    const rmV = k > -d ? hist[prevBase + (k - 1 + (d - 1))] : 0;
    const adV = k < d ? hist[prevBase + (k + 1 + (d - 1))] : 0;
    const rm = rmV - 2;
    const ad = adV - 2;
    const canRm = rmV !== 0 && rm + 1 < N;
    const canAd = adV !== 0 && ad - k < M;
    const del = canRm && (!canAd || rm + 1 >= ad);
    const xAfterEdit = del ? rm + 1 : ad;
    const snake = x - xAfterEdit;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: del ? DELETE : INSERT, count: 1 });
    x = del ? rm : ad;
    k = del ? k - 1 : k + 1;
  }
  const x0 = hist[0] - 2;
  if (x0 + 1 > 0) rev.push({ kind: KEEP, count: x0 + 1 });

  // Reverse and merge runs of one kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs.length === 0 ? undefined : runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A patch line's pieces onto the output array: its op, the line's part, and "\n" (or "\n%\n" when the line had no newline). join() assembles them. */
function pushLine(out, op, split, i) {
  out.push(op);
  out.push(split.parts[i]);
  out.push(i < split.last ? '\n' : '\n%\n');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aSplit = splitLines(input.old);
  const bSplit = splitLines(input.new);
  const { a, b } = intern(aSplit, bSplit);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.length === 0 ? undefined : changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length === 0 ? undefined : hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) pushLine(out, '=', aSplit, at);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', aSplit, c.o + i);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', bSplit, c.p + i);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', aSplit, at);
  }
  return out.join('');
}
