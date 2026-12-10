/** Reine Hilfsfunktionen für Editor-Befehle (zeilenbasiert, testbar). */
import { startsBlock } from '../md/blocks';

const RE_ITEM = /^([ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/;
const RE_ITEM_EMPTY_TASK = /^([ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]+)\[[ xX]\]$/;
const RE_QUOTE = /^([ \t]*>[ \t]?)+/;

export type Continuation =
  /** neue Zeile mit diesem Präfix */
  | { kind: 'continue'; prefix: string }
  /** leerer Eintrag: Marker entfernen (bzw. ausrücken, wenn eingerückt) */
  | { kind: 'exit'; replaceWith: string }
  | null;

/**
 * Bestimmt, wie Enter in `line` die Liste fortsetzt. `col` = Caret-Spalte.
 * Leerer Eintrag → Liste verlassen (eingerückt: eine Ebene ausrücken).
 */
export function listContinuation(line: string, col = line.length): Continuation {
  let m = RE_ITEM.exec(line);
  const emptyTask = !m || m[0].length !== line.length ? RE_ITEM_EMPTY_TASK.exec(line) : null;
  if (emptyTask) m = null;
  if (m || emptyTask) {
    const mm = (m ?? emptyTask)!;
    const prefixLen = m ? m[0].length : line.length;
    if (col < prefixLen && col <= mm[1].length) return null; // Caret vor dem Marker → normaler Zeilenumbruch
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

/** Fügt eine Einrückungsebene (Tab) hinzu. */
export function indent(line: string): string {
  return '\t' + line;
}

/** Entfernt eine Einrückungsebene (Tab oder bis zu 4 Leerzeichen). */
export function outdent(line: string): string {
  if (line.startsWith('\t')) return line.slice(1);
  let n = 0;
  while (n < 4 && line.charCodeAt(n) === 32) n++;
  return line.slice(n);
}

/** Länge der Einrückungsänderung (für Caret-Korrektur) */
export function outdentLen(line: string): number {
  return line.length - outdent(line).length;
}

const RE_TASK = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[([ xX])\]/;
const RE_LIST = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)/;

/**
 * Checkbox umschalten. Ist die Zeile keine Aufgabe, wird sie zu einer.
 * Gibt die neue Zeile zurück und die Längenänderung vor dem Inhalt.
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

/** Setzt/entfernt ein symmetrisches Markup um [a, b) einer Zeile. */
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

/** Block-Präfix einer Zeile (Liste, Überschrift, Zitat), z.B. für Slash-Befehle. */
export function linePrefixLen(line: string): number {
  const m = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+|[ \t]*>[ \t]?)/.exec(line);
  return m ? m[0].length : 0;
}

/**
 * Backspace am Anfang des sichtbaren Inhalts: wandelt Überschrift, Listenpunkt oder Zitat in einen
 * Absatz um (wie Notion). Eingerückte Listenpunkte rücken zuerst eine Ebene aus.
 * `null` = die Zeile hat keinen Block-Präfix → normales Löschen.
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
 * Block-Inhalt beim Einfügen auf eigene Zeilen legen: beginnt der Text mit einem Block-Marker
 * (Überschrift, Liste, Zitat, Codeblock, Tabelle, HR) oder enthält er eine Leerzeile, bekommt er
 * vor und nach dem umgebenden Zeilentext jeweils eine eigene Zeile.
 * @param before Text der Zeile vor dem Caret
 * @param after Text der Zeile nach dem Caret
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
