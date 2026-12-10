/**
 * Force-Directed-Layout (reine Logik, DOM-frei; läuft im Worker und in Tests).
 *
 * Kräfte (angelehnt an d3-force):
 *  - Abstoßung (Many-Body, Ladung < 0) – exakt O(n²) bis BH_THRESHOLD Knoten,
 *    darüber Barnes-Hut über einen flachen Quadtree (θ = 0.9).
 *  - Federn entlang der Kanten mit Ruhelänge und Bias nach Knotengrad.
 *  - Schwache Gravitation zum Ursprung (hält unverbundene Komponenten zusammen).
 *  - Velocity-Verlet light: v *= (1 − decay); x += v. „alpha" kühlt exponentiell ab.
 *
 * Alle Daten in Typed Arrays, keine Allokation pro Tick.
 */

export const BH_THRESHOLD = 500;

export interface SimEdges {
  src: Int32Array;
  dst: Int32Array;
  /** 0 = link, 1 = child */
  kind?: Uint8Array;
}

export interface SimOptions {
  charge: number;
  linkDistance: number;
  /** Ruhelänge für child-Kanten */
  childDistance: number;
  gravity: number;
  velocityDecay: number;
  theta: number;
  alphaMin: number;
  /** Ticks bis alphaMin ab alpha = 1 */
  ticks: number;
  distanceMin: number;
}

export const defaultOptions: SimOptions = {
  charge: -50,
  linkDistance: 40,
  childDistance: 30,
  gravity: 0.1,
  velocityDecay: 0.4,
  theta: 0.9,
  alphaMin: 0.002,
  ticks: 300,
  distanceMin: 1,
};

// ---------------------------------------------------------------------------- Quadtree

const EMPTY = -1;
const INTERNAL = -2;
const MAX_DEPTH = 24;

/** Flacher Quadtree für Barnes-Hut. Knoten 0 = Wurzel. */
export class QuadTree {
  cap = 0;
  count = 0;
  child = new Int32Array(0);
  pt = new Int32Array(0);
  mass = new Float64Array(0);
  sx = new Float64Array(0);
  sy = new Float64Array(0);
  x0 = new Float64Array(0);
  y0 = new Float64Array(0);
  size = new Float64Array(0);
  private px: Float32Array = new Float32Array(0);

  private ensure(cap: number): void {
    if (cap <= this.cap) return;
    const c = Math.max(cap, this.cap * 2, 64);
    const grow = <T extends Int32Array | Float64Array>(a: T, n: number, fill?: number): T => {
      const b = new (a.constructor as { new (n: number): T })(n);
      b.set(a);
      if (fill !== undefined) b.fill(fill, a.length);
      return b;
    };
    this.child = grow(this.child, c * 4, -1);
    this.pt = grow(this.pt, c);
    this.mass = grow(this.mass, c);
    this.sx = grow(this.sx, c);
    this.sy = grow(this.sy, c);
    this.x0 = grow(this.x0, c);
    this.y0 = grow(this.y0, c);
    this.size = grow(this.size, c);
    this.cap = c;
  }

  private alloc(x0: number, y0: number, size: number): number {
    if (this.count === this.cap) this.ensure(this.cap * 2);
    const k = this.count++;
    const ci = k * 4;
    this.child[ci] = this.child[ci + 1] = this.child[ci + 2] = this.child[ci + 3] = -1;
    this.pt[k] = EMPTY;
    this.mass[k] = 0;
    this.sx[k] = 0;
    this.sy[k] = 0;
    this.x0[k] = x0;
    this.y0[k] = y0;
    this.size[k] = size;
    return k;
  }

