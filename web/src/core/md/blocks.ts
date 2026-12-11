/**
 * Line-based, incremental block parser.
 *
 * A block covers a contiguous range of lines. Single-line blocks: paragraph, heading,
 * list item (bullet/numbered/checkbox), image, divider, blank line. Multi-line: code (fence),
 * quote, callout, table. `{{subpages}}` on its own line is a dynamic list of the page's subpages.
 *
 * Incremental: `reparse()` re-parses from the block before the change until a new block boundary
 * coincides with an old (shifted) boundary behind the change. Unchanged block objects are
 * kept (so that their layout caches stay valid).
 */

export type BlockType =
  | 'blank' | 'para' | 'heading' | 'bullet' | 'ordered' | 'task'
  | 'quote' | 'callout' | 'code' | 'hr' | 'image' | 'table' | 'subpages';

export interface Block {
  type: BlockType;
  /** first line (index in doc.lines) */
  start: number;
  /** number of lines */
  count: number;
  /** heading: 1-6; lists: nesting depth (0 = top level) */
  level: number;
  /** lists: indentation width in columns (tab = 4) */
  indent: number;
  /** length of the prefix of the first line (list marker, `## `, `> `) */
  prefix: number;
  /** checkbox checked */
  checked: boolean;
  /** code: language; callout: type (lowercase); image: URL; ordered: marker text */
  info: string;
  /** code fence closed? */
  closed: boolean;
  /** layout cache (belongs to the UI) */
  lay: unknown;
  /** height in px (layout or estimate), < 0 = unknown */
  height: number;
}

const RE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)/;
const RE_HEADING = /^(#{1,6})(?:[ \t]+|$)/;
const RE_HR = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const RE_LIST = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+/;
const RE_TASK = /^\[([ xX])\](?:[ \t]+|$)/;
const RE_QUOTE = /^ {0,3}>/;
const RE_QUOTE_PREFIX = /^ {0,3}> ?/;
const RE_CALLOUT = /^ {0,3}> ?\[!([A-Za-z]+)\][+-]?[ \t]*/;
const RE_IMAGE = /^[ \t]*!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)[ \t]*$/;
const RE_DELIM = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const RE_BLANK = /^[ \t]*$/;
const RE_SUBPAGES = /^[ \t]*\{\{subpages\}\}[ \t]*$/i;

