/**
 * Scroll container: mouse wheel (fixed notches, e.g. Windows) animated like Chrome's native smooth
 * scrolling (ease-in-out, 100–200 ms, retargeting keeps the velocity), trackpad/touchpad 1:1 like
 * native, touch with inertia, square scrollbar (draggable, fades out after inactivity).
 * scrollTo/reveal jump immediately.
 */
import type { Renderer } from '../contracts';
import { invalidate, reducedMotion, sched, type Animator } from '../core/scheduler';
import type { Theme } from './theme';
import type { Handler, UI, UIEvent } from './ui';

const AREA = 'area';
const THUMB = 'thumb';
const TRACK = 'track';

/** ms without activity until the scrollbar fades out */
const IDLE_MS = 900;
/*
 * Mouse wheel animation = Chromium's ScrollOffsetAnimationCurve (ease-in-out, "inverse delta"
 * duration): 200 ms for deltas ≤ 120 px, falling linearly to 100 ms at ≥ 480 px. A new notch during
 * a running animation restarts the curve from the current position towards the new target with
 * the current velocity as the initial slope – exactly what Chrome does for other web pages.
 */
const DUR_MAX = 200;
const DUR_MIN = 100;
const RAMP_START = 120;
const RAMP_END = 480;
/** cubic-bezier(0.42, y1, 0.58, 1); y1 = 0 is the CSS ease-in-out preset */
const BX1 = 0.42;
const BX2 = 0.58;

function wheelDuration(delta: number): number {
  const a = Math.abs(delta);
  const t = (a - RAMP_START) / (RAMP_END - RAMP_START);
  return Math.max(DUR_MIN, Math.min(DUR_MAX, DUR_MAX - t * (DUR_MAX - DUR_MIN)));
}

/** Bezier component with P0 = 0, P3 = 1 */
function bez(p1: number, p2: number, t: number): number {
  const u = 1 - t;
  return 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t;
}

function bezD(p1: number, p2: number, t: number): number {
  const u = 1 - t;
  return 3 * u * u * p1 + 6 * u * t * (p2 - p1) + 3 * t * t * (1 - p2);
}

/** Curve parameter t for progress x ∈ [0, 1] (x(t) is monotonic) */
function solveT(x: number): number {
  let t = x;
  for (let i = 0; i < 8; i++) {
    const d = bezD(BX1, BX2, t);
    if (Math.abs(d) < 1e-6) break;
    const e = bez(BX1, BX2, t) - x;
    if (Math.abs(e) < 1e-7) return t;
    t -= e / d;
  }
  // fallback: bisection
  let lo = 0;
  let hi = 1;
  t = x;
  for (let i = 0; i < 30; i++) {
    const e = bez(BX1, BX2, t) - x;
    if (Math.abs(e) < 1e-7) break;
    if (e > 0) hi = t;
    else lo = t;
    t = (lo + hi) / 2;
  }
  return t;
}

/**
 * Fixed notch of a mouse wheel in pixels (deltaMode 0): Chrome/Edge on Windows deliver 100 px
 * per notch, multiples of that when spinning fast. Trackpads deliver arbitrary, sometimes
 * fractional values.
 */
function isNotch(dy: number): boolean {
  const a = Math.abs(dy);
  return a >= 100 && a % 100 === 0;
}

export class ScrollView implements Handler, Animator {
  y = 0;
  contentH = 0;
  viewH = 0;
  onScroll: (() => void) | null = null;

  private mode: 0 | 1 | 2 = 0; // 0 idle, 1 touch inertia, 2 wheel animation
  private target = 0;
  private aFrom = 0; // wheel animation: start position
  private aStart = 0; // start time (ms)
  private aDur = 0; // duration (ms)
  private aY1 = 0; // first bezier control point (y), encodes the initial velocity
  private vel = 0; // touch inertia (px/ms)
  private lastT = 0;
  private sampT = new Float64Array(8);
  private sampY = new Float64Array(8);
  private sampN = 0;
  private touchStartY = 0;
  private touchStartScroll = 0;
  private dragOffset = 0;
  private hideTimer = 0;
  private by = 0;
  private bh = 0;
  lastActivity = 0;

