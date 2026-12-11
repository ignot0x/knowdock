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

describe('mapping visible ↔ source', () => {
  it('hidden syntax collapses to visible boundaries', () => {
    const m = map('a **b** c');
    expect(m.disp).toBe('a b c');
    // display index → canonical source column
    expect(Array.from(m.d2s)).toEqual([0, 1, 4, 7, 8, 9]);
    // source column → display index
    expect(Array.from(m.s2d)).toEqual([0, 1, 2, 2, 2, 3, 3, 3, 4, 5]);
  });

  it('snapCol jumps from hidden syntax to the visible boundary', () => {
    const m = map('a **b** c');
    expect(snapCol(m, 2)).toBe(4); // in the opening **
    expect(snapCol(m, 3)).toBe(4);
    expect(snapCol(m, 5)).toBe(7); // in the closing **
    expect(snapCol(m, 6)).toBe(7);
    expect(snapCol(m, 4)).toBe(4);
    expect(isCanonical(m, 4)).toBe(true);
    expect(isCanonical(m, 5)).toBe(false);
  });

  it('stepCol moves only over visible characters', () => {
    const m = map('a **b** c');
    expect(stepCol(m, 1, 1)).toBe(4); // across "**"
    expect(stepCol(m, 4, 1)).toBe(7); // across "**"
    expect(stepCol(m, 7, -1)).toBe(4);
    expect(stepCol(m, 0, -1)).toBeNull();
    expect(stepCol(m, 9, 1)).toBeNull();
  });

  it('block prefix is hidden, caret starts behind it', () => {
    const line = '## Title';
    const m = buildVisMap(line, 0, line.length, [
      { start: 0, end: 3, flags: MARK, href: null },
      ...parseInline(line, 3, line.length),
    ]);
    expect(m.disp).toBe('Title');
    expect(snapCol(m, 0)).toBe(3);
    expect(stepCol(m, 3, -1)).toBeNull();
  });

  it('word boundaries and word steps in the visible text', () => {
    const m = map('hello **word** x');
    expect(wordAtCol(m, 9)).toEqual([8, 14]); // "word" – the end lies behind the closing `**`
    expect(wordStepCol(m, 5, 1)).toBe(14); // to the end of "word" (behind the closing `**`)
    expect(wordStepCol(m, 12, 1)).toBe(16); // behind "x" (to the end of the line)
    expect(wordStepCol(m, 8, -1)).toBe(0);
  });

  it('tabs are displayed as four spaces', () => {
    const m = map('a\tb');
    expect(m.disp).toBe('a    b');
    expect(dispIndex(m, 2)).toBe(5);
    expect(colAt(m, 5)).toBe(2);
  });

  it('empty line: the only canonical position is the end of the line', () => {
    const m = map('');
    expect(m.disp).toBe('');
    expect(snapCol(m, 0)).toBe(0);
  });
});

describe('new inline formats', () => {
  const flagsOf = (s: string, text: string) => {
    const sp = parseInline(s);
    const i = s.indexOf(text);
    return sp.find((x) => x.start <= i && x.end > i)!.flags;
  };

  it('underline <u> and highlight ==', () => {
    expect(flagsOf('a <u>b</u> c', 'b')).toBe(UNDER);
    expect(flagsOf('a ==b== c', 'b')).toBe(HIGHLIGHT);
    expect(flagsOf('<u>**b**</u>', 'b')).toBe(UNDER | BOLD);
    expect(flagsOf('==**b**==', 'b')).toBe(HIGHLIGHT | BOLD);
    // the tags themselves carry MARK and are therefore invisible
    const sp = parseInline('a <u>b</u>');
    expect(sp.filter((s) => s.flags & MARK).map((s) => 'a <u>b</u>'.slice(s.start, s.end))).toEqual(['<u>', '</u>']);
  });

  it('delimiters carry MARK, spans cover without gaps', () => {
    for (const s of ['<u>x</u>', '==x==', 'a ==b== <u>c</u>']) {
      const sp = parseInline(s);
      let p = 0;
      for (const x of sp) { expect(x.start).toBe(p); p = x.end; }
      expect(p).toBe(s.length);
    }
    expect(flagsOf('==x==', '==') & MARK).toBe(MARK);
  });

  it('no false markup: spaces, single characters, no closing tag', () => {
    expect(flagsOf('a == b == c', 'b')).toBe(0);
    expect(flagsOf('a = b = c', 'b')).toBe(0);
    expect(flagsOf('x <u> open', 'open')).toBe(0);
    expect(flagsOf('a === b', 'b')).toBe(0);
  });

  it('stripInline removes the new syntax', () => {
    expect(stripInline('**a** <u>b</u> ==c==')).toBe('a b c');
  });

  it('roundtrip through HTML', () => {
    expect(inlineToHtml('<u>a</u> ==b==')).toBe('<u>a</u> <mark>b</mark>');
    expect(htmlToMarkdown('<p><u>a</u> <mark>b</mark></p>')).toBe('<u>a</u> ==b==');
    expect(htmlToMarkdown(inlineToHtml('x <u>a **b**</u> ==c=='))).toBe('x <u>a **b**</u> ==c==');
    // a literal "<u>" in the text stays text
    expect(htmlToMarkdown('<p>1 &lt;u&gt; 2</p>')).toBe('1 \\<u> 2');
  });
});

