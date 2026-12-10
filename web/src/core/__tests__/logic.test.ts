import { describe, expect, it } from 'vitest';
import { parseTable, serializeTable, splitRow, insertCol, insertRow, deleteCol } from '../md/table';
import { History, type Change } from '../editor/history';
import { cursor, pos, Doc } from '../editor/doc';
import { listContinuation, toggleTask, toggleWrap, outdent, adjustPaste } from '../editor/commands';
import { fuzzy, fuzzyFilter } from '../fuzzy';

describe('Tabellen', () => {
  it('Roundtrip: parse(serialize(t)) == t', () => {
    const t = { header: ['Name', 'Wert', 'Ä'], align: ['left', 'right', 'center'] as const, rows: [['a', '1', 'x'], ['längerer Text', '22', '\\|']] };
    const model = { header: [...t.header], align: [...t.align], rows: t.rows.map((r) => [...r]) };
    const lines = serializeTable(model);
    expect(parseTable(lines)).toEqual(model);
  });
  it('serialisiert ausgerichtet und idempotent', () => {
    const src = ['|a|b|', '|-|:-:|', '|long cell|1|'];
    const out = serializeTable(parseTable(src));
    expect(out).toEqual([
      '| a         |  b  |',
      '| --------- | :-: |',
      '| long cell |  1  |',
    ]);
    expect(serializeTable(parseTable(out))).toEqual(out);
  });
  it('splitRow liefert Quelltext-Bereiche, beachtet Escapes und Code', () => {
    const line = '| a \\| b | `x|y` |  |';
    const cells = splitRow(line);
    expect(cells.map((c) => c.text)).toEqual(['a \\| b', '`x|y`', '']);
    expect(line.slice(cells[0].start, cells[0].end)).toBe('a \\| b');
    expect(cells[2].start).toBe(cells[2].end);
  });
  it('fehlende Zellen werden aufgefüllt, Spalten einfügen/löschen', () => {
    const t = parseTable(['| a | b |', '|---|---|', '| 1 |']);
    expect(t.rows[0]).toEqual(['1', '']);
    insertCol(t, 1);
    insertRow(t, 0);
    expect(t.header).toEqual(['a', '', 'b']);
    expect(t.rows.length).toBe(2);
    deleteCol(t, 0);
    expect(t.header).toEqual(['', 'b']);
  });
});

describe('Undo-Gruppierung', () => {
  const ins = (line: number, col: number, text: string): Change => ({ from: pos(line, col), removed: '', inserted: text });
  it('fasst Tippen zusammen', () => {
    const h = new History();
    h.record([ins(0, 0, 'a')], cursor(pos(0, 0)), cursor(pos(0, 1)), 'type', 0);
    h.record([ins(0, 1, 'b')], cursor(pos(0, 1)), cursor(pos(0, 2)), 'type', 100);
    h.record([ins(0, 2, 'c')], cursor(pos(0, 2)), cursor(pos(0, 3)), 'type', 200);
    expect(h.undoStack.length).toBe(1);
    expect(h.undoStack[0].changes[0].inserted).toBe('abc');
    expect(h.undoStack[0].selBefore.head.col).toBe(0);
    expect(h.undoStack[0].selAfter.head.col).toBe(3);
  });
  it('bricht bei Pause, Art-Wechsel, Sprung und breakGroup', () => {
    const h = new History();
    h.record([ins(0, 0, 'a')], cursor(pos(0, 0)), cursor(pos(0, 1)), 'type', 0);
    h.record([ins(0, 1, 'b')], cursor(pos(0, 1)), cursor(pos(0, 2)), 'type', 5000);
    expect(h.undoStack.length).toBe(2);
    h.record([{ from: pos(0, 1), removed: 'b', inserted: '' }], cursor(pos(0, 2)), cursor(pos(0, 1)), 'del', 5100);
    expect(h.undoStack.length).toBe(3);
    h.record([{ from: pos(0, 0), removed: 'a', inserted: '' }], cursor(pos(0, 1)), cursor(pos(0, 0)), 'del', 5200);
    expect(h.undoStack.length).toBe(3);
    expect(h.undoStack[2].changes[0].removed).toBe('ab');
    h.record([ins(0, 5, 'x')], cursor(pos(0, 5)), cursor(pos(0, 6)), 'type', 5300);
    h.record([ins(0, 9, 'y')], cursor(pos(0, 9)), cursor(pos(0, 10)), 'type', 5400); // nicht zusammenhängend
    expect(h.undoStack.length).toBe(5);
    h.breakGroup();
    h.record([ins(0, 10, 'z')], cursor(pos(0, 10)), cursor(pos(0, 11)), 'type', 5500);
    expect(h.undoStack.length).toBe(6);
  });
  it('Undo/Redo-Stacks', () => {
    const h = new History();
    h.record([ins(0, 0, 'a')], cursor(pos(0, 0)), cursor(pos(0, 1)), 'other', 0);
    expect(h.popUndo()).not.toBeNull();
    expect(h.redoStack.length).toBe(1);
    expect(h.popRedo()).not.toBeNull();
    h.record([ins(0, 1, 'b')], cursor(pos(0, 1)), cursor(pos(0, 2)), 'other', 0);
    expect(h.redoStack.length).toBe(0);
  });
});

