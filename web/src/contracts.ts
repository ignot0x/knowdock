/**
 * Schnittstellen zwischen den Modulen. Änderungen nur in Absprache (Koordinator).
 *
 *   gfx/  implementiert  Renderer  (WebGL2 + Canvas2D-Fallback), exportiert createRenderer()
 *   core/ + ui/          nutzen ausschließlich diese Schnittstelle zum Zeichnen.
 *
 * Koordinaten: CSS-Pixel, Ursprung oben links. Der Renderer kümmert sich um devicePixelRatio.
 */

/** Farbe als gepackte 32-bit Zahl 0xRRGGBBAA (z.B. 0xC6FF3DFF). */
export type Color = number;

export type FontFamily = 'sans' | 'mono';
export type FontWeight = 400 | 500 | 600 | 700;

export interface FontSpec {
  family: FontFamily;
  /** Schriftgröße in CSS-px */
  size: number;
  weight: FontWeight;
  italic?: boolean;
}

export interface FontMetrics {
  /** Abstand Baseline -> Oberkante (positiv) */
  ascent: number;
  /** Abstand Baseline -> Unterkante (positiv) */
  descent: number;
  /** empfohlene Zeilenhöhe (ascent + descent + gap) */
  lineHeight: number;
}

/** Eine umgebrochene Zeile innerhalb eines Strings: [start, end) in UTF-16 Code-Units. */
export interface WrappedLine {
  start: number;
  end: number;
  width: number;
}

/** Ein Lauf mit einheitlichem Stil für Rich-Text-Umbruch (z.B. fett, Code). */
export interface TextRun {
  /** Offset in UTF-16 Code-Units im Gesamtstring */
  start: number;
  end: number;
  font: FontSpec;
}

export interface ImageHandle {
  readonly id: number;
  /** true sobald Textur/Bitmap geladen ist */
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

  /** Canvas-Größe setzen (CSS-px) + DPR. Muss vor dem nächsten Frame aufgerufen werden, wenn sich etwas ändert. */
  resize(cssWidth: number, cssHeight: number, dpr: number): void;

  /** Frame beginnen; leert mit `clear`. Alle Zeichenbefehle werden gesammelt und in endFrame() gebatcht. */
  beginFrame(clear: Color): void;
  endFrame(): FrameStats;

  /** Rechteckiges Clipping (geschachtelt, Schnittmenge). */
  pushClip(x: number, y: number, w: number, h: number): void;
  popClip(): void;

  /** Globale Transparenz für nachfolgende Befehle (geschachtelt, multiplikativ), z.B. für Fades. */
  pushAlpha(alpha: number): void;
  popAlpha(): void;

  fillRect(x: number, y: number, w: number, h: number, color: Color): void;
  /** Rahmen innen liegend, pixel-scharf (Hairline bei width=1). */
  strokeRect(x: number, y: number, w: number, h: number, color: Color, width?: number): void;
  line(x1: number, y1: number, x2: number, y2: number, color: Color, width?: number): void;
  /** Für Graph-Knoten; antialiased. */
  circle(cx: number, cy: number, r: number, color: Color): void;

  /** Zeichnet einen einzeiligen String; y = Baseline. Gibt die Breite zurück. */
  text(str: string, x: number, y: number, font: FontSpec, color: Color): number;

  fontMetrics(font: FontSpec): FontMetrics;
  /** Breite eines Strings (gecacht). */
  measure(str: string, font: FontSpec): number;
  /**
   * Caret-Positionen: Array der Länge str.length + 1 mit x-Offset für jeden UTF-16-Index.
   * Indizes innerhalb eines Graphems erhalten den x-Wert des Graphem-Anfangs.
   */
  caretPositions(str: string, font: FontSpec): Float32Array;
  /** Wort-basierter Zeilenumbruch (Intl.Segmenter), bricht überlange Wörter hart um. */
  wrap(str: string, font: FontSpec, maxWidth: number): WrappedLine[];
  /** Wie wrap(), aber für gemischte Stile. runs decken str lückenlos ab. */
  wrapRuns(str: string, runs: TextRun[], maxWidth: number): WrappedLine[];

  loadImage(url: string): ImageHandle;
  image(handle: ImageHandle, x: number, y: number, w: number, h: number): void;
  releaseImage(handle: ImageHandle): void;

  /** Wird aufgerufen, wenn asynchron etwas fertig wird (Font/Bild geladen) und neu gezeichnet werden sollte. */
  onInvalidate: (() => void) | null;

  destroy(): void;
}

/** Von gfx/index.ts exportiert. Lädt Fonts, wählt WebGL2 oder fällt auf Canvas2D zurück. */
export type CreateRenderer = (canvas: HTMLCanvasElement, opts?: { forceCanvas2d?: boolean }) => Promise<Renderer>;

// ---------------------------------------------------------------------------
// API-Typen (siehe docs/API.md)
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
  /** effektive Rolle des aktuellen Benutzers */
  role: 'owner' | 'edit' | 'read';
  /** Seite oder Vorfahr ist geteilt (für Owner) */
  shared: boolean;
  /** Name des letzten Bearbeiters */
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
  /** Treffer markiert mit \u0001 ... \u0002 */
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
