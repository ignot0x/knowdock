/** Scroll-Container: Mausrad, Touch mit Trägheit, eckige Scrollbar (ziehbar), animiertes scrollTo. */
import type { Renderer } from '../contracts';
import { easeOut, sched, invalidate, reducedMotion, type Animator } from '../core/scheduler';
import type { Theme } from './theme';
import type { Handler, UI, UIEvent } from './ui';

const AREA = 'area';
const THUMB = 'thumb';
const TRACK = 'track';

export class ScrollView implements Handler, Animator {
  y = 0;
  contentH = 0;
  viewH = 0;
  onScroll: (() => void) | null = null;

  private mode: 0 | 1 | 2 = 0; // 0 ruhig, 1 Trägheit, 2 Tween
  private vel = 0;
  private lastT = 0;
  private tFrom = 0;
  private tTo = 0;
  private t0 = -1;
  private tDur = 200;
  private sampT = new Float64Array(8);
  private sampY = new Float64Array(8);
  private sampN = 0;
  private touchStartY = 0;
  private touchStartScroll = 0;
  private dragOffset = 0;
  private fadeTimer = 0;
  private by = 0;
  private bh = 0;
  lastActivity = 0;

  get max(): number {
    return Math.max(0, this.contentH - this.viewH);
  }

  setY(y: number): void {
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
  }

  stop(): void {
    this.mode = 0;
  }

  scrollTo(y: number, animate = true): void {
    const target = Math.max(0, Math.min(this.max, y));
    if (!animate || reducedMotion() || Math.abs(target - this.y) < 2) {
      this.mode = 0;
      this.setY(target);
      return;
    }
    this.mode = 2;
    this.tFrom = this.y;
    this.tTo = target;
    this.t0 = -1;
    this.tDur = Math.min(320, 120 + Math.abs(target - this.y) * 0.1);
    sched.animate(this);
  }

  /** Bereich [top, bottom] sichtbar machen (mit Rand) */
  reveal(top: number, bottom: number, margin = 24, animate = false): void {
    if (top - margin < this.y) this.scrollTo(top - margin, animate);
    else if (bottom + margin > this.y + this.viewH) this.scrollTo(Math.min(top - margin, bottom + margin - this.viewH), animate);
  }

  step(now: number): boolean {
    if (this.mode === 1) {
      const dt = Math.min(50, now - this.lastT || 16);
      this.lastT = now;
      this.setY(this.y + this.vel * dt);
      this.vel *= Math.exp(-dt / 325);
      if (Math.abs(this.vel) < 0.02 || this.y <= 0 || this.y >= this.max) this.mode = 0;
    } else if (this.mode === 2) {
      if (this.t0 < 0) this.t0 = now;
      const t = Math.min(1, (now - this.t0) / this.tDur);
      this.setY(this.tFrom + (this.tTo - this.tFrom) * easeOut(t));
      if (t >= 1) this.mode = 0;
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
    const recent = performance.now() - this.lastActivity < 1200;
    if (hover || recent || this.mode !== 0) {
      if (hover) r.fillRect(x - w, y, w, h, th.bgHover);
      r.fillRect(x - w, ty, w, thumbH, ui.isActive(this, THUMB) ? th.textMuted : hover ? th.textFaint : th.lineStrong);
    } else {
      r.fillRect(x - 2, ty, 2, thumbH, th.line);
    }
    ui.hit(x - 10, y, 10, h, this, TRACK, 'default');
    ui.hit(x - 10, ty, 10, thumbH, this, THUMB, 'default');
    if (recent && this.mode === 0) {
      // Ausblenden nach Inaktivität einmal neu zeichnen
      clearTimeout(this.fadeTimer);
      this.fadeTimer = window.setTimeout(invalidate, 1250);
    }
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type === 'wheel') {
      if (this.contentH <= this.viewH) return false;
      this.mode = 0;
      this.setY(this.y + e.dy);
      return true;
    }
    if (arg === AREA) {
      if (!e.touch) return false;
      if (e.type === 'down') {
        this.mode = 0;
        this.touchStartY = e.y;
        this.touchStartScroll = this.y;
        this.sampN = 0;
        this.sample(e.y);
        return true;
      }
      if (e.type === 'move') {
        this.setY(this.touchStartScroll - (e.y - this.touchStartY));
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
        this.mode = 0;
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
