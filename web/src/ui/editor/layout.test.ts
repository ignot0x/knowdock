import { describe, expect, it } from 'vitest';
import type { FontSpec, ImageHandle, Renderer, TextRun, WrappedLine } from '../../contracts';
import { parseBlocks, type Block } from '../../core/md/blocks';
import { dark, fonts } from '../theme';
import { CODE_LH, K_IMAGE, K_TEXT, estimateHeight, layoutBlock, tokensFor, type BlockLayout, type LCtx, type SubpageInfo } from './layout';

/** Minimal renderer: fixed character width, no wrapping */
const CW = 8;
const fake = {
  kind: 'canvas2d',
  fontMetrics: (f: FontSpec) => ({ ascent: f.size * 0.8, descent: f.size * 0.2, lineHeight: f.size }),
  measure: (s: string) => s.length * CW,
  caretPositions: (s: string) => {
    const a = new Float32Array(s.length + 1);
    for (let i = 0; i <= s.length; i++) a[i] = i * CW;
    return a;
  },
  wrap: (s: string): WrappedLine[] => [{ start: 0, end: s.length, width: s.length * CW }],
  wrapRuns: (s: string, _runs: TextRun[]): WrappedLine[] => [{ start: 0, end: s.length, width: s.length * CW }],
} as unknown as Renderer;

function ctx(lines: string[]): LCtx {
  return {
    r: fake, th: dark, themeId: 0, lines, image: (): ImageHandle => ({ id: 0, ready: false, width: 0, height: 0, failed: false }),
    subpages: () => kids, treeVersion: () => 7, source: false,
  };
}
let kids: SubpageInfo[] = [];
function codeBlock(lines: string[]): Block {
  return parseBlocks(lines)[0];
}
function lay(lines: string[], b = parseBlocks(lines)[0]): BlockLayout {
  return layoutBlock(ctx(lines), b, 600);
}
/** Text items of a code line (without fences and language label); row = line in the block */
function codeItems(b: Block, lines: string[], row: number): { s: string; x: number; c: number }[] {
  const l = lay(lines, b);
  const base = l.boxes[row - 1].rows[0].base; // only the code lines have boxes
  return l.fg.filter((i) => i.k === K_TEXT && i.f === fonts.code && Math.round(i.y) === Math.round(base)).map((i) => ({ s: i.s, x: i.x, c: i.c }));
}

describe('code block highlighting', () => {
  it('draws per token run with its own colour', () => {
    const lines = ['```ts', 'const a = 1; // c', '```'];
    const items = codeItems(codeBlock(lines), lines, 1);
    expect(items.map((i) => i.s)).toEqual(['const', 'a', '=', '1', ';', '// c']);
    expect(items[0].c).toBe(dark.accent); // keyword
    expect(items[5].c).toBe(dark.textFaint); // comment
    expect(items[1].c).toBe(dark.text); // identifier
    // x positions follow the source (12px padding, fixed character width)
    expect(items.map((i) => Math.round(i.x))).toEqual([12, 60, 76, 92, 100, 116]);
  });

  it('state carries across lines (multi-line comment)', () => {
    const lines = ['```ts', '/* a', 'b */ const x', '```'];
    const items = codeItems(codeBlock(lines), lines, 2);
    expect(items[0]).toMatchObject({ s: 'b */', c: dark.textFaint });
    expect(items[1]).toMatchObject({ s: 'const', c: dark.accent });
  });

  it('no language, no highlighting; fences are never drawn', () => {
    const lines = ['```', 'const a = 1;', '```'];
    const items = codeItems(codeBlock(lines), lines, 1);
    expect(items).toEqual([{ s: 'const a = 1;', x: 12, c: dark.text }]);
    // Fences are syntax: no box, no text item – the caret cannot be placed there
    const l = lay(lines);
    expect(l.boxes.map((b) => b.line)).toEqual([1]);
    expect(l.fg.some((i) => i.k === K_TEXT && i.s.includes('```'))).toBe(false);
  });

  it('tokens cached per block: only changed lines are redone', () => {
    const lines = ['```ts', 'const a = 1;', 'let b = 2;', '```'];
    const b = codeBlock(lines);
    const c1 = tokensFor(b, 'ts', lines, 1, 3);
    expect(c1.lines.length).toBe(2);
    const t0 = c1.lines[0].toks;
    const t1 = c1.lines[1].toks;
    expect(tokensFor(b, 'ts', lines, 1, 3).lines[0].toks).toBe(t0);
    lines[1] = 'const a = 2;';
    const c2 = tokensFor(b, 'ts', lines, 1, 3);
    expect(c2.lines[0].toks).not.toBe(t0);
    expect(c2.lines[1].toks).toBe(t1); // unchanged line stays
    // switch language → everything is redone
    const t2 = c2.lines[0].toks;
    const c3 = tokensFor(b, 'python', lines, 1, 3);
    expect(c3.lines[0].toks).not.toBe(t2);
    // remove a line → cache shrinks
    expect(tokensFor(b, 'python', lines, 1, 2).lines.length).toBe(1);
  });
});

