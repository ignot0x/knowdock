/**
 * Overlay-Effekte für Palette, Menüs, Dialoge und Toasts: Einblenden mit Scale 0.98→1 + Fade
 * (120 ms), der harte Schatten fährt dabei mit ein; Ausblenden schneller (80 ms).
 *
 * Der Renderer kennt keine Transformation – deshalb zeichnet ein Overlay während der Animation
 * über einen dünnen Proxy, der Koordinaten um einen Ursprung skaliert (Schriftgrößen bleiben).
 * Ein schließendes Overlay bleibt als „Geist“ gezeichnet, ist aber nicht mehr bedienbar.
 */
import type { Color, FontMetrics, FontSpec, FrameStats, ImageHandle, Renderer, TextRun, WrappedLine } from '../contracts';
import { invalidate } from '../core/scheduler';
import { DUR, Tween, reducedMotion } from './anim';
import { setPanelShadow } from './draw';
import type { Handler, UI } from './ui';

/** Renderer mit skalierbarem Ursprung (nur während einer Overlay-Animation) */
interface Scaled extends Renderer {
  setOrigin(x: number, y: number): void;
}

class ScaledRenderer implements Scaled {
  kind: 'webgl2' | 'canvas2d';
  canvas: HTMLCanvasElement;
  s = 1;
  ox = 0;
  oy = 0;
  vw = 0;
  vh = 0;

  constructor(private r: Renderer) {
    this.kind = r.kind;
    this.canvas = r.canvas;
  }

  get onInvalidate(): (() => void) | null { return this.r.onInvalidate; }
  set onInvalidate(v: (() => void) | null) { this.r.onInvalidate = v; }

  setOrigin(x: number, y: number): void {
    this.ox = x;
    this.oy = y;
  }

  private X(x: number): number { return this.ox + (x - this.ox) * this.s; }
  private Y(y: number): number { return this.oy + (y - this.oy) * this.s; }

  fillRect(x: number, y: number, w: number, h: number, color: Color): void {
    // bildschirmfüllende Flächen (Scrim) nicht skalieren
    if (w >= this.vw && h >= this.vh) { this.r.fillRect(x, y, w, h, color); return; }
    this.r.fillRect(this.X(x), this.Y(y), w * this.s, h * this.s, color);
  }
  strokeRect(x: number, y: number, w: number, h: number, color: Color, width?: number): void {
    this.r.strokeRect(this.X(x), this.Y(y), w * this.s, h * this.s, color, width);
  }
  line(x1: number, y1: number, x2: number, y2: number, color: Color, width?: number): void {
    this.r.line(this.X(x1), this.Y(y1), this.X(x2), this.Y(y2), color, width);
  }
  circle(cx: number, cy: number, rad: number, color: Color): void {
    this.r.circle(this.X(cx), this.Y(cy), rad * this.s, color);
  }
  text(str: string, x: number, y: number, font: FontSpec, color: Color): number {
    return this.r.text(str, this.X(x), this.Y(y), font, color);
  }
  pushClip(x: number, y: number, w: number, h: number): void { this.r.pushClip(this.X(x), this.Y(y), w * this.s, h * this.s); }
  popClip(): void { this.r.popClip(); }
  pushAlpha(alpha: number): void { this.r.pushAlpha(alpha); }
  popAlpha(): void { this.r.popAlpha(); }
  image(handle: ImageHandle, x: number, y: number, w: number, h: number): void { this.r.image(handle, this.X(x), this.Y(y), w * this.s, h * this.s); }

  // unverändert durchreichen
  resize(w: number, h: number, dpr: number): void { this.r.resize(w, h, dpr); }
  beginFrame(clear: Color): void { this.r.beginFrame(clear); }
  endFrame(): FrameStats { return this.r.endFrame(); }
  fontMetrics(font: FontSpec): FontMetrics { return this.r.fontMetrics(font); }
  measure(str: string, font: FontSpec): number { return this.r.measure(str, font); }
  caretPositions(str: string, font: FontSpec): Float32Array { return this.r.caretPositions(str, font); }
  wrap(str: string, font: FontSpec, maxWidth: number): WrappedLine[] { return this.r.wrap(str, font, maxWidth); }
  wrapRuns(str: string, runs: TextRun[], maxWidth: number): WrappedLine[] { return this.r.wrapRuns(str, runs, maxWidth); }
  loadImage(url: string): ImageHandle { return this.r.loadImage(url); }
  releaseImage(handle: ImageHandle): void { this.r.releaseImage(handle); }
  destroy(): void { /* Proxy – der echte Renderer bleibt bestehen */ }
}

/** UI-Proxy: skaliert Hit-Regionen passend zum Renderer-Proxy, eigener Clip-Stack. */
class ScaledUI {
  interactive = true;
  private cx: number[] = [];
  private cy: number[] = [];
  private cw: number[] = [];
  private ch: number[] = [];
  private depth = 0;

  constructor(private ui: UI, private pr: ScaledRenderer) {}

  reset(): void {
    this.depth = 0;
  }

