import type { WrappedLine } from '../contracts';

/**
 * Reiner Umbruch-Algorithmus (ohne DOM), damit er mit einem Fake-Measure testbar ist.
 *
 * `width(s, e)` liefert die Breite von str[s, e) (CSS-px). Der Renderer bildet das
 * auf Caret-Positionen ab (O(1) pro Aufruf, kerning-konsistent).
 *
 * Regeln:
 *  - `\n` erzwingt Umbruch (ein `\r` direkt davor gehört nicht zur Zeile).
 *  - Umbruch erlaubt nach Leerraum und nach Bindestrichen (-, ‐, –, —).
 *    Geschütztes Leerzeichen (U+00A0, U+202F) bricht nicht.
 *  - Überlange Wörter werden an Graphem-Grenzen hart umbrochen (mind. 1 Graphem/Zeile).
 *  - Leerraum am Zeilenende gehört zur Zeile ([start,end) deckt den Text lückenlos ab),
 *    zählt aber nicht zur Breite.
 */

const wordSeg = new Intl.Segmenter(undefined, { granularity: 'word' });
const graphemeSeg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export type RangeWidth = (start: number, end: number) => number;

function isBreakSpace(c: number): boolean {
  return (
    c === 0x20 ||
    c === 0x09 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200b && c !== 0x2007) ||
    c === 0x205f ||
    c === 0x3000
  );
}

function isHyphen(c: number): boolean {
  return c === 0x2d || c === 0x2010 || c === 0x2013 || c === 0x2014;
}

export function wrapText(str: string, maxWidth: number, width: RangeWidth): WrappedLine[] {
  const out: WrappedLine[] = [];
  const len = str.length;
  let ps = 0;
  for (;;) {
    let nl = str.indexOf('\n', ps);
    const hard = nl >= 0;
    if (!hard) nl = len;
    let pe = nl;
    if (hard && pe > ps && str.charCodeAt(pe - 1) === 0x0d) pe--;
    wrapParagraph(str, ps, pe, nl, maxWidth, width, out);
    if (!hard) break;
    ps = nl + 1;
  }
  return out;
}

/** Bricht str[ps,pe) um; die letzte Zeile endet bei `lineEnd` (inkl. \r). */
function wrapParagraph(
  str: string,
  ps: number,
  pe: number,
  lineEnd: number,
  maxW: number,
  width: RangeWidth,
  out: WrappedLine[],
): void {
  if (ps === pe) {
    out.push({ start: ps, end: lineEnd, width: 0 });
    return;
  }
  let ls = ps; // Zeilenanfang
  let lastWordEnd = ps; // Ende des letzten Inhalts (ohne Leerraum) auf der Zeile
  let hasContent = false;

  const pushChunk = (cs: number, we: number) => {
    // cs..we = Wortinhalt, danach evtl. Leerraum bis zum nächsten Chunk
    if (hasContent && width(ls, we) > maxW) {
      out.push({ start: ls, end: cs, width: width(ls, lastWordEnd) });
      ls = cs;
      lastWordEnd = cs;
      hasContent = false;
    }
    if (!hasContent && we > cs && width(ls, we) > maxW) {
      // hartes Umbrechen an Graphem-Grenzen
      let pieceStart = ls;
      let prev = -1;
      for (const g of graphemeSeg.segment(str.slice(cs, we))) {
        const b = cs + g.index + g.segment.length;
        if (prev > pieceStart && width(pieceStart, b) > maxW) {
          out.push({ start: pieceStart, end: prev, width: width(pieceStart, prev) });
          pieceStart = prev;
        }
        prev = b;
      }
      ls = pieceStart;
    }
    lastWordEnd = we;
    hasContent = true;
  };

  let cs = ps; // Chunk-Anfang
  let we = -1; // Beginn des nachlaufenden Leerraums
  const para = str.slice(ps, pe);
  for (const seg of wordSeg.segment(para)) {
    const s = ps + seg.index;
    const e = s + seg.segment.length;
    if (isBreakSpace(str.charCodeAt(s))) {
      if (we < 0) we = s;
      // Segment kann Leerraum + anderes enthalten (selten) – konservativ behandeln
      continue;
    }
    if (we >= 0) {
      pushChunk(cs, we);
      cs = s;
      we = -1;
    }
    if (isHyphen(str.charCodeAt(e - 1)) && e < pe) {
      pushChunk(cs, e);
      cs = e;
    }
  }
  if (cs < pe || !hasContent) pushChunk(cs, we < 0 ? pe : we);
  out.push({ start: ls, end: lineEnd, width: hasContent ? width(ls, lastWordEnd) : 0 });
}
