import { describe, expect, it } from 'vitest';
import { backspaceAtStart, linePrefixLen } from '../editor/commands';
import { blockAutoformat } from '../editor/autofmt';
import { FMT, clearFormat, delimPairs, expandDelete, findLinkAt, formatState, removeLink, setLinkUrl, sliceMarkdown, toggleFormat, wrapFormat } from '../editor/format';
import { buildVisMap, colAt, dispIndex, isCanonical, snapCol, stepCol, wordAtCol, wordStepCol } from '../editor/mapping';
import { parseBlocks } from '../md/blocks';
import { BOLD, CODE, HIGHLIGHT, ITALIC, LINK, MARK, STRIKE, UNDER, WIKI, parseInline, stripInline } from '../md/inline';
import { inlineToHtml } from '../md/toHtml';
import { htmlToMarkdown } from '../md/html';

const map = (s: string, from = 0, to = s.length) => buildVisMap(s, from, to, parseInline(s, from, to));

describe('Mapping sichtbar ↔ Quelltext', () => {
  it('versteckte Syntax kollabiert auf sichtbare Grenzen', () => {
    const m = map('a **b** c');
    expect(m.disp).toBe('a b c');
    // Anzeige-Index → kanonische Quelltext-Spalte
    expect(Array.from(m.d2s)).toEqual([0, 1, 4, 7, 8, 9]);
    // Quelltext-Spalte → Anzeige-Index
    expect(Array.from(m.s2d)).toEqual([0, 1, 2, 2, 2, 3, 3, 3, 4, 5]);
  });

  it('snapCol springt aus versteckter Syntax an die sichtbare Grenze', () => {
    const m = map('a **b** c');
    expect(snapCol(m, 2)).toBe(4); // im öffnenden **
    expect(snapCol(m, 3)).toBe(4);
    expect(snapCol(m, 5)).toBe(7); // im schließenden **
    expect(snapCol(m, 6)).toBe(7);
    expect(snapCol(m, 4)).toBe(4);
    expect(isCanonical(m, 4)).toBe(true);
    expect(isCanonical(m, 5)).toBe(false);
  });

  it('stepCol bewegt sich nur über sichtbare Zeichen', () => {
    const m = map('a **b** c');
    expect(stepCol(m, 1, 1)).toBe(4); // über „**“ hinweg
    expect(stepCol(m, 4, 1)).toBe(7); // über „**“ hinweg
    expect(stepCol(m, 7, -1)).toBe(4);
    expect(stepCol(m, 0, -1)).toBeNull();
    expect(stepCol(m, 9, 1)).toBeNull();
  });

  it('Block-Präfix ist versteckt, Caret startet dahinter', () => {
    const line = '## Titel';
    const m = buildVisMap(line, 0, line.length, [
      { start: 0, end: 3, flags: MARK, href: null },
      ...parseInline(line, 3, line.length),
    ]);
    expect(m.disp).toBe('Titel');
    expect(snapCol(m, 0)).toBe(3);
    expect(stepCol(m, 3, -1)).toBeNull();
  });

  it('Wortgrenzen und Wort-Schritte im sichtbaren Text', () => {
    const m = map('hallo **welt** x');
    expect(wordAtCol(m, 9)).toEqual([8, 14]); // „welt“ – das Ende liegt hinter dem schließenden `**`
    expect(wordStepCol(m, 5, 1)).toBe(14); // ans Ende von „welt“ (hinter dem schließenden `**`)
    expect(wordStepCol(m, 12, 1)).toBe(16); // hinter „x“ (ans Zeilenende)
    expect(wordStepCol(m, 8, -1)).toBe(0);
  });

  it('Tabs werden als vier Leerzeichen angezeigt', () => {
    const m = map('a\tb');
    expect(m.disp).toBe('a    b');
    expect(dispIndex(m, 2)).toBe(5);
    expect(colAt(m, 5)).toBe(2);
  });

  it('leere Zeile: einzige kanonische Position ist das Zeilenende', () => {
    const m = map('');
    expect(m.disp).toBe('');
    expect(snapCol(m, 0)).toBe(0);
  });
});

