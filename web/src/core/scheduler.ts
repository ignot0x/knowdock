/**
 * Frame-Scheduler: zeichnet nur, wenn etwas „dirty“ ist (rAF), solange Animationen laufen jeden Frame.
 */

export interface Animator {
  /** true = läuft weiter */
  step(now: number): boolean;
}

export class Scheduler {
  onFrame: ((now: number) => void) | null = null;
  private pending = false;
  private anims: Animator[] = [];
  private animCount = 0;
  frames = 0;

  invalidate = (): void => {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(this.tick);
  };

  /** Registriert einen Animator bis step() false liefert (Duplikate werden ignoriert). */
  animate(a: Animator): void {
    for (let i = 0; i < this.animCount; i++) if (this.anims[i] === a) return;
    this.anims[this.animCount++] = a;
    this.invalidate();
  }

  get animating(): boolean {
    return this.animCount > 0;
  }

  private tick = (now: number): void => {
    this.pending = false;
    let w = 0;
    for (let i = 0; i < this.animCount; i++) {
      const a = this.anims[i];
      if (a.step(now)) this.anims[w++] = a;
    }
    for (let i = w; i < this.animCount; i++) this.anims[i] = null as unknown as Animator;
    this.animCount = w;
    this.frames++;
    this.onFrame?.(now);
    if (this.animCount > 0) this.invalidate();
  };
}

export const sched = new Scheduler();
export const invalidate = sched.invalidate;

/** Ease-out (kubisch) */
export function easeOut(t: number): number {
  const u = 1 - t;
  return 1 - u * u * u;
}

/**
 * Interpolierter Wert. `value` lesen, `to()` setzt ein neues Ziel.
 * Registriert sich selbst beim Scheduler, solange er läuft.
 */
export class Tween implements Animator {
  value: number;
  target: number;
  private from: number;
  private t0 = 0;
  private dur = 0;
  private started = false;

  constructor(v = 0) {
    this.value = this.target = this.from = v;
  }

  to(target: number, dur = 120): void {
    if (target === this.target && (this.started || this.value === target)) return;
    if (dur <= 0 || reducedMotion()) {
      this.set(target);
      return;
    }
    this.from = this.value;
    this.target = target;
    this.dur = dur;
    this.started = false;
    sched.animate(this);
  }

  set(v: number): void {
    this.value = this.target = this.from = v;
    this.started = false;
    sched.invalidate();
  }

  get running(): boolean {
    return this.value !== this.target;
  }

  step(now: number): boolean {
    if (!this.started) {
      this.t0 = now;
      this.started = true;
    }
    const t = Math.min(1, (now - this.t0) / this.dur);
    this.value = this.from + (this.target - this.from) * easeOut(t);
    if (t >= 1) {
      this.value = this.target;
      this.started = false;
      return false;
    }
    return true;
  }
}

let rm: boolean | null = null;
export function reducedMotion(): boolean {
  if (rm === null) {
    try { rm = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { rm = false; }
  }
  return rm;
}
