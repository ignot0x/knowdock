/**
 * Inline-Markdown-Parser: fett, kursiv, unterstrichen (`<u>`), durchgestrichen, hervorgehoben (`==`),
 * Code, Link, Wikilink, nackte URLs, Escapes.
 * Liefert lückenlose Spans über [from, to) mit Stil-Flags. Syntax-Zeichen tragen das Flag MARK.
 */

export const BOLD = 1;
export const ITALIC = 2;
export const STRIKE = 4;
export const CODE = 8;
export const LINK = 16;
export const WIKI = 32;
export const MARK = 64;
export const UNDER = 128;
export const HIGHLIGHT = 256;

/** alle Inline-Format-Flags (ohne MARK) */
export const FORMATS = BOLD | ITALIC | STRIKE | CODE | UNDER | HIGHLIGHT;

export interface Span {
  start: number;
  end: number;
  flags: number;
  /** LINK: URL, WIKI: Zielseiten-Titel */
  href: string | null;
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c !== c; // NaN (Ende) gilt als Leerraum
}

function isWord(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c > 127;
}

const PUNCT = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';

function push(out: Span[], start: number, end: number, flags: number, href: string | null): void {
  if (end <= start) return;
  const last = out.length ? out[out.length - 1] : null;
  if (last && last.end === start && last.flags === flags && last.href === href) {
    last.end = end;
    return;
  }
  out.push({ start, end, flags, href });
}

/**
 * Sucht schließenden Emphasis-Delimiter (`*`, `**`, `_`, `__`, `~~`, `==`).
 * `exact` = nur Läufe aus genau `n` Zeichen schließen (kein `***`-Sonderfall).
 */
function findCloser(s: string, from: number, end: number, ch: number, n: number, exact = false): number {
  let k = from;
  while (k < end) {
    const c = s.charCodeAt(k);
    if (c === 96) {
      // Code-Span überspringen
      let r = 0;
      while (s.charCodeAt(k + r) === 96) r++;
      const close = s.indexOf('`'.repeat(r), k + r);
      k = close >= 0 && close < end ? close + r : k + r;
      continue;
    }
    if (c === 92) { k += 2; continue; }
    if (c === ch) {
      let r = 0;
      while (k + r < end && s.charCodeAt(k + r) === ch) r++;
      if (k > from && !isSpace(s.charCodeAt(k - 1))) {
        if (r === n || (!exact && r === 3 && ch !== 126)) {
          const pos = k + r - n;
          if (ch !== 95 || !isWord(s.charCodeAt(k + r))) return pos;
        }
      }
      k += r;
      continue;
    }
    k++;
  }
  return -1;
}

function findBracket(s: string, from: number, end: number): number {
  let depth = 0;
  for (let k = from; k < end; k++) {
    const c = s.charCodeAt(k);
    if (c === 92) { k++; continue; }
    if (c === 91) depth++;
    else if (c === 93) {
      if (depth === 0) return k;
      depth--;
    }
  }
  return -1;
}

