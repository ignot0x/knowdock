/** Text document as an array of lines. Positions: {line, col} in UTF-16 code units. */

export interface Pos {
  line: number;
  col: number;
}

export interface Sel {
  anchor: Pos;
  head: Pos;
}

export function pos(line: number, col: number): Pos {
  return { line, col };
}

export function cmpPos(a: Pos, b: Pos): number {
  return a.line - b.line || a.col - b.col;
}

export function eqPos(a: Pos, b: Pos): boolean {
  return a.line === b.line && a.col === b.col;
}

export function selFrom(s: Sel): Pos {
  return cmpPos(s.anchor, s.head) <= 0 ? s.anchor : s.head;
}

export function selTo(s: Sel): Pos {
  return cmpPos(s.anchor, s.head) <= 0 ? s.head : s.anchor;
}

export function selEmpty(s: Sel): boolean {
  return eqPos(s.anchor, s.head);
}

export function cursor(p: Pos): Sel {
  return { anchor: { line: p.line, col: p.col }, head: { line: p.line, col: p.col } };
}

/** End position of a text that is inserted at `from`. */
export function endOf(from: Pos, text: string): Pos {
  let nl = 0;
  let last = -1;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) { nl++; last = i; }
  return nl === 0 ? { line: from.line, col: from.col + text.length } : { line: from.line + nl, col: text.length - last - 1 };
}

export interface ChangeInfo {
  from: Pos;
  /** end of the replaced range in the old document */
  oldTo: Pos;
  /** end of the inserted text in the new document */
  newTo: Pos;
  removed: string;
}

export class Doc {
  lines: string[];
  version = 0;

  constructor(text: string) {
    this.lines = text.split('\n');
    for (let i = 0; i < this.lines.length; i++) {
      const l = this.lines[i];
      if (l.endsWith('\r')) this.lines[i] = l.slice(0, -1);
    }
  }

  get lineCount(): number {
    return this.lines.length;
  }

  text(): string {
    return this.lines.join('\n');
  }

  clamp(p: Pos): Pos {
    const line = Math.max(0, Math.min(this.lines.length - 1, p.line));
    const col = Math.max(0, Math.min(this.lines[line].length, p.col));
    return { line, col };
  }

  end(): Pos {
    const l = this.lines.length - 1;
    return { line: l, col: this.lines[l].length };
  }

  getRange(from: Pos, to: Pos): string {
    if (from.line === to.line) return this.lines[from.line].slice(from.col, to.col);
    const parts = [this.lines[from.line].slice(from.col)];
    for (let i = from.line + 1; i < to.line; i++) parts.push(this.lines[i]);
    parts.push(this.lines[to.line].slice(0, to.col));
    return parts.join('\n');
  }

  replace(from: Pos, to: Pos, text: string): ChangeInfo {
    const removed = this.getRange(from, to);
    const pre = this.lines[from.line].slice(0, from.col);
    const post = this.lines[to.line].slice(to.col);
    const ins = text.split('\n');
    const lastIdx = ins.length - 1;
    const endCol = (lastIdx === 0 ? pre.length : 0) + ins[lastIdx].length;
    ins[0] = pre + ins[0];
    ins[lastIdx] = ins[lastIdx] + post;
    const removeCount = to.line - from.line + 1;
    if (ins.length === 1 && removeCount === 1) {
      this.lines[from.line] = ins[0];
    } else if (ins.length < 5000) {
      this.lines.splice(from.line, removeCount, ...ins);
    } else {
      const tail = this.lines.slice(to.line + 1);
      this.lines.length = from.line;
      for (const l of ins) this.lines.push(l);
      for (const l of tail) this.lines.push(l);
    }
    this.version++;
    return { from, oldTo: to, newTo: { line: from.line + lastIdx, col: endCol }, removed };
  }

  /** word boundaries around col (for double click / Ctrl+arrows) */
  wordAt(p: Pos): [number, number] {
    const s = this.lines[p.line];
    let a = p.col;
    let b = p.col;
    const isW = (c: string) => /[\p{L}\p{N}_]/u.test(c);
    if (a < s.length && !isW(s[a]) && (a === 0 || !isW(s[a - 1]))) return [a, Math.min(s.length, a + 1)];
    while (a > 0 && isW(s[a - 1])) a--;
    while (b < s.length && isW(s[b])) b++;
    return [a, b];
  }
}

const RE_WORD = /[\p{L}\p{N}_]/u;

/** Next word boundary in direction dir (Ctrl+arrow) within a line; -1/len+1 = line change */
export function wordStep(s: string, col: number, dir: 1 | -1): number {
  let i = col;
  if (dir < 0) {
    if (i === 0) return -1;
    while (i > 0 && !RE_WORD.test(s[i - 1])) i--;
    while (i > 0 && RE_WORD.test(s[i - 1])) i--;
    return i;
  }
  if (i >= s.length) return s.length + 1;
  while (i < s.length && !RE_WORD.test(s[i])) i++;
  while (i < s.length && RE_WORD.test(s[i])) i++;
  return i;
}

/** Step by one grapheme (surrogate pairs taken into account) */
export function charStep(s: string, col: number, dir: 1 | -1): number {
  if (dir < 0) {
    if (col <= 0) return -1;
    const c = s.charCodeAt(col - 1);
    if (c >= 0xdc00 && c <= 0xdfff && col >= 2) {
      const h = s.charCodeAt(col - 2);
      if (h >= 0xd800 && h <= 0xdbff) return col - 2;
    }
    return col - 1;
  }
  if (col >= s.length) return s.length + 1;
  const c = s.charCodeAt(col);
  if (c >= 0xd800 && c <= 0xdbff && col + 1 < s.length) return col + 2;
  return col + 1;
}