describe('Layout: syntax is always hidden', () => {
  const texts = (l: BlockLayout) => l.fg.filter((i) => i.k === K_TEXT).map((i) => i.s);

  it('heading, list, quote, checkbox without prefix', () => {
    expect(texts(lay(['## Title']))).toEqual(['Title']);
    expect(texts(lay(['- Item']))).toEqual(['Item']);
    expect(texts(lay(['> Quote']))).toEqual(['Quote']);
    expect(texts(lay(['- [ ] Task']))).toEqual(['Task']);
  });

  it('inline syntax is hidden, visible text remains', () => {
    const l = lay(['a **b** `c` ~~d~~ ==e== <u>f</u> [g](h)']);
    expect(l.boxes[0].disp).toBe('a b c d e f g');
  });

  it('divider and image have no text box (no caret)', () => {
    expect(lay(['---']).boxes.length).toBe(0);
    expect(lay(['![alt](/x.png)']).boxes.length).toBe(0);
  });

  it('callout shows type label and content without prefix', () => {
    const l = lay(['> [!note] Note', '> Text']);
    expect(texts(l)).toEqual(['NOTE', 'Note', 'Text']);
  });

  it('link hot carries the source column of the visible text', () => {
    const l = lay(['check [Docs](https://x.de)']);
    const hot = l.hots.find((h) => h.kind === 'link')!;
    expect(hot.href).toBe('https://x.de');
    expect(hot.src).toBe(7); // "check " = 6 characters, "[" at 6 → visible text starts at 7
  });

  it('mapping: visible position ↔ source column', () => {
    const box = lay(['a **b** c']).boxes[0];
    // display index → canonical source column
    expect(Array.from(box.d2s)).toEqual([0, 1, 4, 7, 8, 9]);
    // source column → display index (hidden delimiters share the position)
    expect(Array.from(box.s2d)).toEqual([0, 1, 2, 2, 2, 3, 3, 3, 4, 5]);
  });
});

describe('image alignment', () => {
  const loaded = (w: number, h: number): ImageHandle => ({ id: 1, ready: true, width: w, height: h, failed: false });
  function imgLay(line: string, img: ImageHandle, W = 600): BlockLayout {
    const lines = [line];
    return layoutBlock({ ...ctx(lines), image: () => img }, parseBlocks(lines)[0], W);
  }

  it('left (default), center, right', () => {
    const img = loaded(200, 100);
    expect(imgLay('![a](/x.png)', img).media).toMatchObject({ x: 0, w: 200, h: 100, align: 'left', ready: true });
    expect(imgLay('![a|center](/x.png)', img).media).toMatchObject({ x: 200, w: 200, align: 'center' });
    expect(imgLay('![a|right](/x.png)', img).media).toMatchObject({ x: 400, w: 200, align: 'right' });
    const it = imgLay('![a|right](/x.png)', img).fg.find((i) => i.k === K_IMAGE)!;
    expect(it.x).toBe(400);
  });

  it('width option scales (also up), limited to the column', () => {
    const img = loaded(200, 100);
    expect(imgLay('![a|center|400](/x.png)', img).media).toMatchObject({ x: 100, w: 400, h: 200, width: 400 });
    expect(imgLay('![a|1000](/x.png)', img).media).toMatchObject({ x: 0, w: 600, h: 300 });
  });

  it('placeholder while loading respects alignment and width', () => {
    const l = lay(['![a|right|200](/x.png)']);
    expect(l.media).toMatchObject({ x: 400, w: 200, ready: false });
    expect(lay(['![a](/x.png)']).media).toMatchObject({ x: 0, w: 600 });
  });
});

