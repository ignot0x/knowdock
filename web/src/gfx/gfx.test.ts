import { describe, expect, it } from 'vitest';
import { LRU } from './lru';
import { ShelfPacker } from './shelf';
import { wrapText } from './wrap';
import { packColor } from './color';

describe('LRU', () => {
  it('evicts the oldest entry', () => {
    const evicted: string[] = [];
    const l = new LRU<string, number>(2, (k) => evicted.push(k));
    l.set('a', 1);
    l.set('b', 2);
    l.get('a'); // a is now newer than b
    l.set('c', 3);
    expect(l.has('b')).toBe(false);
    expect(l.get('a')).toBe(1);
    expect(l.get('c')).toBe(3);
    expect(evicted).toEqual(['b']);
    expect(l.size).toBe(2);
  });
  it('set on an existing key updates without eviction', () => {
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
  it('packs without overlap and within the page', () => {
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
  it('reports full and is empty again after reset', () => {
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

/** Fake measure: every UTF-16 char is 10px wide */
const W = (s: number, e: number) => (e - s) * 10;
const lines = (str: string, max: number) => wrapText(str, max, W).map((l) => str.slice(l.start, l.end));

describe('wrap', () => {
  it('fits on one line', () => {
    expect(wrapText('hello mars', 1000, W)).toEqual([{ start: 0, end: 10, width: 100 }]);
  });
  it('breaks after spaces, trailing whitespace does not count', () => {
    const r = wrapText('aaa bbb ccc', 75, W);
    expect(r.map((l) => [l.start, l.end, l.width])).toEqual([
      [0, 8, 70],
      [8, 11, 30],
    ]);
  });
  it('lines cover the text without gaps', () => {
    const s = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit sed do';
    const r = wrapText(s, 120, W);
    expect(r[0].start).toBe(0);
    for (let i = 1; i < r.length; i++) expect(r[i].start).toBe(r[i - 1].end);
    expect(r[r.length - 1].end).toBe(s.length);
    for (const l of r) expect(l.width).toBeLessThanOrEqual(120);
  });
  it('breaks after a hyphen', () => {
    expect(lines('foo-bar', 50)).toEqual(['foo-', 'bar']);
  });
  it('hard-breaks overlong words', () => {
    expect(lines('abcdefghij', 30)).toEqual(['abc', 'def', 'ghi', 'j']);
    expect(lines('xx abcdefghij yy', 40)).toEqual(['xx ', 'abcd', 'efgh', 'ij ', 'yy']);
  });
  it('at least one grapheme per line even with maxWidth 0', () => {
    expect(lines('abc', 0)).toEqual(['a', 'b', 'c']);
  });
  it('hard breaking respects graphemes', () => {
    const s = 'ééé'; // 3 graphemes of 2 code units each
    expect(lines(s, 25)).toEqual(['é', 'é', 'é']);
  });
  it('\\n forces a break, empty lines are kept', () => {
    const s = 'ab\n\ncd\n';
    const r = wrapText(s, 1000, W);
    expect(r.map((l) => [l.start, l.end, l.width])).toEqual([
      [0, 2, 20],
      [3, 3, 0],
      [4, 6, 20],
      [7, 7, 0],
    ]);
  });
  it('\\r\\n: \\r does not count toward the width', () => {
    const r = wrapText('ab\r\ncd', 1000, W);
    expect(r.map((l) => [l.start, l.end, l.width])).toEqual([
      [0, 3, 20],
      [4, 6, 20],
    ]);
  });
  it('non-breaking space does not break', () => {
    expect(lines('aa bb cc', 55)).toEqual(['aa bb ', 'cc']);
  });
  it('empty string yields one empty line', () => {
    expect(wrapText('', 100, W)).toEqual([{ start: 0, end: 0, width: 0 }]);
  });
  it('multiple spaces', () => {
    expect(lines('aa    bb', 50)).toEqual(['aa    ', 'bb']);
  });
});

describe('packColor', () => {
  it('orders RGBA bytes in memory order', () => {
    const u = new Uint32Array([packColor(0x11223344, 1)]);
    expect([...new Uint8Array(u.buffer)]).toEqual([0x11, 0x22, 0x33, 0x44]);
    const v = new Uint32Array([packColor(0x112233ff, 0.5)]);
    expect(new Uint8Array(v.buffer)[3]).toBe(128);
  });
});
