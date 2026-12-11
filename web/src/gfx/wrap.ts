import type { WrappedLine } from '../contracts';

/**
 * Pure wrapping algorithm (no DOM), so it can be tested with a fake measure.
 *
 * `width(s, e)` returns the width of str[s, e) (CSS px). The renderer maps this
 * to caret positions (O(1) per call, consistent with kerning).
 *
 * Rules:
 *  - `\n` forces a break (a `\r` directly before it does not belong to the line).
 *  - Breaks allowed after whitespace and after hyphens (-, ‐, –, —).
 *    Non-breaking spaces (U+00A0, U+202F) do not break.
 *  - Overlong words are hard-broken at grapheme boundaries (at least 1 grapheme/line).
 *  - Trailing whitespace belongs to the line ([start,end) covers the text without gaps),
 *    but does not count toward the width.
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

/** Wraps str[ps,pe); the last line ends at `lineEnd` (incl. \r). */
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
  let ls = ps; // line start
  let lastWordEnd = ps; // end of the last content (without whitespace) on the line
  let hasContent = false;

  const pushChunk = (cs: number, we: number) => {
    // cs..we = word content, possibly followed by whitespace up to the next chunk
    if (hasContent && width(ls, we) > maxW) {
      out.push({ start: ls, end: cs, width: width(ls, lastWordEnd) });
      ls = cs;
      lastWordEnd = cs;
      hasContent = false;
    }
    if (!hasContent && we > cs && width(ls, we) > maxW) {
      // hard break at grapheme boundaries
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

  let cs = ps; // chunk start
  let we = -1; // start of the trailing whitespace
  const para = str.slice(ps, pe);
  for (const seg of wordSeg.segment(para)) {
    const s = ps + seg.index;
    const e = s + seg.segment.length;
    if (isBreakSpace(str.charCodeAt(s))) {
      if (we < 0) we = s;
      // segment may contain whitespace + other characters (rare) – handle conservatively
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
