import { describe, expect, it } from 'vitest';
import { parseBlocks, reparse, type Block } from '../md/blocks';
import { parseInline, BOLD, ITALIC, CODE, LINK, WIKI, MARK, STRIKE, stripInline } from '../md/inline';

const types = (bs: Block[]) => bs.map((b) => b.type);

describe('Block-Parser', () => {
  it('erkennt alle Blocktypen', () => {
    const src = [
      '# Titel',
      '#### H4',
      'Absatz mit **fett**',
      '',
      '- eins',
      '  - zwei',
      '    1. drei',
      '- [ ] offen',
      '- [x] fertig',
      '> Zitat',
      '> weiter',
      '> [!note] Hinweis',
      '> Text',
      '```ts',
      'const a = 1;',
      '```',
      '---',
      '![Bild](/api/assets/1)',
      '| a | b |',
      '| --- | :-: |',
      '| 1 | 2 |',
      'Ende',
    ];
    const bs = parseBlocks(src);
    expect(types(bs)).toEqual([
      'heading', 'heading', 'para', 'blank', 'bullet', 'bullet', 'ordered', 'task', 'task',
      'quote', 'callout', 'code', 'hr', 'image', 'table', 'para',
    ]);
    expect(bs[0].level).toBe(1);
    expect(bs[0].prefix).toBe(2);
    expect(bs[1].level).toBe(4);
    expect(bs[4].level).toBe(0);
    expect(bs[5].level).toBe(1);
    expect(bs[6].level).toBe(2);
    expect(bs[7].checked).toBe(false);
    expect(bs[8].checked).toBe(true);
    expect(bs[8].prefix).toBe(6);
    expect(bs[9].count).toBe(2);
    expect(bs[10].info).toBe('note');
    expect(bs[11].info).toBe('ts');
    expect(bs[11].count).toBe(3);
    expect(bs[11].closed).toBe(true);
    expect(bs[13].info).toBe('/api/assets/1');
    expect(bs[14].count).toBe(3);
  });

  it('Trennlinie vs. Liste, Hashtag ohne Leerzeichen ist Absatz', () => {
    expect(types(parseBlocks(['- - -', '***', '#tag', '**fett**']))).toEqual(['hr', 'hr', 'para', 'para']);
  });

  it('ungeschlossener Codeblock läuft bis zum Ende', () => {
    const bs = parseBlocks(['```', 'a', '# b']);
    expect(bs.length).toBe(1);
    expect(bs[0].closed).toBe(false);
  });

  it('inkrementelles Reparsen entspricht vollem Parsen', () => {
    const lines = ['# A', 'text', '- a', '  - b', 'x', '```', 'code', '```', 'end', '| a | b |', '|---|---|', '| 1 | 2 |'];
    const edits: [number, number, string[]][] = [
      [1, 1, ['text', '```']], // öffnet Code
      [5, 5, []], // entfernt Fence
      [3, 3, ['- c', '- d']],
      [0, 0, ['## B']],
      [11, 11, ['| 3 | 4 |', '| 5 | 6 |']],
      [2, 4, ['plain']],
    ];
    let cur = lines.slice();
    let blocks = parseBlocks(cur);
    for (const [a, b, ins] of edits) {
      if (a >= cur.length) continue;
      const bb = Math.min(b, cur.length - 1);
      cur = [...cur.slice(0, a), ...ins, ...cur.slice(bb + 1)];
      if (!cur.length) cur = [''];
      reparse(blocks, cur, a, bb, a + ins.length - 1);
      const full = parseBlocks(cur);
      const strip = (bs: Block[]) => bs.map((x) => [x.type, x.start, x.count, x.level, x.prefix, x.info]);
      expect(strip(blocks)).toEqual(strip(full));
    }
  });

  it('erhält unveränderte Block-Objekte', () => {
    const lines = ['a', 'b', 'c', 'd', 'e'];
    const bs = parseBlocks(lines);
    const first = bs[0];
    const last = bs[4];
    lines[2] = 'C';
    reparse(bs, lines, 2, 2, 2);
    expect(bs[0]).toBe(first);
    expect(bs[4]).toBe(last);
  });
});

