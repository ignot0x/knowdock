import type { Color, FontMetrics, FontSpec, FrameStats, ImageHandle, Renderer, TextRun, WrappedLine } from '../contracts';
import { cssColor } from './color';
import { cssFont, onLateFontLoad } from './fonts';
import { ImageRec, ImageStore } from './images';
import { disableLigatures, TextEngine } from './text';

const MAX_DEPTH = 64;

/**
 * Canvas2D-Fallback. Zeichnet in Device-Pixeln (Identitäts-Transform) mit denselben
 * Snapping-Regeln wie der WebGL2-Renderer; Metriken kommen aus der gemeinsamen TextEngine.
 */
export class Canvas2DRenderer implements Renderer {
  readonly kind = 'canvas2d' as const;
  onInvalidate: (() => void) | null = null;

  private ctx: CanvasRenderingContext2D;
  private text_: TextEngine;
  private images: ImageStore;
  private dpr = 1;
  private cw = 0;
  private ch = 0;

  private clip = new Int32Array(MAX_DEPTH * 4);
  private clipDepth = 0;
  private cx0 = 0;
  private cy0 = 0;
  private cx1 = 0;
  private cy1 = 0;
  private alphaStack = new Float32Array(MAX_DEPTH);
  private alphaDepth = 0;
  private alpha = 1;

  private curFill = -1;
  private curStroke = -1;
  private curAlpha = -1;
  private curFontId = -1;
  private devFonts = new Map<number, string>();

  private ops = 0;
  private t0 = 0;
  private unsubFonts: () => void;
  private stats: FrameStats = { frameMs: 0, drawCalls: 0, quads: 0, atlasPages: 0, atlasFill: 0 };

