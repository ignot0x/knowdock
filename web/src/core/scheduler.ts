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
    if (this.pending || typeof requestAnimationFrame !== 'function') return;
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

// ---------------------------------------------------------------------------
// Bewegung reduzieren: Systemeinstellung + App-Einstellung
// ---------------------------------------------------------------------------

let userReduced: boolean | null = null;
let systemReduced = false;
try {
  const mq = matchMedia('(prefers-reduced-motion: reduce)');
  systemReduced = mq.matches;
  mq.addEventListener('change', (e) => { systemReduced = e.matches; });
} catch { /* ohne matchMedia (z.B. Tests) */ }

/** App-Einstellung: true = reduzieren, false = immer animieren, null = Systemeinstellung */
export function setReducedMotion(v: boolean | null): void {
  userReduced = v;
}

export function reducedMotion(): boolean {
  return userReduced ?? systemReduced;
}