  get max(): number {
    return Math.max(0, this.contentH - this.viewH);
  }

  /** Set directly (e.g. dragging the scrollbar thumb, touch) – cancels a running wheel animation. */
  setY(y: number): void {
    if (this.mode === 2) this.stop();
    this.moveTo(y);
  }

  private moveTo(y: number): void {
    const v = Math.max(0, Math.min(this.max, y));
    if (v !== this.y) {
      this.y = v;
      this.lastActivity = performance.now();
      this.onScroll?.();
      invalidate();
    }
  }

  /** Call after changing contentH/viewH */
  clamp(): void {
    if (this.y > this.max) this.y = this.max;
    if (this.y < 0) this.y = 0;
    if (this.target > this.max) this.target = this.max;
    if (this.target < 0) this.target = 0;
  }

  stop(): void {
    this.mode = 0;
    this.vel = 0;
    this.target = this.y;
  }

  /** Wheel animation: position at time now */
  private animY(now: number): number {
    const x = Math.min(1, Math.max(0, (now - this.aStart) / this.aDur));
    return this.aFrom + (this.target - this.aFrom) * bez(this.aY1, 1, solveT(x));
  }

  /** Wheel animation: velocity (px/ms) at time now */
  private animVel(now: number): number {
    const x = Math.min(1, Math.max(0, (now - this.aStart) / this.aDur));
    if (x >= 1) return 0;
    const t = solveT(x);
    const dx = bezD(BX1, BX2, t);
    if (dx < 1e-6) return 0;
    return ((this.target - this.aFrom) / this.aDur) * (bezD(this.aY1, 1, t) / dx);
  }

  /** Set immediately (no gliding). */
  scrollTo(y: number): void {
    this.stop();
    this.moveTo(Math.round(Math.max(0, Math.min(this.max, y))));
  }

  /** Make the range [top, bottom] visible (with margin) – jumps immediately. */
  reveal(top: number, bottom: number, margin = 24): void {
    if (top - margin < this.y) this.scrollTo(top - margin);
    else if (bottom + margin > this.y + this.viewH) this.scrollTo(Math.min(top - margin, bottom + margin - this.viewH));
  }

  step(now: number): boolean {
    if (this.mode === 1) {
      const dt = Math.min(50, now - this.lastT || 16);
      this.lastT = now;
      this.moveTo(this.y + this.vel * dt);
      this.vel *= Math.exp(-dt / 325);
      if (Math.abs(this.vel) < 0.02 || this.y <= 0 || this.y >= this.max) this.mode = 0;
    } else if (this.mode === 2) {
      if (now - this.aStart >= this.aDur) {
        this.mode = 0;
        this.moveTo(this.target);
      } else {
        this.moveTo(this.animY(now));
      }
    }
    return this.mode !== 0;
  }

  /** Register the scroll area – BEFORE the content, so content regions lie on top. */
  area(ui: UI, x: number, y: number, w: number, h: number): void {
    this.viewH = h;
    this.clamp();
    ui.hit(x, y, w, h, this, AREA, 'default', true);
  }

