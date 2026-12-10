/** Zeichen-Helfer: Panels mit hartem Schatten, Labels, Icons aus Primitiven, Text-Kürzung. */
import type { Color, FontSpec, Renderer } from '../contracts';
import { fonts, layout, type Theme } from './theme';

/** Baseline für vertikal zentrierten Text in [y, y+h] */
export function baseline(r: Renderer, font: FontSpec, y: number, h: number): number {
  const m = r.fontMetrics(font);
  return Math.round(y + (h - (m.ascent + m.descent)) / 2 + m.ascent);
}

/** Overlay-Panel: harter Versatz-Schatten, Hairline-Rahmen */
export function panel(r: Renderer, th: Theme, x: number, y: number, w: number, h: number): void {
  const o = layout.overlayShadowOffset;
  r.fillRect(x + o, y + o, w, h, th.shadow);
  r.fillRect(x, y, w, h, th.bgElevated);
  r.strokeRect(x, y, w, h, th.lineStrong, 1);
}

// ---------------------------------------------------------------- Text-Kürzung (gecacht)

const fitCache = new Map<string, string>();

/** Kürzt str mit „…“ auf maxW (Ergebnis gecacht, keine Allokation bei Treffer bis auf den Key). */
export function fit(r: Renderer, str: string, font: FontSpec, maxW: number): string {
  if (maxW <= 0) return '';
  const w = r.measure(str, font);
  if (w <= maxW) return str;
  const key = font.family + font.size + font.weight + '|' + Math.round(maxW) + '|' + str;
  const hit = fitCache.get(key);
  if (hit !== undefined) return hit;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (r.measure(str.slice(0, mid) + '…', font) <= maxW) lo = mid;
    else hi = mid - 1;
  }
  // kein halbes Surrogatpaar
  let cut = lo;
  const c = str.charCodeAt(cut - 1);
  if (c >= 0xd800 && c <= 0xdbff) cut--;
  const res = cut > 0 ? str.slice(0, cut).trimEnd() + '…' : '…';
  if (fitCache.size > 4000) fitCache.clear();
  fitCache.set(key, res);
  return res;
}

const upperCache = new Map<string, string>();
/** Monospace-Großbuchstaben-Label (Metadaten) */
export function label(r: Renderer, str: string, x: number, y: number, color: Color, font: FontSpec = fonts.uiLabel): number {
  let u = upperCache.get(str);
  if (u === undefined) {
    u = str.toUpperCase();
    if (upperCache.size > 2000) upperCache.clear();
    upperCache.set(str, u);
  }
  return r.text(u, x, y, font, color);
}

export function labelWidth(r: Renderer, str: string, font: FontSpec = fonts.uiLabel): number {
  let u = upperCache.get(str);
  if (u === undefined) { u = str.toUpperCase(); upperCache.set(str, u); }
  return r.measure(u, font);
}

// ---------------------------------------------------------------- Icons (eckig, aus Linien/Rechtecken)

export type IconName =
  | 'plus' | 'dots' | 'chevronRight' | 'chevronDown' | 'search' | 'graph' | 'theme' | 'menu' | 'close'
  | 'trash' | 'page' | 'sidebar' | 'check' | 'up' | 'down' | 'bold' | 'list' | 'task' | 'table' | 'indent'
  | 'outdent' | 'keyboard' | 'image' | 'restore' | 'zoomIn' | 'zoomOut';

