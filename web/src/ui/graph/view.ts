import type { Color, FontSpec, GraphData, Renderer } from '../../contracts';
import { fonts, withAlpha, type Theme } from '../theme';
import { LayoutEngine } from './engine';
import type { FromWorker, ToWorker } from './protocol';

export interface GraphHost {
  onOpen(id: string): void;
  requestFrame(): void;
}

export type GraphPointer = {
  type: 'down' | 'move' | 'up' | 'wheel';
  x: number;
  y: number;
  dx?: number;
  dy?: number;
  deltaY?: number;
  button?: number;
  /** Optional: für Mehrfinger-Gesten (Pinch/Pan). Ohne pointerId: Ein-Zeiger-Verhalten wie bisher. */
  pointerId?: number;
  pointerType?: string;
};

interface SimClient {
  send(msg: ToWorker, transfer?: Transferable[]): void;
  destroy(): void;
}

/** Web Worker, sonst Inline-Fallback mit derselben Engine. */
function createClient(onMsg: (m: FromWorker) => void): SimClient {
  if (typeof Worker !== 'undefined') {
    try {
      const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<FromWorker>) => onMsg(e.data);
      return {
        send: (msg, transfer) => w.postMessage(msg, transfer ?? []),
        destroy: () => w.terminate(),
      };
    } catch {
      /* Fallback */
    }
  }
  const eng = new LayoutEngine((m) => onMsg(m));
  return { send: (msg) => eng.handle(msg), destroy: () => eng.handle({ type: 'stop' }) };
}

const MIN_SCALE = 0.04;
const MAX_SCALE = 8;
const LABEL_ZOOM = 1.1;
const MAX_LABELS = 600;
const LABEL_MAX_CHARS = 36;
const DRAG_SLOP = 3;
const CELL = 6;
const HUD_FONT: FontSpec = fonts.uiLabel;

const enum Mode {
  None,
  Pan,
  Node,
  Pinch,
}

/**
 * Graph-Ansicht: Force-Directed-Layout im Worker, Zeichnen über den Renderer.
 * Knoten sind Quadrate (Größe nach Grad), 'child'-Kanten gestrichelt, 'link'-Kanten durchgezogen.
 * Rendert nur bei Bedarf: Positions-Updates, Hover, Kamera. Steht die Simulation still,
 * kommen keine Updates mehr → kein requestFrame.
 */
export class GraphView {
  private client: SimClient;
  private gen = 0;

  // Daten
  private n = 0;
  private ids: string[] = [];
  private labels: string[] = [];
  private size = new Float32Array(0);
  private eSrc = new Int32Array(0);
  private eDst = new Int32Array(0);
  private eKind = new Uint8Array(0);
  private adjStart = new Int32Array(1);
  private adj = new Int32Array(0);
  private pos: Float32Array | null = null;
  private running = false;
  /** Knoten nach Grad absteigend – wichtige Labels zuerst */
  private labelOrder = new Int32Array(0);
  /** Belegungsraster (CELL×CELL px) gegen überlappende Labels */
  private occ = new Uint8Array(0);
  private occW = 0;
  private occH = 0;

  // Ansicht
  private rx = 0;
  private ry = 0;
  private rw = 0;
  private rh = 0;
  private scale = 1;
  private tx = 0;
  private ty = 0;
  private userCam = false;

  // Interaktion
  private hover = -1;
  private hl = new Uint8Array(0);
  private mode = Mode.None;
  private downX = 0;
  private downY = 0;
  private lastX = 0;
  private lastY = 0;
  private moved = false;
  private dragIdx = -1;
  private dragX = 0;
  private dragY = 0;
  // Mehrfinger
  private pointers = new Map<number, { x: number; y: number }>();
  private pinchDist = 1;
  private pinchCx = 0;
  private pinchCy = 0;
  private pinchScale = 1;
  private pinchTx = 0;
  private pinchTy = 0;
  private hud = '';
  private hudN = -1;
  private hudRunning = false;

  constructor(
    private renderer: Renderer,
    private theme: Theme,
    private host: GraphHost,
  ) {
    this.client = createClient((m) => this.onWorker(m));
  }

  // ------------------------------------------------------------------ Daten