  /** Draw + register the scrollbar – AFTER the content. */
  bar(r: Renderer, ui: UI, th: Theme, x: number, y: number, h: number): void {
    if (this.contentH <= this.viewH + 1) return;
    const hover = ui.pointerIn(x - 10, y, 12, h) || ui.isActive(this, THUMB);
    const w = hover ? 6 : 3;
    const thumbH = Math.max(28, (h * this.viewH) / this.contentH);
    const ty = y + ((h - thumbH) * this.y) / Math.max(1, this.max);
    this.by = y;
    this.bh = h;
    const active = hover || this.mode !== 0 || performance.now() - this.lastActivity < IDLE_MS;
    clearTimeout(this.hideTimer);
    if (active) this.hideTimer = window.setTimeout(invalidate, IDLE_MS + 60);
    // subtle base line always stays visible
    r.fillRect(x - 2, ty, 2, thumbH, th.line);
    if (active) {
      if (hover) r.fillRect(x - w, y, w, h, th.bgHover);
      r.fillRect(x - w, ty, w, thumbH, ui.isActive(this, THUMB) ? th.textMuted : hover ? th.textFaint : th.lineStrong);
    }
    ui.hit(x - 10, y, 10, h, this, TRACK, 'default');
    ui.hit(x - 10, ty, 10, thumbH, this, THUMB, 'default');
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type === 'wheel') {
      if (this.contentH <= this.viewH) return false;
      if (e.dy === 0) return true; // purely horizontal gesture
      // Trackpad/touchpad: pixel events without fixed notches (deltaMode 0). The OS already applies
      // inertia and smoothing → 1:1 like native; a spring on top would lag behind and
      // keep running after the fingers have stopped.
      if (reducedMotion() || (e.deltaMode === 0 && !isNotch(e.dy))) {
        // take along the rest of a running wheel animation (a trackpad event can look like a
        // notch, then its delta must not be lost).
        const pending = this.mode === 2 ? this.target - this.y : 0;
        this.stop();
        this.moveTo(this.y + pending + e.dy);
        return true;
      }
      // mouse wheel: animate like Chrome (retarget from the current position, keep the velocity)
      const now = performance.now();
      let v = 0; // px/ms
      if (this.mode === 2) v = this.animVel(now);
      else if (this.mode === 1) v = this.vel;
      else this.target = this.y;
      this.target = Math.max(0, Math.min(this.max, this.target + e.dy));
      const delta = this.target - this.y;
      if (Math.abs(delta) < 0.5) {
        this.stop();
        this.moveTo(this.target);
        return true;
      }
      this.aFrom = this.y;
      this.aStart = now;
      this.aDur = wheelDuration(delta);
      // initial slope of the normalized curve = v · duration / delta (Chrome: EaseInOutWithInitialSlope)
      const slope = Math.max(-1000, Math.min(1000, (v * this.aDur) / delta));
      this.aY1 = slope * BX1;
      this.mode = 2;
      sched.animate(this);
      return true;
    }
    if (arg === AREA) {
      if (!e.touch) return false;
      if (e.type === 'down') {
        this.stop();
        this.touchStartY = e.y;
        this.touchStartScroll = this.y;
        this.sampN = 0;
        this.sample(e.y);
        return true;
      }
      if (e.type === 'move') {
        this.moveTo(this.touchStartScroll - (e.y - this.touchStartY));
        this.sample(e.y);
        return true;
      }
      if (e.type === 'up') {
        this.sample(e.y);
        const v = this.velocity();
        if (Math.abs(v) > 0.1) {
          this.vel = -v;
          this.mode = 1;
          this.lastT = performance.now();
          sched.animate(this);
        }
        return true;
      }
      return false;
    }
    const thumbH = Math.max(28, (this.bh * this.viewH) / this.contentH);
    const travel = Math.max(1, this.bh - thumbH);
    if (arg === THUMB) {
      if (e.type === 'down') {
        this.stop();
        this.dragOffset = e.y - (this.by + (travel * this.y) / Math.max(1, this.max));
      } else if (e.type === 'move') {
        this.setY(((e.y - this.dragOffset - this.by) / travel) * this.max);
      }
      return true;
    }
    if (arg === TRACK && e.type === 'down') {
      this.scrollTo(((e.y - this.by - thumbH / 2) / travel) * this.max);
      return true;
    }
    return false;
  }

  private sample(y: number): void {
    const i = this.sampN % 8;
    this.sampT[i] = performance.now();
    this.sampY[i] = y;
    this.sampN++;
  }

  /** px/ms from the last ~100 ms */
  private velocity(): number {
    if (this.sampN < 2) return 0;
    const last = (this.sampN - 1) % 8;
    const tEnd = this.sampT[last];
    let first = last;
    for (let k = 1; k < Math.min(8, this.sampN); k++) {
      const i = (this.sampN - 1 - k) % 8;
      if (tEnd - this.sampT[i] > 100) break;
      first = i;
    }
    const dt = tEnd - this.sampT[first];
    if (dt < 8) return 0;
    return (this.sampY[last] - this.sampY[first]) / dt;
  }
}
