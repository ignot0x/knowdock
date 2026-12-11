/** Pure helper functions for editor commands (line-based, testable). */
import { startsBlock } from '../md/blocks';

const RE_ITEM = /^([ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/;
const RE_ITEM_EMPTY_TASK = /^([ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]+)\[[ xX]\]$/;
const RE_QUOTE = /^([ \t]*>[ \t]?)+/;

export type Continuation =
  /** new line with this prefix */
  | { kind: 'continue'; prefix: string }
  /** empty item: remove the marker (or outdent if indented) */
  | { kind: 'exit'; replaceWith: string }
  | null;

/**
 * Determines how Enter in `line` continues the list. `col` = caret column.
 * Empty item → leave the list (indented: outdent one level).
 */
export function listContinuation(line: string, col = line.length): Continuation {
  let m = RE_ITEM.exec(line);
  const emptyTask = !m || m[0].length !== line.length ? RE_ITEM_EMPTY_TASK.exec(line) : null;
  if (emptyTask) m = null;
  if (m || emptyTask) {
    const mm = (m ?? emptyTask)!;
    const prefixLen = m ? m[0].length : line.length;
    if (col < prefixLen && col <= mm[1].length) return null; // caret before the marker → normal line break
    const content = line.slice(prefixLen);
    if (content.trim() === '' && col >= prefixLen - (emptyTask ? 3 : 0)) {
      const ws = mm[1];
      if (ws.length > 0) return { kind: 'exit', replaceWith: outdent(line) };
      return { kind: 'exit', replaceWith: '' };
    }
    const ws = mm[1];
    let marker = mm[2];
    if (mm[3] !== undefined) marker = String(parseInt(mm[3], 10) + 1) + mm[4];
    const task = (m && m[6]) || emptyTask ? '[ ] ' : '';
    return { kind: 'continue', prefix: ws + marker + ' ' + task };
  }
  const q = RE_QUOTE.exec(line);
  if (q) {
    if (line.slice(q[0].length).trim() === '') return { kind: 'exit', replaceWith: '' };
    return { kind: 'continue', prefix: q[0].endsWith(' ') ? q[0] : q[0] + ' ' };
  }
  return null;
}

/** Adds one indentation level (tab). */
export function indent(line: string): string {
  return '\t' + line;
}

/** Removes one indentation level (tab or up to 4 spaces). */
export function outdent(line: string): string {
  if (line.startsWith('\t')) return line.slice(1);
  let n = 0;
  while (n < 4 && line.charCodeAt(n) === 32) n++;
  return line.slice(n);
}

/** Length of the indentation change (for caret correction) */
export function outdentLen(line: string): number {
  return line.length - outdent(line).length;
}

const RE_TASK = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[([ xX])\]/;
const RE_LIST = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)/;

/**
 * Toggle checkbox. If the line is not a task, it becomes one.
 * Returns the new line and the length change before the content.
 */
export function toggleTask(line: string): { line: string; delta: number } {
  const t = RE_TASK.exec(line);
  if (t) {
    const on = t[2] !== ' ';
    const p = t[1].length + 1;
    return { line: line.slice(0, p) + (on ? ' ' : 'x') + line.slice(p + 1), delta: 0 };
  }
  const l = RE_LIST.exec(line);
  if (l) return { line: l[1] + '[ ] ' + line.slice(l[1].length), delta: 4 };
  const ws = /^[ \t]*/.exec(line)![0];
  return { line: ws + '- [ ] ' + line.slice(ws.length), delta: 6 };
}

/** Sets/removes symmetric markup around [a, b) of a line. */
export function toggleWrap(line: string, a: number, b: number, mark: string): { line: string; a: number; b: number } {
  const n = mark.length;
  if (a >= n && line.slice(a - n, a) === mark && line.slice(b, b + n) === mark) {
    return { line: line.slice(0, a - n) + line.slice(a, b) + line.slice(b + n), a: a - n, b: b - n };
  }
  if (b - a >= 2 * n && line.slice(a, a + n) === mark && line.slice(b - n, b) === mark) {
    return { line: line.slice(0, a) + line.slice(a + n, b - n) + line.slice(b), a, b: b - 2 * n };
  }
  return { line: line.slice(0, a) + mark + line.slice(a, b) + mark + line.slice(b), a: a + n, b: b + n };
}

/** Block prefix of a line (list, heading, quote), e.g. for slash commands. */
export function linePrefixLen(line: string): number {
  const m = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+|[ \t]*>[ \t]?)/.exec(line);
  return m ? m[0].length : 0;
}

/**
 * Backspace at the start of the visible content: converts heading, list item or quote into a
 * paragraph (like Notion). Indented list items outdent one level first.
 * `null` = the line has no block prefix → normal deletion.
 */
export function backspaceAtStart(line: string, prefix: number, isList: boolean): { line: string; col: number } | null {
  if (prefix <= 0 || prefix > line.length) return null;
  if (isList) {
    const nl = outdent(line);
    const d = line.length - nl.length;
    if (d > 0) return { line: nl, col: Math.max(0, prefix - d) };
  }
  return { line: line.slice(prefix), col: 0 };
}

/**
 * Put block content on its own lines when pasting: if the text starts with a block marker
 * (heading, list, quote, code block, table, HR) or contains an empty line, it gets its own line
 * before and after the surrounding line text.
 * @param before text of the line before the caret
 * @param after text of the line after the caret
 */
export function adjustPaste(before: string, after: string, text: string): string {
  const lines = text.split('\n');
  let block = false;
  for (let i = 0; i < lines.length; i++) {
    if ((i > 0 && !lines[i].trim()) || startsBlock(lines[i])) { block = true; break; }
  }
  if (!block) return text;
  if (before) text = '\n' + text;
  if (after.trim()) text += '\n';
  return text;
}
