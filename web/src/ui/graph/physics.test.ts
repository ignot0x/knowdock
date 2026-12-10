import { describe, expect, it } from 'vitest';
import { BH_THRESHOLD, manyBodyBH, manyBodyExact, phyllotaxis, QuadTree, Simulation } from './physics';

function rnd(seed: number) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

function randomPos(n: number, seed = 7, spread = 500): Float32Array {
  const r = rnd(seed);
  const p = new Float32Array(n * 2);
  for (let i = 0; i < n * 2; i++) p[i] = (r() - 0.5) * spread;
  return p;
}

describe('QuadTree', () => {
  it('Wurzel trägt Gesamtmasse und Schwerpunkt', () => {
    const n = 1000;
    const p = randomPos(n);
    const t = new QuadTree();
    t.build(p, n);
    expect(t.mass[0]).toBe(n);
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < n; i++) {
      sx += p[i * 2];
      sy += p[i * 2 + 1];
    }
    expect(t.sx[0] / n).toBeCloseTo(sx / n, 3);
    expect(t.sy[0] / n).toBeCloseTo(sy / n, 3);
    // Masse jedes inneren Knotens = Summe der Kinder
    for (let k = 0; k < t.count; k++) {
      if (t.pt[k] !== -2) continue;
      let m = 0;
      for (let q = 0; q < 4; q++) {
        const c = t.child[k * 4 + q];
        if (c >= 0) m += t.mass[c];
      }
      expect(m).toBe(t.mass[k]);
    }
  });
  it('verkraftet deckungsgleiche Punkte', () => {
    const p = new Float32Array(20).fill(3);
    const t = new QuadTree();
    t.build(p, 10);
    expect(t.mass[0]).toBe(10);
    expect(t.count).toBeLessThan(200);
  });
});

describe('Many-Body', () => {
  it('Barnes-Hut nähert die exakte Kraft an', () => {
    const n = 800;
    const p = randomPos(n, 3);
    const ve = new Float32Array(n * 2);
    const vb = new Float32Array(n * 2);
    manyBodyExact(p, ve, n, -30, 1, 1);
    const t = new QuadTree();
    t.build(p, n);
    manyBodyBH(t, p, vb, n, -30, 1, 0.9, 1);
    let err = 0;
    let mag = 0;
    for (let i = 0; i < n * 2; i++) {
      err += (ve[i] - vb[i]) ** 2;
      mag += ve[i] ** 2;
    }
    expect(Math.sqrt(err / mag)).toBeLessThan(0.08); // < 8 % relativer Fehler
  });
  it('stößt zwei Punkte voneinander ab (Impulserhaltung exakt)', () => {
    const p = new Float32Array([0, 0, 10, 0]);
    const v = new Float32Array(4);
    manyBodyExact(p, v, 2, -30, 1, 1);
    expect(v[0]).toBeLessThan(0);
    expect(v[2]).toBeGreaterThan(0);
    expect(v[0] + v[2]).toBeCloseTo(0, 6);
  });
});

describe('Simulation', () => {
  it('Federn ziehen verbundene Knoten auf die Ruhelänge', () => {
    const sim = new Simulation(2, { src: Int32Array.of(0), dst: Int32Array.of(1) }, Float32Array.of(-200, 0, 200, 0), {
      charge: 0,
      gravity: 0,
      linkDistance: 40,
    });
    while (sim.running) sim.tick();
    const d = Math.hypot(sim.pos[2] - sim.pos[0], sim.pos[3] - sim.pos[1]);
    expect(d).toBeGreaterThan(30);
    expect(d).toBeLessThan(60);
  });
  it('kühlt ab und bleibt endlich (kleiner und großer Graph)', () => {
    for (const n of [50, BH_THRESHOLD + 700]) {
      const r = rnd(11);
      const src: number[] = [];
      const dst: number[] = [];
      for (let i = 1; i < n; i++) {
        src.push(Math.floor(r() * i));
        dst.push(i);
      }
      const sim = new Simulation(n, { src: Int32Array.from(src), dst: Int32Array.from(dst) });
      let ticks = 0;
      while (sim.running && ticks < 1000) {
        sim.tick();
        ticks++;
      }
      expect(sim.running).toBe(false);
      expect(ticks).toBeLessThanOrEqual(sim.opts.ticks + 5);
      for (let i = 0; i < n * 2; i++) expect(Number.isFinite(sim.pos[i])).toBe(true);
      // keine zwei Knoten exakt aufeinander
      const set = new Set<string>();
      for (let i = 0; i < n; i++) set.add(sim.pos[i * 2].toFixed(3) + ',' + sim.pos[i * 2 + 1].toFixed(3));
      expect(set.size).toBe(n);
    }
  });
  it('fixierte Knoten bleiben, wo sie gepinnt wurden', () => {
    const sim = new Simulation(3, { src: Int32Array.of(0, 1), dst: Int32Array.of(1, 2) });
    sim.pin(1, 123, -45);
    for (let k = 0; k < 50; k++) sim.tick();
    expect(sim.pos[2]).toBeCloseTo(123, 5);
    expect(sim.pos[3]).toBeCloseTo(-45, 5);
    sim.unpin(1);
    sim.reheat(0.5);
    sim.tick();
    expect(sim.pos[2]).not.toBe(123);
  });
  it('ignoriert ungültige Kanten und ersetzt NaN-Startpositionen', () => {
    const init = new Float32Array([NaN, NaN, 5, 5]);
    const sim = new Simulation(2, { src: Int32Array.of(0, 0, 5), dst: Int32Array.of(0, 1, 1) }, init);
    expect(sim.degree[0]).toBe(1);
    expect(Number.isFinite(sim.pos[0])).toBe(true);
    sim.tick();
    expect(Number.isFinite(sim.pos[0])).toBe(true);
  });
  it('Phyllotaxis erzeugt verschiedene Startpunkte', () => {
    const p = new Float32Array(200);
    phyllotaxis(p, 100);
    expect(new Set(Array.from({ length: 100 }, (_, i) => p[i * 2] + ':' + p[i * 2 + 1])).size).toBe(100);
  });
});
