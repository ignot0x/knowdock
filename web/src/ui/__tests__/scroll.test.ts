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

/** Feder laufen lassen, bis sie steht; liefert die Anzahl der Schritte */
function settle(s: ScrollView): number {
  let now = performance.now();
  let steps = 0;
  while (s.step((now += 16.7)) && steps++ < 600);
  return steps;
}

describe('ScrollView: Mausrad vs. Trackpad', () => {
  it('Mausrad (Zeilen-Delta) gleitet weich zum Ziel', () => {
    const s = view();
    expect(s.ev(wheel(48, 1), 'area')).toBe(true);
    expect(s.y).toBe(0); // noch nicht bewegt
    expect(settle(s)).toBeGreaterThan(3);
    expect(s.y).toBe(48);
  });

  it('Mausrad (einzelne Pixel-Rastung, z.B. Windows) gleitet weich zum Ziel', () => {
    const s = view();
    s.ev(wheel(100), 'area');
    expect(s.y).toBe(0);
    settle(s);
    expect(s.y).toBe(100);
  });

  it('einzelnes Pixel-Ereignis ohne feste Rastung (Trackpad) scrollt direkt', () => {
    const s = view();
    s.ev(wheel(37), 'area');
    expect(s.y).toBe(37);
    expect(s.step(performance.now() + 1000)).toBe(false);
  });

  it('Trackpad (Pixel-Ereignisse) scrollt 1:1, nichts bleibt hängen', () => {
    const s = view();
    s.ev(wheel(12.5), 'area');
    s.ev(wheel(30), 'area');
    s.ev(wheel(18.25), 'area');
    expect(s.y).toBeCloseTo(60.75, 5); // Summe aller Deltas
    expect(s.step(performance.now() + 1000)).toBe(false); // keine Feder läuft nach
    expect(s.y).toBeCloseTo(60.75, 5);
  });

  it('Trackpad: ein Ereignis mit Rastungs-Größe wird ausgeglichen, nichts geht verloren', () => {
    const s = view();
    s.ev(wheel(100), 'area'); // sieht wie eine Rastung aus → Feder
    expect(s.y).toBe(0);
    s.ev(wheel(37.5), 'area'); // nächstes Trackpad-Ereignis: direkt, Rest der Feder mitnehmen
    expect(s.y).toBeCloseTo(137.5, 5);
    expect(s.step(performance.now() + 1000)).toBe(false);
    expect(s.y).toBeCloseTo(137.5, 5);
  });

  it('Trackpad stoppt eine laufende Mausrad-Feder sofort', () => {
    const s = view();
    s.ev(wheel(300, 1), 'area');
    const now = performance.now();
    s.step(now + 16.7);
    s.step(now + 33.4);
    expect(s.y).toBeGreaterThan(0);
    expect(s.y).toBeLessThan(300);
    s.ev(wheel(4), 'area'); // Finger auflegen
    expect(s.y).toBeCloseTo(304, 5);
    expect(s.step(now + 1000)).toBe(false);
    expect(s.y).toBeCloseTo(304, 5);
  });

  it('scrollTo/reveal springen sofort', () => {
    const s = view();
    s.reveal(900, 920, 24); // Bereich liegt unterhalb des Ausschnitts (500 px hoch)
    expect(s.y).toBe(444); // 920 + 24 − 500
    expect(s.step(performance.now() + 1000)).toBe(false);
  });

  it('rein horizontale Geste ändert nichts', () => {
    const s = view();
    const e = wheel(0);
    e.dx = 40;
    expect(s.ev(e, 'area')).toBe(true);
    expect(s.y).toBe(0);
  });
});
