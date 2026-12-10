import { afterEach, describe, expect, it } from 'vitest';
import { setReducedMotion } from '../../core/scheduler';
import { Spring, Tween, clamp01, ease, lerp } from '../anim';

afterEach(() => setReducedMotion(null));

describe('Easing', () => {
  it('fängt bei 0 an und endet bei 1', () => {
    for (const f of Object.values(ease)) {
      expect(f(0)).toBeCloseTo(0);
      expect(f(1)).toBeCloseTo(1);
    }
  });
  it('ist monoton steigend', () => {
    for (const f of Object.values(ease)) {
      let prev = -1;
      for (let i = 0; i <= 20; i++) {
        const v = f(i / 20);
        expect(v).toBeGreaterThanOrEqual(prev);
        prev = v;
      }
    }
  });
  it('lerp und clamp01', () => {
    expect(lerp(10, 20, 0.25)).toBe(12.5);
    expect(clamp01(-3)).toBe(0);
    expect(clamp01(7)).toBe(1);
    expect(clamp01(0.4)).toBe(0.4);
  });
});

describe('Tween', () => {
  it('läuft in fester Dauer zum Ziel und ruft onDone', () => {
    const t = new Tween(0);
    let done = 0;
    t.onDone = () => done++;
    t.to(100, 100);
    expect(t.step(1000)).toBe(true); // Start
    expect(t.value).toBe(0);
    expect(t.step(1050)).toBe(true);
    expect(t.value).toBeCloseTo(87.5, 5); // ease.out(0.5)
    expect(t.step(1100)).toBe(false);
    expect(t.value).toBe(100);
    expect(done).toBe(1);
    // erneutes to() auf dasselbe Ziel startet nichts
    t.to(100, 100);
    expect(t.step(1200)).toBe(false);
    expect(done).toBe(1);
  });
  it('startet bei Zielwechsel mitten in der Bewegung vom aktuellen Wert', () => {
    const t = new Tween(0);
    t.to(100, 100);
    t.step(0);
    t.step(50);
    const mid = t.value;
    expect(mid).toBeCloseTo(87.5, 5);
    t.to(0, 100);
    t.step(50); // Neustart: noch am alten Wert
    expect(t.value).toBeCloseTo(mid, 5);
    t.step(100);
    expect(t.value).toBeLessThan(mid);
    expect(t.value).toBeGreaterThanOrEqual(0);
  });
  it('setzt bei reduzierter Bewegung sofort', () => {
    setReducedMotion(true);
    const t = new Tween(0);
    t.to(42, 200);
    expect(t.value).toBe(42);
    expect(t.running).toBe(false);
  });
});

describe('Spring', () => {
  it('konvergiert ohne Überschwingen', () => {
    const s = new Spring(0, 16, 0.5);
    s.to(500);
    let now = 0;
    let max = 0;
    let steps = 0;
    while (s.step((now += 16.67)) && steps < 600) {
      max = Math.max(max, s.value);
      steps++;
    }
    expect(s.value).toBe(500);
    expect(s.vel).toBe(0);
    expect(max).toBeLessThanOrEqual(500);
    expect(steps).toBeLessThan(90); // < 1,5 s
  });
  it('bleibt bei großen Zeitschritten stabil', () => {
    const s = new Spring(0, 45, 0.5);
    s.to(300);
    s.step(0);
    for (let i = 0; i < 40; i++) s.step(1000 + i * 200);
    expect(s.value).toBe(300);
  });
  it('folgt einem Zielwechsel mitten in der Bewegung', () => {
    const s = new Spring(0, 14, 0.5);
    s.to(1000);
    let now = 0;
    for (let i = 0; i < 5; i++) s.step((now += 16));
    expect(s.value).toBeGreaterThan(0);
    expect(s.value).toBeLessThan(1000);
    s.to(0);
    let min = Infinity;
    let steps = 0;
    while (s.step((now += 16)) && steps < 600) {
      min = Math.min(min, s.value);
      steps++;
    }
    expect(s.value).toBe(0);
    expect(min).toBeGreaterThanOrEqual(0);
  });
  it('setzt bei reduzierter Bewegung sofort', () => {
    setReducedMotion(true);
    const s = new Spring(5, 16, 0.5);
    s.to(99);
    expect(s.value).toBe(99);
    expect(s.running).toBe(false);
  });
});
