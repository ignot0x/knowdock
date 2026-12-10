import type { FontMetrics, FontSpec, TextRun, WrappedLine } from '../contracts';
import { cssFont, fontId } from './fonts';
import { LRU } from './lru';
import { wrapText } from './wrap';

/**
 * Text-Engine: Messung, Graphem-Layout, Caret-Positionen, Umbruch. Wird von beiden
 * Renderern geteilt → identische Metriken in WebGL2 und Canvas2D.
 *
 * Kerning-Lösung ("Paar-Korrektur"):
 *   Glyphen werden einzeln aus dem Atlas gezeichnet, dabei ginge Kerning verloren.
 *   Position von Graphem i:  x[i+1] = x[i] + adv(g[i]) + kern(g[i], g[i+1])
 *   mit adv(g) = measureText(g) und kern(a,b) = measureText(a+b) − adv(a) − adv(b).
 *   adv/kern sind pro Font gecacht (ASCII in flachen Float32Arrays, sonst Map), also
 *   O(n) mit fast nur Cache-Hits statt O(n²) Präfix-Messungen. Rest-Abweichungen
 *   (Ligaturen, kontextuelle Formen) werden durch lineare Skalierung auf die exakte
 *   Gesamtbreite measureText(str) verteilt → Stringbreite und letzte Caret-Position
 *   stimmen immer exakt mit `measure()` überein.
 *
 * Alle Größen in CSS-px; gemessen wird bei der CSS-Größe.
 */

export interface Glyph {
  page: number;
  /** Texel-Koordinaten im Atlas */
  tx: number;
  ty: number;
  w: number;
  h: number;
  /** Offset der Bitmap relativ zu (Stift-x ganzzahlig, Baseline) in Device-px */
  ox: number;
  oy: number;
  /** Farbglyphe (Emoji) – nicht einfärben */
  color: boolean;
  /** leer (Leerzeichen) – nichts zeichnen */
  empty: boolean;
}

export interface Layout {
  n: number;
  /** UTF-16-Start jedes Graphems, Länge n+1 (letzter = str.length) */
  starts: Uint32Array;
  /** x-Position jedes Graphems, Länge n+1 (letzter = Breite) */
  xs: Float32Array;
  graphemes: string[];
  width: number;
  carets: Float32Array | null;
  /** Glyph-Cache pro Graphem × (bucket 0..1) × (Subpixel 0..3) – vom WebGL-Renderer gepflegt */
  glyphs: (Glyph | null)[] | null;
  glyphGen: number;
}

export interface FontState {
  id: number;
  spec: FontSpec;
  css: string;
  metrics: FontMetrics;
  widths: LRU<string, number>;
  layouts: LRU<string, Layout>;
  wraps: LRU<string, WrappedLine[]>;
  asciiAdv: Float32Array;
  asciiKern: Float32Array;
  adv: Map<string, number>;
  kern: Map<string, number>;
}

const graphemeSeg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const ASCII: string[] = [];
for (let i = 0; i < 128; i++) ASCII.push(String.fromCharCode(i));

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * Minimaler Zeichenabstand: Chrome deaktiviert damit Ligaturen/kontextuelle Formen
 * (z.B. JetBrains-Mono `->` → `→`), Kerning bleibt erhalten. Nötig, weil der Atlas
 * Graphem für Graphem zeichnet und Carets 1:1 auf Zeichen abbilden sollen.
 */
export const NO_LIGATURES = '0.001px';

export function disableLigatures(ctx: Ctx2D): void {
  if ('letterSpacing' in ctx) ctx.letterSpacing = NO_LIGATURES;
}

export function createScratchContext(w: number, h: number): Ctx2D {
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
    if (c) {
      disableLigatures(c);
      return c;
    }
  }
  const el = document.createElement('canvas');
  el.width = w;
  el.height = h;
  const c = el.getContext('2d', { willReadFrequently: true })!;
  disableLigatures(c);
  return c;
}

