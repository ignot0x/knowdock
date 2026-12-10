import { describe, expect, it } from 'vitest';
import { LRU } from './lru';
import { ShelfPacker } from './shelf';
import { wrapText } from './wrap';
import { packColor } from './color';

describe('LRU', () => {
  it('verdrängt den ältesten Eintrag', () => {
    const evicted: string[] = [];
    const l = new LRU<string, number>(2, (k) => evicted.push(k));
    l.set('a', 1);
    l.set('b', 2);
    l.get('a'); // a ist jetzt neuer als b
    l.set('c', 3);
    expect(l.has('b')).toBe(false);
    expect(l.get('a')).toBe(1);
    expect(l.get('c')).toBe(3);
    expect(evicted).toEqual(['b']);
    expect(l.size).toBe(2);
  });
  it('set auf existierenden Key aktualisiert ohne Verdrängung', () => {
    const l = new LRU<string, number>(2);
    l.set('a', 1);
    l.set('b', 2);
    l.set('a', 3);
    expect(l.size).toBe(2);
    l.set('c', 4);
    expect(l.has('b')).toBe(false);
    expect(l.peek('a')).toBe(3);
  });
});

describe('ShelfPacker', () => {
  it('packt überlappungsfrei und innerhalb der Seite', () => {
    const p = new ShelfPacker(256, 256, 1);
    const rects: [number, number, number, number][] = [];
    let seed = 1;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 400; i++) {
      const w = 3 + Math.floor(rnd() * 14);
      const h = 8 + Math.floor(rnd() * 12);
      if (!p.alloc(w, h)) break;
      rects.push([p.outX, p.outY, w, h]);
    }
    expect(rects.length).toBeGreaterThan(100);
    for (const [x, y, w, h] of rects) {
      expect(x + w).toBeLessThanOrEqual(256);
      expect(y + h).toBeLessThanOrEqual(256);
    }
    for (let i = 0; i < rects.length; i++)
      for (let j = i + 1; j < rects.length; j++) {
        const [ax, ay, aw, ah] = rects[i];
        const [bx, by, bw, bh] = rects[j];
        const overlap = ax < bx + bw && bx < ax + aw && ay < by + bh && by < ay + ah;
        expect(overlap).toBe(false);
      }
    expect(p.fill).toBeGreaterThan(0.5);
  });
  it('meldet voll und ist nach reset wieder leer', () => {
    const p = new ShelfPacker(32, 32, 0);
    expect(p.alloc(32, 32)).toBe(true);
    expect(p.alloc(1, 1)).toBe(false);
    expect(p.alloc(64, 1)).toBe(false);
    p.reset();
    expect(p.alloc(16, 16)).toBe(true);
    expect(p.outX).toBe(0);
    expect(p.outY).toBe(0);
  });
});

/** Fake-Measure: jedes UTF-16-Zeichen 10px breit */
const W = (s: number, e: number) => (e - s) * 10;
const lines = (str: string, max: number) => wrapText(str, max, W).map((l) => str.slice(l.start, l.end));

describe('wrap', () => {
  it('passt in eine Zeile', () => {
    expect(wrapText('hallo welt', 1000, W)).toEqual([{ start: 0, end: 10, width: 100 }]);
  });
  it('bricht nach Leerzeichen um, Leerraum am Ende zählt nicht', () => {
    const r = wrapText('aaa bbb ccc', 75, W);
    expect(r.map((l) => [l.start, l.end, l.width])).toEqual([
      [0, 8, 70],
      [8, 11, 30],
    ]);
  });
  it('Zeilen decken den Text lückenlos ab', () => {
    const s = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit sed do';
    const r = wrapText(s, 120, W);
    expect(r[0].start).toBe(0);
    for (let i = 1; i < r.length; i++) expect(r[i].start).toBe(r[i - 1].end);
    expect(r[r.length - 1].end).toBe(s.length);
    for (const l of r) expect(l.width).toBeLessThanOrEqual(120);
  });
  it('bricht nach Bindestrich um', () => {
    expect(lines('foo-bar', 50)).toEqual(['foo-', 'bar']);
  });
  it('bricht überlange Wörter hart um', () => {
    expect(lines('abcdefghij', 30)).toEqual(['abc', 'def', 'ghi', 'j']);
    expect(lines('xx abcdefghij yy', 40)).toEqual(['xx ', 'abcd', 'efgh', 'ij ', 'yy']);
  });
  it('mindestens ein Graphem pro Zeile auch bei maxWidth 0', () => {
    expect(lines('abc', 0)).toEqual(['a', 'b', 'c']);
  });
  it('hartes Umbrechen respektiert Grapheme', () => {
    const s = 'ééé'; // 3 Grapheme à 2 Code-Units
    expect(lines(s, 25)).toEqual(['é', 'é', 'é']);
  });
  it('\\n erzwingt Umbruch, leere Zeilen bleiben erhalten', () => {
    const s = 'ab\n\ncd\n';
    const r = wrapText(s, 1000, W);
    expect(r.map((l) => [l.start, l.end, l.width])).toEqual([
      [0, 2, 20],
      [3, 3, 0],
      [4, 6, 20],
      [7, 7, 0],
    ]);
  });
  it('\\r\\n: \\r zählt nicht zur Breite', () => {
    const r = wrapText('ab\r\ncd', 1000, W);
    expect(r.map((l) => [l.start, l.end, l.width])).toEqual([
      [0, 3, 20],
      [4, 6, 20],
    ]);
  });
  it('geschütztes Leerzeichen bricht nicht', () => {
    expect(lines('aa bb cc', 55)).toEqual(['aa bb ', 'cc']);
  });
  it('leerer String ergibt eine leere Zeile', () => {
    expect(wrapText('', 100, W)).toEqual([{ start: 0, end: 0, width: 0 }]);
  });
  it('mehrere Leerzeichen', () => {
    expect(lines('aa    bb', 50)).toEqual(['aa    ', 'bb']);
  });
});

describe('packColor', () => {
  it('ordnet Bytes RGBA in Speicherreihenfolge an', () => {
    const u = new Uint32Array([packColor(0x11223344, 1)]);
    expect([...new Uint8Array(u.buffer)]).toEqual([0x11, 0x22, 0x33, 0x44]);
    const v = new Uint32Array([packColor(0x112233ff, 0.5)]);
    expect(new Uint8Array(v.buffer)[3]).toBe(128);
  });
});