describe('Neue Inline-Formate', () => {
  const flagsOf = (s: string, text: string) => {
    const sp = parseInline(s);
    const i = s.indexOf(text);
    return sp.find((x) => x.start <= i && x.end > i)!.flags;
  };

  it('Unterstrichen <u> und Highlight ==', () => {
    expect(flagsOf('a <u>b</u> c', 'b')).toBe(UNDER);
    expect(flagsOf('a ==b== c', 'b')).toBe(HIGHLIGHT);
    expect(flagsOf('<u>**b**</u>', 'b')).toBe(UNDER | BOLD);
    expect(flagsOf('==**b**==', 'b')).toBe(HIGHLIGHT | BOLD);
    // die Tags selbst tragen MARK und sind damit unsichtbar
    const sp = parseInline('a <u>b</u>');
    expect(sp.filter((s) => s.flags & MARK).map((s) => 'a <u>b</u>'.slice(s.start, s.end))).toEqual(['<u>', '</u>']);
  });

  it('Delimitierer tragen MARK, Spans decken lückenlos ab', () => {
    for (const s of ['<u>x</u>', '==x==', 'a ==b== <u>c</u>']) {
      const sp = parseInline(s);
      let p = 0;
      for (const x of sp) { expect(x.start).toBe(p); p = x.end; }
      expect(p).toBe(s.length);
    }
    expect(flagsOf('==x==', '==') & MARK).toBe(MARK);
  });

  it('kein falsches Markup: Leerzeichen, einzelne Zeichen, kein schließendes Tag', () => {
    expect(flagsOf('a == b == c', 'b')).toBe(0);
    expect(flagsOf('a = b = c', 'b')).toBe(0);
    expect(flagsOf('x <u> offen', 'offen')).toBe(0);
    expect(flagsOf('a === b', 'b')).toBe(0);
  });

  it('stripInline entfernt die neue Syntax', () => {
    expect(stripInline('**a** <u>b</u> ==c==')).toBe('a b c');
  });

  it('Roundtrip durch HTML', () => {
    expect(inlineToHtml('<u>a</u> ==b==')).toBe('<u>a</u> <mark>b</mark>');
    expect(htmlToMarkdown('<p><u>a</u> <mark>b</mark></p>')).toBe('<u>a</u> ==b==');
    expect(htmlToMarkdown(inlineToHtml('x <u>a **b**</u> ==c=='))).toBe('x <u>a **b**</u> ==c==');
    // literales „<u>“ im Text bleibt Text
    expect(htmlToMarkdown('<p>1 &lt;u&gt; 2</p>')).toBe('1 \\<u> 2');
  });
});

describe('Toggle-Logik', () => {
  it('umschließen und wieder entfernen', () => {
    const on = toggleFormat('ab cd', 3, 5, FMT.bold);
    expect(on.line).toBe('ab **cd**');
    expect(on.on).toBe(true);
    const off = toggleFormat(on.line, on.a, on.b, FMT.bold);
    expect(off.line).toBe('ab cd');
    expect(off.on).toBe(false);
  });

  it('teilweise formatierte Auswahl → ganze Auswahl formatieren', () => {
    // sichtbare Auswahl „b c“ (Spalten 4..9): „b“ ist fett, „ c“ nicht → alles fett
    const r = toggleFormat('a **b** c', 4, 9, FMT.bold);
    expect(r.on).toBe(true);
    expect(r.line).toBe('a **b c**');
    expect(formatState(r.line, r.a, r.b) & BOLD).toBe(BOLD);
  });

  it('komplett formatierte Auswahl → Format entfernen', () => {
    const r = toggleFormat('a **b c** d', 4, 7, FMT.bold);
    expect(r.on).toBe(false);
    expect(r.line).toBe('a b c d');
  });

  it('Teil eines Spans auswählen → Span wird aufgeteilt', () => {
    const r = toggleFormat('**bold**', 2, 4, FMT.bold); // „bo“ auswählen
    expect(r.on).toBe(false);
    expect(r.line).toBe('bo**ld**');
    expect(formatState(r.line, 0, 2) & BOLD).toBe(0);
    expect(formatState(r.line, 4, 6) & BOLD).toBe(BOLD);
  });

  it('Delimiter landen nie an einem Leerzeichen', () => {
    const r = toggleFormat('**a b**', 4, 5, FMT.bold); // nur „b“ auswählen
    expect(r.line).toBe('**a** b');
    expect(parseInline(r.line).filter((s) => !(s.flags & MARK)).map((s) => r.line.slice(s.start, s.end)).join('')).toBe('a b');
  });

  it('unterstrichen / Highlight / Code', () => {
    expect(toggleFormat('ab', 0, 2, FMT.underline).line).toBe('<u>ab</u>');
    expect(toggleFormat('ab', 0, 2, FMT.highlight).line).toBe('==ab==');
    expect(toggleFormat('ab', 0, 2, FMT.code).line).toBe('`ab`');
    expect(toggleFormat('<u>ab</u>', 3, 5, FMT.underline).line).toBe('ab');
    expect(toggleFormat('==ab==', 2, 4, FMT.highlight).line).toBe('ab');
  });

  it('clearFormat und wrapFormat einzeln', () => {
    expect(clearFormat('a **b** c', 1, 6, BOLD).line).toBe('a b c');
    expect(wrapFormat('  ab  ', 0, 6, FMT.bold).line).toBe('  **ab**  ');
    expect(wrapFormat('   ', 0, 3, FMT.bold).line).toBe('   ');
  });

  it('formatState: nur was auf allen sichtbaren Zeichen liegt', () => {
    expect(formatState('a **b** c', 0, 9) & BOLD).toBe(0);
    expect(formatState('a **b** c', 4, 5) & BOLD).toBe(BOLD);
    expect(formatState('**a** *b*', 0, 9) & (BOLD | ITALIC)).toBe(0);
    expect(formatState('`x`', 1, 2) & CODE).toBe(CODE);
  });

  it('Delimiter-Paare', () => {
    const pairs = delimPairs('a **b** [c](d) [[e]] `f`');
    expect(pairs.map((p) => p.flags)).toEqual([BOLD, LINK, WIKI, CODE]);
    expect(pairs[1]).toMatchObject({ os: 8, oe: 9, cs: 10, ce: 14, href: 'd' });
  });

  it('leerer Linktext (Parser legt `[](url)` als einen Span an)', () => {
    const line = 'a [](u) b';
    const pairs = delimPairs(line);
    expect(pairs.length).toBe(1);
    expect(pairs[0]).toMatchObject({ os: 2, oe: 3, cs: 3, ce: 7, href: 'u' });
    const ref = findLinkAt(line, 3)!;
    expect(ref.urlStart).toBe(5);
    expect(ref.urlEnd).toBe(6);
    expect(setLinkUrl(line, ref, 'https://x.de')).toBe('a [](https://x.de) b');
    expect(sliceMarkdown(line, 0, line.length)).toBe(line);
  });
});

