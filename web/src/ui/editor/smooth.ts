/**
 * Weiches Caret und weiches Einblenden der Selektion.
 * Beides läuft über den Frame-Scheduler: gerendert wird nur, solange animiert wird.
 * (Bewusst ohne Abhängigkeit auf `ui/anim.ts`, damit der Editor eigenständig bleibt.)
 */
import { invalidate, reducedMotion, sched, type Animator } from '../../core/scheduler';

/** Ease-out (kubisch) */
function easeOut(t: number): number {
  const u = 1 - t;
  return 1 - u * u * u;
}

/** Caret gleitet in ~80 ms zur neuen Position; blinkt nur im Ruhezustand. */
export class CaretTween implements Animator {
  x = 0;
  y = 0;
  h = 0;
  running = false;
  /** wird aufgerufen, sobald die Zielposition erreicht ist */
  onDone: (() => void) | null = null;
  dur = 80;
  private fx = 0;
  private fy = 0;
  private fh = 0;
  private tx = 0;
  private ty = 0;
  private th = 0;
  private t0 = -1;
  private ready = false;

  /** Ziel setzen – animiert von der aktuell gezeichneten Position (beim ersten Mal: springen) */
  to(x: number, y: number, h: number): void {
    if (!this.ready || reducedMotion()) { this.set(x, y, h); return; }
    if (x === this.tx && y === this.ty && h === this.th) return;
    this.fx = this.x;
    this.fy = this.y;
    this.fh = this.h;
    this.tx = x;
    this.ty = y;
    this.th = h;
    this.t0 = -1;
    this.running = true;
    sched.animate(this);
  }

  /** Sofort setzen (keine Animation) */
  set(x: number, y: number, h: number): void {
    this.x = this.tx = this.fx = x;
    this.y = this.ty = this.fy = y;
    this.h = this.th = this.fh = h;
    this.ready = true;
    this.running = false;
    this.t0 = -1;
  }

  /** Position vergessen (z.B. nach Seitenwechsel): der nächste Aufruf springt */
  reset(): void {
    this.ready = false;
    this.running = false;
  }

  step(now: number): boolean {
    if (!this.running) return false;
    if (this.t0 < 0) this.t0 = now;
    const t = Math.min(1, (now - this.t0) / this.dur);
    const e = easeOut(t);
    this.x = this.fx + (this.tx - this.fx) * e;
    this.y = this.fy + (this.ty - this.fy) * e;
    this.h = this.fh + (this.th - this.fh) * e;
    if (t >= 1) {
      this.x = this.tx;
      this.y = this.ty;
      this.h = this.th;
      this.running = false;
      this.onDone?.();
      return false;
    }
    return true;
  }
}

/** Blendet einen Wert weich ein (0 → 1), z.B. die Selektionsrechtecke. */
export class Fade implements Animator {
  value = 1;
  running = false;
  dur = 90;
  private from = 1;
  private to = 1;
  private t0 = -1;

  /** Startet eine Einblendung von `from` nach `to` */
  start(from = 0, to = 1, dur = 90): void {
    if (dur <= 0 || reducedMotion()) { this.set(to); return; }
    this.from = from;
    this.to = to;
    this.dur = dur;
    this.t0 = -1;
    this.running = true;
    this.value = from;
    sched.animate(this);
  }

  set(v: number): void {
    this.value = this.from = this.to = v;
    this.running = false;
    invalidate();
  }

  step(now: number): boolean {
    if (!this.running) return false;
    if (this.t0 < 0) this.t0 = now;
    const t = Math.min(1, (now - this.t0) / this.dur);
    this.value = this.from + (this.to - this.from) * easeOut(t);
    if (t >= 1) {
      this.value = this.to;
      this.running = false;
      return false;
    }
    return true;
  }
}