export class TextEngine {
  private ctx: Ctx2D;
  private curFont = '';
  private fonts = new Map<number, FontState>();
  /** wird bei Cache-Reset erhöht (z.B. Font nachgeladen) */
  generation = 0;

  constructor() {
    this.ctx = createScratchContext(8, 8);
    this.ctx.textBaseline = 'alphabetic';
  }

  /** Alle Caches verwerfen (nach Font-Nachladen). */
  reset(): void {
    this.fonts.clear();
    this.curFont = '';
    this.generation++;
  }

  state(font: FontSpec): FontState {
    const id = fontId(font);
    let st = this.fonts.get(id);
    if (st === undefined) st = this.createState(id, font);
    return st;
  }

  private createState(id: number, font: FontSpec): FontState {
    const spec: FontSpec = { family: font.family, size: font.size, weight: font.weight, italic: !!font.italic };
    const css = cssFont(spec, spec.size);
    this.use(css);
    const m = this.ctx.measureText('Hg');
    let ascent = m.fontBoundingBoxAscent;
    let descent = m.fontBoundingBoxDescent;
    if (!(ascent > 0)) ascent = spec.size * 0.97;
    if (!(descent > 0)) descent = spec.size * 0.25;
    const st: FontState = {
      id,
      spec,
      css,
      metrics: { ascent, descent, lineHeight: ascent + descent },
      widths: new LRU(4096),
      layouts: new LRU(2048),
      wraps: new LRU(512),
      asciiAdv: new Float32Array(128).fill(NaN),
      asciiKern: new Float32Array(128 * 128).fill(NaN),
      adv: new Map(),
      kern: new Map(),
    };
    this.fonts.set(id, st);
    return st;
  }

  private use(css: string): void {
    if (this.curFont !== css) {
      this.ctx.font = css;
      this.curFont = css;
    }
  }

  private rawWidth(st: FontState, s: string): number {
    this.use(st.css);
    return this.ctx.measureText(s).width;
  }

  fontMetrics(font: FontSpec): FontMetrics {
    return this.state(font).metrics;
  }

  measureState(st: FontState, str: string): number {
    if (str.length === 0) return 0;
    let w = st.widths.get(str);
    if (w === undefined) {
      w = this.rawWidth(st, str);
      st.widths.set(str, w);
    }
    return w;
  }

  measure(str: string, font: FontSpec): number {
    return this.measureState(this.state(font), str);
  }

  private adv(st: FontState, g: string): number {
    if (g.length === 1) {
      const c = g.charCodeAt(0);
      if (c < 128) {
        let v = st.asciiAdv[c];
        if (v !== v) v = st.asciiAdv[c] = this.rawWidth(st, g);
        return v;
      }
    }
    let v = st.adv.get(g);
    if (v === undefined) {
      if (st.adv.size > 8192) st.adv.clear();
      v = this.rawWidth(st, g);
      st.adv.set(g, v);
    }
    return v;
  }

  private kern(st: FontState, a: string, b: string): number {
    if (a.length === 1 && b.length === 1) {
      const ca = a.charCodeAt(0);
      const cb = b.charCodeAt(0);
      if (ca < 128 && cb < 128) {
        const k = ca * 128 + cb;
        let v = st.asciiKern[k];
        if (v !== v) v = st.asciiKern[k] = this.rawWidth(st, a + b) - this.adv(st, a) - this.adv(st, b);
        return v;
      }
    }
    const key = a + '\u0000' + b;
    let v = st.kern.get(key);
    if (v === undefined) {
      if (st.kern.size > 16384) st.kern.clear();
      v = this.rawWidth(st, a + b) - this.adv(st, a) - this.adv(st, b);
      st.kern.set(key, v);
    }
    return v;
  }

  layoutState(st: FontState, str: string): Layout {
    let L = st.layouts.get(str);
    if (L === undefined) {
      L = this.buildLayout(st, str);
      st.layouts.set(str, L);
    }
    return L;
  }

