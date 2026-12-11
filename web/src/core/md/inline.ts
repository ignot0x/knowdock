/**
 * Inline Markdown parser: bold, italic, underline (`<u>`), strikethrough, highlight (`==`),
 * code, link, wikilink, bare URLs, escapes.
 * Returns gapless spans over [from, to) with style flags. Syntax characters carry the flag MARK.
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

/** all inline format flags (without MARK) */
export const FORMATS = BOLD | ITALIC | STRIKE | CODE | UNDER | HIGHLIGHT;

export interface Span {
  start: number;
  end: number;
  flags: number;
  /** LINK: URL, WIKI: target page title */
  href: string | null;
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c !== c; // NaN (end) counts as whitespace
}

function isWord(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c > 127;
}

const PUNCT = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';

/** Punctuation that is not part of a URL at the end of a word */
const TRAIL = '.,;:!?)\'"';

/**
 * Common TLDs: bare domains are only autolinked with one of these,
 * so that file names like `index.ts`, `main.rs` or `notes.md` stay plain text.
 */
const TLDS: ReadonlySet<string> = new Set(
  ('com net org de at ch eu io dev app co uk fr it es nl be pl se no dk fi cz info biz me tv xyz ai gg edu gov tech ' +
    'online site shop blog cloud page link news').split(' '),
);