describe('subpages block', () => {
  it('one page hot per subpage, no text box', () => {
    kids = [{ id: 'a', title: 'Alpha', icon: null }, { id: 'b', title: '', icon: '📄' }];
    const l = lay(['{{subpages}}']);
    kids = [];
    expect(l.boxes.length).toBe(0);
    expect(l.tree).toBe(7);
    expect(l.hots.map((h) => [h.kind, h.id, h.href])).toEqual([['page', 'a', 'Alpha'], ['page', 'b', 'Untitled']]);
    expect(l.hots[1].y).toBeGreaterThan(l.hots[0].y);
  });
  it('placeholder without subpages', () => {
    const l = lay(['{{subpages}}']);
    expect(l.hots.length).toBe(0);
    expect(l.fg.some((i) => i.k === K_TEXT && i.s === 'No subpages')).toBe(true);
  });
});

describe('source mode', () => {
  function src(lines: string[], b: Block = parseBlocks(lines)[0]): BlockLayout {
    return layoutBlock({ ...ctx(lines), source: true }, b, 600);
  }

  it('one raw text box per line, whatever the block type', () => {
    kids = [{ id: 'a', title: 'Alpha', icon: null }];
    const cases: string[][] = [
      ['# Title'],
      ['| a | b |', '| --- | --- |', '| 1 | 2 |'],
      ['{{subpages}}'],
      ['---'],
      ['![alt](/x.png)'],
      ['```ts', 'const a = 1;', '```'],
      ['- [ ] Task', '> Quote'],
      ['', 'plain **bold** text'],
    ];
    for (const lines of cases) {
      const disp: string[] = [];
      for (const b of parseBlocks(lines)) {
        const l = src(lines, b);
        expect(l.boxes.map((x) => x.line)).toEqual(Array.from({ length: b.count }, (_, i) => i));
        disp.push(...l.boxes.map((x) => x.disp));
        expect(l.hots).toEqual([]);
        expect(l.table).toBeNull();
        expect(l.media).toBeNull();
        expect(l.img).toBeNull();
        expect(l.tree).toBe(-1);
      }
      expect(disp).toEqual(lines); // nothing is hidden
    }
    kids = [];
  });

  it('the whole line is visible and canonical (caret can stand everywhere)', () => {
    const l = src(['- [ ] **Task** `x`']);
    const box = l.boxes[0];
    expect(box.sStart).toBe(0);
    expect(box.sEnd).toBe('- [ ] **Task** `x`'.length);
    expect(Array.from(box.d2s)).toEqual(Array.from({ length: box.sEnd + 1 }, (_, i) => i));
    expect(Array.from(box.s2d)).toEqual(Array.from({ length: box.sEnd + 1 }, (_, i) => i));
  });

  it('monospace font, no decorations; height matches the estimate', () => {
    const lines = ['> a', '> b'];
    const l = src(lines);
    expect(l.fg.filter((i) => i.k === K_TEXT).map((i) => i.f)).toEqual([fonts.code, fonts.code]);
    expect(l.bg).toEqual([]);
    const tl = ['| a | b |', '| --- | --- |', '| 1 | 2 |'];
    const b = parseBlocks(tl)[0];
    expect(estimateHeight(b, tl, 600, true)).toBe(3 * CODE_LH + 4);
    expect(src(tl, b).height).toBe(3 * CODE_LH + 4);
  });
});