  build(pos: Float32Array, n: number): void {
    this.ensure(n * 2 + 8);
    this.count = 0;
    this.px = pos;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = pos[i * 2];
      const y = pos[i * 2 + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (n === 0) minX = minY = maxX = maxY = 0;
    const size = Math.max(maxX - minX, maxY - minY, 1) * 1.0001 + 1e-3;
    this.alloc(minX, minY, size);
    for (let i = 0; i < n; i++) this.insert(i, pos[i * 2], pos[i * 2 + 1]);
  }

  private childFor(node: number, x: number, y: number): number {
    const half = this.size[node] * 0.5;
    const qx = x >= this.x0[node] + half ? 1 : 0;
    const qy = y >= this.y0[node] + half ? 1 : 0;
    const k = node * 4 + qy * 2 + qx;
    let c = this.child[k];
    if (c < 0) {
      c = this.alloc(this.x0[node] + qx * half, this.y0[node] + qy * half, half);
      this.child[k] = c; // nach alloc: child kann neu zugewiesen worden sein
    }
    return c;
  }

  private insert(i: number, x: number, y: number): void {
    let node = 0;
    for (let depth = 0; ; depth++) {
      this.mass[node] += 1;
      this.sx[node] += x;
      this.sy[node] += y;
      const p = this.pt[node];
      if (p === EMPTY) {
        this.pt[node] = i;
        return;
      }
      if (p >= 0) {
        if (depth >= MAX_DEPTH) return; // (fast) deckungsgleiche Punkte aggregieren
        this.pt[node] = INTERNAL;
        const ox = this.px[p * 2];
        const oy = this.px[p * 2 + 1];
        const c = this.childFor(node, ox, oy);
        this.mass[c] = 1;
        this.sx[c] = ox;
        this.sy[c] = oy;
        this.pt[c] = p;
      }
      node = this.childFor(node, x, y);
    }
  }
}

// ---------------------------------------------------------------------------- Kräfte

const stack = { a: new Int32Array(256) };

/**
 * Barnes-Hut-Abstoßung auf alle Knoten anwenden (vel += F·alpha).
 * Exportiert für Tests.
 */
export function manyBodyBH(
  tree: QuadTree,
  pos: Float32Array,
  vel: Float32Array,
  n: number,
  charge: number,
  alpha: number,
  theta: number,
  distMin: number,
): void {
  const theta2 = theta * theta;
  const dmin2 = distMin * distMin;
  const { child, pt, mass, sx, sy, size } = tree;
  for (let i = 0; i < n; i++) {
    const xi = pos[i * 2];
    const yi = pos[i * 2 + 1];
    let fx = 0;
    let fy = 0;
    let st = stack.a;
    let sp = 0;
    st[sp++] = 0;
    while (sp > 0) {
      const node = st[--sp];
      const m = mass[node];
      if (m === 0) continue;
      const dx = sx[node] / m - xi;
      const dy = sy[node] / m - yi;
      let d2 = dx * dx + dy * dy;
      const s = size[node];
      if (pt[node] !== INTERNAL || (s * s) / theta2 < d2) {
        if (pt[node] === i && m === 1) continue;
        if (d2 === 0) continue;
        if (d2 < dmin2) d2 = Math.sqrt(dmin2 * d2);
        const w = (charge * m) / d2;
        fx += dx * w;
        fy += dy * w;
        continue;
      }
      if (sp + 4 > st.length) {
        const b = new Int32Array(st.length * 2);
        b.set(st);
        st = stack.a = b;
      }
      const ci = node * 4;
      for (let q = 0; q < 4; q++) {
        const c = child[ci + q];
        if (c >= 0) st[sp++] = c;
      }
    }
    vel[i * 2] += fx * alpha;
    vel[i * 2 + 1] += fy * alpha;
  }
}

/** Exakte O(n²)-Abstoßung. */
export function manyBodyExact(pos: Float32Array, vel: Float32Array, n: number, charge: number, alpha: number, distMin: number): void {
  const dmin2 = distMin * distMin;
  for (let i = 0; i < n; i++) {
    const xi = pos[i * 2];
    const yi = pos[i * 2 + 1];
    let fx = 0;
    let fy = 0;
    for (let j = i + 1; j < n; j++) {
      const dx = pos[j * 2] - xi;
      const dy = pos[j * 2 + 1] - yi;
      let d2 = dx * dx + dy * dy;
      if (d2 === 0) continue;
      if (d2 < dmin2) d2 = Math.sqrt(dmin2 * d2);
      const w = (charge * alpha) / d2;
      fx += dx * w;
      fy += dy * w;
      vel[j * 2] -= dx * w;
      vel[j * 2 + 1] -= dy * w;
    }
    vel[i * 2] += fx;
    vel[i * 2 + 1] += fy;
  }
}

// ---------------------------------------------------------------------------- Simulation

export class Simulation {
  readonly n: number;
  pos: Float32Array;
  vel: Float32Array;
  readonly fixed: Uint8Array;
  readonly fixPos: Float32Array;
  readonly degree: Uint32Array;
  alpha = 1;
  alphaTarget = 0;
  readonly opts: SimOptions;
  private alphaDecay: number;
  private src: Int32Array;
  private dst: Int32Array;
  private dist: Float32Array;
  private strength: Float32Array;
  private bias: Float32Array;
  private tree = new QuadTree();