  constructor(
    readonly canvas: HTMLCanvasElement,
    text?: TextEngine,
  ) {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas2D nicht verfügbar');
    this.ctx = ctx;
    this.text_ = text ?? new TextEngine();
    this.images = new ImageStore(
      () => this.onInvalidate?.(),
      () => {},
    );
    this.unsubFonts = onLateFontLoad(() => {
      this.text_.reset();
      this.devFonts.clear();
      this.curFontId = -1;
      this.onInvalidate?.();
    });
    this.resize(canvas.clientWidth || canvas.width, canvas.clientHeight || canvas.height, globalThis.devicePixelRatio || 1);
  }

  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    const w = Math.max(1, Math.round(cssWidth * dpr));
    const h = Math.max(1, Math.round(cssHeight * dpr));
    if (dpr !== this.dpr) {
      this.devFonts.clear();
      this.dpr = dpr;
    }
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.cw = w;
    this.ch = h;
    this.resetState();
  }

  private resetState(): void {
    this.curFill = this.curStroke = this.curAlpha = this.curFontId = -1;
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.textBaseline = 'alphabetic';
    disableLigatures(ctx);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
  }

  beginFrame(clear: Color): void {
    this.t0 = performance.now();
    this.ops = 0;
    const ctx = this.ctx;
    while (this.clipDepth > 0) this.popClip();
    this.alphaDepth = 0;
    this.alpha = 1;
    this.resetState();
    this.cx0 = 0;
    this.cy0 = 0;
    this.cx1 = this.cw;
    this.cy1 = this.ch;
    ctx.globalAlpha = 1;
    this.curAlpha = 1;
    ctx.fillStyle = cssColor(clear | 0xff);
    this.curFill = -1;
    ctx.fillRect(0, 0, this.cw, this.ch);
  }

  endFrame(): FrameStats {
    while (this.clipDepth > 0) this.popClip();
    const s = this.stats;
    s.frameMs = performance.now() - this.t0;
    s.drawCalls = s.quads = this.ops;
    return s;
  }

  pushClip(x: number, y: number, w: number, h: number): void {
    const d = this.dpr;
    const i = this.clipDepth * 4;
    if (this.clipDepth < MAX_DEPTH) {
      this.clip[i] = this.cx0;
      this.clip[i + 1] = this.cy0;
      this.clip[i + 2] = this.cx1;
      this.clip[i + 3] = this.cy1;
    }
    this.clipDepth++;
    this.cx0 = Math.max(this.cx0, Math.round(x * d));
    this.cy0 = Math.max(this.cy0, Math.round(y * d));
    this.cx1 = Math.max(this.cx0, Math.min(this.cx1, Math.round((x + w) * d)));
    this.cy1 = Math.max(this.cy0, Math.min(this.cy1, Math.round((y + h) * d)));
    const ctx = this.ctx;
    ctx.save();
    ctx.beginPath();
    ctx.rect(this.cx0, this.cy0, this.cx1 - this.cx0, this.cy1 - this.cy0);
    ctx.clip();
  }

  popClip(): void {
    if (this.clipDepth === 0) return;
    this.clipDepth--;
    if (this.clipDepth < MAX_DEPTH) {
      const i = this.clipDepth * 4;
      this.cx0 = this.clip[i];
      this.cy0 = this.clip[i + 1];
      this.cx1 = this.clip[i + 2];
      this.cy1 = this.clip[i + 3];
    }
    this.ctx.restore();
    // restore() setzt Stil zurück → Caches invalidieren
    this.curFill = this.curStroke = this.curAlpha = this.curFontId = -1;
  }

  pushAlpha(alpha: number): void {
    if (this.alphaDepth < MAX_DEPTH) this.alphaStack[this.alphaDepth] = this.alpha;
    this.alphaDepth++;
    this.alpha *= Math.max(0, Math.min(1, alpha));
  }

  popAlpha(): void {
    if (this.alphaDepth === 0) return;
    this.alphaDepth--;
    this.alpha = this.alphaDepth < MAX_DEPTH ? this.alphaStack[this.alphaDepth] : 1;
  }

  private setFill(c: Color): boolean {
    const ctx = this.ctx;
    if (this.curAlpha !== this.alpha) {
      ctx.globalAlpha = this.alpha;
      this.curAlpha = this.alpha;
    }
    if (this.alpha <= 0 || (c & 255) === 0) return false;
    if (this.curFill !== c) {
      ctx.fillStyle = cssColor(c);
      this.curFill = c;
    }
    return true;
  }

  private dfill(x0: number, y0: number, x1: number, y1: number): void {
    if (x1 <= this.cx0 || y1 <= this.cy0 || x0 >= this.cx1 || y0 >= this.cy1) return;
    this.ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    this.ops++;
  }

  fillRect(x: number, y: number, w: number, h: number, color: Color): void {
    if (w <= 0 || h <= 0 || !this.setFill(color)) return;
    const d = this.dpr;
    const x0 = Math.round(x * d);
    const y0 = Math.round(y * d);
    let x1 = Math.round((x + w) * d);
    let y1 = Math.round((y + h) * d);
    if (x1 === x0) x1++;
    if (y1 === y0) y1++;
    this.dfill(x0, y0, x1, y1);
  }

  strokeRect(x: number, y: number, w: number, h: number, color: Color, width = 1): void {
    if (w <= 0 || h <= 0 || !this.setFill(color)) return;
    const d = this.dpr;
    const lw = Math.max(1, Math.round(width * d));
    const x0 = Math.round(x * d);
    const y0 = Math.round(y * d);
    const x1 = Math.max(x0 + 1, Math.round((x + w) * d));
    const y1 = Math.max(y0 + 1, Math.round((y + h) * d));
    if (x1 - x0 <= 2 * lw || y1 - y0 <= 2 * lw) {
      this.dfill(x0, y0, x1, y1);
      return;
    }
    this.dfill(x0, y0, x1, y0 + lw);
    this.dfill(x0, y1 - lw, x1, y1);
    this.dfill(x0, y0 + lw, x0 + lw, y1 - lw);
    this.dfill(x1 - lw, y0 + lw, x1, y1 - lw);
  }

  line(x1: number, y1: number, x2: number, y2: number, color: Color, width = 1): void {
    const d = this.dpr;
    if (y1 === y2 || x1 === x2) {
      if (!this.setFill(color)) return;
      const t = Math.max(1, Math.round(width * d));
      if (y1 === y2) {
        const a = Math.round(Math.min(x1, x2) * d);
        const b = Math.max(a + 1, Math.round(Math.max(x1, x2) * d));
        const y0 = Math.round(y1 * d - t / 2);
        this.dfill(a, y0, b, y0 + t);
      } else {
        const a = Math.round(Math.min(y1, y2) * d);
        const b = Math.max(a + 1, Math.round(Math.max(y1, y2) * d));
        const x0 = Math.round(x1 * d - t / 2);
        this.dfill(x0, a, x0 + t, b);
      }
      return;
    }
    if (this.alpha <= 0 || (color & 255) === 0) return;
    const ctx = this.ctx;
    if (this.curAlpha !== this.alpha) {
      ctx.globalAlpha = this.alpha;
      this.curAlpha = this.alpha;
    }
    if (this.curStroke !== color) {
      ctx.strokeStyle = cssColor(color);
      this.curStroke = color;
    }
    ctx.lineWidth = width * d;
    ctx.lineCap = 'butt';
    ctx.beginPath();
    ctx.moveTo(x1 * d, y1 * d);
    ctx.lineTo(x2 * d, y2 * d);
    ctx.stroke();
    this.ops++;
  }

  circle(cx: number, cy: number, r: number, color: Color): void {
    if (r <= 0 || !this.setFill(color)) return;
    const d = this.dpr;
    const ctx = this.ctx;
    ctx.beginPath();
    ctx.arc(cx * d, cy * d, r * d, 0, Math.PI * 2);
    ctx.fill();
    this.ops++;
  }

  text(str: string, x: number, y: number, font: FontSpec, color: Color): number {
    const te = this.text_;
    const st = te.state(font);
    const w = te.measureState(st, str);
    if (str.length === 0 || !this.setFill(color)) return w;
    const d = this.dpr;
    const by = Math.round(y * d);
    const m = st.metrics;
    const xd = x * d;
    // Culling gegen Clip
    if (by + m.descent * d < this.cy0 || by - m.ascent * d > this.cy1 || xd > this.cx1 || xd + w * d < this.cx0) return w;
    const ctx = this.ctx;
    if (this.curFontId !== st.id) {
      let css = this.devFonts.get(st.id);
      if (css === undefined) {
        css = cssFont(st.spec, st.spec.size * d);
        this.devFonts.set(st.id, css);
      }
      ctx.font = css;
      this.curFontId = st.id;
    }
    ctx.fillText(str, xd, by);
    this.ops++;
    return w;
  }

  fontMetrics(font: FontSpec): FontMetrics {
    return this.text_.fontMetrics(font);
  }
  measure(str: string, font: FontSpec): number {
    return this.text_.measure(str, font);
  }
  caretPositions(str: string, font: FontSpec): Float32Array {
    return this.text_.caretPositions(str, font);
  }
  wrap(str: string, font: FontSpec, maxWidth: number): WrappedLine[] {
    return this.text_.wrap(str, font, maxWidth);
  }
  wrapRuns(str: string, runs: TextRun[], maxWidth: number): WrappedLine[] {
    return this.text_.wrapRuns(str, runs, maxWidth);
  }

  loadImage(url: string): ImageHandle {
    return this.images.load(url);
  }

  image(handle: ImageHandle, x: number, y: number, w: number, h: number): void {
    const rec = handle as ImageRec;
    if (!rec.ready || !rec.bitmap || w <= 0 || h <= 0 || this.alpha <= 0) return;
    const d = this.dpr;
    const x0 = Math.round(x * d);
    const y0 = Math.round(y * d);
    const x1 = Math.round((x + w) * d);
    const y1 = Math.round((y + h) * d);
    if (x1 <= this.cx0 || y1 <= this.cy0 || x0 >= this.cx1 || y0 >= this.cy1) return;
    if (this.curAlpha !== this.alpha) {
      this.ctx.globalAlpha = this.alpha;
      this.curAlpha = this.alpha;
    }
    this.ctx.drawImage(rec.bitmap, x0, y0, x1 - x0, y1 - y0);
    this.ops++;
  }

  releaseImage(handle: ImageHandle): void {
    this.images.release(handle);
  }

  destroy(): void {
    this.unsubFonts();
    this.images.destroy();
    this.onInvalidate = null;
  }
}