  hit(x: number, y: number, w: number, h: number, handler: Handler, arg: unknown = null, cursor = 'default', scroll = false): void {
    if (!this.interactive) return;
    const pr = this.pr;
    x = pr.ox + (x - pr.ox) * pr.s;
    y = pr.oy + (y - pr.oy) * pr.s;
    w *= pr.s;
    h *= pr.s;
    if (this.depth > 0) {
      const d = this.depth - 1;
      const x0 = Math.max(x, this.cx[d]);
      const y0 = Math.max(y, this.cy[d]);
      const x1 = Math.min(x + w, this.cx[d] + this.cw[d]);
      const y1 = Math.min(y + h, this.cy[d] + this.ch[d]);
      if (x1 <= x0 || y1 <= y0) return;
      x = x0; y = y0; w = x1 - x0; h = y1 - y0;
    }
    this.ui.hit(x, y, w, h, handler, arg, cursor, scroll);
  }

  pushClip(x: number, y: number, w: number, h: number): void {
    const pr = this.pr;
    let x0 = pr.ox + (x - pr.ox) * pr.s;
    let y0 = pr.oy + (y - pr.oy) * pr.s;
    let x1 = x0 + w * pr.s;
    let y1 = y0 + h * pr.s;
    if (this.depth > 0) {
      const d = this.depth - 1;
      x0 = Math.max(x0, this.cx[d]);
      y0 = Math.max(y0, this.cy[d]);
      x1 = Math.min(x1, this.cx[d] + this.cw[d]);
      y1 = Math.min(y1, this.cy[d] + this.ch[d]);
    }
    const d = this.depth++;
    this.cx[d] = x0;
    this.cy[d] = y0;
    this.cw[d] = Math.max(0, x1 - x0);
    this.ch[d] = Math.max(0, y1 - y0);
    pr.pushClip(x, y, w, h);
  }

  popClip(): void {
    this.depth--;
    this.pr.popClip();
  }

  isHover(h: Handler, arg: unknown = null): boolean { return this.interactive && this.ui.isHover(h, arg); }
  isActive(h: Handler, arg: unknown = null): boolean { return this.interactive && this.ui.isActive(h, arg); }
  pointerIn(x: number, y: number, w: number, h: number): boolean {
    const pr = this.pr;
    return this.interactive && this.ui.pointerIn(pr.ox + (x - pr.ox) * pr.s, pr.oy + (y - pr.oy) * pr.s, w * pr.s, h * pr.s);
  }
}

interface Overlay {
  t: Tween;
  draw: (r: Renderer, ui: UI) => void;
}

export class OverlayFx {
  /** Viewport-Größe (pro Frame vom Aufrufer setzen) */
  vw = 0;
  vh = 0;
  private map = new Map<object, Overlay>();
  private closing: Overlay[] = [];
  private pr: ScaledRenderer;
  private pu: ScaledUI;

  constructor(private r: Renderer, private ui: UI) {
    this.pr = new ScaledRenderer(r);
    this.pu = new ScaledUI(ui, this.pr);
  }

  /** Overlay öffnen: ab jetzt zeichnet draw() mit Einblend-Effekt. */
  open(key: object, draw: (r: Renderer, ui: UI) => void): void {
    const old = this.map.get(key);
    if (old) this.close(key);
    const o: Overlay = { t: new Tween(0), draw };
    this.map.set(key, o);
    o.t.to(1, DUR.fast);
    invalidate();
  }

  /** Overlay schließen: blendet aus und verschwindet dann. */
  close(key: object): void {
    const o = this.map.get(key);
    if (!o) return;
    this.map.delete(key);
    if (reducedMotion()) return;
    o.t.to(0, DUR.micro);
    this.closing.push(o);
    invalidate();
  }

  /** Aktives Overlay zeichnen. Ursprung des Scale-Effekts (Standard: Bildschirmmitte). */
  draw(key: object, ox?: number, oy?: number): void {
    const o = this.map.get(key);
    if (o) this.paint(o, true, ox, oy);
  }

  /** Schließende Overlays zeichnen (nicht bedienbar). */
  drawClosing(): void {
    for (let i = this.closing.length - 1; i >= 0; i--) {
      const o = this.closing[i];
      if (o.t.value <= 0) {
        this.closing.splice(i, 1);
        continue;
      }
      this.paint(o, false);
    }
  }

  private paint(o: Overlay, interactive: boolean, ox?: number, oy?: number): void {
    this.drawAt(o.draw, o.t.value, interactive, ox, oy);
  }

  /**
   * Einmalig mit Fortschritt t (0..1) zeichnen – für Overlays mit eigener Zeitsteuerung (Toasts).
   * Bei t ≥ 1 wird direkt gezeichnet, bei t ≤ 0 gar nicht.
   */
  drawAt(draw: (r: Renderer, ui: UI) => void, t: number, interactive: boolean, ox?: number, oy?: number): void {
    if (t >= 1) {
      draw(this.r, this.ui);
      return;
    }
    if (t <= 0) return;
    const pr = this.pr;
    pr.s = 0.98 + 0.02 * t;
    pr.vw = this.vw;
    pr.vh = this.vh;
    if (ox !== undefined && oy !== undefined) pr.setOrigin(ox, oy);
    else pr.setOrigin(this.vw / 2, this.vh / 2);
    this.pu.interactive = interactive;
    this.pu.reset();
    setPanelShadow(t);
    this.r.pushAlpha(t);
    draw(pr, this.pu as unknown as UI);
    this.r.popAlpha();
    setPanelShadow(1);
  }
}