/** Markdown of the subpages block */
export const SUBPAGES_MD = '{{subpages}}';
const RE_BLOCK_START = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|(?:[-*+]|\d{1,9}[.)])[ \t]+|`{3,}|~{3,}|\||-{3,}[ \t]*$|\*{3,}[ \t]*$|_{3,}[ \t]*$)/;

export function isListType(t: BlockType): boolean {
  return t === 'bullet' || t === 'ordered' || t === 'task';
}

/** Does the line start with a block marker (heading, list, quote, fence, table, HR)? */
export function startsBlock(line: string): boolean {
  return RE_BLOCK_START.test(line);
}

function mk(type: BlockType, start: number, count: number): Block {
  return { type, start, count, level: 0, indent: 0, prefix: 0, checked: false, info: '', closed: false, lay: null, height: -1 };
}

/** Indentation width (tab = up to the next multiple of 4) */
export function indentWidth(ws: string): number {
  let w = 0;
  for (let i = 0; i < ws.length; i++) w = ws.charCodeAt(i) === 9 ? (w + 4) - (w % 4) : w + 1;
  return w;
}

export function isTableDelim(line: string): boolean {
  return line.indexOf('|') >= 0 && line.indexOf('-') >= 0 && RE_DELIM.test(line);
}

/** Parses exactly one block from line i, appends it to out and returns the next line. */
function parseOne(lines: string[], i: number, st: number[], out: Block[]): number {
  const s = lines[i];
  let m: RegExpExecArray | null;

  if (RE_BLANK.test(s)) {
    st.length = 0;
    out.push(mk('blank', i, 1));
    return i + 1;
  }

  // check list first (but divider "- - -" / "***" takes precedence)
  if (!RE_HR.test(s) && (m = RE_LIST.exec(s))) {
    const ws = m[1];
    const marker = m[2];
    const w = indentWidth(ws);
    while (st.length && w < st[st.length - 1]) st.pop();
    if (!st.length || w > st[st.length - 1]) st.push(w);
    const isNum = marker.length > 1 || (marker.charCodeAt(0) >= 48 && marker.charCodeAt(0) <= 57);
    const b = mk(isNum ? 'ordered' : 'bullet', i, 1);
    b.level = st.length - 1;
    b.indent = w;
    b.prefix = m[0].length;
    b.info = marker;
    const t = RE_TASK.exec(s.slice(m[0].length));
    if (t) {
      b.type = 'task';
      b.checked = t[1] !== ' ';
      b.prefix += t[0].length;
    }
    out.push(b);
    return i + 1;
  }
  st.length = 0;

  if ((m = RE_FENCE.exec(s))) {
    const fch = m[1].charCodeAt(0);
    const flen = m[1].length;
    let j = i + 1;
    let closed = false;
    for (; j < lines.length; j++) {
      const l = lines[j];
      let k = 0;
      while (k < 3 && l.charCodeAt(k) === 32) k++;
      let n = 0;
      while (l.charCodeAt(k + n) === fch) n++;
      if (n >= flen && RE_BLANK.test(l.slice(k + n))) { closed = true; break; }
    }
    const b = mk('code', i, (closed ? j + 1 : j) - i);
    b.info = m[2];
    b.closed = closed;
    out.push(b);
    return i + b.count;
  }

  if ((m = RE_HEADING.exec(s))) {
    const b = mk('heading', i, 1);
    b.level = m[1].length;
    b.prefix = m[0].length;
    out.push(b);
    return i + 1;
  }

  if (RE_HR.test(s)) {
    out.push(mk('hr', i, 1));
    return i + 1;
  }

  if (RE_QUOTE.test(s)) {
    let j = i + 1;
    while (j < lines.length && RE_QUOTE.test(lines[j]) && !RE_CALLOUT.test(lines[j])) j++;
    const c = RE_CALLOUT.exec(s);
    const b = mk(c ? 'callout' : 'quote', i, j - i);
    if (c) {
      b.info = c[1].toLowerCase();
      b.prefix = c[0].length;
    } else {
      b.prefix = RE_QUOTE_PREFIX.exec(s)![0].length;
    }
    out.push(b);
    return j;
  }

  if (i + 1 < lines.length && s.indexOf('|') >= 0 && isTableDelim(lines[i + 1])) {
    let j = i + 2;
    while (j < lines.length && lines[j].indexOf('|') >= 0 && !RE_BLANK.test(lines[j])) j++;
    out.push(mk('table', i, j - i));
    return j;
  }

  if ((m = RE_IMAGE.exec(s))) {
    const b = mk('image', i, 1);
    b.info = m[2];
    out.push(b);
    return i + 1;
  }

  if (RE_SUBPAGES.test(s)) {
    out.push(mk('subpages', i, 1));
    return i + 1;
  }

  out.push(mk('para', i, 1));
  return i + 1;
}

export function parseBlocks(lines: string[]): Block[] {
  const out: Block[] = [];
  const st: number[] = [];
  let i = 0;
  while (i < lines.length) i = parseOne(lines, i, st, out);
  return out;
}

/** Index of the block that contains line `line` (or the last block with start <= line). */
export function findBlock(blocks: Block[], line: number): number {
  let lo = 0;
  let hi = blocks.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (blocks[mid].start <= line) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export interface ReparseResult {
  /** index of the first replaced block */
  from: number;
  /** number of removed old blocks */
  removed: number;
  /** number of inserted new blocks */
  added: number;
}

/**
 * Updates `blocks` in place after a change.
 * @param editStart first changed line
 * @param oldEditEnd last affected line in the old document (inclusive)
 * @param newEditEnd last affected line in the new document (inclusive)
 */
export function reparse(blocks: Block[], lines: string[], editStart: number, oldEditEnd: number, newEditEnd: number): ReparseResult {
  if (blocks.length === 0) {
    const fresh = parseBlocks(lines);
    blocks.push(...fresh);
    return { from: 0, removed: 0, added: fresh.length };
  }
  const delta = newEditEnd - oldEditEnd;
  let bi = findBlock(blocks, editStart);
  if (bi > 0) bi--;
  while (bi > 0 && isListType(blocks[bi].type) && isListType(blocks[bi - 1].type)) bi--;

  const startLine = blocks[bi].start;
  const st: number[] = [];
  const fresh: Block[] = [];
  let i = startLine;
  let j = bi;
  let synced = false;
  while (i < lines.length) {
    if (i > newEditEnd) {
      const oldLine = i - delta;
      while (j < blocks.length && blocks[j].start < oldLine) j++;
      if (j < blocks.length && blocks[j].start === oldLine) {
        // list levels depend on the stack: only synchronize if old and new stack are the same (empty)
        // or the block is not a list item at all (the stack is reset anyway in that case).
        const ob = blocks[j];
        if (!isListType(ob.type) || (st.length === 0 && (j === 0 || !isListType(blocks[j - 1].type)))) {
          synced = true;
          break;
        }
      }
    }
    i = parseOne(lines, i, st, fresh);
  }
  if (!synced) j = blocks.length;

  // reuse unchanged blocks before the change (layout cache is kept)
  let p = bi;
  for (let k = 0; k < fresh.length; k++) {
    const nb = fresh[k];
    if (nb.start + nb.count > editStart) break;
    while (p < j && blocks[p].start < nb.start) p++;
    const ob = blocks[p];
    if (p < j && ob.start === nb.start && ob.count === nb.count && ob.type === nb.type &&
        ob.level === nb.level && ob.prefix === nb.prefix && ob.checked === nb.checked && ob.info === nb.info) {
      fresh[k] = ob;
    }
  }

  if (delta !== 0) for (let k = j; k < blocks.length; k++) blocks[k].start += delta;
  const removed = j - bi;
  if (fresh.length < 2000) blocks.splice(bi, removed, ...fresh);
  else {
    const tail = blocks.slice(j);
    blocks.length = bi;
    for (let k = 0; k < fresh.length; k++) blocks.push(fresh[k]);
    for (let k = 0; k < tail.length; k++) blocks.push(tail[k]);
  }
  return { from: bi, removed, added: fresh.length };
}

/** Prefix of a quote line (`> `) */
export function quotePrefixLen(line: string): number {
  const m = RE_QUOTE_PREFIX.exec(line);
  return m ? m[0].length : 0;
}

export function calloutPrefixLen(line: string): number {
  const m = RE_CALLOUT.exec(line);
  return m ? m[0].length : 0;
}

/** Image line: [alt, url] */
export function parseImageLine(line: string): [string, string] | null {
  const m = RE_IMAGE.exec(line);
  return m ? [m[1], m[2]] : null;
}
