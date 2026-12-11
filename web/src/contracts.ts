/**
 * Interfaces between the modules. Changes only in coordination with the coordinator.
 *
 *   gfx/  implements the renderer (WebGL2 + Canvas2D fallback), exports createRenderer()
 *   core/ + ui/          use this interface exclusively for drawing.
 *
 * Coordinates: CSS pixels, origin top left. The renderer handles devicePixelRatio.
 */

/** Color as a packed 32-bit number 0xRRGGBBAA (e.g. 0xC6FF3DFF). */
export type Color = number;

export type FontFamily = 'sans' | 'mono';
export type FontWeight = 400 | 500 | 600 | 700;

export interface FontSpec {
  family: FontFamily;
  /** Font size in CSS px */
  size: number;
  weight: FontWeight;
  italic?: boolean;
}

export interface FontMetrics {
  /** Distance baseline -> top edge (positive) */
  ascent: number;
  /** Distance baseline -> bottom edge (positive) */
  descent: number;
  /** recommended line height (ascent + descent + gap) */
  lineHeight: number;
}

/** A wrapped line within a string: [start, end) in UTF-16 code units. */
export interface WrappedLine {
  start: number;
  end: number;
  width: number;
}

/** A run with a uniform style for rich-text wrapping (e.g. bold, code). */
export interface TextRun {
  /** Offset in UTF-16 code units within the whole string */
  start: number;
  end: number;
  font: FontSpec;
}

export interface ImageHandle {
  readonly id: number;
  /** true once the texture/bitmap is loaded */
  readonly ready: boolean;
  readonly width: number;
  readonly height: number;
  readonly failed: boolean;
}

export interface FrameStats {
  frameMs: number;
  drawCalls: number;
  quads: number;
  atlasPages: number;
  atlasFill: number; // 0..1
}

export interface Renderer {
  readonly kind: 'webgl2' | 'canvas2d';
  readonly canvas: HTMLCanvasElement;

  /** Set the canvas size (CSS px) + DPR. Must be called before the next frame when something changes. */
  resize(cssWidth: number, cssHeight: number, dpr: number): void;

  /** Begin a frame; clears with `clear`. All draw commands are collected and batched in endFrame(). */
  beginFrame(clear: Color): void;
  endFrame(): FrameStats;

  /** Rectangular clipping (nested, intersection). */
  pushClip(x: number, y: number, w: number, h: number): void;
  popClip(): void;

  /** Global transparency for the following commands (nested, multiplicative), e.g. for fades. */
  pushAlpha(alpha: number): void;
  popAlpha(): void;

  fillRect(x: number, y: number, w: number, h: number, color: Color): void;
  /** Border drawn inside, pixel-sharp (hairline at width=1). */
  strokeRect(x: number, y: number, w: number, h: number, color: Color, width?: number): void;
  line(x1: number, y1: number, x2: number, y2: number, color: Color, width?: number): void;
  /** For graph nodes; antialiased. */
  circle(cx: number, cy: number, r: number, color: Color): void;

  /** Draws a single-line string; y = baseline. Returns the width. */
  text(str: string, x: number, y: number, font: FontSpec, color: Color): number;

  fontMetrics(font: FontSpec): FontMetrics;
  /** Width of a string (cached). */
  measure(str: string, font: FontSpec): number;
  /**
   * Caret positions: array of length str.length + 1 with the x offset for every UTF-16 index.
   * Indices inside a grapheme get the x value of the grapheme start.
   */
  caretPositions(str: string, font: FontSpec): Float32Array;
  /** Word-based line wrapping (Intl.Segmenter), breaks overly long words hard. */
  wrap(str: string, font: FontSpec, maxWidth: number): WrappedLine[];
  /** Like wrap(), but for mixed styles. runs cover str without gaps. */
  wrapRuns(str: string, runs: TextRun[], maxWidth: number): WrappedLine[];

  loadImage(url: string): ImageHandle;
  image(handle: ImageHandle, x: number, y: number, w: number, h: number): void;
  releaseImage(handle: ImageHandle): void;

  /** Called when something asynchronous finishes (font/image loaded) and a redraw is needed. */
  onInvalidate: (() => void) | null;

  destroy(): void;
}

/** Exported by gfx/index.ts. Loads fonts, picks WebGL2 or falls back to Canvas2D. */
export type CreateRenderer = (canvas: HTMLCanvasElement, opts?: { forceCanvas2d?: boolean }) => Promise<Renderer>;

// ---------------------------------------------------------------------------
// API types (see docs/API.md)
// ---------------------------------------------------------------------------

export interface PageMeta {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  sortKey: string;
  rev: number;
  updated: number;
  hasChildren: boolean;
  ownerId: string;
  /** effective role of the current user */
  role: 'owner' | 'edit' | 'read';
  /** page or ancestor is shared (for the owner) */
  shared: boolean;
  /** name of the last editor */
  updatedBy: string | null;
}

export interface User {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
  totpEnabled: boolean;
  created: number;
}

export interface Me {
  setup: boolean;
  user: User | null;
}

export interface SharedRoot {
  id: string;
  role: 'edit' | 'read';
  ownerName: string;
}

export interface Share {
  userId: string;
  email: string;
  name: string;
  role: 'edit' | 'read';
}

export interface ApiToken {
  id: string;
  name: string;
  scope: 'read' | 'write';
  created: number;
  lastUsed: number | null;
}

export interface Page extends PageMeta {
  content: string;
  created: number;
}

export interface SearchResult {
  id: string;
  title: string;
  /** matches marked with \u0001 ... \u0002 */
  snippet: string;
}

export interface GraphData {
  nodes: { id: string; title: string; parentId: string | null }[];
  edges: { src: string; dst: string; kind: 'link' | 'child' }[];
}

export type ServerEvent =
  | { type: 'page'; page: PageMeta; origin?: string }
  | { type: 'deleted'; ids: string[]; origin?: string }
  | { type: 'restored'; ids: string[]; origin?: string }
  | { type: 'access'; origin?: string };
