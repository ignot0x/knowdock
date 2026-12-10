import { describe, expect, it } from 'vitest';
import type { FontSpec, ImageHandle, Renderer, TextRun, WrappedLine } from '../../contracts';
import { parseBlocks, type Block } from '../../core/md/blocks';
import { dark, fonts } from '../theme';
import { K_TEXT, layoutBlock, tokensFor, type LCtx } from './layout';

/** Minimaler Renderer: feste Zeichenbreite, kein Umbruch */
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
  return { r: fake, th: dark, themeId: 0, lines, image: (): ImageHandle => ({ id: 0, ready: false, width: 0, height: 0, failed: false }) };
}
function codeBlock(lines: string[]): Block {
  return parseBlocks(lines)[0];
}
/** Text-Items einer Codezeile (ohne Fences und Sprach-Label); row = Zeile im Block */
function codeItems(b: Block, lines: string[], row: number): { s: string; x: number; c: number }[] {
  const lay = layoutBlock(ctx(lines), b, 600, -1);
  const base = lay.boxes[row - 1].rows[0].base; // inaktiv: nur die Codezeilen haben Boxen
  return lay.fg.filter((i) => i.k === K_TEXT && i.f === fonts.code && Math.round(i.y) === Math.round(base)).map((i) => ({ s: i.s, x: i.x, c: i.c }));
}

describe('Codeblock-Highlighting', () => {
  it('zeichnet pro Token-Lauf mit eigener Farbe', () => {
    const lines = ['```ts', 'const a = 1; // c', '```'];
    const items = codeItems(codeBlock(lines), lines, 1);
    expect(items.map((i) => i.s)).toEqual(['const', 'a', '=', '1', ';', '// c']);
    expect(items[0].c).toBe(dark.accent); // Keyword
    expect(items[5].c).toBe(dark.textFaint); // Kommentar
    expect(items[1].c).toBe(dark.text); // Bezeichner
    // x-Positionen folgen dem Quelltext (12px Padding, feste Zeichenbreite)
    expect(items.map((i) => Math.round(i.x))).toEqual([12, 60, 76, 92, 100, 116]);
  });

  it('Zustand läuft über Zeilen (mehrzeiliger Kommentar)', () => {
    const lines = ['```ts', '/* a', 'b */ const x', '```'];
    const items = codeItems(codeBlock(lines), lines, 2);
    expect(items[0]).toMatchObject({ s: 'b */', c: dark.textFaint });
    expect(items[1]).toMatchObject({ s: 'const', c: dark.accent });
  });

  it('ohne Sprache kein Highlighting, Fences bleiben gedimmt', () => {
    const lines = ['```', 'const a = 1;', '```'];
    const items = codeItems(codeBlock(lines), lines, 1);
    expect(items).toEqual([{ s: 'const a = 1;', x: 12, c: dark.text }]);
    // aktiv: Fences sichtbar (gedimmt), Codezeile unverändert
    const lay = layoutBlock(ctx(lines), codeBlock(lines), 600, 0);
    const fences = lay.fg.filter((i) => i.k === K_TEXT && i.s === '```');
    expect(fences.length).toBe(2);
    expect(fences.every((i) => i.c === dark.textFaint)).toBe(true);
  });

  it('Tokens pro Block gecacht: nur geänderte Zeilen neu', () => {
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
    expect(c2.lines[1].toks).toBe(t1); // unveränderte Zeile bleibt
    // Sprache wechseln → alles neu
    const t2 = c2.lines[0].toks;
    const c3 = tokensFor(b, 'python', lines, 1, 3);
    expect(c3.lines[0].toks).not.toBe(t2);
    // Zeile entfernt → Cache schrumpft
    expect(tokensFor(b, 'python', lines, 1, 2).lines.length).toBe(1);
  });
});