  setData(d: GraphData): void {
    const prevIdx = new Map<string, number>();
    const prevPos = this.pos;
    if (prevPos) for (let i = 0; i < this.n; i++) prevIdx.set(this.ids[i], i);

    const n = d.nodes.length;
    const idx = new Map<string, number>();
    const ids: string[] = new Array(n);
    const labels: string[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const node = d.nodes[i];
      ids[i] = node.id;
      idx.set(node.id, i);
      const t = (node.title || 'Ohne Titel').replace(/\s+/g, ' ').trim();
      labels[i] = t.length > LABEL_MAX_CHARS ? t.slice(0, LABEL_MAX_CHARS - 1) + '…' : t;
    }

    // Kanten: deduplizieren (ungerichtet), 'link' gewinnt gegen 'child'
    const seen = new Map<number, number>();
    const src: number[] = [];
    const dst: number[] = [];
    const kind: number[] = [];
    const add = (a: number | undefined, b: number | undefined, k: number) => {
      if (a === undefined || b === undefined || a === b) return;
      const key = a < b ? a * n + b : b * n + a;
      const ex = seen.get(key);
      if (ex !== undefined) {
        if (k === 0) kind[ex] = 0;
        return;
      }
      seen.set(key, src.length);
      src.push(a);
      dst.push(b);
      kind.push(k);
    };
    for (const e of d.edges) add(idx.get(e.src), idx.get(e.dst), e.kind === 'child' ? 1 : 0);
    for (const node of d.nodes) if (node.parentId) add(idx.get(node.parentId), idx.get(node.id), 1);

    const m = src.length;
    this.eSrc = Int32Array.from(src);
    this.eDst = Int32Array.from(dst);
    this.eKind = Uint8Array.from(kind);
    // Adjazenz (CSR) + Grad
    const deg = new Int32Array(n);
    for (let e = 0; e < m; e++) {
      deg[src[e]]++;
      deg[dst[e]]++;
    }
    const start = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) start[i + 1] = start[i] + deg[i];
    const fill = start.slice(0, n);
    const adj = new Int32Array(m * 2);
    for (let e = 0; e < m; e++) {
      adj[fill[src[e]]++] = dst[e];
      adj[fill[dst[e]]++] = src[e];
    }
    this.adjStart = start;
    this.adj = adj;
    const size = new Float32Array(n);
    for (let i = 0; i < n; i++) size[i] = Math.min(24, 6 + 2.2 * Math.sqrt(deg[i]));
    this.size = size;
    this.labelOrder = Int32Array.from({ length: n }, (_, i) => i).sort((a, b) => deg[b] - deg[a]);

    // Startpositionen: bekannte Knoten behalten, neue neben einem Nachbarn platzieren
    let init: Float32Array | null = null;
    let reused = 0;
    if (prevPos) {
      init = new Float32Array(n * 2).fill(NaN);
      for (let i = 0; i < n; i++) {
        const p = prevIdx.get(ids[i]);
        if (p !== undefined) {
          init[i * 2] = prevPos[p * 2];
          init[i * 2 + 1] = prevPos[p * 2 + 1];
          reused++;
        }
      }
      for (let i = 0; i < n; i++) {
        if (init[i * 2] === init[i * 2]) continue;
        for (let k = start[i]; k < start[i + 1]; k++) {
          const j = adj[k];
          if (init[j * 2] === init[j * 2]) {
            init[i * 2] = init[j * 2] + (Math.random() - 0.5) * 20;
            init[i * 2 + 1] = init[j * 2 + 1] + (Math.random() - 0.5) * 20;
            break;
          }
        }
      }
    }

