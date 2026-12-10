/**
 * Gemeinsame Animations-Helfer: Easing, Tween (feste Dauer) und Spring (kritisch gedämpfte Feder).
 * Alles läuft über den Frame-Scheduler – gerendert wird nur, solange etwas animiert.
 * `prefers-reduced-motion` und die App-Einstellung „Animationen reduzieren“ schalten Animationen ab
 * (Zielwerte werden dann sofort gesetzt).
 */
import { invalidate, reducedMotion, sched, setReducedMotion, type Animator } from '../core/scheduler';

export type Easing = (t: number) => number;

export const ease = {
  linear: (t: number): number => t,
  /** kubisch heraus – Standard für Einblenden */
  out: (t: number): number => 1 - (1 - t) ** 3,
  in: (t: number): number => t ** 3,
  inOut: (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2),
  outQuad: (t: number): number => 1 - (1 - t) * (1 - t),
} as const;

/** Dauer in ms */
export const DUR = { micro: 80, fast: 120, page: 140, base: 160, slow: 220 } as const;

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function clamp01(t: number): number {
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

/** Einmaliger Ablauf: fn(easing(t)) pro Frame, t läuft von 0 nach 1. */
export function animate(dur: number, fn: (t: number) => void, done?: () => void, easing: Easing = ease.out): void {
  if (dur <= 0 || reducedMotion()) {
    fn(1);
    done?.();
    return;
  }
  let t0 = -1;
  sched.animate({
    step(now: number): boolean {
      if (t0 < 0) t0 = now;
      const t = Math.min(1, (now - t0) / dur);
      fn(easing(t));
      if (t >= 1) {
        done?.();
        return false;
      }
      return true;
    },
  });
}

/**
 * Interpolierter Wert mit fester Dauer. `value` lesen, `to()` setzt ein neues Ziel.
 * Registriert sich selbst beim Scheduler, solange er läuft.
 */
export class Tween implements Animator {
  value: number;
  target: number;
  /** wird aufgerufen, sobald das Ziel erreicht ist */
  onDone: (() => void) | null = null;
  private from: number;
  private t0 = 0;
  private dur = 0;
  private started = false;
  private easing: Easing = ease.out;

  constructor(v = 0) {
    this.value = this.target = this.from = v;
  }

  to(target: number, dur: number = DUR.base, easing: Easing = ease.out): void {
    if (target === this.target && (this.started || this.value === target)) return;
    if (dur <= 0 || reducedMotion()) {
      this.set(target);
      this.onDone?.();
      return;
    }
    this.from = this.value;
    this.target = target;
    this.dur = dur;
    this.easing = easing;
    this.started = false;
    sched.animate(this);
  }

  /** Sofort setzen (keine Animation, kein onDone). */
  set(v: number): void {
    this.value = this.target = this.from = v;
    this.started = false;
    invalidate();
  }

  get running(): boolean {
    return this.value !== this.target;
  }

  step(now: number): boolean {
    if (this.value === this.target) {
      this.started = false;
      return false;
    }
    if (!this.started) {
      this.t0 = now;
      this.started = true;
    }
    const t = Math.min(1, (now - this.t0) / this.dur);
    this.value = this.from + (this.target - this.from) * this.easing(t);
    if (t >= 1) {
      this.value = this.target;
      this.started = false;
      this.onDone?.();
      return false;
    }
    return true;
  }
}

/**
 * Kritisch gedämpfte Feder: folgt dem Ziel weich, ohne zu überschwingen (exakte Integration,
 * deshalb auch bei großen dt stabil). `omega` ist die Steifigkeit in rad/s – größer = schneller.
 */
export class Spring implements Animator {
  value: number;
  target: number;
  /** Geschwindigkeit in Einheiten/s */
  vel = 0;
  omega: number;
  onDone: (() => void) | null = null;
  private lastT = 0;
  private eps: number;

  constructor(v = 0, omega = 18, eps = 0.5) {
    this.value = this.target = v;
    this.omega = omega;
    this.eps = eps;
  }

  to(target: number, omega: number = this.omega): void {
    this.omega = omega;
    if (reducedMotion()) {
      this.set(target);
      this.onDone?.();
      return;
    }
    if (target === this.target && this.value === target && this.vel === 0) return;
    this.target = target;
    sched.animate(this);
  }

  set(v: number): void {
    this.value = this.target = v;
    this.vel = 0;
    this.lastT = 0;
    invalidate();
  }

  get running(): boolean {
    return this.value !== this.target || this.vel !== 0;
  }

  step(now: number): boolean {
    if (this.value === this.target && this.vel === 0) {
      this.lastT = 0;
      return false;
    }
    const dt = this.lastT ? Math.min(0.05, (now - this.lastT) / 1000) : 1 / 60;
    this.lastT = now;
    const w = this.omega;
    const x = this.value - this.target;
    const ex = Math.exp(-w * dt);
    const tmp = (this.vel + w * x) * dt;
    this.value = this.target + (x + tmp) * ex;
    this.vel = (this.vel - w * tmp) * ex;
    if (Math.abs(this.value - this.target) < this.eps && Math.abs(this.vel) < this.eps * 20) {
      this.value = this.target;
      this.vel = 0;
      this.lastT = 0;
      this.onDone?.();
      return false;
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// Einstellung „Animationen reduzieren“ (localStorage)
// ---------------------------------------------------------------------------

export type MotionPref = 'system' | 'reduce' | 'full';

const MOTION_KEY = 'kd-motion';

export function motionPref(): MotionPref {
  try {
    const v = localStorage.getItem(MOTION_KEY);
    return v === 'reduce' || v === 'full' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function setMotionPref(p: MotionPref): void {
  try {
    if (p === 'system') localStorage.removeItem(MOTION_KEY);
    else localStorage.setItem(MOTION_KEY, p);
  } catch { /* */ }
  applyMotionPref();
}

/** Einstellung beim Start und nach Änderungen anwenden */
export function applyMotionPref(): void {
  const p = motionPref();
  setReducedMotion(p === 'reduce' ? true : p === 'full' ? false : null);
}

export { reducedMotion };