  layout(str: string, font: FontSpec): Layout {
    return this.layoutState(this.state(font), str);
  }

  private buildLayout(st: FontState, str: string): Layout {
    const len = str.length;
    let ascii = true;
    for (let i = 0; i < len; i++) {
      const c = str.charCodeAt(i);
      if (c >= 128 || c === 13) {
        ascii = false;
        break;
      }
    }
    let graphemes: string[];
    let starts: Uint32Array;
    if (ascii) {
      graphemes = new Array(len);
      starts = new Uint32Array(len + 1);
      for (let i = 0; i < len; i++) {
        graphemes[i] = ASCII[str.charCodeAt(i)];
        starts[i] = i;
      }
    } else {
      graphemes = [];
      const s: number[] = [];
      for (const seg of graphemeSeg.segment(str)) {
        graphemes.push(seg.segment);
        s.push(seg.index);
      }
      starts = new Uint32Array(graphemes.length + 1);
      starts.set(s);
    }
    const n = graphemes.length;
    starts[n] = len;
    const xs = new Float32Array(n + 1);
    let x = 0;
    for (let i = 0; i < n; i++) {
      xs[i] = x;
      x += this.adv(st, graphemes[i]);
      if (i + 1 < n) x += this.kern(st, graphemes[i], graphemes[i + 1]);
    }
    const width = this.measureState(st, str);
    if (x > 0 && Math.abs(x - width) > 1e-3) {
      const k = width / x;
      for (let i = 1; i < n; i++) xs[i] *= k;
    }
    xs[n] = width;
    return { n, starts, xs, graphemes, width, carets: null, glyphs: null, glyphGen: -1 };
  }

  caretPositions(str: string, font: FontSpec): Float32Array {
    const L = this.layout(str, font);
    let c = L.carets;
    if (c === null) {
      c = new Float32Array(str.length + 1);
      for (let i = 0; i < L.n; i++) {
        const x = L.xs[i];
        for (let j = L.starts[i]; j < L.starts[i + 1]; j++) c[j] = x;
      }
      c[str.length] = L.width;
      L.carets = c;
    }
    return c;
  }

  wrap(str: string, font: FontSpec, maxWidth: number): WrappedLine[] {
    const st = this.state(font);
    const key = maxWidth + '\u0001' + str;
    let r = st.wraps.get(key);
    if (r === undefined) {
      const c = this.caretPositions(str, font);
      r = wrapText(str, maxWidth, (s, e) => c[e] - c[s]);
      st.wraps.set(key, r);
    }
    return r;
  }

  wrapRuns(str: string, runs: TextRun[], maxWidth: number): WrappedLine[] {
    if (runs.length === 0) return wrapText(str, maxWidth, () => 0);
    if (runs.length === 1 && runs[0].start <= 0 && runs[0].end >= str.length) return this.wrap(str, runs[0].font, maxWidth);
    const nr = runs.length;
    const carets: Float32Array[] = new Array(nr);
    const offs = new Float64Array(nr + 1); // kumulative Breite vor Run i
    for (let i = 0; i < nr; i++) {
      const r = runs[i];
      const c = this.caretPositions(str.slice(r.start, r.end), r.font);
      carets[i] = c;
      offs[i + 1] = offs[i] + c[c.length - 1];
    }
    // absolute x-Position eines Index
    let hint = 0;
    const xAt = (idx: number): number => {
      let i = hint;
      if (i >= nr || idx < runs[i].start) i = 0;
      while (i < nr - 1 && idx >= runs[i].end) i++;
      hint = i;
      const r = runs[i];
      const local = Math.max(0, Math.min(idx - r.start, r.end - r.start));
      return offs[i] + carets[i][local];
    };
    return wrapText(str, maxWidth, (s, e) => xAt(e) - xAt(s));
  }
}
