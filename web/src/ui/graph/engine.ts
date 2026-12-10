import type { FromWorker, ToWorker } from './protocol';
import { Simulation } from './physics';

/**
 * Layout-Berechnung – identisch im Worker und im Inline-Fallback.
 * Die Simulation läuft in Stücken von ≤ ~12 ms, bis sie eingeschwungen ist; erst dann werden die
 * Positionen geschickt (das Ergebnis erscheint ohne sichtbare Bewegung).
 */
export class LayoutEngine {
  private sim: Simulation | null = null;
  private gen = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pool: Float32Array[] = [];

  constructor(private post: (msg: FromWorker, transfer: Transferable[]) => void) {}

  handle(msg: ToWorker): void {
    switch (msg.type) {
      case 'init': {
        this.gen++;
        this.pool.length = 0;
        this.sim = new Simulation(msg.n, { src: msg.src, dst: msg.dst, kind: msg.kind }, msg.pos);
        this.sim.alpha = msg.alpha;
        this.schedule();
        break;
      }
      case 'buf':
        if (this.sim && msg.buf.length === this.sim.n * 2 && this.pool.length < 4) this.pool.push(msg.buf);
        break;
      case 'stop':
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
        this.sim = null;
        break;
    }
  }

  private schedule(): void {
    if (this.timer === null && this.sim) this.timer = setTimeout(this.loop, 0);
  }

  private loop = (): void => {
    this.timer = null;
    const s = this.sim;
    if (!s) return;
    const t0 = performance.now();
    do s.tick(); while (s.running && performance.now() - t0 < 12);
    if (s.running) {
      this.timer = setTimeout(this.loop, 0);
      return;
    }
    this.emit();
  };

  private emit(): void {
    const s = this.sim;
    if (!s) return;
    let buf = this.pool.pop();
    if (!buf) buf = new Float32Array(s.n * 2);
    buf.set(s.pos);
    this.post({ type: 'pos', gen: this.gen, pos: buf }, s.n ? [buf.buffer] : []);
  }
}