/** Zeichnet ein 16×16-Icon mit linker oberer Ecke (x, y). */
export function icon(r: Renderer, name: IconName, x: number, y: number, c: Color): void {
  x = Math.round(x);
  y = Math.round(y);
  switch (name) {
    case 'plus':
      r.fillRect(x + 3, y + 7, 10, 2, c);
      r.fillRect(x + 7, y + 3, 2, 10, c);
      break;
    case 'zoomIn':
      r.fillRect(x + 3, y + 7, 10, 2, c);
      r.fillRect(x + 7, y + 3, 2, 10, c);
      break;
    case 'zoomOut':
      r.fillRect(x + 3, y + 7, 10, 2, c);
      break;
    case 'dots':
      r.fillRect(x + 2, y + 7, 2, 2, c);
      r.fillRect(x + 7, y + 7, 2, 2, c);
      r.fillRect(x + 12, y + 7, 2, 2, c);
      break;
    case 'chevronRight':
      r.line(x + 6, y + 4, x + 10, y + 8, c, 1.5);
      r.line(x + 10, y + 8, x + 6, y + 12, c, 1.5);
      break;
    case 'chevronDown':
      r.line(x + 4, y + 6, x + 8, y + 10, c, 1.5);
      r.line(x + 8, y + 10, x + 12, y + 6, c, 1.5);
      break;
    case 'up':
      r.line(x + 4, y + 10, x + 8, y + 6, c, 1.5);
      r.line(x + 8, y + 6, x + 12, y + 10, c, 1.5);
      break;
    case 'down':
      r.line(x + 4, y + 6, x + 8, y + 10, c, 1.5);
      r.line(x + 8, y + 10, x + 12, y + 6, c, 1.5);
      break;
    case 'search':
      r.strokeRect(x + 2, y + 2, 9, 9, c, 1.5);
      r.line(x + 10, y + 10, x + 14, y + 14, c, 1.5);
      break;
    case 'graph':
      r.line(x + 4, y + 4, x + 12, y + 7, c, 1);
      r.line(x + 4, y + 4, x + 6, y + 12, c, 1);
      r.line(x + 12, y + 7, x + 6, y + 12, c, 1);
      r.fillRect(x + 2, y + 2, 4, 4, c);
      r.fillRect(x + 10, y + 5, 4, 4, c);
      r.fillRect(x + 4, y + 10, 4, 4, c);
      break;
    case 'theme':
      r.strokeRect(x + 2, y + 2, 12, 12, c, 1.5);
      r.fillRect(x + 8, y + 2, 6, 12, c);
      break;
    case 'menu':
      r.fillRect(x + 2, y + 3, 12, 1.5, c);
      r.fillRect(x + 2, y + 7.25, 12, 1.5, c);
      r.fillRect(x + 2, y + 11.5, 12, 1.5, c);
      break;
    case 'close':
      r.line(x + 4, y + 4, x + 12, y + 12, c, 1.5);
      r.line(x + 12, y + 4, x + 4, y + 12, c, 1.5);
      break;
    case 'trash':
      r.fillRect(x + 2, y + 3, 12, 1.5, c);
      r.fillRect(x + 6, y + 1, 4, 1.5, c);
      r.strokeRect(x + 3.5, y + 5, 9, 10, c, 1.5);
      r.fillRect(x + 7.25, y + 7, 1.5, 6, c);
      break;
    case 'page':
      r.strokeRect(x + 3, y + 1.5, 10, 13, c, 1);
      r.fillRect(x + 5, y + 5, 6, 1, c);
      r.fillRect(x + 5, y + 8, 6, 1, c);
      r.fillRect(x + 5, y + 11, 4, 1, c);
      break;
    case 'sidebar':
      r.strokeRect(x + 1.5, y + 2.5, 13, 11, c, 1.5);
      r.fillRect(x + 5.5, y + 2.5, 1.5, 11, c);
      break;
    case 'check':
      r.line(x + 3, y + 8, x + 6.5, y + 11.5, c, 2);
      r.line(x + 6.5, y + 11.5, x + 13, y + 4.5, c, 2);
      break;
    case 'bold':
      r.fillRect(x + 4, y + 2, 2.5, 12, c);
      r.strokeRect(x + 4, y + 2, 7, 6, c, 2);
      r.strokeRect(x + 4, y + 7, 8, 7, c, 2);
      break;
    case 'list':
      for (let i = 0; i < 3; i++) {
        r.fillRect(x + 1, y + 3 + i * 4.5, 2.5, 2.5, c);
        r.fillRect(x + 6, y + 3.5 + i * 4.5, 9, 1.5, c);
      }
      break;
    case 'task':
      r.strokeRect(x + 1.5, y + 1.5, 13, 13, c, 1.5);
      r.line(x + 4.5, y + 8, x + 7, y + 10.5, c, 1.5);
      r.line(x + 7, y + 10.5, x + 11.5, y + 5.5, c, 1.5);
      break;
    case 'table':
      r.strokeRect(x + 1.5, y + 2.5, 13, 11, c, 1.5);
      r.fillRect(x + 1.5, y + 6, 13, 1, c);
      r.fillRect(x + 1.5, y + 9.5, 13, 1, c);
      r.fillRect(x + 7.5, y + 2.5, 1, 11, c);
      break;
    case 'indent':
      r.fillRect(x + 1, y + 2, 14, 1.5, c);
      r.fillRect(x + 7, y + 6, 8, 1.5, c);
      r.fillRect(x + 7, y + 10, 8, 1.5, c);
      r.fillRect(x + 1, y + 13, 14, 1.5, c);
      r.line(x + 1.5, y + 5.5, x + 4.5, y + 8.5, c, 1.5);
      r.line(x + 4.5, y + 8.5, x + 1.5, y + 11.5, c, 1.5);
      break;
    case 'outdent':
      r.fillRect(x + 1, y + 2, 14, 1.5, c);
      r.fillRect(x + 7, y + 6, 8, 1.5, c);
      r.fillRect(x + 7, y + 10, 8, 1.5, c);
      r.fillRect(x + 1, y + 13, 14, 1.5, c);
      r.line(x + 4.5, y + 5.5, x + 1.5, y + 8.5, c, 1.5);
      r.line(x + 1.5, y + 8.5, x + 4.5, y + 11.5, c, 1.5);
      break;
    case 'keyboard':
      r.strokeRect(x + 1, y + 4, 14, 9, c, 1.5);
      for (let i = 0; i < 4; i++) r.fillRect(x + 3 + i * 3, y + 6.5, 1.5, 1.5, c);
      r.fillRect(x + 4.5, y + 9.5, 7, 1.5, c);
      break;
    case 'image':
      r.strokeRect(x + 1.5, y + 2.5, 13, 11, c, 1.5);
      r.line(x + 3, y + 12, x + 7, y + 7, c, 1.5);
      r.line(x + 7, y + 7, x + 10, y + 10, c, 1.5);
      r.fillRect(x + 10, y + 5, 2.5, 2.5, c);
      break;
    case 'restore':
      r.line(x + 3, y + 8, x + 8, y + 3, c, 1.5);
      r.line(x + 8, y + 3, x + 13, y + 8, c, 1.5);
      r.fillRect(x + 7.25, y + 4, 1.5, 10, c);
      break;
  }
}

