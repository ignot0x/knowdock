/**
 * Mapping sichtbare Position ↔ Quelltext-Offset (pro Text-Box).
 *
 * Der Editor zeigt Markdown nie als Syntax: Zeichen mit dem Flag MARK (aus `parseInline`) sowie
 * Block-Präfixe sind unsichtbar. `s2d` bildet jede Quelltext-Spalte auf einen Anzeige-Index ab,
 * `d2s` jeden Anzeige-Index zurück auf die *kanonische* Quelltext-Spalte – die einzigen Stellen,
 * an denen Caret und Selektion stehen dürfen.
 *
 * Kanonisch ist eine Spalte genau dann, wenn `d2s[s2d[col]] === col` gilt. Innerhalb versteckter
 * Syntax (z.B. `**`) liefert `snapCol()` die nächstgelegene sichtbare Grenze.
 */
import { MARK, type Span } from '../md/inline';
import { wordStep } from './doc';

export interface VisMap {
  /** erste Quelltext-Spalte der Box */
  sStart: number;
  /** letzte Quelltext-Spalte der Box (exklusiv) */
  sEnd: number;
  /** Quelltext-Spalte (relativ zu sStart) → Anzeige-Index */
  s2d: Int32Array;
  /** Anzeige-Index → absolute (kanonische) Quelltext-Spalte */
  d2s: Int32Array;
  /** sichtbarer Text */
  disp: string;
}

/**
 * Baut das Mapping für [s0, s1) einer Zeile. Spans mit MARK werden ausgeblendet, Tabs als vier
 * Leerzeichen angezeigt (ein Quelltext-Zeichen → vier Anzeige-Zeichen).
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

/** Anzahl sichtbarer Zeichen */
export function dispLen(m: VisMap): number {
  return m.d2s.length - 1;
}

/** Anzeige-Index einer Quelltext-Spalte (auf die Box begrenzt) */
export function dispIndex(m: VisMap, col: number): number {
  const k = Math.max(0, Math.min(m.sEnd - m.sStart, col - m.sStart));
  return m.s2d[k];
}

/** Kanonische Quelltext-Spalte zu einem Anzeige-Index */
export function colAt(m: VisMap, d: number): number {
  return m.d2s[Math.max(0, Math.min(m.d2s.length - 1, d))];
}

/** Nächste kanonische Quelltext-Spalte zu `col` (versteckte Syntax wird übersprungen) */
export function snapCol(m: VisMap, col: number): number {
  return colAt(m, dispIndex(m, col));
}

/** Steht der Caret an einer sichtbaren Position? */
export function isCanonical(m: VisMap, col: number): boolean {
  return col >= m.sStart && col <= m.sEnd && colAt(m, dispIndex(m, col)) === col;
}

/**
 * Nächste sichtbare Position in Richtung `dir` innerhalb der Box.
 * `null`, wenn die Box in dieser Richtung keine sichtbare Position mehr hat (Zeilenwechsel nötig).
 */
export function stepCol(m: VisMap, col: number, dir: 1 | -1): number | null {
  const d = dispIndex(m, col) + dir;
  if (d < 0 || d > dispLen(m)) return null;
  return colAt(m, d);
}

/** Wie stepCol(), springt aber über Wortgrenzen (Strg+Pfeil) – nur über sichtbare Zeichen. */
export function wordStepCol(m: VisMap, col: number, dir: 1 | -1): number | null {
  const d = wordStep(m.disp, dispIndex(m, col), dir);
  if (d < 0 || d > m.disp.length) return null;
  return colAt(m, d);
}

/** Sichtbares Wort um einen Anzeige-Index (Doppelklick): [von, bis) als Quelltext-Spalten */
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
