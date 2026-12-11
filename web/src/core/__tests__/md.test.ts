import { describe, expect, it } from 'vitest';
import { parseBlocks, reparse, type Block } from '../md/blocks';
import { parseInline, BOLD, ITALIC, CODE, LINK, WIKI, MARK, STRIKE, linkTarget, stripInline, type Span } from '../md/inline';
import { inlineToHtml } from '../md/toHtml';

const types = (bs: Block[]) => bs.map((b) => b.type);

describe('block parser', () => {
  it('subpages block only as a line of its own', () => {
    const t = (l: string[]) => parseBlocks(l).map((b) => b.type);
    expect(t(['{{subpages}}', ' {{SubPages}} ', 'see {{subpages}}', '> {{subpages}}'])).toEqual(['subpages', 'subpages', 'para', 'quote']);
  });
  it('recognizes all block types', () => {
    const src = [
      '# Title',
      '#### H4',
      'Paragraph with **bold**',
      '',
      '- one',
      '  - two',
      '    1. three',
      '- [ ] open',
      '- [x] done',
      '> Quote',
      '> more',
      '> [!note] Note',
      '> Text',
      '```ts',
      'const a = 1;',
      '```',
      '---',
      '![Image](/api/assets/1)',
      '| a | b |',
      '| --- | :-: |',
      '| 1 | 2 |',
      'End',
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

  it('divider vs. list, hashtag without space is a paragraph', () => {
    expect(types(parseBlocks(['- - -', '***', '#tag', '**bold**']))).toEqual(['hr', 'hr', 'para', 'para']);
  });

  it('unclosed code block runs to the end', () => {
    const bs = parseBlocks(['```', 'a', '# b']);
    expect(bs.length).toBe(1);
    expect(bs[0].closed).toBe(false);
  });

  it('incremental reparse equals full parse', () => {
    const lines = ['# A', 'text', '- a', '  - b', 'x', '```', 'code', '```', 'end', '| a | b |', '|---|---|', '| 1 | 2 |'];
    const edits: [number, number, string[]][] = [
      [1, 1, ['text', '```']], // opens code
      [5, 5, []], // removes fence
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

  it('keeps unchanged block objects', () => {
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

describe('inline parser', () => {
  const flagsOf = (s: string, text: string) => {
    const sp = parseInline(s);
    const i = s.indexOf(text);
    return sp.find((x) => x.start <= i && x.end > i)!.flags;
  };
  it('bold, italic, strikethrough, code', () => {
    expect(flagsOf('a **b** c', 'b')).toBe(BOLD);
    expect(flagsOf('a *b* c', 'b')).toBe(ITALIC);
    expect(flagsOf('a _b_ c', 'b')).toBe(ITALIC);
    expect(flagsOf('a ~~b~~ c', 'b')).toBe(STRIKE);
    expect(flagsOf('a `b*c*` d', 'b')).toBe(CODE);
    expect(flagsOf('***x***', 'x')).toBe(BOLD | ITALIC);
    expect(flagsOf('a **b** c', '**') & MARK).toBe(MARK);
  });
  it('no emphasis for snake_case or single asterisks', () => {
    expect(flagsOf('foo_bar_baz', 'bar')).toBe(0);
    expect(flagsOf('2 * 3 * 4', '3')).toBe(0);
  });
  it('links and wikilinks', () => {
    const s = 'see [docs](https://x.y) and [[Page|Alias]] or https://a.b/c.';
    const sp = parseInline(s);
    const link = sp.find((x) => x.flags === LINK)!;
    expect(s.slice(link.start, link.end)).toBe('docs');
    expect(link.href).toBe('https://x.y');
    const wiki = sp.find((x) => x.flags === WIKI)!;
    expect(s.slice(wiki.start, wiki.end)).toBe('Alias');
    expect(wiki.href).toBe('Page');
    const bare = sp.filter((x) => x.flags === LINK)[1];
    expect(bare.href).toBe('https://a.b/c');
  });
  it('spans cover without gaps', () => {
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

describe('linkTarget', () => {
  it('keeps http(s), mailto and absolute paths', () => {
    expect(linkTarget('https://x.de/a?b=1')).toBe('https://x.de/a?b=1');
    expect(linkTarget('http://x.de')).toBe('http://x.de');
    expect(linkTarget('mailto:a@b.de')).toBe('mailto:a@b.de');
    expect(linkTarget('/rel/path')).toBe('/rel/path');
    expect(linkTarget('  https://x.de  ')).toBe('https://x.de');
  });
  it('adds https:// to domain-like URLs without scheme', () => {
    expect(linkTarget('youtube.com')).toBe('https://youtube.com');
    expect(linkTarget('www.example.org/path?x=1')).toBe('https://www.example.org/path?x=1');
    expect(linkTarget('sub.example.co.uk:8080/a')).toBe('https://sub.example.co.uk:8080/a');
    expect(linkTarget('example.de#anchor')).toBe('https://example.de#anchor');
  });
  it('turns e-mail addresses into mailto:', () => {
    expect(linkTarget('a@b.de')).toBe('mailto:a@b.de');
    expect(linkTarget('first.last+tag@mail.example.com')).toBe('mailto:first.last+tag@mail.example.com');
  });
  it('rejects other schemes and junk', () => {
    expect(linkTarget('javascript:alert(1)')).toBeNull();
    expect(linkTarget('data:text/html,x')).toBeNull();
    expect(linkTarget('file:///etc/passwd')).toBeNull();
    expect(linkTarget('tel:+123')).toBeNull();
    expect(linkTarget('')).toBeNull();
    expect(linkTarget('   ')).toBeNull();
    expect(linkTarget('hello world')).toBeNull();
    expect(linkTarget('foo')).toBeNull();
    expect(linkTarget('index.ts')).toBeNull();
    expect(linkTarget('./rel')).toBeNull();
  });
});

describe('autolinks', () => {
  /** visible LINK spans (without markup) with their text and href */
  const links = (s: string): [string, string | null][] =>
    parseInline(s).filter((x: Span) => x.flags === LINK && !(x.flags & MARK)).map((x) => [s.slice(x.start, x.end), x.href]);

  it('links www. and bare domains, the text stays as typed', () => {
    expect(links('see www.example.org now')).toEqual([['www.example.org', 'https://www.example.org']]);
    expect(links('see youtube.com now')).toEqual([['youtube.com', 'https://youtube.com']]);
    expect(links('sub.example.co.uk:8080/a')).toEqual([['sub.example.co.uk:8080/a', 'https://sub.example.co.uk:8080/a']]);
    expect(links('x.de/p?q=1#h')).toEqual([['x.de/p?q=1#h', 'https://x.de/p?q=1#h']]);
    expect(links('a (youtube.com) b')).toEqual([['youtube.com', 'https://youtube.com']]);
  });
  it('trailing punctuation is not part of the link', () => {
    expect(links('see youtube.com.')).toEqual([['youtube.com', 'https://youtube.com']]);
    expect(links('see youtube.com, ok')).toEqual([['youtube.com', 'https://youtube.com']]);
    expect(links('see youtube.com/a.')).toEqual([['youtube.com/a', 'https://youtube.com/a']]);
    expect(links('www.x.de!')).toEqual([['www.x.de', 'https://www.x.de']]);
  });
  it('file names and abbreviations stay plain text', () => {
    for (const s of ['index.ts', 'main.rs', 'notes.md', 'app.py', 'run.sh', 'node.js', 'e.g.', 'i.e.', 'v1.2', '3.14']) {
      expect(links(s)).toEqual([]);
      expect(links('see ' + s + ' here')).toEqual([]);
    }
  });
  it('only at a word boundary', () => {
    expect(links('a@youtube.com')).toEqual([]);
    expect(links('foo/youtube.com')).toEqual([]);
    expect(links('x.youtube.com/y')).toEqual([['x.youtube.com/y', 'https://x.youtube.com/y']]);
  });
  it('never inside wikilinks or existing links', () => {
    const wiki = parseInline('[[youtube.com]]');
    expect(wiki.some((x) => x.flags === LINK)).toBe(false);
    expect(wiki.some((x) => (x.flags & WIKI) !== 0)).toBe(true);
    // link text and link target are not autolinked again
    expect(links('[youtube.com](https://x.de)')).toEqual([['youtube.com', 'https://x.de']]);
    expect(links('[x](youtube.com)')).toEqual([['x', 'youtube.com']]);
    // http(s) URLs keep their behaviour
    expect(links('https://a.b/c.')).toEqual([['https://a.b/c', 'https://a.b/c']]);
  });
  it('spans still cover without gaps', () => {
    for (const s of ['see youtube.com.', 'a **www.x.de** b', '[l](u) x.de', '[[w]] www.x.de']) {
      const sp = parseInline(s);
      let p = 0;
      for (const x of sp) { expect(x.start).toBe(p); p = x.end; }
      expect(p).toBe(s.length);
    }
  });
  it('toHtml uses the normalized href', () => {
    expect(inlineToHtml('youtube.com')).toBe('<a href="https://youtube.com">youtube.com</a>');
    expect(inlineToHtml('see www.x.de/a.')).toBe('see <a href="https://www.x.de/a">www.x.de/a</a>.');
    expect(inlineToHtml('index.ts')).toBe('index.ts');
  });
});

describe('Reparse-Fuzz', () => {
  it('random edits like in the editor', async () => {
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