describe('Löschen und Kopieren', () => {
  it('expandDelete nimmt Delimiter vollständig gelöschter Spans mit', () => {
    expect(expandDelete('a **b** c', 4, 5)).toEqual([2, 7]); // „b“ → ganzer Span
    expect(expandDelete('a **bold** c', 4, 6)).toEqual([4, 6]); // Teil → Delimiter bleiben
    expect(expandDelete('x [y](z)', 3, 4)).toEqual([2, 8]); // Linktext komplett
    expect(expandDelete('a **b** c', 7, 8)).toEqual([7, 8]); // kein Span
  });

  it('sliceMarkdown kopiert vollständige Spans mit Markup, angeschnittene als Text', () => {
    expect(sliceMarkdown('a **b** c', 4, 5)).toBe('**b**'); // ganzer Span
    expect(sliceMarkdown('a **bold** c', 4, 6)).toBe('bo'); // angeschnitten → reiner Text
    expect(sliceMarkdown('a **b** c', 0, 9)).toBe('a **b** c');
    expect(sliceMarkdown('x [y](z) w', 2, 8)).toBe('[y](z)');
    expect(sliceMarkdown('a \\*b', 0, 5)).toBe('a \\*b');
    expect(sliceMarkdown('a \\*b', 0, 3)).toBe('a '); // Escape ohne sein Zeichen entfällt
  });
});

describe('Links', () => {
  const line = 'siehe [Doku](https://x.de) und [[Seite|Alias]]';

  it('findet Link und Wikilink an einer Spalte', () => {
    const l = findLinkAt(line, 8)!;
    expect(l).toMatchObject({ start: 6, end: 26, textStart: 7, textEnd: 11, href: 'https://x.de', wiki: false });
    expect(line.slice(l.urlStart, l.urlEnd)).toBe('https://x.de');
    const w = findLinkAt(line, 32)!;
    expect(w.wiki).toBe(true);
    expect(w.href).toBe('Seite');
    expect(line.slice(w.urlStart, w.urlEnd)).toBe('Seite');
    expect(line.slice(w.textStart, w.textEnd)).toBe('Alias');
  });

  it('URL setzen und Link entfernen', () => {
    const line = 'a [b](c) d';
    const ref = findLinkAt(line, 3)!;
    expect(setLinkUrl(line, ref, 'https://x.de')).toBe('a [b](https://x.de) d');
    expect(setLinkUrl(line, ref, '')).toBe('a b d');
    expect(removeLink(line, ref)).toBe('a b d');
    const wiki = findLinkAt('[[Ziel|Alias]]', 9)!;
    expect(setLinkUrl('[[Ziel|Alias]]', wiki, 'Neu')).toBe('[[Neu|Alias]]');
  });
});

