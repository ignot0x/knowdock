import { cssFont } from './fonts';
import { ShelfPacker } from './shelf';
import { createScratchContext, type FontState, type Glyph } from './text';

export const PAGE_SIZE = 2048;
const MAX_PAGES = 4;

interface Page {
  tex: WebGLTexture;
  packer: ShelfPacker;
  lastUsed: number;
}

const EMPTY: Glyph = { page: 0, tx: 0, ty: 0, w: 0, h: 0, ox: 0, oy: 0, color: false, empty: true };

/**
 * Glyph-Atlas (RGBA, premultiplied) aus bis zu MAX_PAGES Seiten à 2048².
 *
 * - Rasterisierung pro Graphem-Cluster per (Offscreen)Canvas2D in Device-Auflösung.
 * - Subpixel-Positionierung horizontal in 1/4-px-Stufen (4 Varianten pro Glyphe).
 * - Text-Gamma: Skia wendet beim Rasterisieren einen Kontrast-/Gamma-Ausgleich
 *   abhängig von der Helligkeit der Füllfarbe an. Wir rasterisieren deshalb in zwei
 *   „Buckets" (dunkle Schrift → schwarz, helle Schrift → weiß) und nutzen nur die
 *   Abdeckung (Alpha) – so entspricht die Strichstärke der nativen Canvas-Schrift.
 * - Farbglyphen (Emoji) werden erkannt (Chroma in der Bitmap) und als RGBA gespeichert;
 *   der Shader färbt sie nicht ein.
 * - Eviction: Seiten-LRU. Ist alles voll, wird die am längsten unbenutzte Seite
 *   geleert (vorher `onEvict` → Renderer zeichnet ausstehende Batches), `gen` steigt.
 */
export class GlyphAtlas {
  pages: Page[] = [];
  /** steigt bei jeder Eviction/Clear → Layout-Glyph-Caches werden ungültig */
  gen = 0;
  frame = 0;
  private maps = new Map<number, Map<string, Glyph>>();
  private devFonts = new Map<number, string>();
  private ctx = createScratchContext(256, 256);
  private scratchW = 256;
  private scratchH = 256;
  private dpr = 1;

  constructor(
    private gl: WebGL2RenderingContext,
    private onEvict: () => void,
  ) {}

  /** Alles verwerfen (DPR-Wechsel, Font nachgeladen). Texturen bleiben bestehen. */
  clear(dpr: number): void {
    this.dpr = dpr;
    this.maps.clear();
    this.devFonts.clear();
    for (const p of this.pages) p.packer.reset();
    this.gen++;
  }

  /** Nach Kontextverlust: Texturen sind weg. */
  resetContext(gl: WebGL2RenderingContext): void {
    this.gl = gl;
    this.pages.length = 0;
    this.maps.clear();
    this.gen++;
  }

  destroy(): void {
    for (const p of this.pages) this.gl.deleteTexture(p.tex);
    this.pages.length = 0;
    this.maps.clear();
  }

  get fill(): number {
    if (this.pages.length === 0) return 0;
    let s = 0;
    for (let i = 0; i < this.pages.length; i++) s += this.pages[i].packer.fill;
    return s / this.pages.length;
  }

  get(st: FontState, g: string, bucket: number, frac: number): Glyph {
    const key = (st.id * 2 + bucket) * 4 + frac;
    let m = this.maps.get(key);
    if (m === undefined) {
      m = new Map();
      this.maps.set(key, m);
    }
    let glyph = m.get(g);
    if (glyph === undefined) {
      glyph = this.raster(st, g, bucket, frac);
      m.set(g, glyph);
    }
    return glyph;
  }

  private raster(st: FontState, g: string, bucket: number, frac: number): Glyph {
    const ctx = this.ctx;
    let css = this.devFonts.get(st.id);
    if (css === undefined) {
      css = cssFont(st.spec, st.spec.size * this.dpr);
      this.devFonts.set(st.id, css);
    }
    ctx.font = css;
    const m = ctx.measureText(g);
    const off = frac * 0.25;
    const x0 = Math.floor(off - m.actualBoundingBoxLeft) - 1;
    const x1 = Math.ceil(off + m.actualBoundingBoxRight) + 1;
    const y0 = Math.floor(-m.actualBoundingBoxAscent) - 1;
    const y1 = Math.ceil(m.actualBoundingBoxDescent) + 1;
    const w = x1 - x0;
    const h = y1 - y0;
    if (!(w > 2 && h > 2) || w > PAGE_SIZE || h > PAGE_SIZE) return EMPTY;

    if (w > this.scratchW || h > this.scratchH) {
      this.scratchW = Math.max(this.scratchW, w);
      this.scratchH = Math.max(this.scratchH, h);
      this.ctx = createScratchContext(this.scratchW, this.scratchH);
      return this.raster(st, g, bucket, frac);
    }
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = bucket ? '#fff' : '#000';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(g, off - x0, -y0);
    const img = ctx.getImageData(0, 0, w, h);
    const px = img.data;

    // Farbglyphe erkennen
    let color = false;
    for (let i = 0; i < px.length; i += 4) {
      const a = px[i + 3];
      if (a < 48) continue;
      const r = px[i];
      const gg = px[i + 1];
      const b = px[i + 2];
      const mx = r > gg ? (r > b ? r : b) : gg > b ? gg : b;
      const mn = r < gg ? (r < b ? r : b) : gg < b ? gg : b;
      if (mx - mn > 24 || (bucket === 0 && mx > 96) || (bucket === 1 && mn < 160)) {
        color = true;
        break;
      }
    }
    // → premultiplied RGBA
    let any = false;
    for (let i = 0; i < px.length; i += 4) {
      const a = px[i + 3];
      if (a) any = true;
      if (color) {
        px[i] = (px[i] * a + 127) / 255;
        px[i + 1] = (px[i + 1] * a + 127) / 255;
        px[i + 2] = (px[i + 2] * a + 127) / 255;
      } else {
        px[i] = px[i + 1] = px[i + 2] = a;
      }
    }
    if (!any) return EMPTY;

    const page = this.allocate(w, h);
    const p = this.pages[page];
    const tx = p.packer.outX;
    const ty = p.packer.outY;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, p.tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, tx, ty, w, h, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(px.buffer, px.byteOffset, px.byteLength));
    return { page, tx, ty, w, h, ox: x0, oy: y0, color, empty: false };
  }

  private allocate(w: number, h: number): number {
    for (let i = 0; i < this.pages.length; i++) {
      if (this.pages[i].packer.alloc(w, h)) return i;
    }
    if (this.pages.length < MAX_PAGES) {
      const i = this.newPage();
      this.pages[i].packer.alloc(w, h);
      return i;
    }
    // LRU-Seite leeren
    let victim = 0;
    for (let i = 1; i < this.pages.length; i++) if (this.pages[i].lastUsed < this.pages[victim].lastUsed) victim = i;
    this.onEvict();
    this.evictPage(victim);
    this.pages[victim].packer.alloc(w, h);
    return victim;
  }

  private evictPage(idx: number): void {
    for (const m of this.maps.values()) {
      for (const [k, g] of m) if (g.page === idx && !g.empty) m.delete(k);
    }
    this.pages[idx].packer.reset();
    this.gen++;
  }

  private newPage(): number {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, PAGE_SIZE, PAGE_SIZE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.pages.push({ tex, packer: new ShelfPacker(PAGE_SIZE, PAGE_SIZE, 1), lastUsed: this.frame });
    return this.pages.length - 1;
  }
}
