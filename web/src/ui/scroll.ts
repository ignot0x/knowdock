/**
 * Scroll-Container: Mausrad/Touchpad mit weicher Interpolation (kritisch gedämpfte Feder), Touch mit
 * Trägheit, eckige Scrollbar (ziehbar, blendet ein/aus), animiertes scrollTo/reveal.
 */
import type { Renderer } from '../contracts';
import { invalidate, sched, type Animator } from '../core/scheduler';
import { Tween, reducedMotion } from './anim';
import type { Theme } from './theme';
import type { Handler, UI, UIEvent } from './ui';

const AREA = 'area';
const THUMB = 'thumb';
const TRACK = 'track';

/** ms ohne Aktivität, bis die Scrollbar ausblendet */
const IDLE_MS = 900;
/** Feder-Steifigkeit (rad/s): Mausrad, weiches scrollIntoView, kurzes „Caret folgen“, Touchpad */
const W_WHEEL = 16;
const W_SMOOTH = 14;
const W_FOLLOW = 30;
const W_TRACKPAD = 45;

export class ScrollView implements Handler, Animator {
  y = 0;
  contentH = 0;
  viewH = 0;
  onScroll: (() => void) | null = null;

  private mode: 0 | 1 | 2 = 0; // 0 ruhig, 1 Touch-Trägheit, 2 Feder
  private target = 0;
  private svel = 0; // Feder-Geschwindigkeit (px/s)
  private omega = W_WHEEL;
  private vel = 0; // Touch-Trägheit (px/ms)
  private lastT = 0;
  private sampT = new Float64Array(8);
  private sampY = new Float64Array(8);
  private sampN = 0;
  private touchStartY = 0;
  private touchStartScroll = 0;
  private dragOffset = 0;
  private fadeTimer = 0;
  private by = 0;
  private bh = 0;
  private barA = new Tween(0);
  lastActivity = 0;

  get max(): number {
    return Math.max(0, this.contentH - this.viewH);
  }

