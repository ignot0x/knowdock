/**
 * Mapping visible position ↔ source offset (per text box).
 *
 * The editor never shows Markdown as syntax: characters with the flag MARK (from `parseInline`) and
 * block prefixes are invisible. `s2d` maps every source column to a display index, `d2s` maps every
 * display index back to the *canonical* source column – the only places where caret and selection
 * may stand.
 *
 * A column is canonical exactly if `d2s[s2d[col]] === col` holds. Inside hidden syntax (e.g. `**`)
 * `snapCol()` returns the nearest visible boundary.
 */
import { MARK, type Span } from '../md/inline';
import { wordStep } from './doc';

export interface VisMap {
  /** first source column of the box */
  sStart: number;
  /** last source column of the box (exclusive) */
  sEnd: number;
  /** source column (relative to sStart) → display index */
  s2d: Int32Array;
  /** display index → absolute (canonical) source column */
  d2s: Int32Array;
  /** visible text */
  disp: string;
}

/**
 * Builds the mapping for [s0, s1) of a line. Spans with MARK are hidden, tabs are shown as four
 * spaces (one source character → four display characters).
 */
export function buildVisMap(s: string, s0: number, s1: number, spans: Span[]): VisMap {
  const n = Math.max(0, s1 - s0);
  const s2d = new Int32Array(n + 1);
  const d2sArr: number[] = [];
  const parts: string[] = [];
  let dlen = 0;
  for (let si = 0; si < spans.length; si++) {
    const sp = spans[si];
    const a = Math.max(s0, sp.start);
    const b = Math.min(s1, sp.end);
    if (b <= a) continue;
    if (sp.flags & MARK) {
      for (let k = a; k < b; k++) s2d[k - s0] = dlen;
      continue;
    }
    let seg = a;
    for (let k = a; k < b; k++) {
      s2d[k - s0] = dlen;
      if (s.charCodeAt(k) === 9) {
        if (k > seg) parts.push(s.slice(seg, k));
        parts.push('    ');
        for (let t = 0; t < 4; t++) d2sArr.push(k);
        dlen += 4;
        seg = k + 1;
      } else {
        d2sArr.push(k);
        dlen++;
      }
    }
    if (b > seg) parts.push(s.slice(seg, b));
  }
  s2d[n] = dlen;
  d2sArr.push(s1);
  return { sStart: s0, sEnd: s1, s2d, d2s: Int32Array.from(d2sArr), disp: parts.join('') };
}

/** Number of visible characters */
export function dispLen(m: VisMap): number {
  return m.d2s.length - 1;
}

/** Display index of a source column (clamped to the box) */
export function dispIndex(m: VisMap, col: number): number {
  const k = Math.max(0, Math.min(m.sEnd - m.sStart, col - m.sStart));
  return m.s2d[k];
}

/** Canonical source column for a display index */
export function colAt(m: VisMap, d: number): number {
  return m.d2s[Math.max(0, Math.min(m.d2s.length - 1, d))];
}

/** Next canonical source column for `col` (hidden syntax is skipped) */
export function snapCol(m: VisMap, col: number): number {
  return colAt(m, dispIndex(m, col));
}

/** Is the caret at a visible position? */
export function isCanonical(m: VisMap, col: number): boolean {
  return col >= m.sStart && col <= m.sEnd && colAt(m, dispIndex(m, col)) === col;
}

/**
 * Next visible position in direction `dir` within the box.
 * `null` if the box has no visible position left in this direction (line change needed).
 */
export function stepCol(m: VisMap, col: number, dir: 1 | -1): number | null {
  const d = dispIndex(m, col) + dir;
  if (d < 0 || d > dispLen(m)) return null;
  return colAt(m, d);
}

/** Like stepCol(), but jumps across word boundaries (Ctrl+arrow) – only over visible characters. */
export function wordStepCol(m: VisMap, col: number, dir: 1 | -1): number | null {
  const d = wordStep(m.disp, dispIndex(m, col), dir);
  if (d < 0 || d > m.disp.length) return null;
  return colAt(m, d);
}

/** Visible word around a display index (double click): [from, to) as source columns */
export function wordAtCol(m: VisMap, col: number): [number, number] {
  const d = Math.min(dispLen(m), dispIndex(m, col));
  const s = m.disp;
  const isW = (c: string) => /[\p{L}\p{N}_]/u.test(c);
  let a = d;
  let b = d;
  if (d < s.length && !isW(s[d]) && (d === 0 || !isW(s[d - 1]))) return [colAt(m, d), colAt(m, Math.min(s.length, d + 1))];
  while (a > 0 && isW(s[a - 1])) a--;
  while (b < s.length && isW(s[b])) b++;
  return [colAt(m, a), colAt(m, b)];
}