describe('toggle logic', () => {
  it('wrap and remove again', () => {
    const on = toggleFormat('ab cd', 3, 5, FMT.bold);
    expect(on.line).toBe('ab **cd**');
    expect(on.on).toBe(true);
    const off = toggleFormat(on.line, on.a, on.b, FMT.bold);
    expect(off.line).toBe('ab cd');
    expect(off.on).toBe(false);
  });

  it('partially formatted selection → format the whole selection', () => {
    // visible selection "b c" (columns 4..9): "b" is bold, " c" is not → all bold
    const r = toggleFormat('a **b** c', 4, 9, FMT.bold);
    expect(r.on).toBe(true);
    expect(r.line).toBe('a **b c**');
    expect(formatState(r.line, r.a, r.b) & BOLD).toBe(BOLD);
  });

  it('fully formatted selection → remove format', () => {
    const r = toggleFormat('a **b c** d', 4, 7, FMT.bold);
    expect(r.on).toBe(false);
    expect(r.line).toBe('a b c d');
  });

  it('select part of a span → span is split', () => {
    const r = toggleFormat('**bold**', 2, 4, FMT.bold); // select "bo"
    expect(r.on).toBe(false);
    expect(r.line).toBe('bo**ld**');
    expect(formatState(r.line, 0, 2) & BOLD).toBe(0);
    expect(formatState(r.line, 4, 6) & BOLD).toBe(BOLD);
  });

  it('delimiters never end up at a space', () => {
    const r = toggleFormat('**a b**', 4, 5, FMT.bold); // select only "b"
    expect(r.line).toBe('**a** b');
    expect(parseInline(r.line).filter((s) => !(s.flags & MARK)).map((s) => r.line.slice(s.start, s.end)).join('')).toBe('a b');
  });

  it('underline / highlight / code', () => {
    expect(toggleFormat('ab', 0, 2, FMT.underline).line).toBe('<u>ab</u>');
    expect(toggleFormat('ab', 0, 2, FMT.highlight).line).toBe('==ab==');
    expect(toggleFormat('ab', 0, 2, FMT.code).line).toBe('`ab`');
    expect(toggleFormat('<u>ab</u>', 3, 5, FMT.underline).line).toBe('ab');
    expect(toggleFormat('==ab==', 2, 4, FMT.highlight).line).toBe('ab');
  });

  it('clearFormat and wrapFormat individually', () => {
    expect(clearFormat('a **b** c', 1, 6, BOLD).line).toBe('a b c');
    expect(wrapFormat('  ab  ', 0, 6, FMT.bold).line).toBe('  **ab**  ');
    expect(wrapFormat('   ', 0, 3, FMT.bold).line).toBe('   ');
  });

  it('formatState: only what lies on all visible characters', () => {
    expect(formatState('a **b** c', 0, 9) & BOLD).toBe(0);
    expect(formatState('a **b** c', 4, 5) & BOLD).toBe(BOLD);
    expect(formatState('**a** *b*', 0, 9) & (BOLD | ITALIC)).toBe(0);
    expect(formatState('`x`', 1, 2) & CODE).toBe(CODE);
  });

  it('delimiter pairs', () => {
    const pairs = delimPairs('a **b** [c](d) [[e]] `f`');
    expect(pairs.map((p) => p.flags)).toEqual([BOLD, LINK, WIKI, CODE]);
    expect(pairs[1]).toMatchObject({ os: 8, oe: 9, cs: 10, ce: 14, href: 'd' });
  });

  it('empty link text (the parser creates `[](url)` as a single span)', () => {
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

describe('deleting and copying', () => {
  it('expandDelete takes along the delimiters of fully deleted spans', () => {
    expect(expandDelete('a **b** c', 4, 5)).toEqual([2, 7]); // "b" → whole span
    expect(expandDelete('a **bold** c', 4, 6)).toEqual([4, 6]); // part → delimiters stay
    expect(expandDelete('x [y](z)', 3, 4)).toEqual([2, 8]); // link text complete
    expect(expandDelete('a **b** c', 7, 8)).toEqual([7, 8]); // no span
  });

  it('sliceMarkdown copies complete spans with markup, partially covered ones as text', () => {
    expect(sliceMarkdown('a **b** c', 4, 5)).toBe('**b**'); // whole span
    expect(sliceMarkdown('a **bold** c', 4, 6)).toBe('bo'); // partially covered → plain text
    expect(sliceMarkdown('a **b** c', 0, 9)).toBe('a **b** c');
    expect(sliceMarkdown('x [y](z) w', 2, 8)).toBe('[y](z)');
    expect(sliceMarkdown('a \\*b', 0, 5)).toBe('a \\*b');
    expect(sliceMarkdown('a \\*b', 0, 3)).toBe('a '); // escape without its character is dropped
  });
});

describe('links', () => {
  const line = 'see [docs](https://x.y) and [[Page|Alias]]';

  it('finds link and wikilink at a column', () => {
    const l = findLinkAt(line, 8)!;
    expect(l).toMatchObject({ start: 4, end: 23, textStart: 5, textEnd: 9, href: 'https://x.y', wiki: false });
    expect(line.slice(l.urlStart, l.urlEnd)).toBe('https://x.y');
    const w = findLinkAt(line, 32)!;
    expect(w.wiki).toBe(true);
    expect(w.href).toBe('Page');
    expect(line.slice(w.urlStart, w.urlEnd)).toBe('Page');
    expect(line.slice(w.textStart, w.textEnd)).toBe('Alias');
  });

  it('set URL and remove link', () => {
    const line = 'a [b](c) d';
    const ref = findLinkAt(line, 3)!;
    expect(setLinkUrl(line, ref, 'https://x.de')).toBe('a [b](https://x.de) d');
    expect(setLinkUrl(line, ref, '')).toBe('a b d');
    expect(removeLink(line, ref)).toBe('a b d');
    const wiki = findLinkAt('[[Target|Alias]]', 9)!;
    expect(setLinkUrl('[[Target|Alias]]', wiki, 'New')).toBe('[[New|Alias]]');
  });

  it('setLinkUrl stores domain-like URLs with https://', () => {
    const line = 'a [b](c) d';
    const ref = findLinkAt(line, 3)!;
    expect(setLinkUrl(line, ref, 'youtube.com')).toBe('a [b](https://youtube.com) d');
    expect(setLinkUrl(line, ref, ' www.example.org/p?x=1 ')).toBe('a [b](https://www.example.org/p?x=1) d');
    expect(setLinkUrl(line, ref, 'sub.example.co.uk:8080/a')).toBe('a [b](https://sub.example.co.uk:8080/a) d');
    expect(setLinkUrl(line, ref, 'a@b.de')).toBe('a [b](mailto:a@b.de) d');
    // unchanged: scheme, relative path, non-linkable junk
    expect(setLinkUrl(line, ref, 'https://x.de')).toBe('a [b](https://x.de) d');
    expect(setLinkUrl(line, ref, 'mailto:a@b.de')).toBe('a [b](mailto:a@b.de) d');
    expect(setLinkUrl(line, ref, '/rel/path')).toBe('a [b](/rel/path) d');
    expect(setLinkUrl(line, ref, 'javascript:alert(1)')).toBe('a [b](javascript:alert(1%29) d');
    // wikilinks keep the plain target
    const wiki = findLinkAt('[[Target|Alias]]', 9)!;
    expect(setLinkUrl('[[Target|Alias]]', wiki, 'youtube.com')).toBe('[[youtube.com|Alias]]');
  });
});

describe('autoformat (input rules)', () => {
  const auto = (line: string, col: number, typed: string, last = false) => blockAutoformat(line, col, typed, last);

  it('checkbox: [] and [ ]', () => {
    expect(auto('[] ', 3, ' ')).toEqual({ lines: ['- [ ] '], caretLine: 0, caretCol: 6, kind: 'task' });
    expect(auto('[ ] x', 4, ' ')).toEqual({ lines: ['- [ ] x'], caretLine: 0, caretCol: 6, kind: 'task' });
  });

  it('code block: ``` becomes a closed block', () => {
    expect(auto('```', 3, '`')).toEqual({ lines: ['```', '', '```'], caretLine: 1, caretCol: 0, kind: 'code' });
    expect(auto('```x', 3, '`')).toBeNull(); // only for an empty line
  });

  it('divider at the end of the document gets a line below', () => {
    expect(auto('---', 3, '-', true)).toEqual({ lines: ['---', ''], caretLine: 1, caretCol: 0, kind: 'hr' });
    expect(auto('---', 3, '-', false)).toBeNull();
  });

  it('block markers without text rewrite (the parser handles them)', () => {
    for (const [line, typed] of [['# ', ' '], ['## ', ' '], ['### ', ' '], ['- ', ' '], ['* ', ' '], ['1. ', ' '], ['> ', ' ']] as const) {
      expect(auto(line, line.length, typed)).toBeNull();
    }
  });

  it('typed markers result in the matching block type', () => {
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

  it('inline rules: closing delimiter makes the text formatted', () => {
    const flagsOf = (s: string, text: string) => {
      const i = s.indexOf(text);
      return parseInline(s).find((x) => x.start <= i && x.end > i)!.flags;
    };
    expect(flagsOf('**bold**', 'bold')).toBe(BOLD);
    expect(flagsOf('*italic*', 'italic')).toBe(ITALIC);
    expect(flagsOf('`code`', 'code')).toBe(CODE);
    expect(flagsOf('~~gone~~', 'gone')).toBe(STRIKE);
    expect(flagsOf('==marked==', 'marked')).toBe(HIGHLIGHT);
  });
});

describe('backspace rules', () => {
  it('heading, list item, quote become a paragraph', () => {
    expect(backspaceAtStart('# Title', 2, false)).toEqual({ line: 'Title', col: 0 });
    expect(backspaceAtStart('## Title', 3, false)).toEqual({ line: 'Title', col: 0 });
    expect(backspaceAtStart('- Item', 2, true)).toEqual({ line: 'Item', col: 0 });
    expect(backspaceAtStart('1. Item', 3, true)).toEqual({ line: 'Item', col: 0 });
    expect(backspaceAtStart('- [ ] Task', 6, true)).toEqual({ line: 'Task', col: 0 });
    expect(backspaceAtStart('> Quote', 2, false)).toEqual({ line: 'Quote', col: 0 });
  });

  it('indented list item outdents first', () => {
    expect(backspaceAtStart('\t- Item', 3, true)).toEqual({ line: '- Item', col: 2 });
    expect(backspaceAtStart('    - Item', 6, true)).toEqual({ line: '- Item', col: 2 });
  });

  it('without prefix: normal deletion', () => {
    expect(backspaceAtStart('Text', 0, false)).toBeNull();
    expect(backspaceAtStart('', 0, false)).toBeNull();
  });

  it('linePrefixLen recognizes the prefixes', () => {
    expect(linePrefixLen('## x')).toBe(3);
    expect(linePrefixLen('- [x] y')).toBe(6);
    expect(linePrefixLen('> q')).toBe(2);
    expect(linePrefixLen('text')).toBe(0);
  });
});
