/**
 * Inline formatting at source level (testable, without UI):
 * format state of a selection, toggle logic (also for partially formatted selections),
 * deleting without "empty" markup leftovers, copying as valid Markdown, link editing.
 *
 * All functions work on ONE line; the selection [a, b) are source columns.
 */
import { BOLD, CODE, HIGHLIGHT, ITALIC, LINK, MARK, STRIKE, UNDER, WIKI, linkTarget, parseInline, type Span } from '../md/inline';

export interface Fmt {
  flag: number;
  open: string;
  close: string;
}

export const FMT: Record<'bold' | 'italic' | 'underline' | 'strike' | 'code' | 'highlight', Fmt> = {
  bold: { flag: BOLD, open: '**', close: '**' },
  italic: { flag: ITALIC, open: '*', close: '*' },
  underline: { flag: UNDER, open: '<u>', close: '</u>' },
  strike: { flag: STRIKE, open: '~~', close: '~~' },
  code: { flag: CODE, open: '`', close: '`' },
  highlight: { flag: HIGHLIGHT, open: '==', close: '==' },
};

/** A pair of opening and closing delimiter (e.g. `**` … `**`, `[` … `](url)`) */
export interface DelimPair {
  /** opening delimiter [os, oe) */
  os: number;
  oe: number;
  /** closing delimiter [cs, ce) */
  cs: number;
  ce: number;
  /** format flags without MARK */
  flags: number;
  href: string | null;
  /** indices of the two spans in `spans` */
  oi: number;
  ci: number;
}

function isEscape(line: string, sp: Span): boolean {
  return sp.end - sp.start === 1 && line.charCodeAt(sp.start) === 92;
}

/** All delimiter pairs of a line (in source order of the opening delimiters) */
export function delimPairs(line: string, spans: Span[] = parseInline(line)): DelimPair[] {
  const out: DelimPair[] = [];
  const stack: number[] = [];
  for (let i = 0; i < spans.length; i++) {
    const sp = spans[i];
    if (!(sp.flags & MARK)) continue;
    const base = sp.flags & ~MARK;
    if (!base || isEscape(line, sp)) continue;
    const text = line.slice(sp.start, sp.end);
    if (base & LINK) {
      const p = text.indexOf('](');
      if (p === 0) {
        const k = pop(stack, spans, sp);
        if (k >= 0) out.push(pair(spans[k], sp, base, k, i));
      } else if (p > 0) {
        // empty link text: the parser creates `[](url)` as a single span
        out.push({ os: sp.start, oe: sp.start + p, cs: sp.start + p, ce: sp.end, flags: base, href: sp.href, oi: i, ci: i });
      } else stack.push(i);
      continue;
    }
    if (base & WIKI) {
      if (text.startsWith(']]')) {
        const k = pop(stack, spans, sp);
        if (k >= 0) out.push(pair(spans[k], sp, base, k, i));
      } else stack.push(i);
      continue;
    }
    const prev = spans[i - 1];
    const close = !!prev && prev.end === sp.start && prev.flags === base && prev.href === sp.href;
    if (close) {
      const k = pop(stack, spans, sp);
      if (k >= 0) out.push(pair(spans[k], sp, base, k, i));
    } else stack.push(i);
  }
  out.sort((p, q) => p.os - q.os);
  return out;
}

function pop(stack: number[], spans: Span[], sp: Span): number {
  for (let k = stack.length - 1; k >= 0; k--) {
    if (spans[stack[k]].flags === sp.flags && spans[stack[k]].href === sp.href) {
      const v = stack[k];
      stack.length = k;
      return v;
    }
  }
  return -1;
}

function pair(o: Span, c: Span, flags: number, oi: number, ci: number): DelimPair {
  return { os: o.start, oe: o.end, cs: c.start, ce: c.end, flags, href: c.href, oi, ci };
}

function isSpace(line: string, i: number): boolean {
  const c = line.charCodeAt(i);
  return c === 32 || c === 9 || c !== c;
}