function scan(s: string, i: number, end: number, flags: number, href: string | null, out: Span[]): void {
  let textStart = i;
  while (i < end) {
    const c = s.charCodeAt(i);

    // Escape
    if (c === 92 && i + 1 < end && PUNCT.indexOf(s[i + 1]) >= 0) {
      push(out, textStart, i, flags, href);
      push(out, i, i + 1, flags | MARK, href);
      push(out, i + 1, i + 2, flags, href);
      i += 2;
      textStart = i;
      continue;
    }

    // Code-Span
    if (c === 96) {
      let n = 0;
      while (i + n < end && s.charCodeAt(i + n) === 96) n++;
      let k = i + n;
      let found = -1;
      while (k < end) {
        const p = s.indexOf('`', k);
        if (p < 0 || p >= end) break;
        let m = 0;
        while (p + m < end && s.charCodeAt(p + m) === 96) m++;
        if (m === n) { found = p; break; }
        k = p + m;
      }
      if (found >= 0) {
        push(out, textStart, i, flags, href);
        push(out, i, i + n, flags | CODE | MARK, href);
        push(out, i + n, found, flags | CODE, href);
        push(out, found, found + n, flags | CODE | MARK, href);
        i = found + n;
        textStart = i;
      } else {
        i += n;
      }
      continue;
    }

    // <u>unterstrichen</u>
    if (c === 60 && !(flags & UNDER) && s.startsWith('<u>', i)) {
      const close = s.indexOf('</u>', i + 3);
      if (close > i + 3 && close + 4 <= end) {
        const f = flags | UNDER;
        push(out, textStart, i, flags, href);
        push(out, i, i + 3, f | MARK, href);
        scan(s, i + 3, close, f, href, out);
        push(out, close, close + 4, f | MARK, href);
        i = close + 4;
        textStart = i;
        continue;
      }
    }

    // Wikilink [[Ziel]] / [[Ziel|Alias]]
    if (c === 91 && s.charCodeAt(i + 1) === 91 && !(flags & LINK)) {
      const close = s.indexOf(']]', i + 2);
      if (close > i + 2 && close + 2 <= end) {
        const inner = s.slice(i + 2, close);
        if (inner.indexOf('[') < 0) {
          const bar = inner.indexOf('|');
          const target = (bar >= 0 ? inner.slice(0, bar) : inner).trim();
          push(out, textStart, i, flags, href);
          if (bar >= 0) {
            push(out, i, i + 3 + bar, flags | WIKI | MARK, target);
            push(out, i + 3 + bar, close, flags | WIKI, target);
          } else {
            push(out, i, i + 2, flags | WIKI | MARK, target);
            push(out, i + 2, close, flags | WIKI, target);
          }
          push(out, close, close + 2, flags | WIKI | MARK, target);
          i = close + 2;
          textStart = i;
          continue;
        }
      }
    }

    // Link [Text](url) (auch ![alt](url) inline)
    if (c === 91 && !(flags & (LINK | WIKI))) {
      const cb = findBracket(s, i + 1, end);
      if (cb > i && s.charCodeAt(cb + 1) === 40) {
        const cp = s.indexOf(')', cb + 2);
        if (cp > 0 && cp < end) {
          const url = s.slice(cb + 2, cp).trim().split(/\s+/)[0] || '';
          const img = i > 0 && s.charCodeAt(i - 1) === 33 && i - 1 >= textStart;
          push(out, textStart, img ? i - 1 : i, flags, href);
          push(out, img ? i - 1 : i, i + 1, flags | LINK | MARK, url);
          scan(s, i + 1, cb, flags | LINK, url, out);
          push(out, cb, cp + 1, flags | LINK | MARK, url);
          i = cp + 1;
          textStart = i;
          continue;
        }
      }
    }

    // Emphasis * _ ** __
    if (c === 42 || c === 95) {
      const n = s.charCodeAt(i + 1) === c ? 2 : 1;
      const after = s.charCodeAt(i + n);
      const okOpen = i + n < end && !isSpace(after) && (c !== 95 || i === 0 || !isWord(s.charCodeAt(i - 1)));
      if (okOpen) {
        const close = findCloser(s, i + n, end, c, n);
        if (close > i + n) {
          const f = flags | (n === 2 ? BOLD : ITALIC);
          push(out, textStart, i, flags, href);
          push(out, i, i + n, f | MARK, href);
          scan(s, i + n, close, f, href, out);
          push(out, close, close + n, f | MARK, href);
          i = close + n;
          textStart = i;
          continue;
        }
      }
      i += n;
      continue;
    }

    // ~~durchgestrichen~~
    if (c === 126 && s.charCodeAt(i + 1) === 126) {
      if (i + 2 < end && !isSpace(s.charCodeAt(i + 2))) {
        const close = findCloser(s, i + 2, end, 126, 2);
        if (close > i + 2) {
          const f = flags | STRIKE;
          push(out, textStart, i, flags, href);
          push(out, i, i + 2, f | MARK, href);
          scan(s, i + 2, close, f, href, out);
          push(out, close, close + 2, f | MARK, href);
          i = close + 2;
          textStart = i;
          continue;
        }
      }
      i += 2;
      continue;
    }

    // ==hervorgehoben==
    if (c === 61 && s.charCodeAt(i + 1) === 61) {
      if (i + 2 < end && !isSpace(s.charCodeAt(i + 2))) {
        const close = findCloser(s, i + 2, end, 61, 2, true);
        if (close > i + 2) {
          const f = flags | HIGHLIGHT;
          push(out, textStart, i, flags, href);
          push(out, i, i + 2, f | MARK, href);
          scan(s, i + 2, close, f, href, out);
          push(out, close, close + 2, f | MARK, href);
          i = close + 2;
          textStart = i;
          continue;
        }
      }
      i += 2;
      continue;
    }

    // nackte URL
    if (c === 104 && !(flags & (LINK | WIKI)) && (i === 0 || !isWord(s.charCodeAt(i - 1))) &&
        (s.startsWith('https://', i) || s.startsWith('http://', i))) {
      let k = i;
      while (k < end && !isSpace(s.charCodeAt(k))) k++;
      while (k > i && '.,;:!?)\'"'.indexOf(s[k - 1]) >= 0) k--;
      push(out, textStart, i, flags, href);
      push(out, i, k, flags | LINK, s.slice(i, k));
      i = k;
      textStart = i;
      continue;
    }

    i++;
  }
  push(out, textStart, end, flags, href);
}

/**
 * URL für die Ausgabe entschärfen: nur http(s), mailto und relative URLs; sonst null.
 * (Steuerzeichen entfernen, damit z.B. „java\nscript:“ nicht durchrutscht.)
 */
export function safeUrl(u: string): string | null {
  const t = u.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!t) return null;
  if (/^(https?:|mailto:)/i.test(t)) return t;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return null;
  return t;
}

/** Parst [from, to) einer Zeile. */
export function parseInline(s: string, from = 0, to = s.length): Span[] {
  const out: Span[] = [];
  if (to > from) scan(s, from, to, 0, null, out);
  return out;
}

/** Entfernt Inline-Markup (für Titel, Suche, Snippets). */
export function stripInline(s: string): string {
  const spans = parseInline(s);
  let r = '';
  for (const sp of spans) if (!(sp.flags & MARK)) r += s.slice(sp.start, sp.end);
  return r;
}