/** Quadratischer Icon-Button 28×28 (bzw. size), Hover-Hintergrund */
export function iconButton(r: Renderer, th: Theme, name: IconName, x: number, y: number, hover: boolean, active = false, size = 28): void {
  if (active) r.fillRect(x, y, size, size, th.bgSelected);
  else if (hover) r.fillRect(x, y, size, size, th.bgHover);
  icon(r, name, x + (size - 16) / 2, y + (size - 16) / 2, hover || active ? th.text : th.textMuted);
}

/** Text-Button mit Hairline-Rahmen (primary = Akzent-Fläche) */
export function textButton(r: Renderer, th: Theme, str: string, x: number, y: number, w: number, h: number, hover: boolean, primary = false, danger = false): void {
  if (primary) {
    r.fillRect(x, y, w, h, danger ? th.danger : th.accent);
    if (hover) r.strokeRect(x - 2, y - 2, w + 4, h + 4, danger ? th.danger : th.accent, 1);
  } else {
    r.fillRect(x, y, w, h, hover ? th.bgHover : th.bgElevated);
    r.strokeRect(x, y, w, h, hover ? th.textFaint : th.lineStrong, 1);
  }
  const f = fonts.ui;
  const tw = r.measure(str, f);
  r.text(str, Math.round(x + (w - tw) / 2), baseline(r, f, y, h), f, primary ? th.accentText : danger ? th.danger : th.text);
}

export function textButtonWidth(r: Renderer, str: string): number {
  return Math.ceil(r.measure(str, fonts.ui)) + 24;
}

/** Text mit hervorgehobenen Bereichen (\u0001…\u0002) – für Such-Snippets */
export function snippet(r: Renderer, th: Theme, s: string, x: number, y: number, maxW: number, font: FontSpec, color: Color): void {
  let cx = x;
  let hl = false;
  let i = 0;
  const end = x + maxW;
  while (i < s.length && cx < end) {
    let j = i;
    while (j < s.length && s.charCodeAt(j) !== 1 && s.charCodeAt(j) !== 2) j++;
    if (j > i) {
      const part = fit(r, s.slice(i, j), font, end - cx);
      const w = r.measure(part, font);
      if (hl) r.fillRect(cx, y - font.size, w, font.size + 4, th.searchHit);
      r.text(part, cx, y, font, hl ? th.text : color);
      cx += w;
      if (part.endsWith('…') && part.length <= j - i) break;
    }
    if (j < s.length) hl = s.charCodeAt(j) === 1;
    i = j + 1;
  }
}