describe('Autoformat (Eingaberegeln)', () => {
  const auto = (line: string, col: number, typed: string, last = false) => blockAutoformat(line, col, typed, last);

  it('Checkbox: [] und [ ]', () => {
    expect(auto('[] ', 3, ' ')).toEqual({ lines: ['- [ ] '], caretLine: 0, caretCol: 6, kind: 'task' });
    expect(auto('[ ] x', 4, ' ')).toEqual({ lines: ['- [ ] x'], caretLine: 0, caretCol: 6, kind: 'task' });
  });

  it('Codeblock: ``` wird zu einem geschlossenen Block', () => {
    expect(auto('```', 3, '`')).toEqual({ lines: ['```', '', '```'], caretLine: 1, caretCol: 0, kind: 'code' });
    expect(auto('```x', 3, '`')).toBeNull(); // nur bei leerer Zeile
  });

  it('Trenner am Dokumentende bekommt eine Zeile darunter', () => {
    expect(auto('---', 3, '-', true)).toEqual({ lines: ['---', ''], caretLine: 1, caretCol: 0, kind: 'hr' });
    expect(auto('---', 3, '-', false)).toBeNull();
  });

  it('Block-Marker ohne Textumbau (Parser übernimmt)', () => {
    for (const [line, typed] of [['# ', ' '], ['## ', ' '], ['### ', ' '], ['- ', ' '], ['* ', ' '], ['1. ', ' '], ['> ', ' ']] as const) {
      expect(auto(line, line.length, typed)).toBeNull();
    }
  });

  it('getippte Marker ergeben den passenden Blocktyp', () => {
    const kinds = (s: string) => parseBlocks([s])[0].type;
    expect(kinds('# x')).toBe('heading');
    expect(kinds('## x')).toBe('heading');
    expect(kinds('- x')).toBe('bullet');
    expect(kinds('1. x')).toBe('ordered');
    expect(kinds('> x')).toBe('quote');
    expect(kinds('```')).toBe('code');
    expect(kinds('---')).toBe('hr');
    expect(kinds('- [ ] x')).toBe('task');
  });

  it('Inline-Regeln: schließender Delimiter macht den Text formatiert', () => {
    const flagsOf = (s: string, text: string) => {
      const i = s.indexOf(text);
      return parseInline(s).find((x) => x.start <= i && x.end > i)!.flags;
    };
    expect(flagsOf('**fett**', 'fett')).toBe(BOLD);
    expect(flagsOf('*kursiv*', 'kursiv')).toBe(ITALIC);
    expect(flagsOf('`code`', 'code')).toBe(CODE);
    expect(flagsOf('~~weg~~', 'weg')).toBe(STRIKE);
    expect(flagsOf('==markiert==', 'markiert')).toBe(HIGHLIGHT);
  });
});

describe('Backspace-Regeln', () => {
  it('Überschrift, Listenpunkt, Zitat werden zu Absatz', () => {
    expect(backspaceAtStart('# Titel', 2, false)).toEqual({ line: 'Titel', col: 0 });
    expect(backspaceAtStart('## Titel', 3, false)).toEqual({ line: 'Titel', col: 0 });
    expect(backspaceAtStart('- Punkt', 2, true)).toEqual({ line: 'Punkt', col: 0 });
    expect(backspaceAtStart('1. Punkt', 3, true)).toEqual({ line: 'Punkt', col: 0 });
    expect(backspaceAtStart('- [ ] Aufgabe', 6, true)).toEqual({ line: 'Aufgabe', col: 0 });
    expect(backspaceAtStart('> Zitat', 2, false)).toEqual({ line: 'Zitat', col: 0 });
  });

  it('eingerückter Listenpunkt rückt zuerst aus', () => {
    expect(backspaceAtStart('\t- Punkt', 3, true)).toEqual({ line: '- Punkt', col: 2 });
    expect(backspaceAtStart('    - Punkt', 6, true)).toEqual({ line: '- Punkt', col: 2 });
  });

  it('ohne Präfix: normales Löschen', () => {
    expect(backspaceAtStart('Text', 0, false)).toBeNull();
    expect(backspaceAtStart('', 0, false)).toBeNull();
  });

  it('linePrefixLen erkennt die Präfixe', () => {
    expect(linePrefixLen('## x')).toBe(3);
    expect(linePrefixLen('- [x] y')).toBe(6);
    expect(linePrefixLen('> q')).toBe(2);
    expect(linePrefixLen('text')).toBe(0);
  });
});