describe('Inline-Parser', () => {
  const flagsOf = (s: string, text: string) => {
    const sp = parseInline(s);
    const i = s.indexOf(text);
    return sp.find((x) => x.start <= i && x.end > i)!.flags;
  };
  it('fett, kursiv, durchgestrichen, code', () => {
    expect(flagsOf('a **b** c', 'b')).toBe(BOLD);
    expect(flagsOf('a *b* c', 'b')).toBe(ITALIC);
    expect(flagsOf('a _b_ c', 'b')).toBe(ITALIC);
    expect(flagsOf('a ~~b~~ c', 'b')).toBe(STRIKE);
    expect(flagsOf('a `b*c*` d', 'b')).toBe(CODE);
    expect(flagsOf('***x***', 'x')).toBe(BOLD | ITALIC);
    expect(flagsOf('a **b** c', '**') & MARK).toBe(MARK);
  });
  it('keine Hervorhebung bei snake_case oder einzelnen Sternen', () => {
    expect(flagsOf('foo_bar_baz', 'bar')).toBe(0);
    expect(flagsOf('2 * 3 * 4', '3')).toBe(0);
  });
  it('Links und Wikilinks', () => {
    const s = 'siehe [Doku](https://x.y) und [[Seite|Alias]] oder https://a.b/c.';
    const sp = parseInline(s);
    const link = sp.find((x) => x.flags === LINK)!;
    expect(s.slice(link.start, link.end)).toBe('Doku');
    expect(link.href).toBe('https://x.y');
    const wiki = sp.find((x) => x.flags === WIKI)!;
    expect(s.slice(wiki.start, wiki.end)).toBe('Alias');
    expect(wiki.href).toBe('Seite');
    const bare = sp.filter((x) => x.flags === LINK)[1];
    expect(bare.href).toBe('https://a.b/c');
  });
  it('Spans decken lückenlos ab', () => {
    const s = 'x **a _b_ `c`** [l](u) [[w]] \\* y';
    const sp = parseInline(s);
    let p = 0;
    for (const x of sp) { expect(x.start).toBe(p); p = x.end; }
    expect(p).toBe(s.length);
  });
  it('stripInline', () => {
    expect(stripInline('**a** [b](c) [[d]] `e`')).toBe('a b d e');
  });
});

describe('Reparse-Fuzz', () => {
  it('zufällige Edits wie im Editor', async () => {
    const { Doc } = await import('../editor/doc');
    const frags = ['- a', '\t- b', '1. x', '- [ ] t', '```', '~~~', '# h', '> q', '> [!tip] c', '| a | b |', '|---|---|', '---', '', 'text', '![i](u)', '  ', '\n', '\n\n', '|', 'x'];
    let seed = 42;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let run = 0; run < 30; run++) {
      const doc = new Doc(Array.from({ length: 20 }, () => frags[rnd(frags.length)]).join('\n'));
      const blocks = parseBlocks(doc.lines);
      for (let step = 0; step < 60; step++) {
        const l1 = rnd(doc.lineCount);
        const l2 = Math.min(doc.lineCount - 1, l1 + rnd(3));
        const from = { line: l1, col: rnd(doc.lines[l1].length + 1) };
        let to = { line: l2, col: rnd(doc.lines[l2].length + 1) };
        if (to.line === from.line && to.col < from.col) to = { ...from };
        const text = rnd(3) === 0 ? '' : frags[rnd(frags.length)] + (rnd(2) ? '\n' + frags[rnd(frags.length)] : '');
        const info = doc.replace(from, to, text);
        reparse(blocks, doc.lines, info.from.line, info.oldTo.line, info.newTo.line);
        const strip = (bs: Block[]) => bs.map((x) => [x.type, x.start, x.count, x.level, x.prefix, x.info, x.checked].join(':'));
        expect(strip(blocks)).toEqual(strip(parseBlocks(doc.lines)));
      }
    }
  });
});
