import { describe, expect, it } from 'vitest';
import { ScrollView } from '../scroll';
import type { UIEvent } from '../ui';

function wheel(dy: number, deltaMode = 0): UIEvent {
  return {
    type: 'wheel', x: 0, y: 0, rx: 0, ry: 0, button: 0, shift: false, mod: false, alt: false, clicks: 1,
    touch: false, dx: 0, dy, totalDx: 0, totalDy: 0, deltaMode,
  };
}

function view(): ScrollView {
  const s = new ScrollView();
  s.contentH = 3000;
  s.viewH = 500;
  return s;
}

/** Run the wheel animation until it settles; returns the number of steps */
function settle(s: ScrollView): number {
  let now = performance.now();
  let steps = 0;
  while (s.step((now += 16.7)) && steps++ < 600);
  return steps;
}

describe('ScrollView: mouse wheel vs. trackpad', () => {
  it('mouse wheel (line delta) glides smoothly to the target', () => {
    const s = view();
    expect(s.ev(wheel(48, 1), 'area')).toBe(true);
    expect(s.y).toBe(0); // not moved yet
    expect(settle(s)).toBeGreaterThan(3);
    expect(s.y).toBe(48);
  });

  it('mouse wheel (single pixel notch, e.g. Windows) glides smoothly to the target', () => {
    const s = view();
    s.ev(wheel(100), 'area');
    expect(s.y).toBe(0);
    settle(s);
    expect(s.y).toBe(100);
  });

  it('mouse wheel notch is done within 200 ms like Chrome (ease-in-out, no long tail)', () => {
    const s = view();
    s.ev(wheel(100), 'area');
    const t0 = performance.now();
    s.step(t0 + 50);
    const early = s.y;
    expect(early).toBeGreaterThan(0);
    expect(early).toBeLessThan(50); // eases in
    expect(s.step(t0 + 210)).toBe(false);
    expect(s.y).toBe(100);
  });

  it('mouse wheel: consecutive notches retarget smoothly and add up', () => {
    const s = view();
    s.ev(wheel(100), 'area');
    const t0 = performance.now();
    s.step(t0 + 80);
    const mid = s.y;
    s.ev(wheel(100), 'area');
    expect(s.y).toBe(mid); // no jump
    settle(s);
    expect(s.y).toBe(200);
  });

  it('single pixel event without a fixed notch (trackpad) scrolls directly', () => {
    const s = view();
    s.ev(wheel(37), 'area');
    expect(s.y).toBe(37);
    expect(s.step(performance.now() + 1000)).toBe(false);
  });

  it('trackpad (pixel events) scrolls 1:1, nothing lags behind', () => {
    const s = view();
    s.ev(wheel(12.5), 'area');
    s.ev(wheel(30), 'area');
    s.ev(wheel(18.25), 'area');
    expect(s.y).toBeCloseTo(60.75, 5); // sum of all deltas
    expect(s.step(performance.now() + 1000)).toBe(false); // no animation keeps running
    expect(s.y).toBeCloseTo(60.75, 5);
  });

  it('trackpad: an event of notch size is compensated, nothing is lost', () => {
    const s = view();
    s.ev(wheel(100), 'area'); // looks like a notch → animation
    expect(s.y).toBe(0);
    s.ev(wheel(37.5), 'area'); // next trackpad event: direct, take along the rest of the animation
    expect(s.y).toBeCloseTo(137.5, 5);
    expect(s.step(performance.now() + 1000)).toBe(false);
    expect(s.y).toBeCloseTo(137.5, 5);
  });

  it('trackpad stops a running mouse wheel animation immediately', () => {
    const s = view();
    s.ev(wheel(300, 1), 'area');
    const now = performance.now();
    s.step(now + 16.7);
    s.step(now + 33.4);
    expect(s.y).toBeGreaterThan(0);
    expect(s.y).toBeLessThan(300);
    s.ev(wheel(4), 'area'); // finger touches down
    expect(s.y).toBeCloseTo(304, 5);
    expect(s.step(now + 1000)).toBe(false);
    expect(s.y).toBeCloseTo(304, 5);
  });

  it('scrollTo/reveal jump immediately', () => {
    const s = view();
    s.reveal(900, 920, 24); // range lies below the viewport (500 px high)
    expect(s.y).toBe(444); // 920 + 24 − 500
    expect(s.step(performance.now() + 1000)).toBe(false);
  });

  it('a purely horizontal gesture changes nothing', () => {
    const s = view();
    const e = wheel(0);
    e.dx = 40;
    expect(s.ev(e, 'area')).toBe(true);
    expect(s.y).toBe(0);
  });
});
