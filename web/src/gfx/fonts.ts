import type { FontSpec } from '../contracts';

import interL400 from '@fontsource/inter/files/inter-latin-400-normal.woff2?url';
import interL500 from '@fontsource/inter/files/inter-latin-500-normal.woff2?url';
import interL600 from '@fontsource/inter/files/inter-latin-600-normal.woff2?url';
import interL700 from '@fontsource/inter/files/inter-latin-700-normal.woff2?url';
import interL400i from '@fontsource/inter/files/inter-latin-400-italic.woff2?url';
import interX400 from '@fontsource/inter/files/inter-latin-ext-400-normal.woff2?url';
import interX500 from '@fontsource/inter/files/inter-latin-ext-500-normal.woff2?url';
import interX600 from '@fontsource/inter/files/inter-latin-ext-600-normal.woff2?url';
import interX700 from '@fontsource/inter/files/inter-latin-ext-700-normal.woff2?url';
import interX400i from '@fontsource/inter/files/inter-latin-ext-400-italic.woff2?url';
import monoL400 from '@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2?url';
import monoL500 from '@fontsource/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff2?url';
import monoL700 from '@fontsource/jetbrains-mono/files/jetbrains-mono-latin-700-normal.woff2?url';
import monoX400 from '@fontsource/jetbrains-mono/files/jetbrains-mono-latin-ext-400-normal.woff2?url';
import monoX500 from '@fontsource/jetbrains-mono/files/jetbrains-mono-latin-ext-500-normal.woff2?url';
import monoX700 from '@fontsource/jetbrains-mono/files/jetbrains-mono-latin-ext-700-normal.woff2?url';

/** Eigene Familiennamen, damit lokal installierte Inter/JetBrains-Versionen nicht greifen. */
export const SANS_FAMILY = 'kd-sans';
export const MONO_FAMILY = 'kd-mono';

const EMOJI = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"';
const SANS_STACK = `${SANS_FAMILY}, system-ui, ${EMOJI}, sans-serif`;
const MONO_STACK = `${MONO_FAMILY}, ui-monospace, ${EMOJI}, monospace`;

const LATIN =
  'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';
const LATIN_EXT =
  'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF';

type Face = [family: string, url: string, weight: number, italic: boolean, range: string];

const CORE: Face[] = [
  [SANS_FAMILY, interL400, 400, false, LATIN],
  [SANS_FAMILY, interL500, 500, false, LATIN],
  [SANS_FAMILY, interL600, 600, false, LATIN],
  [SANS_FAMILY, interL700, 700, false, LATIN],
  [SANS_FAMILY, interL400i, 400, true, LATIN],
  [MONO_FAMILY, monoL400, 400, false, LATIN],
  [MONO_FAMILY, monoL500, 500, false, LATIN],
  [MONO_FAMILY, monoL700, 700, false, LATIN],
];
const EXT: Face[] = [
  [SANS_FAMILY, interX400, 400, false, LATIN_EXT],
  [SANS_FAMILY, interX500, 500, false, LATIN_EXT],
  [SANS_FAMILY, interX600, 600, false, LATIN_EXT],
  [SANS_FAMILY, interX700, 700, false, LATIN_EXT],
  [SANS_FAMILY, interX400i, 400, true, LATIN_EXT],
  [MONO_FAMILY, monoX400, 400, false, LATIN_EXT],
  [MONO_FAMILY, monoX500, 500, false, LATIN_EXT],
  [MONO_FAMILY, monoX700, 700, false, LATIN_EXT],
];

function makeFace([family, url, weight, italic, range]: Face): FontFace {
  const f = new FontFace(family, `url(${url}) format("woff2")`, {
    weight: String(weight),
    style: italic ? 'italic' : 'normal',
    unicodeRange: range,
    display: 'block',
  });
  document.fonts.add(f);
  return f;
}

let loading: Promise<void> | null = null;
const lateListeners = new Set<() => void>();

/** Benachrichtigt, wenn nachgeladene Schnitte (latin-ext) fertig sind. */
export function onLateFontLoad(cb: () => void): () => void {
  lateListeners.add(cb);
  return () => lateListeners.delete(cb);
}

/**
 * Lädt latin-Schnitte blockierend, latin-ext im Hintergrund. Idempotent.
 * Fehler beim Laden werden geschluckt (Fallback-Schrift greift).
 */
export function loadFonts(): Promise<void> {
  if (loading) return loading;
  if (typeof document === 'undefined' || typeof FontFace === 'undefined') return (loading = Promise.resolve());
  loading = Promise.all(CORE.map((f) => makeFace(f).load().catch(() => null))).then(() => {
    Promise.all(EXT.map((f) => makeFace(f).load().catch(() => null))).then(() => {
      for (const cb of lateListeners) cb();
    });
  });
  return loading;
}

/** CSS-Font-String für ctx.font bei gegebener Pixelgröße. */
export function cssFont(font: FontSpec, px: number): string {
  return `${font.italic ? 'italic ' : ''}${font.weight} ${px}px ${font.family === 'mono' ? MONO_STACK : SANS_STACK}`;
}

const WEIGHT_IDX: Record<number, number> = { 400: 0, 500: 1, 600: 2, 700: 3 };

/** Numerische Font-ID (allokationsfrei) – Größe in 1/64 px quantisiert. */
export function fontId(font: FontSpec): number {
  const sizeQ = Math.round(font.size * 64);
  return ((sizeQ * 2 + (font.italic ? 1 : 0)) * 4 + (WEIGHT_IDX[font.weight] ?? 0)) * 2 + (font.family === 'mono' ? 1 : 0);
}