describe('Doc', () => {
  it('replace über mehrere Zeilen', () => {
    const d = new Doc('abc\ndef\nghi');
    const r = d.replace(pos(0, 1), pos(2, 1), 'X\nY');
    expect(d.text()).toBe('aX\nYhi');
    expect(r.removed).toBe('bc\ndef\ng');
    expect(r.newTo).toEqual(pos(1, 1));
  });
});

describe('Listen-Fortsetzung', () => {
  it('setzt Listen fort', () => {
    expect(listContinuation('- eins')).toEqual({ kind: 'continue', prefix: '- ' });
    expect(listContinuation('\t* eins')).toEqual({ kind: 'continue', prefix: '\t* ' });
    expect(listContinuation('9. neun')).toEqual({ kind: 'continue', prefix: '10. ' });
    expect(listContinuation('1) a')).toEqual({ kind: 'continue', prefix: '2) ' });
    expect(listContinuation('- [x] erledigt')).toEqual({ kind: 'continue', prefix: '- [ ] ' });
    expect(listContinuation('> zitat')).toEqual({ kind: 'continue', prefix: '> ' });
  });
  it('leerer Eintrag verlässt die Liste bzw. rückt aus', () => {
    expect(listContinuation('- ')).toEqual({ kind: 'exit', replaceWith: '' });
    expect(listContinuation('- [ ] ')).toEqual({ kind: 'exit', replaceWith: '' });
    expect(listContinuation('- [ ]')).toEqual({ kind: 'exit', replaceWith: '' });
    expect(listContinuation('\t- ')).toEqual({ kind: 'exit', replaceWith: '- ' });
    expect(listContinuation('    1. ')).toEqual({ kind: 'exit', replaceWith: '1. ' });
  });
  it('kein Listen-Kontext', () => {
    expect(listContinuation('normal')).toBeNull();
    expect(listContinuation('-nein')).toBeNull();
  });
  it('Checkbox, Wrap, Ausrücken', () => {
    expect(toggleTask('- [ ] a').line).toBe('- [x] a');
    expect(toggleTask('- [x] a').line).toBe('- [ ] a');
    expect(toggleTask('- a').line).toBe('- [ ] a');
    expect(toggleTask('a').line).toBe('- [ ] a');
    expect(toggleWrap('ab cd', 3, 5, '**')).toEqual({ line: 'ab **cd**', a: 5, b: 7 });
    expect(toggleWrap('ab **cd**', 5, 7, '**')).toEqual({ line: 'ab cd', a: 3, b: 5 });
    expect(outdent('    x')).toBe('x');
    expect(outdent('\t\tx')).toBe('\tx');
  });
});

describe('Paste', () => {
  it('Block-Inhalt bekommt eigene Zeilen, Fließtext nicht', () => {
    expect(adjustPaste('', '', '# Titel')).toBe('# Titel');
    expect(adjustPaste('foo ', 'bar', '# Titel')).toBe('\n# Titel\n');
    expect(adjustPaste('foo', '', '- a\n- b')).toBe('\n- a\n- b');
    expect(adjustPaste('', 'bar', '- a\n- b')).toBe('- a\n- b\n');
    expect(adjustPaste('foo', 'bar', 'a\n\nb')).toBe('\na\n\nb\n');
    expect(adjustPaste('foo ', 'bar', 'nur Text')).toBe('nur Text');
    expect(adjustPaste('foo ', 'bar', 'a\nb')).toBe('a\nb');
    expect(adjustPaste('  ', '', '> q')).toBe('\n> q');
    expect(adjustPaste('x', '  ', '| a | b |\n| --- | --- |')).toBe('\n| a | b |\n| --- | --- |');
  });
});

describe('Fuzzy', () => {
  it('findet Subsequenzen und bewertet Präfix/Wortanfang höher', () => {
    expect(fuzzy('xyz', 'abc')).toBeNull();
    expect(fuzzy('mtg', 'Meeting Notes')!.indices).toEqual([0, 3, 6]);
    const r = fuzzyFilter('no', ['Ein Ordner', 'Notizen', 'Meeting Notes'], (s) => s);
    expect(r[0].item).toBe('Notizen');
    expect(r.map((x) => x.item)).toContain('Meeting Notes');
    const w = fuzzyFilter('mn', ['Mainz', 'Meeting Notes'], (s) => s);
    expect(w[0].item).toBe('Meeting Notes');
  });
  it('leere Query trifft alles', () => {
    expect(fuzzy('', 'abc')!.score).toBe(0);
  });
});
