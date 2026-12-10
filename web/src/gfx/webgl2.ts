import type { Color, FontMetrics, FontSpec, FrameStats, ImageHandle, Renderer, TextRun, WrappedLine } from '../contracts';
import { GlyphAtlas, PAGE_SIZE } from './atlas';
import { luma, packColor } from './color';
import { onLateFontLoad } from './fonts';
import { ImageRec, ImageStore } from './images';
import { TextEngine } from './text';

/*
 * WebGL2-Renderer: eine Instanced-Quad-Pipeline für alles.
 *
 * Instanz (9 × 32 bit = 36 Byte):
 *   0..3  f32  rect   (x, y, w, h) Device-px  | Linie: (x1, y1, x2, y2) | Kreis: (cx, cy, r, -)
 *   4     u16² uv0    Texel-Koordinaten (tx0, ty0)
 *   5     u16² uv1    (tx1, ty1)
 *   6     u8⁴  color  RGBA (straight, Alpha inkl. pushAlpha) → im VS premultipliziert
 *   7     u8⁴  kind   0 Rechteck, 1 Glyphe (Alpha-Maske, eingefärbt), 2 RGBA-Textur (Bild/Emoji),
 *                     3 Kreis (SDF), 4 Linie (gedrehtes Quad, AA)
 *   8     f32  extra  Linienbreite
 *
 * Alle Instanzen eines Frames liegen in einem wachsenden ArrayBuffer (Float32/Uint32-Views);
 * Batch-Bruch nur bei Textur- oder Clip-Wechsel (untexturierte Quads passen in jeden Batch).
 * endFrame lädt den benutzten Bereich mit einem bufferSubData hoch (Ring aus 3 VBOs) und
 * zeichnet jeden Batch mit drawArraysInstanced (Attribut-Offsets pro Batch, da WebGL2 kein
 * baseInstance hat). Clip per Scissor. Blending premultiplied (ONE, ONE_MINUS_SRC_ALPHA).
 */

const STRIDE = 9;
const STRIDE_BYTES = STRIDE * 4;
const MAX_DEPTH = 64;
const K_RECT = 0;
const K_GLYPH = 1;
const K_RGBA = 2;
const K_CIRCLE = 3;
const K_LINE = 4;

const VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 a_rect;
layout(location=1) in vec4 a_uv;
layout(location=2) in vec4 a_color;
layout(location=3) in float a_kind;
layout(location=4) in float a_extra;
uniform vec2 u_res;
uniform vec2 u_texSize;
out vec2 v_uv;
out vec4 v_color;
out vec2 v_geom;
flat out int v_kind;
flat out vec2 v_size;
void main() {
  vec2 c = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  int kind = int(a_kind + 0.5);
  v_kind = kind;
  v_color = vec4(a_color.rgb * a_color.a, a_color.a);
  v_uv = mix(a_uv.xy, a_uv.zw, c) / u_texSize;
  v_geom = vec2(0.0);
  v_size = vec2(0.0);
  vec2 p;
  if (kind == 4) {
    vec2 p1 = a_rect.xy;
    vec2 d = a_rect.zw - p1;
    float len = length(d);
    vec2 dir = len > 0.0 ? d / len : vec2(1.0, 0.0);
    vec2 nrm = vec2(-dir.y, dir.x);
    float hw = a_extra * 0.5;
    float t = mix(-1.0, len + 1.0, c.x);
    float u = mix(-(hw + 1.0), hw + 1.0, c.y);
    p = p1 + dir * t + nrm * u;
    v_geom = vec2(t, u);
    v_size = vec2(len, hw);
  } else if (kind == 3) {
    float r = a_rect.z;
    vec2 o = mix(vec2(-r - 1.0), vec2(r + 1.0), c);
    p = a_rect.xy + o;
    v_geom = o;
    v_size = vec2(r, 0.0);
  } else {
    p = a_rect.xy + c * a_rect.zw;
  }
  vec2 ndc = p / u_res * 2.0 - 1.0;
  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
in vec2 v_uv;
in vec4 v_color;
in vec2 v_geom;
flat in int v_kind;
flat in vec2 v_size;
out vec4 o;
void main() {
  if (v_kind == 0) {
    o = v_color;
  } else if (v_kind == 1) {
    o = v_color * texture(u_tex, v_uv).a;
  } else if (v_kind == 2) {
    o = texture(u_tex, v_uv) * v_color.a;
  } else if (v_kind == 3) {
    o = v_color * clamp(v_size.x + 0.5 - length(v_geom), 0.0, 1.0);
  } else {
    float a = clamp(v_size.y + 0.5 - abs(v_geom.y), 0.0, 1.0)
            * clamp(min(v_geom.x, v_size.x - v_geom.x) + 0.5, 0.0, 1.0);
    o = v_color * a;
  }
}`;

interface GLState {
  gl: WebGL2RenderingContext;
  prog: WebGLProgram;
  vao: WebGLVertexArrayObject;
  vbos: WebGLBuffer[];
  vboCap: number[];
  uRes: WebGLUniformLocation;
  uTexSize: WebGLUniformLocation;
  uTex: WebGLUniformLocation;
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) {
    throw new Error('Shader: ' + gl.getShaderInfoLog(s));
  }
  return s;
}

function initGL(gl: WebGL2RenderingContext): GLState {
  const prog = gl.createProgram()!;
  const vs = compile(gl, gl.VERTEX_SHADER, VS);
  const fs = compile(gl, gl.FRAGMENT_SHADER, FS);
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error('Link: ' + gl.getProgramInfoLog(prog));
  }
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  for (let i = 0; i < 5; i++) {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribDivisor(i, 1);
  }
  const vbos: WebGLBuffer[] = [];
  const vboCap: number[] = [];
  for (let i = 0; i < 3; i++) {
    vbos.push(gl.createBuffer()!);
    vboCap.push(0);
  }
  gl.useProgram(prog);
  const st: GLState = {
    gl,
    prog,
    vao,
    vbos,
    vboCap,
    uRes: gl.getUniformLocation(prog, 'u_res')!,
    uTexSize: gl.getUniformLocation(prog, 'u_texSize')!,
    uTex: gl.getUniformLocation(prog, 'u_tex')!,
  };
  gl.uniform1i(st.uTex, 0);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.CULL_FACE);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.enable(gl.SCISSOR_TEST);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.activeTexture(gl.TEXTURE0);
  return st;
}

export class WebGL2Renderer implements Renderer {
  readonly kind = 'webgl2' as const;
  onInvalidate: (() => void) | null = null;

  static tryCreate(canvas: HTMLCanvasElement): WebGL2Renderer | null {
    // Erst auf einem Wegwerf-Canvas prüfen: Hat der echte Canvas einmal einen WebGL-Kontext,
    // kann er nicht mehr auf Canvas2D zurückfallen.
    const probe = document.createElement('canvas').getContext('webgl2');
    if (!probe) return null;
    try {
      initGL(probe);
    } catch (e) {
      console.warn('[gfx] WebGL2-Probe fehlgeschlagen', e);
      return null;
    } finally {
      probe.getExtension('WEBGL_lose_context')?.loseContext();
    }
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) return null;
    return new WebGL2Renderer(canvas, gl);
  }

  private g: GLState;
  private te = new TextEngine();
  private atlas: GlyphAtlas;
  private images: ImageStore;
  private lost = false;
  private dpr = 1;
  private cw = 1;
  private ch = 1;

  // Instanzdaten
  private buf = new ArrayBuffer(16384 * STRIDE_BYTES);
  private f32 = new Float32Array(this.buf);
  private u32 = new Uint32Array(this.buf);
  private cap = 16384;
  private count = 0;
  private ring = 0;

  // Batches
  private bCap = 256;
  private bStart = new Int32Array(this.bCap);
  private bClip = new Int32Array(this.bCap * 4);
  private bTex: (WebGLTexture | null)[] = new Array(this.bCap).fill(null);
  private bTexW = new Float32Array(this.bCap);
  private bTexH = new Float32Array(this.bCap);
  private nb = 0;

  // Clip/Alpha
  private clip = new Int32Array(MAX_DEPTH * 4);
  private clipDepth = 0;
  private cx0 = 0;
  private cy0 = 0;
  private cx1 = 0;
  private cy1 = 0;
  private alphaStack = new Float32Array(MAX_DEPTH);
  private alphaDepth = 0;
  private alpha = 1;

  // Stats
  private t0 = 0;
  private drawCalls = 0;
  private quads = 0;
  private unsubFonts: () => void;
  private stats: FrameStats = { frameMs: 0, drawCalls: 0, quads: 0, atlasPages: 0, atlasFill: 0 };

  private constructor(
    readonly canvas: HTMLCanvasElement,
    gl: WebGL2RenderingContext,
  ) {
    this.g = initGL(gl);
    this.atlas = new GlyphAtlas(gl, () => this.flush());
    this.images = new ImageStore(
      (rec) => {
        if (rec.ready && !this.lost) this.uploadImage(rec);
        this.onInvalidate?.();
      },
      (rec) => {
        if (rec.tex && !this.lost) this.g.gl.deleteTexture(rec.tex as WebGLTexture);
        rec.tex = null;
      },
    );
    canvas.addEventListener('webglcontextlost', this.onLost);
    canvas.addEventListener('webglcontextrestored', this.onRestored);
    this.unsubFonts = onLateFontLoad(() => {
      this.te.reset();
      this.atlas.clear(this.dpr);
      this.onInvalidate?.();
    });
    this.resize(canvas.clientWidth || canvas.width, canvas.clientHeight || canvas.height, globalThis.devicePixelRatio || 1);
    this.atlas.clear(this.dpr);
  }

  private onLost = (e: Event): void => {
    e.preventDefault();
    this.lost = true;
  };

  private onRestored = (): void => {
    const gl = this.g.gl;
    this.g = initGL(gl);
    this.atlas.resetContext(gl);
    this.atlas.clear(this.dpr);
    for (const rec of this.images.all()) {
      rec.tex = null;
      if (rec.ready) this.uploadImage(rec);
    }
    this.lost = false;
    this.onInvalidate?.();
  };

  private uploadImage(rec: ImageRec): void {
    const gl = this.g.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, rec.bitmap!);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    rec.tex = tex;
  }

  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    const w = Math.max(1, Math.round(cssWidth * dpr));
    const h = Math.max(1, Math.round(cssHeight * dpr));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.cw = w;
    this.ch = h;
    if (dpr !== this.dpr) {
      this.dpr = dpr;
      this.atlas?.clear(dpr);
    }
  }

  // ---------------------------------------------------------------- Frame

  beginFrame(clear: Color): void {
    this.t0 = performance.now();
    this.drawCalls = 0;
    this.quads = 0;
    this.count = 0;
    this.clipDepth = 0;
    this.alphaDepth = 0;
    this.alpha = 1;
    this.cx0 = 0;
    this.cy0 = 0;
    this.cx1 = this.cw;
    this.cy1 = this.ch;
    this.nb = 0;
    this.newBatch();
    this.atlas.frame++;
    if (this.lost) return;
    const gl = this.g.gl;
    gl.viewport(0, 0, this.cw, this.ch);
    gl.scissor(0, 0, this.cw, this.ch);
    gl.clearColor((clear >>> 24) / 255, ((clear >>> 16) & 255) / 255, ((clear >>> 8) & 255) / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  endFrame(): FrameStats {
    this.flush();
    const s = this.stats; // wiederverwendet (keine Allokation pro Frame)
    s.frameMs = performance.now() - this.t0;
    s.drawCalls = this.drawCalls;
    s.quads = this.quads;
    s.atlasPages = this.atlas.pages.length;
    s.atlasFill = this.atlas.fill;
    return s;
  }

  /** Zeichnet alle ausstehenden Instanzen und beginnt einen neuen Batch mit aktuellem Clip. */
  private flush(): void {
    const n = this.count;
    if (n > 0 && !this.lost) {
      const g = this.g;
      const gl = g.gl;
      const ri = this.ring;
      this.ring = (ri + 1) % g.vbos.length;
      gl.useProgram(g.prog);
      gl.bindVertexArray(g.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.vbos[ri]);
      const bytes = n * STRIDE_BYTES;
      if (g.vboCap[ri] < bytes) {
        const cap = this.cap * STRIDE_BYTES;
        gl.bufferData(gl.ARRAY_BUFFER, cap, gl.STREAM_DRAW);
        g.vboCap[ri] = cap;
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.u32, 0, n * STRIDE);
      gl.uniform2f(g.uRes, this.cw, this.ch);
      let lastTex: WebGLTexture | null | undefined = undefined;
      let lw = -1;
      let lh = -1;
      for (let b = 0; b < this.nb; b++) {
        const start = this.bStart[b];
        const end = b + 1 < this.nb ? this.bStart[b + 1] : n;
        const cnt = end - start;
        if (cnt <= 0) continue;
        const tex = this.bTex[b];
        if (tex !== null && tex !== lastTex) {
          gl.bindTexture(gl.TEXTURE_2D, tex);
          lastTex = tex;
          const tw = this.bTexW[b];
          const th = this.bTexH[b];
          if (tw !== lw || th !== lh) {
            gl.uniform2f(g.uTexSize, tw, th);
            lw = tw;
            lh = th;
          }
        }
        const ci = b * 4;
        const x0 = this.bClip[ci];
        const y0 = this.bClip[ci + 1];
        gl.scissor(x0, this.ch - this.bClip[ci + 3], this.bClip[ci + 2] - x0, this.bClip[ci + 3] - y0);
        const off = start * STRIDE_BYTES;
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, STRIDE_BYTES, off);
        gl.vertexAttribPointer(1, 4, gl.UNSIGNED_SHORT, false, STRIDE_BYTES, off + 16);
        gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, STRIDE_BYTES, off + 24);
        gl.vertexAttribPointer(3, 1, gl.UNSIGNED_BYTE, false, STRIDE_BYTES, off + 28);
        gl.vertexAttribPointer(4, 1, gl.FLOAT, false, STRIDE_BYTES, off + 32);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, cnt);
        this.drawCalls++;
      }
      this.quads += n;
    }
    this.count = 0;
    this.nb = 0;
    this.newBatch();
  }

  private newBatch(): void {
    if (this.nb === this.bCap) this.growBatches();
    const b = this.nb++;
    this.bStart[b] = this.count;
    this.bTex[b] = null;
    const ci = b * 4;
    this.bClip[ci] = this.cx0;
    this.bClip[ci + 1] = this.cy0;
    this.bClip[ci + 2] = this.cx1;
    this.bClip[ci + 3] = this.cy1;
  }

  private growBatches(): void {
    const cap = this.bCap * 2;
    const s = new Int32Array(cap);
    s.set(this.bStart);
    const c = new Int32Array(cap * 4);
    c.set(this.bClip);
    const w = new Float32Array(cap);
    w.set(this.bTexW);
    const h = new Float32Array(cap);
    h.set(this.bTexH);
    this.bStart = s;
    this.bClip = c;
    this.bTexW = w;
    this.bTexH = h;
    this.bTex.length = cap;
    this.bCap = cap;
  }

  /** Clip des aktuellen Batches geändert → neuer Batch, falls schon Instanzen drin. */
  private clipChanged(): void {
    const b = this.nb - 1;
    if (this.bStart[b] === this.count) {
      const ci = b * 4;
      this.bClip[ci] = this.cx0;
      this.bClip[ci + 1] = this.cy0;
      this.bClip[ci + 2] = this.cx1;
      this.bClip[ci + 3] = this.cy1;
    } else this.newBatch();
  }

  private useTex(tex: WebGLTexture, w: number, h: number): void {
    const b = this.nb - 1;
    const cur = this.bTex[b];
    if (cur === tex) return;
    if (cur !== null) this.newBatch();
    const nbIdx = this.nb - 1;
    this.bTex[nbIdx] = tex;
    this.bTexW[nbIdx] = w;
    this.bTexH[nbIdx] = h;
  }

  private push(): number {
    if (this.count === this.cap) this.grow();
    return this.count++ * STRIDE;
  }

  private grow(): void {
    const cap = this.cap * 2;
    const buf = new ArrayBuffer(cap * STRIDE_BYTES);
    new Uint32Array(buf).set(this.u32);
    this.buf = buf;
    this.f32 = new Float32Array(buf);
    this.u32 = new Uint32Array(buf);
    this.cap = cap;
  }

  // ---------------------------------------------------------------- Clip/Alpha

  pushClip(x: number, y: number, w: number, h: number): void {
    const d = this.dpr;
    if (this.clipDepth < MAX_DEPTH) {
      const i = this.clipDepth * 4;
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
    this.clipChanged();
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
    } else {
      this.cx0 = 0;
      this.cy0 = 0;
      this.cx1 = this.cw;
      this.cy1 = this.ch;
    }
    this.clipChanged();
  }

  pushAlpha(alpha: number): void {
    if (this.alphaDepth < MAX_DEPTH) this.alphaStack[this.alphaDepth] = this.alpha;
    this.alphaDepth++;
    this.alpha *= alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
  }

  popAlpha(): void {
    if (this.alphaDepth === 0) return;
    this.alphaDepth--;
    this.alpha = this.alphaDepth < MAX_DEPTH ? this.alphaStack[this.alphaDepth] : 1;
  }

  // ---------------------------------------------------------------- Primitive

  /** Device-px-Rechteck (bereits gesnappt) einfügen, mit Clip-Culling. */
  private quad(x0: number, y0: number, x1: number, y1: number, col: number): void {
    if (x1 <= this.cx0 || y1 <= this.cy0 || x0 >= this.cx1 || y0 >= this.cy1) return;
    const o = this.push();
    const f = this.f32;
    const u = this.u32;
    f[o] = x0;
    f[o + 1] = y0;
    f[o + 2] = x1 - x0;
    f[o + 3] = y1 - y0;
    u[o + 4] = 0;
    u[o + 5] = 0;
    u[o + 6] = col;
    u[o + 7] = K_RECT;
    f[o + 8] = 0;
  }

  fillRect(x: number, y: number, w: number, h: number, color: Color): void {
    if (w <= 0 || h <= 0 || this.alpha <= 0 || (color & 255) === 0) return;
    const d = this.dpr;
    const x0 = Math.round(x * d);
    const y0 = Math.round(y * d);
    let x1 = Math.round((x + w) * d);
    let y1 = Math.round((y + h) * d);
    if (x1 === x0) x1++;
    if (y1 === y0) y1++;
    this.quad(x0, y0, x1, y1, packColor(color, this.alpha));
  }

  strokeRect(x: number, y: number, w: number, h: number, color: Color, width = 1): void {
    if (w <= 0 || h <= 0 || this.alpha <= 0 || (color & 255) === 0) return;
    const d = this.dpr;
    const col = packColor(color, this.alpha);
    const lw = Math.max(1, Math.round(width * d));
    const x0 = Math.round(x * d);
    const y0 = Math.round(y * d);
    const x1 = Math.max(x0 + 1, Math.round((x + w) * d));
    const y1 = Math.max(y0 + 1, Math.round((y + h) * d));
    if (x1 - x0 <= 2 * lw || y1 - y0 <= 2 * lw) {
      this.quad(x0, y0, x1, y1, col);
      return;
    }
    this.quad(x0, y0, x1, y0 + lw, col);
    this.quad(x0, y1 - lw, x1, y1, col);
    this.quad(x0, y0 + lw, x0 + lw, y1 - lw, col);
    this.quad(x1 - lw, y0 + lw, x1, y1 - lw, col);
  }

  line(x1: number, y1: number, x2: number, y2: number, color: Color, width = 1): void {
    if (this.alpha <= 0 || (color & 255) === 0) return;
    const d = this.dpr;
    const col = packColor(color, this.alpha);
    if (y1 === y2 || x1 === x2) {
      // achsparallel → pixelgenaues Rechteck (scharfe Hairline)
      const t = Math.max(1, Math.round(width * d));
      if (y1 === y2) {
        const a = Math.round(Math.min(x1, x2) * d);
        const b = Math.max(a + 1, Math.round(Math.max(x1, x2) * d));
        const y0 = Math.round(y1 * d - t / 2);
        this.quad(a, y0, b, y0 + t, col);
      } else {
        const a = Math.round(Math.min(y1, y2) * d);
        const b = Math.max(a + 1, Math.round(Math.max(y1, y2) * d));
        const x0 = Math.round(x1 * d - t / 2);
        this.quad(x0, a, x0 + t, b, col);
      }
      return;
    }
    const ax = x1 * d;
    const ay = y1 * d;
    const bx = x2 * d;
    const by = y2 * d;
    const lw = width * d;
    const pad = lw + 2;
    if (Math.max(ax, bx) + pad < this.cx0 || Math.min(ax, bx) - pad > this.cx1) return;
    if (Math.max(ay, by) + pad < this.cy0 || Math.min(ay, by) - pad > this.cy1) return;
    const o = this.push();
    const f = this.f32;
    const u = this.u32;
    f[o] = ax;
    f[o + 1] = ay;
    f[o + 2] = bx;
    f[o + 3] = by;
    u[o + 4] = 0;
    u[o + 5] = 0;
    u[o + 6] = col;
    u[o + 7] = K_LINE;
    f[o + 8] = lw;
  }

  circle(cx: number, cy: number, r: number, color: Color): void {
    if (r <= 0 || this.alpha <= 0 || (color & 255) === 0) return;
    const d = this.dpr;
    const x = cx * d;
    const y = cy * d;
    const rd = r * d;
    if (x + rd + 1 < this.cx0 || y + rd + 1 < this.cy0 || x - rd - 1 > this.cx1 || y - rd - 1 > this.cy1) return;
    const o = this.push();
    const f = this.f32;
    const u = this.u32;
    f[o] = x;
    f[o + 1] = y;
    f[o + 2] = rd;
    f[o + 3] = 0;
    u[o + 4] = 0;
    u[o + 5] = 0;
    u[o + 6] = packColor(color, this.alpha);
    u[o + 7] = K_CIRCLE;
    f[o + 8] = 0;
  }

  // ---------------------------------------------------------------- Text

  text(str: string, x: number, y: number, font: FontSpec, color: Color): number {
    if (str.length === 0) return 0;
    const te = this.te;
    const st = te.state(font);
    const L = te.layoutState(st, str);
    const width = L.width;
    if (this.lost || this.alpha <= 0 || (color & 255) === 0) return width;
    const d = this.dpr;
    const by = Math.round(y * d);
    const m = st.metrics;
    if (by + m.descent * d * 1.5 + 2 < this.cy0 || by - m.ascent * d * 1.5 - 2 > this.cy1) return width;
    const xd = x * d;
    if (xd > this.cx1 || xd + width * d + 4 * d * st.spec.size < this.cx0) return width;

    const atlas = this.atlas;
    const frame = atlas.frame;
    const pages = atlas.pages;
    const bucket = luma(color) > 0.5 ? 1 : 0;
    const col = packColor(color, this.alpha);
    const white = packColor(0xffffffff, this.alpha);
    const n = L.n;
    let cache = L.glyphs;
    if (cache === null || L.glyphGen !== atlas.gen) {
      if (cache === null) cache = L.glyphs = new Array(n * 8).fill(null);
      else cache.fill(null);
      L.glyphGen = atlas.gen;
    }
    const xs = L.xs;
    const cx0 = this.cx0;
    const cx1 = this.cx1;
    for (let i = 0; i < n; i++) {
      const q = Math.round((xd + xs[i] * d) * 4);
      const ix = q >> 2;
      const frac = q & 3;
      if (ix > cx1) break;
      const slot = i * 8 + bucket * 4 + frac;
      let g = cache[slot];
      if (g === null) {
        g = atlas.get(st, L.graphemes[i], bucket, frac);
        if (L.glyphGen !== atlas.gen) {
          // Eviction während des Strings → Cache ungültig
          cache.fill(null);
          L.glyphGen = atlas.gen;
        }
        cache[slot] = g;
      }
      if (g.empty) continue;
      const gx = ix + g.ox;
      if (gx + g.w <= cx0) continue;
      const page = pages[g.page];
      page.lastUsed = frame;
      this.useTex(page.tex, PAGE_SIZE, PAGE_SIZE);
      const o = this.push(); // kann wachsen → Views danach lesen
      const ff = this.f32;
      const u = this.u32;
      ff[o] = gx;
      ff[o + 1] = by + g.oy;
      ff[o + 2] = g.w;
      ff[o + 3] = g.h;
      u[o + 4] = g.tx | (g.ty << 16);
      u[o + 5] = (g.tx + g.w) | ((g.ty + g.h) << 16);
      if (g.color) {
        u[o + 6] = white;
        u[o + 7] = K_RGBA;
      } else {
        u[o + 6] = col;
        u[o + 7] = K_GLYPH;
      }
      ff[o + 8] = 0;
    }
    return width;
  }

  fontMetrics(font: FontSpec): FontMetrics {
    return this.te.fontMetrics(font);
  }
  measure(str: string, font: FontSpec): number {
    return this.te.measure(str, font);
  }
  caretPositions(str: string, font: FontSpec): Float32Array {
    return this.te.caretPositions(str, font);
  }
  wrap(str: string, font: FontSpec, maxWidth: number): WrappedLine[] {
    return this.te.wrap(str, font, maxWidth);
  }
  wrapRuns(str: string, runs: TextRun[], maxWidth: number): WrappedLine[] {
    return this.te.wrapRuns(str, runs, maxWidth);
  }

  // ---------------------------------------------------------------- Bilder

  loadImage(url: string): ImageHandle {
    return this.images.load(url);
  }

  image(handle: ImageHandle, x: number, y: number, w: number, h: number): void {
    const rec = handle as ImageRec;
    if (!rec.ready || rec.tex === null || w <= 0 || h <= 0 || this.alpha <= 0 || this.lost) return;
    const d = this.dpr;
    const x0 = Math.round(x * d);
    const y0 = Math.round(y * d);
    const x1 = Math.round((x + w) * d);
    const y1 = Math.round((y + h) * d);
    if (x1 <= this.cx0 || y1 <= this.cy0 || x0 >= this.cx1 || y0 >= this.cy1) return;
    this.useTex(rec.tex as WebGLTexture, rec.width, rec.height);
    const o = this.push();
    const f = this.f32;
    const u = this.u32;
    f[o] = x0;
    f[o + 1] = y0;
    f[o + 2] = x1 - x0;
    f[o + 3] = y1 - y0;
    u[o + 4] = 0;
    u[o + 5] = (rec.width & 0xffff) | ((rec.height & 0xffff) << 16);
    u[o + 6] = packColor(0xffffffff, this.alpha);
    u[o + 7] = K_RGBA;
    f[o + 8] = 0;
  }

  releaseImage(handle: ImageHandle): void {
    this.images.release(handle);
  }

  destroy(): void {
    this.unsubFonts();
    this.canvas.removeEventListener('webglcontextlost', this.onLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored);
    this.images.destroy();
    if (!this.lost) {
      const gl = this.g.gl;
      this.atlas.destroy();
      for (const b of this.g.vbos) gl.deleteBuffer(b);
      gl.deleteVertexArray(this.g.vao);
      gl.deleteProgram(this.g.prog);
    }
    this.onInvalidate = null;
  }
}