    this.n = n;
    this.ids = ids;
    this.labels = labels;
    this.hl = new Uint8Array(n);
    this.hover = -1;
    this.mode = Mode.None;
    this.dragIdx = -1;
    this.pos = init && reused > 0 ? init.slice() : null;
    if (this.pos) for (let i = 0; i < n * 2; i++) if (this.pos[i] !== this.pos[i]) this.pos[i] = 0;
    this.gen++;
    this.hudN = -1;
    const s = Int32Array.from(this.eSrc);
    const t = Int32Array.from(this.eDst);
    const k = Uint8Array.from(this.eKind);
    this.client.send(
      { type: 'init', n, src: s, dst: t, kind: k, pos: init, alpha: n > 0 && reused / n > 0.6 ? 0.3 : 1 },
      init ? [s.buffer, t.buffer, k.buffer, init.buffer] : [s.buffer, t.buffer, k.buffer],
    );
    this.running = true;
    this.host.requestFrame();
  }

  setTheme(t: Theme): void {
    this.theme = t;
    this.host.requestFrame();
  }

  private onWorker(m: FromWorker): void {
    if (m.gen !== this.gen || m.pos.length !== this.n * 2) return;
    const old = this.pos;
    this.pos = m.pos;
    if (old && old.length === m.pos.length) this.client.send({ type: 'buf', buf: old }, [old.buffer]);
    if (this.mode === Mode.Node && this.moved && this.dragIdx >= 0) {
      this.pos[this.dragIdx * 2] = this.dragX;
      this.pos[this.dragIdx * 2 + 1] = this.dragY;
    }
    this.running = m.running;
    if (!this.userCam) this.fit(this.running ? 0.2 : 1);
    this.host.requestFrame();
  }

  // ------------------------------------------------------------------ Kamera

  layout(x: number, y: number, w: number, h: number): void {
    if (this.userCam) {
      // Mittelpunkt beibehalten
      this.tx += (w - this.rw) / 2;
      this.ty += (h - this.rh) / 2;
    }
    this.rx = x;
    this.ry = y;
    this.rw = w;
    this.rh = h;
    if (!this.userCam) this.fit(1);
  }

  /** Kamera an die Bounding-Box annähern (t = 1: exakt). */
  private fit(t: number): void {
    const pos = this.pos;
    if (!pos || this.n === 0 || this.rw <= 0 || this.rh <= 0) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < this.n; i++) {
      const x = pos[i * 2];
      const y = pos[i * 2 + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const pad = 48;
    const bw = Math.max(1, maxX - minX + 40);
    const bh = Math.max(1, maxY - minY + 40);
    const s = clamp(Math.min((this.rw - pad * 2) / bw, (this.rh - pad * 2) / bh), MIN_SCALE, 2);
    const ttx = this.rw / 2 - ((minX + maxX) / 2) * s;
    const tty = this.rh / 2 - ((minY + maxY) / 2) * s;
    this.scale += (s - this.scale) * t;
    this.tx += (ttx - this.tx) * t;
    this.ty += (tty - this.ty) * t;
  }

  /** Kamera zurücksetzen und wieder automatisch einpassen. */
  resetView(): void {
    this.userCam = false;
    this.fit(1);
    this.host.requestFrame();
  }

  // ------------------------------------------------------------------ Zeichnen

  draw(): void {
    const r = this.renderer;
    const th = this.theme;
    const { rx, ry, rw, rh } = this;
    if (rw <= 0 || rh <= 0) return;
    r.pushClip(rx, ry, rw, rh);
    r.fillRect(rx, ry, rw, rh, th.bg);
    const pos = this.pos;
    if (!pos || this.n === 0) {
      r.text(this.n === 0 && !this.running ? 'Keine Seiten' : 'Graph wird berechnet …', rx + 16, ry + 28, fonts.ui, th.textFaint);
      r.popClip();
      return;
    }
    const s = this.scale;
    const ox = rx + this.tx;
    const oy = ry + this.ty;
    const x1 = rx + rw;
    const y1 = ry + rh;
    const hov = this.hover;
    const dim = hov >= 0;
    const hl = this.hl;

    // Kanten
    const linkCol = th.graphEdge;
    const childCol = withAlpha(th.graphEdge, ((th.graphEdge & 255) / 255) * 0.75);
    const dimLink = withAlpha(th.graphEdge, 0.12);
    const hiCol = th.accent;
    const src = this.eSrc;
    const dst = this.eDst;
    const kind = this.eKind;
    for (let e = 0; e < src.length; e++) {
      const a = src[e];
      const b = dst[e];
      const ax = pos[a * 2] * s + ox;
      const ay = pos[a * 2 + 1] * s + oy;
      const bx = pos[b * 2] * s + ox;
      const by = pos[b * 2 + 1] * s + oy;
      if ((ax < rx && bx < rx) || (ax > x1 && bx > x1) || (ay < ry && by < ry) || (ay > y1 && by > y1)) continue;
      const hi = dim && (a === hov || b === hov);
      const col = hi ? hiCol : dim ? dimLink : kind[e] === 1 ? childCol : linkCol;
      if (kind[e] === 1 && !hi) this.dashed(ax, ay, bx, by, col);
      else r.line(ax, ay, bx, by, col, hi ? 1.5 : 1);
    }

    // Knoten
    const nodeCol = th.graphNode;
    const dimNode = withAlpha(th.graphNode, 0.18);
    const size = this.size;
    for (let i = 0; i < this.n; i++) {
      if (i === hov) continue;
      const half = Math.max(1.5, size[i] * s * 0.5);
      const cx = pos[i * 2] * s + ox;
      const cy = pos[i * 2 + 1] * s + oy;
      if (cx + half < rx || cx - half > x1 || cy + half < ry || cy - half > y1) continue;
      const col = dim ? (hl[i] ? th.text : dimNode) : nodeCol;
      r.fillRect(cx - half, cy - half, half * 2, half * 2, col);
    }

    // Labels (nach Grad priorisiert, ohne Überlappung)
    const lf = fonts.uiSmall;
    const lm = r.fontMetrics(lf);
    const asc = lm.ascent;
    if (s >= LABEL_ZOOM || dim) {
      const fade = dim ? 1 : clamp((s - LABEL_ZOOM) / (LABEL_ZOOM * 0.4), 0, 1);
      this.prepareOcc();
      const occ = this.occ;
      const ow = this.occW;
      const oh = this.occH;
      const order = this.labelOrder;
      const lh = asc + lm.descent;
      r.pushAlpha(fade);
      let count = 0;
      for (let k = 0; k < this.n && count < MAX_LABELS; k++) {
        const i = order[k];
        if (i === hov || (dim && !hl[i])) continue;
        const half = Math.max(1.5, size[i] * s * 0.5);
        const lx = pos[i * 2] * s + ox + half + 4;
        const ly = pos[i * 2 + 1] * s + oy + asc / 2 - 1;
        if (lx > x1 || ly < ry || ly - asc > y1) continue;
        const label = this.labels[i];
        const lw = r.measure(label, lf);
        if (lx + lw < rx) continue;
        // Raster prüfen + belegen
        const c0 = Math.max(0, Math.floor((lx - rx) / CELL));
        const c1 = Math.min(ow - 1, Math.floor((lx + lw - rx) / CELL));
        const r0 = Math.max(0, Math.floor((ly - asc - ry) / CELL));
        const r1 = Math.min(oh - 1, Math.floor((ly - asc + lh - ry) / CELL));
        let free = true;
        for (let rr = r0; rr <= r1 && free; rr++) for (let cc = c0; cc <= c1; cc++) if (occ[rr * ow + cc]) { free = false; break; }
        if (!free) continue;
        for (let rr = r0; rr <= r1; rr++) occ.fill(1, rr * ow + c0, rr * ow + c1 + 1);
        r.text(label, lx, ly, lf, dim ? th.text : th.textMuted);
        count++;
      }
      r.popAlpha();
    }

    // Hover-Knoten zuletzt, mit hartem Versatz-Schatten und Label-Box
    if (hov >= 0) {
      const half = Math.max(3, size[hov] * s * 0.5);
      const cx = pos[hov * 2] * s + ox;
      const cy = pos[hov * 2 + 1] * s + oy;
      r.fillRect(cx - half + 2, cy - half + 2, half * 2, half * 2, th.shadow);
      r.fillRect(cx - half, cy - half, half * 2, half * 2, th.accent);
      const f = fonts.ui;
      const m = r.fontMetrics(f);
      const label = this.labels[hov];
      const tw = r.measure(label, f);
      const bx = cx + half + 8;
      const bh = Math.ceil(m.ascent + m.descent) + 8;
      const by = cy - bh / 2;
      r.fillRect(bx + 3, by + 3, tw + 16, bh, th.shadow);
      r.fillRect(bx, by, tw + 16, bh, th.bgElevated);
      r.strokeRect(bx, by, tw + 16, bh, th.lineStrong, 1);
      r.text(label, bx + 8, by + 4 + m.ascent, f, th.text);
    }

    // HUD
    if (this.hudRunning !== this.running || this.hudN !== this.n) {
      this.hudRunning = this.running;
      this.hudN = this.n;
      this.hud = `${this.n} Knoten · ${src.length} Kanten${this.running ? ' · Layout …' : ''}`;
    }
    r.text(this.hud, rx + 12, y1 - 12, HUD_FONT, th.textFaint);
    r.popClip();
  }

  private prepareOcc(): void {
    const w = Math.max(1, Math.ceil(this.rw / CELL));
    const h = Math.max(1, Math.ceil(this.rh / CELL));
    if (w !== this.occW || h !== this.occH) {
      this.occW = w;
      this.occH = h;
      this.occ = new Uint8Array(w * h);
    } else this.occ.fill(0);
  }

  private dashed(ax: number, ay: number, bx: number, by: number, col: Color): void {
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.sqrt(dx * dx + dy * dy);
    const DASH = 4;
    const PERIOD = 7;
    const segs = Math.floor(len / PERIOD);
    if (segs < 2 || segs > 80) {
      this.renderer.line(ax, ay, bx, by, segs < 2 ? col : withAlpha(col, ((col & 255) / 255) * 0.6), 1);
      return;
    }
    const ux = dx / len;
    const uy = dy / len;
    for (let k = 0; k < segs; k++) {
      const t0 = k * PERIOD;
      const t1 = Math.min(len, t0 + DASH);
      this.renderer.line(ax + ux * t0, ay + uy * t0, ax + ux * t1, ay + uy * t1, col, 1);
    }
  }

  // ------------------------------------------------------------------ Eingabe

  private pick(sx: number, sy: number): number {
    const pos = this.pos;
    if (!pos) return -1;
    const s = this.scale;
    const wx = (sx - this.rx - this.tx) / s;
    const wy = (sy - this.ry - this.ty) / s;
    const slop = 4 / s;
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < this.n; i++) {
      const h = Math.max(1.5 / s, this.size[i] * 0.5) + slop;
      const dx = Math.abs(pos[i * 2] - wx);
      const dy = Math.abs(pos[i * 2 + 1] - wy);
      if (dx > h || dy > h) continue;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  private setHover(i: number): void {
    if (i === this.hover) return;
    this.hover = i;
    const hl = this.hl;
    hl.fill(0);
    if (i >= 0) {
      hl[i] = 1;
      for (let k = this.adjStart[i]; k < this.adjStart[i + 1]; k++) hl[this.adj[k]] = 1;
    }
    this.host.requestFrame();
  }

  private inside(x: number, y: number): boolean {
    return x >= this.rx && y >= this.ry && x < this.rx + this.rw && y < this.ry + this.rh;
  }

  /**
   * Zeiger-Ereignisse in CSS-px (gleiches Koordinatensystem wie layout()).
   * Mit pointerId werden mehrere Zeiger verfolgt: zwei Finger = Pinch-Zoom + Pan
   * (Weltpunkt unter dem Fingermittelpunkt bleibt fix). Hebt einer ab, geht es als Pan weiter.
   */
  onPointer(e: GraphPointer): boolean {
    const id = e.pointerId;
    if (id === undefined || e.type === 'wheel') return this.single(e);
    const ptrs = this.pointers;
    switch (e.type) {
      case 'down': {
        if (!this.inside(e.x, e.y) || (e.button !== undefined && e.button !== 0)) return false;
        ptrs.set(id, { x: e.x, y: e.y });
        if (ptrs.size === 1) return this.single(e);
        if (ptrs.size === 2) this.startPinch();
        return true;
      }
      case 'move': {
        const p = ptrs.get(id);
        if (p === undefined) {
          // Zeiger ohne Druck: nur Hover (Maus/Stift), nicht während einer Geste
          return ptrs.size === 0 && e.pointerType !== 'touch' ? this.single(e) : false;
        }
        p.x = e.x;
        p.y = e.y;
        if (this.mode === Mode.Pinch) {
          this.updatePinch();
          return true;
        }
        return ptrs.size === 1 ? this.single(e) : true;
      }
      case 'up': {
        if (!ptrs.delete(id)) return false;
        if (this.mode === Mode.Pinch) {
          if (ptrs.size >= 2) this.startPinch();
          else if (ptrs.size === 1) {
            // mit dem verbleibenden Finger weiter schieben – kein Klick mehr
            const rest = ptrs.values().next().value!;
            this.mode = Mode.Pan;
            this.downX = this.lastX = rest.x;
            this.downY = this.lastY = rest.y;
            this.moved = true;
          } else this.mode = Mode.None;
          this.host.requestFrame();
          return true;
        }
        if (ptrs.size > 0) return true;
        const r = this.single(e);
        if (e.pointerType === 'touch') this.setHover(-1); // kein „klebendes" Hover nach Tap
        return r;
      }
    }
    return false;
  }

  private startPinch(): void {
    if (this.mode === Mode.Node && this.moved && this.dragIdx >= 0) this.client.send({ type: 'release', i: this.dragIdx });
    this.dragIdx = -1;
    this.mode = Mode.Pinch;
    this.moved = true;
    const it = this.pointers.values();
    const a = it.next().value!;
    const b = it.next().value!;
    this.pinchDist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
    this.pinchCx = (a.x + b.x) / 2 - this.rx;
    this.pinchCy = (a.y + b.y) / 2 - this.ry;
    this.pinchScale = this.scale;
    this.pinchTx = this.tx;
    this.pinchTy = this.ty;
    this.userCam = true;
    this.setHover(-1);
  }

  private updatePinch(): void {
    const it = this.pointers.values();
    const a = it.next().value!;
    const b = it.next().value!;
    const d = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
    const cx = (a.x + b.x) / 2 - this.rx;
    const cy = (a.y + b.y) / 2 - this.ry;
    const ns = clamp((this.pinchScale * d) / this.pinchDist, MIN_SCALE, MAX_SCALE);
    // Weltpunkt unter dem Start-Mittelpunkt wandert mit dem aktuellen Mittelpunkt
    const wx = (this.pinchCx - this.pinchTx) / this.pinchScale;
    const wy = (this.pinchCy - this.pinchTy) / this.pinchScale;
    this.scale = ns;
    this.tx = cx - wx * ns;
    this.ty = cy - wy * ns;
    this.host.requestFrame();
  }

  /** Ein-Zeiger-Logik (Maus bzw. erster Finger). */
  private single(e: GraphPointer): boolean {
    switch (e.type) {
      case 'wheel': {
        if (!this.inside(e.x, e.y)) return false;
        const dy = e.deltaY ?? e.dy ?? 0;
        const f = Math.exp(-clamp(dy, -300, 300) * 0.0015);
        const ns = clamp(this.scale * f, MIN_SCALE, MAX_SCALE);
        const lx = e.x - this.rx;
        const ly = e.y - this.ry;
        // Weltpunkt unter dem Cursor bleibt fix
        this.tx = lx - ((lx - this.tx) / this.scale) * ns;
        this.ty = ly - ((ly - this.ty) / this.scale) * ns;
        this.scale = ns;
        this.userCam = true;
        this.host.requestFrame();
        return true;
      }
      case 'down': {
        if (!this.inside(e.x, e.y) || (e.button !== undefined && e.button !== 0)) return false;
        this.downX = this.lastX = e.x;
        this.downY = this.lastY = e.y;
        this.moved = false;
        const hit = this.pick(e.x, e.y);
        if (hit >= 0) {
          this.mode = Mode.Node;
          this.dragIdx = hit;
          this.setHover(hit);
        } else this.mode = Mode.Pan;
        return true;
      }
      case 'move': {
        if (this.mode === Mode.None) {
          if (!this.inside(e.x, e.y)) {
            if (this.hover >= 0) this.setHover(-1);
            return false;
          }
          this.setHover(this.pick(e.x, e.y));
          return true;
        }
        if (!this.moved && Math.abs(e.x - this.downX) + Math.abs(e.y - this.downY) > DRAG_SLOP) this.moved = true;
        if (this.mode === Mode.Pan) {
          this.tx += e.x - this.lastX;
          this.ty += e.y - this.lastY;
          if (this.moved) this.userCam = true;
        } else if (this.moved && this.pos) {
          const i = this.dragIdx;
          this.dragX = (e.x - this.rx - this.tx) / this.scale;
          this.dragY = (e.y - this.ry - this.ty) / this.scale;
          this.pos[i * 2] = this.dragX;
          this.pos[i * 2 + 1] = this.dragY;
          this.userCam = true; // Kamera beim Ziehen nicht nachführen
          this.client.send({ type: 'drag', i, x: this.dragX, y: this.dragY });
          this.running = true;
        }
        this.lastX = e.x;
        this.lastY = e.y;
        this.host.requestFrame();
        return true;
      }
      case 'up': {
        const mode = this.mode;
        this.mode = Mode.None;
        if (mode === Mode.None) return false;
        if (mode === Mode.Node) {
          const i = this.dragIdx;
          this.dragIdx = -1;
          if (this.moved) this.client.send({ type: 'release', i });
          else if (i >= 0) this.host.onOpen(this.ids[i]);
        }
        this.setHover(this.inside(e.x, e.y) ? this.pick(e.x, e.y) : -1);
        this.host.requestFrame();
        return true;
      }
    }
    return false;
  }

  destroy(): void {
    this.client.send({ type: 'stop' });
    this.client.destroy();
    this.pos = null;
  }
}

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}
