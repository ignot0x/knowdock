/**
 * Scroll-Container: Mausrad (feste Rastung, z.B. Windows) mit weicher Interpolation (kritisch
 * gedämpfte Feder), Trackpad/Touchpad 1:1 wie nativ, Touch mit Trägheit, eckige Scrollbar
 * (ziehbar, blendet nach Inaktivität aus). scrollTo/reveal springen sofort.
 */
import type { Renderer } from '../contracts';
import { invalidate, reducedMotion, sched, type Animator } from '../core/scheduler';
import type { Theme } from './theme';
import type { Handler, UI, UIEvent } from './ui';

const AREA = 'area';
const THUMB = 'thumb';
const TRACK = 'track';

/** ms ohne Aktivität, bis die Scrollbar ausblendet */
const IDLE_MS = 900;
/** Feder-Steifigkeit (rad/s) für das Mausrad */
const W_WHEEL = 16;

/**
 * Feste Rastung eines Mausrads in Pixeln (deltaMode 0): Chrome/Edge liefern unter Windows 100 px
 * pro Rastung, bei schnellem Drehen Vielfache davon. Trackpads liefern beliebige, teils
 * gebrochene Werte.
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

  private mode: 0 | 1 | 2 = 0; // 0 ruhig, 1 Touch-Trägheit, 2 Feder (Mausrad)
  private target = 0;
  private svel = 0; // Feder-Geschwindigkeit (px/s)
  private vel = 0; // Touch-Trägheit (px/ms)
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

  /** Sofort setzen (kein Gleiten). */
  scrollTo(y: number): void {
    this.stop();
    this.moveTo(Math.round(Math.max(0, Math.min(this.max, y))));
  }

  /** Bereich [top, bottom] sichtbar machen (mit Rand) – springt sofort. */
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
      // kritisch gedämpfte Feder, exakt integriert (stabil bei jedem dt)
      const dt = Math.min(0.05, Math.max(0, (now - this.lastT) / 1000));
      this.lastT = now;
      const w = W_WHEEL;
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
    clearTimeout(this.hideTimer);
    if (active) this.hideTimer = window.setTimeout(invalidate, IDLE_MS + 60);
    // dezente Grundlinie bleibt immer sichtbar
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
      if (e.dy === 0) return true; // rein horizontale Geste
      // Trackpad/Touchpad: Pixel-Ereignisse ohne feste Rastung (deltaMode 0). Trägheit und Glättung
      // rechnet das Betriebssystem bereits ein → 1:1 wie nativ; eine Feder darüber zieht nach und
      // läuft weiter, nachdem die Finger gestoppt haben.
      if (reducedMotion() || (e.deltaMode === 0 && !isNotch(e.dy))) {
        // Rest einer gerade laufenden Feder mitnehmen (ein Trackpad-Ereignis kann wie eine
        // Rastung aussehen, dann darf sein Delta nicht verloren gehen).
        const pending = this.mode === 2 ? this.target - this.y : 0;
        this.stop();
        this.moveTo(this.y + pending + e.dy);
        return true;
      }
      // Mausrad: diskrete Sprünge weich ausgleiten
      if (this.mode !== 2) {
        this.svel = this.mode === 1 ? this.vel * 1000 : 0; // aus der Trägheit heraus weiterlaufen
        this.target = this.y;
      }
      this.target = Math.max(0, Math.min(this.max, this.target + e.dy));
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
