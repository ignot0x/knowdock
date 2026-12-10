import type { Color, FontSpec } from '../contracts';

/**
 * Design-Tokens. Eckig: KEIN Radius irgendwo. 1px-Hairlines, 4px-Raster, harter Akzent.
 * Farben als 0xRRGGBBAA.
 */
export interface Theme {
  name: 'dark' | 'light';
  bg: Color;          // App-Hintergrund (Editor-Fläche)
  bgSidebar: Color;   // Sidebar
  bgElevated: Color;  // Palette, Menüs, Dialoge
  bgHover: Color;
  bgSelected: Color;  // aktive Seite im Baum
  line: Color;        // Hairlines
  lineStrong: Color;
  text: Color;
  textMuted: Color;
  textFaint: Color;   // Markdown-Syntax, Platzhalter
  accent: Color;      // Fokus, Caret, Links
  accentText: Color;  // Text auf Akzent-Fläche
  selection: Color;   // Text-Selektion
  codeBg: Color;
  quoteBar: Color;
  danger: Color;
  wikilink: Color;
  checkboxOn: Color;
  graphNode: Color;
  graphEdge: Color;
  shadow: Color;      // harter Versatz-Schatten (kein Blur) für Overlays
  warn: Color;        // Callout „warning“, Offline-Badge
  ok: Color;          // Callout „tip“, Gespeichert-Badge
  searchHit: Color;   // Suchtreffer im Editor
  searchCur: Color;   // aktueller Suchtreffer
}

export const dark: Theme = {
  name: 'dark',
  bg: 0x0e0f11ff,
  bgSidebar: 0x0a0b0cff,
  bgElevated: 0x15171aff,
  bgHover: 0x1b1e22ff,
  bgSelected: 0x22262bff,
  line: 0x24272cff,
  lineStrong: 0x3a3f46ff,
  text: 0xe8eaedff,
  textMuted: 0x9aa0a8ff,
  textFaint: 0x5b6169ff,
  accent: 0xc6ff3dff,
  accentText: 0x0a0b0cff,
  selection: 0xc6ff3d40,
  codeBg: 0x15171aff,
  quoteBar: 0xc6ff3dff,
  danger: 0xff4d3dff,
  wikilink: 0xc6ff3dff,
  checkboxOn: 0xc6ff3dff,
  graphNode: 0xe8eaedff,
  graphEdge: 0x3a3f46ff,
  shadow: 0x000000ff,
  warn: 0xffb020ff,
  ok: 0x3ddc84ff,
  searchHit: 0xffb02040,
  searchCur: 0xffb020a0,
};

export const light: Theme = {
  name: 'light',
  bg: 0xfafaf8ff,
  bgSidebar: 0xf0f0ecff,
  bgElevated: 0xffffffff,
  bgHover: 0xe6e6e0ff,
  bgSelected: 0xdcdcd4ff,
  line: 0xd8d8d0ff,
  lineStrong: 0xa8a8a0ff,
  text: 0x111214ff,
  textMuted: 0x55585eff,
  textFaint: 0x9a9ca0ff,
  accent: 0x1f3bffff,
  accentText: 0xffffffff,
  selection: 0x1f3bff33,
  codeBg: 0xececE6ff,
  quoteBar: 0x1f3bffff,
  danger: 0xd92b1aff,
  wikilink: 0x1f3bffff,
  checkboxOn: 0x1f3bffff,
  graphNode: 0x111214ff,
  graphEdge: 0xa8a8a0ff,
  shadow: 0x111214ff,
  warn: 0xb86e00ff,
  ok: 0x0a8f4aff,
  searchHit: 0xffb02060,
  searchCur: 0xffb020c0,
};

/** Abstände (4px-Raster) */
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32, xxxl: 48 } as const;

/** Layout */
export const layout = {
  sidebarWidth: 264,
  sidebarMin: 200,
  sidebarMax: 480,
  topbarHeight: 40,
  contentMaxWidth: 900,
  treeRowHeight: 28,
  treeIndent: 16,
  mobileBreakpoint: 768,
  touchRowHeight: 40,
  overlayShadowOffset: 4, // harter Schatten: um 4px versetztes Rechteck
} as const;

/** Bewegung: kurz und scharf */
export const motion = { fast: 90, base: 120, slow: 200 } as const;

const f = (family: FontSpec['family'], size: number, weight: FontSpec['weight'] = 400, italic = false): FontSpec =>
  ({ family, size, weight, italic });

export const fonts = {
  ui: f('sans', 13, 500),
  uiSmall: f('sans', 11, 500),
  uiLabel: f('mono', 11, 500),     // Großbuchstaben-Labels, Metadaten
  body: f('sans', 16, 400),
  bodyBold: f('sans', 16, 700),
  bodyItalic: f('sans', 16, 400, true),
  code: f('mono', 14, 400),
  h1: f('sans', 34, 700),
  h2: f('sans', 26, 700),
  h3: f('sans', 21, 600),
  h4: f('sans', 18, 600),
  title: f('sans', 40, 700),
} as const;

/** Zeilenhöhen-Faktoren */
export const leading = { body: 1.6, heading: 1.25, ui: 1.4, code: 1.5 } as const;

// ---------------------------------------------------------------------------
// Erweiterungen (Agent app)
// ---------------------------------------------------------------------------

/** Ersetzt den Alpha-Kanal (0..1) */
export function withAlpha(c: Color, a: number): Color {
  return ((c & 0xffffff00) | Math.max(0, Math.min(255, Math.round(a * 255)))) >>> 0;
}

/** Lineare Mischung zweier Farben */
export function mix(a: Color, b: Color, t: number): Color {
  const ch = (c: Color, s: number) => (c >>> s) & 255;
  const m = (s: number) => Math.round(ch(a, s) + (ch(b, s) - ch(a, s)) * t) & 255;
  return ((m(24) << 24) | (m(16) << 16) | (m(8) << 8) | m(0)) >>> 0;
}

/** Farbe als CSS-String (für DOM-Teile wie das Login-Formular) */
export function css(c: Color): string {
  return `rgba(${(c >>> 24) & 255},${(c >>> 16) & 255},${(c >>> 8) & 255},${((c & 255) / 255).toFixed(3)})`;
}

export const themes = { dark, light } as const;

/** Zusätzliche Schriften der App */
export const fontsX = {
  uiBold: f('sans', 13, 600),
  uiLarge: f('sans', 15, 500),
  uiLabelBold: f('mono', 11, 700),
  codeSmall: f('mono', 12, 400),
  icon: f('sans', 16, 400),
  iconLarge: f('sans', 32, 400),
} as const;