function isAlpha(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

/** Characters of a host label: letters, digits, hyphen and non-ASCII (IDN) */
function isLabelChar(c: number): boolean {
  return isAlpha(c) || (c >= 48 && c <= 57) || c === 45 || c > 127;
}

/**
 * End of the host labels starting at i (without a trailing dot), or -1 if there is no valid label.
 * Stops in front of a trailing dot, an empty label or a label with a leading hyphen.
 */
function labelsEnd(s: string, i: number, end: number): number {
  let j = i;
  let he = -1;
  for (;;) {
    const ls = j;
    while (j < end && isLabelChar(s.charCodeAt(j))) j++;
    let e = j;
    while (e > ls && s.charCodeAt(e - 1) === 45) e--; // no trailing hyphen
    if (e === ls || s.charCodeAt(ls) === 45) break;
    he = e;
    if (j < end && s.charCodeAt(j) === 46) { j++; continue; }
    break;
  }
  return he;
}

/** End of an optional `:port` behind the host labels */
function portEnd(s: string, he: number, end: number): number {
  if (he < 0 || he >= end || s.charCodeAt(he) !== 58) return he;
  let p = he + 1;
  const ps = p;
  while (p < end && s.charCodeAt(p) >= 48 && s.charCodeAt(p) <= 57) p++;
  return p > ps && p - ps <= 5 ? p : he;
}

function isWww(s: string, i: number): boolean {
  return (s.charCodeAt(i) | 32) === 119 && (s.charCodeAt(i + 1) | 32) === 119 &&
    (s.charCodeAt(i + 2) | 32) === 119 && s.charCodeAt(i + 3) === 46;
}

/**
 * Is [i, le) a domain-like host? Needs at least one dot and an alphabetic TLD;
 * only `www.…` may have a TLD outside the list (but needs `www.<name>.<tld>`).
 */
function isDomain(s: string, i: number, le: number): boolean {
  let d = le - 1;
  while (d >= i && s.charCodeAt(d) !== 46) d--;
  if (d < i) return false; // no dot → no domain
  const ts = d + 1;
  const len = le - ts;
  if (len < 2 || len > 18) return false;
  for (let k = ts; k < le; k++) if (!isAlpha(s.charCodeAt(k))) return false;
  if (isWww(s, i)) {
    let dots = 0;
    for (let k = i; k < le; k++) if (s.charCodeAt(k) === 46) dots++;
    return dots >= 2;
  }
  return TLDS.has(s.slice(ts, le).toLowerCase());
}

/**
 * End of an autolink starting at i (host + optional `:port` + path/query/hash), or -1.
 * The span text stays as typed; the caller builds the `https://` href from it.
 */
function autoLinkEnd(s: string, i: number, end: number): number {
  const le = labelsEnd(s, i, end);
  if (le < 0 || !isDomain(s, i, le)) return -1;
  let k = portEnd(s, le, end);
  if (k < end) {
    const c = s.charCodeAt(k);
    if (c === 47 || c === 63 || c === 35) {
      const ps = k;
      while (k < end && !isSpace(s.charCodeAt(k))) k++;
      while (k > ps && TRAIL.indexOf(s[k - 1]) >= 0) k--;
    }
  }
  return k;
}

/** `scheme:` in front of a colon (http, https, mailto, javascript, …) */
function isScheme(s: string, colon: number): boolean {
  if (!isAlpha(s.charCodeAt(0))) return false;
  for (let k = 1; k < colon; k++) {
    const c = s.charCodeAt(k);
    if (!isAlpha(c) && !(c >= 48 && c <= 57) && c !== 43 && c !== 46 && c !== 45) return false;
  }
  return true;
}

const EMAIL = /^[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}$/;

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
 * Finds a closing emphasis delimiter (`*`, `**`, `_`, `__`, `~~`, `==`).
 * `exact` = only runs of exactly `n` characters close (no `***` special case).
 */
function findCloser(s: string, from: number, end: number, ch: number, n: number, exact = false): number {
  let k = from;
  while (k < end) {
    const c = s.charCodeAt(k);
    if (c === 96) {
      // skip code span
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

    // <u>underlined</u>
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

    // Wikilink [[Target]] / [[Target|Alias]]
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

    // Link [text](url) (also ![alt](url) inline)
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

    // ~~strikethrough~~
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

    // ==highlight==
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

    // bare URL
    if (c === 104 && !(flags & (LINK | WIKI)) && (i === 0 || !isWord(s.charCodeAt(i - 1))) &&
        (s.startsWith('https://', i) || s.startsWith('http://', i))) {
      let k = i;
      while (k < end && !isSpace(s.charCodeAt(k))) k++;
      while (k > i && TRAIL.indexOf(s[k - 1]) >= 0) k--;
      push(out, textStart, i, flags, href);
      push(out, i, k, flags | LINK, s.slice(i, k));
      i = k;
      textStart = i;
      continue;
    }

    // bare domain (www.… / name.tld) – linked for display only, the text stays as typed
    if (!(flags & (LINK | WIKI)) && (isAlpha(c) || (c >= 48 && c <= 57) || c > 127)) {
      const p = i > 0 ? s.charCodeAt(i - 1) : 32;
      if (!isWord(p) && p !== 64 && p !== 46 && p !== 47) {
        const k = autoLinkEnd(s, i, end);
        if (k > i) {
          push(out, textStart, i, flags, href);
          push(out, i, k, flags | LINK, 'https://' + s.slice(i, k));
          i = k;
          textStart = i;
          continue;
        }
      }
    }

    i++;
  }
  push(out, textStart, end, flags, href);
}

/**
 * Target for opening a link: `http(s):`, `mailto:` and absolute paths stay unchanged,
 * domain-like URLs without scheme get `https://`, e-mail addresses `mailto:`,
 * everything else (other schemes like `javascript:`, junk) → null.
 */
export function linkTarget(href: string): string | null {
  const t = href.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!t) return null;
  if (t.charCodeAt(0) === 47) return t; // "/path"
  const colon = t.indexOf(':');
  if (colon > 0 && isScheme(t, colon)) {
    const sc = t.slice(0, colon).toLowerCase();
    if (sc === 'http' || sc === 'https' || sc === 'mailto') return t;
    // host:port (e.g. sub.example.co.uk:8080/a) – looks like a scheme, but is a domain
    const he = labelsEnd(t, 0, colon);
    if (he !== colon || !isDomain(t, 0, he) || !/^\d{1,5}(?:[/?#]|$)/.test(t.slice(colon + 1))) return null;
  }
  const at = t.indexOf('@');
  let cut = t.length;
  for (let k = 0; k < t.length; k++) {
    const c = t.charCodeAt(k);
    if (c === 47 || c === 63 || c === 35) { cut = k; break; }
  }
  if (at > 0 && at < cut) return EMAIL.test(t) ? 'mailto:' + t : null;
  const le = labelsEnd(t, 0, t.length);
  if (le < 0 || !isDomain(t, 0, le)) return null;
  const pe = portEnd(t, le, t.length);
  if (pe < t.length) {
    const c = t.charCodeAt(pe);
    if (c !== 47 && c !== 63 && c !== 35) return null;
  }
  return 'https://' + t;
}

/**
 * Sanitize a URL for output: only http(s), mailto and relative URLs; otherwise null.
 * (Remove control characters so that e.g. "java\nscript:" does not slip through.)
 */
export function safeUrl(u: string): string | null {
  const t = u.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!t) return null;
  if (/^(https?:|mailto:)/i.test(t)) return t;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return null;
  return t;
}

/** Parses [from, to) of a line. */
export function parseInline(s: string, from = 0, to = s.length): Span[] {
  const out: Span[] = [];
  if (to > from) scan(s, from, to, 0, null, out);
  return out;
}

/** Removes inline markup (for titles, search, snippets). */
export function stripInline(s: string): string {
  const spans = parseInline(s);
  let r = '';
  for (const sp of spans) if (!(sp.flags & MARK)) r += s.slice(sp.start, sp.end);
  return r;
}