/** Flags that lie on ALL visible characters in [a, b) (0 = no visible character) */
export function formatState(line: string, a: number, b: number, spans: Span[] = parseInline(line)): number {
  let all = -1;
  let any = false;
  for (const sp of spans) {
    if (sp.flags & MARK) continue;
    const s = Math.max(sp.start, a);
    const e = Math.min(sp.end, b);
    if (e <= s) continue;
    any = true;
    all &= sp.flags;
  }
  return any ? all : 0;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

function applyEdits(line: string, edits: Edit[]): string {
  // from back to front; at the same position the larger range first (delete before insert)
  edits.sort((p, q) => q.start - p.start || q.end - p.end);
  let out = line;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/**
 * Removes a format from [a, b). Fully covered spans lose their delimiters,
 * partially covered ones are split at the selection edge (respecting the Markdown rule
 * that a delimiter must not border a space).
 */
export function clearFormat(line: string, a: number, b: number, flag: number): { line: string; a: number; b: number } {
  const pairs = delimPairs(line).filter((p) => p.flags & flag);
  const edits: Edit[] = [];
  for (const p of pairs) {
    const open = line.slice(p.os, p.oe);
    const close = line.slice(p.cs, p.ce);
    const cs = p.oe; // content [cs, ce)
    const ce = p.cs;
    if (ce <= a || cs >= b) continue; // no overlap
    if (ce === cs) {
      // empty pair (e.g. `[](url)`): only delete if it lies entirely within the selection
      if (p.os >= a && p.ce <= b) edits.push({ start: p.os, end: p.oe, text: '' }, { start: p.cs, end: p.ce, text: '' });
      continue;
    }
    // left half [cs, a) stays formatted → closing delimiter before the selection
    let left = a;
    while (left > cs && isSpace(line, left - 1)) left--;
    // right half [b, ce) stays formatted → opening delimiter after the selection
    let right = b;
    while (right < ce && isSpace(line, right)) right++;
    if (left > cs) edits.push({ start: left, end: left, text: close });
    else edits.push({ start: p.os, end: p.oe, text: '' });
    if (right < ce) edits.push({ start: right, end: right, text: open });
    else edits.push({ start: p.cs, end: p.ce, text: '' });
  }
  if (!edits.length) return { line, a, b };
  // move the selection boundaries along: an edit before a shifts both, an edit before b only b
  let shiftA = 0;
  let shiftB = 0;
  for (const e of edits) {
    const d = e.text.length - (e.end - e.start);
    if (e.end <= a) { shiftA += d; shiftB += d; }
    else if (e.end <= b) shiftB += d;
  }
  return { line: applyEdits(line, edits), a: a + shiftA, b: b + shiftB };
}

/** Wraps [a, b) with a format (leading/trailing whitespace stays outside) */
export function wrapFormat(line: string, a: number, b: number, fmt: Fmt): { line: string; a: number; b: number } {
  let s = a;
  let e = b;
  while (s < e && isSpace(line, s)) s++;
  while (e > s && isSpace(line, e - 1)) e--;
  if (e <= s) return { line, a, b };
  const out = line.slice(0, s) + fmt.open + line.slice(s, e) + fmt.close + line.slice(e);
  return { line: out, a: s + fmt.open.length, b: e + fmt.open.length };
}

/**
 * Toggles a format in [a, b).
 * - All visible characters of the selection have the format → remove (partially covered spans are split as well).
 * - Otherwise → remove an existing format within the selection and wrap the whole selection.
 */
export function toggleFormat(line: string, a: number, b: number, fmt: Fmt): { line: string; a: number; b: number; on: boolean } {
  const state = formatState(line, a, b);
  if (state & fmt.flag) {
    const r = clearFormat(line, a, b, fmt.flag);
    return { ...r, on: false };
  }
  const c = clearFormat(line, a, b, fmt.flag);
  const w = wrapFormat(c.line, c.a, c.b, fmt);
  return { ...w, on: true };
}

/**
 * Expands a delete range so that fully deleted spans lose their delimiters as well
 * (otherwise e.g. `****` or `[](url)` would remain as visible garbage).
 */
export function expandDelete(line: string, a: number, b: number): [number, number] {
  let s = a;
  let e = b;
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (const p of delimPairs(line)) {
      const inside = p.cs > p.oe ? p.oe >= s && p.cs <= e : p.os >= s && p.ce <= e;
      if (!inside) continue;
      if (p.os < s) { s = p.os; changed = true; }
      if (p.ce > e) { e = p.ce; changed = true; }
    }
    if (!changed) break;
  }
  return [s, e];
}

/**
 * Copies [a, b) as valid Markdown: delimiters of fully contained spans are kept,
 * partially covered spans are copied as plain text (otherwise broken Markdown like `b**` would result).
 */
export function sliceMarkdown(line: string, a: number, b: number): string {
  if (b <= a) return '';
  const spans = parseInline(line);
  const keep = new Set<number>();
  for (const p of delimPairs(line, spans)) {
    const inside = p.cs > p.oe ? p.oe >= a && p.cs <= b : p.os >= a && p.ce <= b;
    if (inside) { keep.add(p.oi); keep.add(p.ci); }
  }
  let out = '';
  for (let i = 0; i < spans.length; i++) {
    const sp = spans[i];
    if (sp.flags & MARK) {
      // only take the escape along if the escaped character also lies within the selection
      if (keep.has(i) || (isEscape(line, sp) && sp.start >= a && sp.end < b)) out += line.slice(sp.start, sp.end);
      continue;
    }
    const s = Math.max(sp.start, a);
    const e = Math.min(sp.end, b);
    if (e > s) out += line.slice(s, e);
  }
  return out;
}

// ------------------------------------------------------------------ Links

export interface LinkRef {
  /** whole markup [start, end) */
  start: number;
  end: number;
  /** visible text [textStart, textEnd) */
  textStart: number;
  textEnd: number;
  /** target (URL or page name) [urlStart, urlEnd) */
  urlStart: number;
  urlEnd: number;
  href: string;
  wiki: boolean;
}

/** Link (or wikilink) whose markup contains the column `col` */
export function findLinkAt(line: string, col: number): LinkRef | null {
  for (const p of delimPairs(line)) {
    if (!(p.flags & (LINK | WIKI)) || col < p.os || col > p.ce) continue;
    const wiki = !!(p.flags & WIKI);
    let urlStart = p.cs;
    let urlEnd = p.ce;
    if (wiki) {
      // `[[Target` or `[[Target|Alias` – the target is part of the opening delimiter
      const open = line.slice(p.os, p.oe);
      const raw = open.slice(2, open.endsWith('|') ? -1 : open.length);
      const lead = raw.length - raw.trimStart().length;
      const trail = raw.length - raw.trimEnd().length;
      urlStart = p.os + 2 + lead;
      urlEnd = p.os + 2 + raw.length - trail;
    } else {
      // `](url)`
      const close = line.slice(p.cs, p.ce);
      const open = close.indexOf('(');
      urlStart = p.cs + open + 1;
      urlEnd = p.ce - 1;
    }
    return { start: p.os, end: p.ce, textStart: p.oe, textEnd: p.cs, urlStart, urlEnd, href: p.href ?? '', wiki };
  }
  return null;
}

/** Sets the URL of a link (empty = remove the link) */
export function setLinkUrl(line: string, ref: LinkRef, url: string): string {
  const u = url.trim();
  if (!u) return removeLink(line, ref);
  if (ref.wiki) return line.slice(0, ref.urlStart) + u.replace(/[[\]|]/g, '') + line.slice(ref.urlEnd);
  // domain-like URLs without scheme are stored with `https://` (e-mail addresses with `mailto:`)
  const v = linkTarget(u) ?? u;
  return line.slice(0, ref.urlStart) + v.replace(/[)\s]/g, (c) => (c === ')' ? '%29' : '%20')) + line.slice(ref.urlEnd);
}

/** Removes the link markup, the visible text remains */
export function removeLink(line: string, ref: LinkRef): string {
  return line.slice(0, ref.start) + line.slice(ref.textStart, ref.textEnd) + line.slice(ref.end);
}

/** Wraps [a, b) as a link (without URL) – for "Ctrl+K" */
export function wrapLink(line: string, a: number, b: number, url = ''): { line: string; a: number; b: number } {
  const text = line.slice(a, b).replace(/[[\]]/g, '\\$&');
  const out = line.slice(0, a) + '[' + text + '](' + url + ')' + line.slice(b);
  return { line: out, a: a + 1, b: a + 1 + text.length };
}
