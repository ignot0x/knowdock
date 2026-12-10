import type { FromWorker, ToWorker } from './protocol';
import { Simulation } from './physics';

/**
 * Simulations-Schleife – identisch im Worker und im Inline-Fallback.
 * Pro Post ≤ ~8 ms Rechenzeit (max. 3 Ticks), Takt ~60 Hz; Positionen als
 * Transferable, Buffers kommen per 'buf' zurück (Pool, keine Dauer-Allokation).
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
        this.emit();
        this.schedule();
        break;
      }
      case 'drag': {
        const s = this.sim;
        if (!s) return;
        s.pin(msg.i, msg.x, msg.y);
        s.alphaTarget = 0.3;
        s.reheat(0.3);
        this.schedule();
        break;
      }
      case 'release': {
        const s = this.sim;
        if (!s) return;
        s.unpin(msg.i);
        s.alphaTarget = 0;
        this.schedule();
        break;
      }
      case 'reheat':
        this.sim?.reheat(msg.alpha);
        this.schedule();
        break;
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
    if (!s || !s.running) return;
    const t0 = performance.now();
    let k = 0;
    do {
      s.tick();
      k++;
    } while (k < 3 && s.running && performance.now() - t0 < 6);
    this.emit();
    if (s.running) this.timer = setTimeout(this.loop, Math.max(0, 16 - (performance.now() - t0)));
  };

  private emit(): void {
    const s = this.sim;
    if (!s) return;
    let buf = this.pool.pop();
    if (!buf) buf = new Float32Array(s.n * 2);
    buf.set(s.pos);
    this.post({ type: 'pos', gen: this.gen, pos: buf, alpha: s.alpha, running: s.running }, [buf.buffer]);
  }
}