  /** Direkt setzen (z.B. Ziehen am Scrollbar-Griff, Touch) – bricht eine laufende Feder ab. */
  setY(y: number): void {
    if (this.mode === 2) {
      this.target = Math.max(0, Math.min(this.max, y));
      this.svel = 0;
    }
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

  /** Nach Änderung von contentH/viewH aufrufen */
  clamp(): void {
    if (this.y > this.max) this.y = this.max;
    if (this.y < 0) this.y = 0;
    if (this.target > this.max) this.target = this.max;
    if (this.target < 0) this.target = 0;
  }

  stop(): void {
    this.mode = 0;
    this.vel = 0;
    this.svel = 0;
    this.target = this.y;
  }

  /** animate: weich (true) oder kurz (false, z.B. Caret folgen) */
  scrollTo(y: number, animate = true): void {
    const target = Math.round(Math.max(0, Math.min(this.max, y)));
    if (Math.abs(target - this.y) < 1) {
      this.stop();
      this.moveTo(target);
      return;
    }
    this.springTo(target, animate ? W_SMOOTH : W_FOLLOW);
  }

  /** Bereich [top, bottom] sichtbar machen (mit Rand) – gleitet immer, außer bei reduzierter Bewegung. */
  reveal(top: number, bottom: number, margin = 24, animate = true): void {
    if (top - margin < this.y) this.scrollTo(top - margin, animate);
    else if (bottom + margin > this.y + this.viewH) this.scrollTo(Math.min(top - margin, bottom + margin - this.viewH), animate);
  }

  private springTo(target: number, omega: number): void {
    if (reducedMotion()) {
      this.mode = 0;
      this.svel = 0;
      this.target = target;
      this.moveTo(target);
      return;
    }
    this.target = target;
    this.omega = omega;
    if (this.mode !== 2) this.svel = 0;
    this.mode = 2;
    this.lastT = performance.now();
    sched.animate(this);
  }

  step(now: number): boolean {
    if (this.mode === 1) {
      const dt = Math.min(50, now - this.lastT || 16);
      this.lastT = now;
      this.moveTo(this.y + this.vel * dt);
      this.vel *= Math.exp(-dt / 325);
      if (Math.abs(this.vel) < 0.02 || this.y <= 0 || this.y >= this.max) this.mode = 0;
    } else if (this.mode === 2) {
      // kritisch gedämpfte Feder, exakt integriert (stabil bei jedem dt)
      const dt = Math.min(0.05, Math.max(0, (now - this.lastT) / 1000));
      this.lastT = now;
      const w = this.omega;
      const x = this.y - this.target;
      const ex = Math.exp(-w * dt);
      const tmp = (this.svel + w * x) * dt;
      this.svel = (this.svel - w * tmp) * ex;
      this.moveTo(this.target + (x + tmp) * ex);
      if (Math.abs(this.y - this.target) < 0.5 && Math.abs(this.svel) < 8) {
        this.mode = 0;
        this.svel = 0;
        this.moveTo(this.target);
      }
    }
    return this.mode !== 0;
  }

  /** Scrollfläche registrieren – VOR dem Inhalt, damit Inhalt-Regionen darüber liegen. */
  area(ui: UI, x: number, y: number, w: number, h: number): void {
    this.viewH = h;
    this.clamp();
    ui.hit(x, y, w, h, this, AREA, 'default', true);
  }

  /** Scrollbar zeichnen + registrieren – NACH dem Inhalt. */
  bar(r: Renderer, ui: UI, th: Theme, x: number, y: number, h: number): void {
    if (this.contentH <= this.viewH + 1) return;
    const hover = ui.pointerIn(x - 10, y, 12, h) || ui.isActive(this, THUMB);
    const w = hover ? 6 : 3;
    const thumbH = Math.max(28, (h * this.viewH) / this.contentH);
    const ty = y + ((h - thumbH) * this.y) / Math.max(1, this.max);
    this.by = y;
    this.bh = h;
    const active = hover || this.mode !== 0 || performance.now() - this.lastActivity < IDLE_MS;
    clearTimeout(this.fadeTimer);
    if (active) {
      this.barA.to(1, 90);
      this.fadeTimer = window.setTimeout(invalidate, IDLE_MS + 60);
    } else this.barA.to(0, 220);
    // dezente Grundlinie bleibt immer sichtbar
    r.fillRect(x - 2, ty, 2, thumbH, th.line);
    const a = this.barA.value;
    if (a > 0.01) {
      r.pushAlpha(a);
      if (hover) r.fillRect(x - w, y, w, h, th.bgHover);
      r.fillRect(x - w, ty, w, thumbH, ui.isActive(this, THUMB) ? th.textMuted : hover ? th.textFaint : th.lineStrong);
      r.popAlpha();
    }
    ui.hit(x - 10, y, 10, h, this, TRACK, 'default');
    ui.hit(x - 10, ty, 10, thumbH, this, THUMB, 'default');
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type === 'wheel') {
      if (this.contentH <= this.viewH) return false;
      // Mausrad: Zeilen-Deltas bzw. große diskrete Sprünge → weich animiert.
      // Touchpad: kleine Pixel-Deltas → direkt, nur leicht geglättet.
      const discrete = e.deltaMode !== 0 || Math.abs(e.dy) >= 100;
      if (reducedMotion()) {
        this.mode = 0;
        this.svel = 0;
        this.moveTo(this.y + e.dy);
        return true;
      }
      if (this.mode !== 2) {
        this.svel = this.mode === 1 ? this.vel * 1000 : 0; // aus der Trägheit heraus weiterlaufen
        this.target = this.y;
      }
      this.target = Math.round(Math.max(0, Math.min(this.max, this.target + e.dy)));
      this.omega = discrete ? W_WHEEL : W_TRACKPAD;
      this.mode = 2;
      this.lastT = performance.now();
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
      this.scrollTo(((e.y - this.by - thumbH / 2) / travel) * this.max, true);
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

  /** px/ms aus den letzten ~100 ms */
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