  constructor(n: number, edges: SimEdges, init?: Float32Array | null, opts: Partial<SimOptions> = {}) {
    this.n = n;
    this.opts = { ...defaultOptions, ...opts };
    this.alphaDecay = 1 - Math.pow(this.opts.alphaMin, 1 / this.opts.ticks);
    this.pos = new Float32Array(n * 2);
    this.vel = new Float32Array(n * 2);
    this.fixed = new Uint8Array(n);
    this.fixPos = new Float32Array(n * 2);
    if (init && init.length >= n * 2) this.pos.set(init.subarray(0, n * 2));
    else phyllotaxis(this.pos, n);
    // ungültige (NaN) Startpositionen ersetzen
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(this.pos[i * 2]) || !Number.isFinite(this.pos[i * 2 + 1])) {
        const r = 10 * Math.sqrt(0.5 + i);
        const a = i * PHI;
        this.pos[i * 2] = r * Math.cos(a);
        this.pos[i * 2 + 1] = r * Math.sin(a);
      }
    }
    // Kanten filtern (Selbstschleifen/ungültig raus)
    const m = edges.src.length;
    const s: number[] = [];
    const d: number[] = [];
    const k: number[] = [];
    for (let e = 0; e < m; e++) {
      const a = edges.src[e];
      const b = edges.dst[e];
      if (a === b || a < 0 || b < 0 || a >= n || b >= n) continue;
      s.push(a);
      d.push(b);
      k.push(edges.kind ? edges.kind[e] : 0);
    }
    this.src = Int32Array.from(s);
    this.dst = Int32Array.from(d);
    const deg = (this.degree = new Uint32Array(n));
    for (let e = 0; e < s.length; e++) {
      deg[s[e]]++;
      deg[d[e]]++;
    }
    const ne = s.length;
    this.dist = new Float32Array(ne);
    this.strength = new Float32Array(ne);
    this.bias = new Float32Array(ne);
    for (let e = 0; e < ne; e++) {
      const da = deg[s[e]];
      const db = deg[d[e]];
      this.strength[e] = 1 / Math.min(da, db);
      this.bias[e] = da / (da + db);
      this.dist[e] = k[e] === 1 ? this.opts.childDistance : this.opts.linkDistance;
    }
  }

  get running(): boolean {
    return this.alpha >= this.opts.alphaMin || this.alphaTarget > 0;
  }

  reheat(alpha = 0.3): void {
    this.alpha = Math.max(this.alpha, alpha);
  }

  pin(i: number, x: number, y: number): void {
    if (i < 0 || i >= this.n) return;
    this.fixed[i] = 1;
    this.fixPos[i * 2] = x;
    this.fixPos[i * 2 + 1] = y;
    this.pos[i * 2] = x;
    this.pos[i * 2 + 1] = y;
  }

  unpin(i: number): void {
    if (i >= 0 && i < this.n) this.fixed[i] = 0;
  }

  tick(): number {
    const { n, pos, vel, opts } = this;
    this.alpha += (this.alphaTarget - this.alpha) * this.alphaDecay;
    const alpha = this.alpha;

    // Federn
    const { src, dst, dist, strength, bias } = this;
    for (let e = 0; e < src.length; e++) {
      const a = src[e] * 2;
      const b = dst[e] * 2;
      let x = pos[b] + vel[b] - pos[a] - vel[a];
      let y = pos[b + 1] + vel[b + 1] - pos[a + 1] - vel[a + 1];
      let l = Math.sqrt(x * x + y * y);
      if (l === 0) {
        x = 1e-3 * ((e % 7) - 3) || 1e-3;
        y = 1e-3;
        l = Math.sqrt(x * x + y * y);
      }
      l = ((l - dist[e]) / l) * alpha * strength[e];
      x *= l;
      y *= l;
      const bb = bias[e];
      vel[b] -= x * bb;
      vel[b + 1] -= y * bb;
      vel[a] += x * (1 - bb);
      vel[a + 1] += y * (1 - bb);
    }

    // Abstoßung
    if (n > BH_THRESHOLD) {
      this.tree.build(pos, n);
      manyBodyBH(this.tree, pos, vel, n, opts.charge, alpha, opts.theta, opts.distanceMin);
    } else {
      manyBodyExact(pos, vel, n, opts.charge, alpha, opts.distanceMin);
    }

    // Gravitation + Integration
    const g = opts.gravity * alpha;
    const decay = 1 - opts.velocityDecay;
    for (let i = 0; i < n; i++) {
      const k = i * 2;
      if (this.fixed[i]) {
        pos[k] = this.fixPos[k];
        pos[k + 1] = this.fixPos[k + 1];
        vel[k] = vel[k + 1] = 0;
        continue;
      }
      vel[k] = (vel[k] - pos[k] * g) * decay;
      vel[k + 1] = (vel[k + 1] - pos[k + 1] * g) * decay;
      pos[k] += vel[k];
      pos[k + 1] += vel[k + 1];
    }
    return alpha;
  }
}

const PHI = Math.PI * (3 - Math.sqrt(5));

/** Startpositionen als Sonnenblumen-Spirale (deterministisch, keine Überlappung). */
export function phyllotaxis(pos: Float32Array, n: number): void {
  for (let i = 0; i < n; i++) {
    const r = 10 * Math.sqrt(0.5 + i);
    const a = i * PHI;
    pos[i * 2] = r * Math.cos(a);
    pos[i * 2 + 1] = r * Math.sin(a);
  }
}
