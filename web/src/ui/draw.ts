/** Drawing helpers: panels with hard shadow, labels, icons from primitives, text truncation. */
import type { Color, FontSpec, Renderer } from '../contracts';
import { fonts, layout, type Theme } from './theme';

/** Baseline for vertically centered text in [y, y+h] */
export function baseline(r: Renderer, font: FontSpec, y: number, h: number): number {
  const m = r.fontMetrics(font);
  return Math.round(y + (h - (m.ascent + m.descent)) / 2 + m.ascent);
}

/** Overlay panel: hard offset shadow, hairline border */
export function panel(r: Renderer, th: Theme, x: number, y: number, w: number, h: number): void {
  const o = layout.overlayShadowOffset;
  r.fillRect(x + o, y + o, w, h, th.shadow);
  r.fillRect(x, y, w, h, th.bgElevated);
  r.strokeRect(x, y, w, h, th.lineStrong, 1);
}

// ---------------------------------------------------------------- Text truncation (cached)

const fitCache = new Map<string, string>();

/** Truncates str with “…” to maxW (result cached, no allocation on a hit except for the key). */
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
  // no half surrogate pair
  let cut = lo;
  const c = str.charCodeAt(cut - 1);
  if (c >= 0xd800 && c <= 0xdbff) cut--;
  const res = cut > 0 ? str.slice(0, cut).trimEnd() + '…' : '…';
  if (fitCache.size > 4000) fitCache.clear();
  fitCache.set(key, res);
  return res;
}

const upperCache = new Map<string, string>();
/** Monospace uppercase label (metadata) */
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

// ---------------------------------------------------------------- Icons (square, from lines/rectangles)

export type IconName =
  | 'plus' | 'dots' | 'chevronRight' | 'chevronDown' | 'search' | 'graph' | 'theme' | 'menu' | 'close'
  | 'trash' | 'page' | 'sidebar' | 'check' | 'up' | 'down' | 'bold' | 'list' | 'task' | 'table' | 'indent'
  | 'outdent' | 'keyboard' | 'image' | 'restore' | 'zoomIn' | 'zoomOut'
  | 'share' | 'settings' | 'lock' | 'key' | 'user' | 'shield' | 'copy' | 'width' | 'logout' | 'mail' | 'download' | 'markdown';

/** Draws a 16×16 icon with its top-left corner at (x, y). */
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
    case 'share':
      r.line(x + 5, y + 7.5, x + 11, y + 3.5, c, 1);
      r.line(x + 5, y + 8.5, x + 11, y + 12.5, c, 1);
      r.fillRect(x + 10.5, y + 1, 4, 4, c);
      r.fillRect(x + 10.5, y + 11, 4, 4, c);
      r.fillRect(x + 1.5, y + 6, 4, 4, c);
      break;
    case 'settings':
      r.strokeRect(x + 5, y + 5, 6, 6, c, 1.5);
      r.fillRect(x + 7, y + 1, 2, 3, c);
      r.fillRect(x + 7, y + 12, 2, 3, c);
      r.fillRect(x + 1, y + 7, 3, 2, c);
      r.fillRect(x + 12, y + 7, 3, 2, c);
      r.fillRect(x + 2.5, y + 2.5, 2, 2, c);
      r.fillRect(x + 11.5, y + 2.5, 2, 2, c);
      r.fillRect(x + 2.5, y + 11.5, 2, 2, c);
      r.fillRect(x + 11.5, y + 11.5, 2, 2, c);
      break;
    case 'lock':
      r.strokeRect(x + 5.25, y + 2, 5.5, 6, c, 1.5);
      r.fillRect(x + 3, y + 7, 10, 7.5, c);
      break;
    case 'key':
      r.strokeRect(x + 1.5, y + 4.5, 5.5, 7, c, 1.5);
      r.fillRect(x + 7, y + 7.25, 7.5, 1.5, c);
      r.fillRect(x + 10.5, y + 8.75, 1.5, 2.5, c);
      r.fillRect(x + 13, y + 8.75, 1.5, 2, c);
      break;
    case 'user':
      r.strokeRect(x + 5.25, y + 1.5, 5.5, 5.5, c, 1.5);
      r.fillRect(x + 3, y + 9.5, 10, 1.5, c);
      r.fillRect(x + 2, y + 11, 12, 3.5, c);
      break;
    case 'shield':
      r.fillRect(x + 2.5, y + 1.5, 11, 1.5, c);
      r.fillRect(x + 2.5, y + 3, 11, 5, c);
      r.fillRect(x + 4.5, y + 8, 7, 2.5, c);
      r.fillRect(x + 6.5, y + 10.5, 3, 2, c);
      r.fillRect(x + 7.25, y + 12.5, 1.5, 2, c);
      break;
    case 'copy':
      r.line(x + 2.5, y + 11.5, x + 2.5, y + 2.5, c, 1.5);
      r.line(x + 2.5, y + 2.5, x + 11, y + 2.5, c, 1.5);
      r.strokeRect(x + 5.5, y + 5.5, 8.5, 8.5, c, 1.5);
      break;
    case 'width':
      r.strokeRect(x + 1.5, y + 3.5, 13, 9, c, 1.5);
      r.fillRect(x + 4.5, y + 7.25, 7, 1.5, c);
      r.fillRect(x + 4.5, y + 5.5, 1.5, 5, c);
      r.fillRect(x + 10, y + 5.5, 1.5, 5, c);
      break;
    case 'logout':
      r.line(x + 9, y + 2.5, x + 3, y + 2.5, c, 1.5);
      r.line(x + 3, y + 2.5, x + 3, y + 13.5, c, 1.5);
      r.line(x + 3, y + 13.5, x + 9, y + 13.5, c, 1.5);
      r.fillRect(x + 7, y + 7.25, 7, 1.5, c);
      r.fillRect(x + 11, y + 5, 1.5, 6, c);
      break;
    case 'mail':
      r.strokeRect(x + 1.5, y + 3.5, 13, 9, c, 1.5);
      r.line(x + 1.5, y + 3.5, x + 8, y + 8.5, c, 1);
      r.line(x + 8, y + 8.5, x + 14.5, y + 3.5, c, 1);
      break;
    case 'download':
      r.fillRect(x + 7, y + 1.5, 2, 8, c);
      r.fillRect(x + 4.5, y + 7, 7, 1.5, c);
      r.fillRect(x + 5.5, y + 8.5, 5, 1.5, c);
      r.fillRect(x + 3, y + 12.5, 10, 1.5, c);
      break;
    case 'markdown':
      // "M" with a down arrow (Markdown mark), square, from rects and lines
      r.fillRect(x + 1, y + 3, 1.5, 10, c);
      r.fillRect(x + 7.5, y + 3, 1.5, 10, c);
      r.line(x + 1.75, y + 3.5, x + 5, y + 9.5, c, 1.5);
      r.line(x + 5, y + 9.5, x + 8.25, y + 3.5, c, 1.5);
      r.fillRect(x + 12.25, y + 3, 1.5, 7, c);
      r.line(x + 10.5, y + 8.5, x + 13, y + 11.5, c, 1.5);
      r.line(x + 13, y + 11.5, x + 15.5, y + 8.5, c, 1.5);
      break;
  }
}

/** Chevron rotated around its center: 0 = right, π/2 = down (for expand/collapse) */
export function chevron(r: Renderer, x: number, y: number, angle: number, c: Color): void {
  const cs = Math.cos(angle);
  const sn = Math.sin(angle);
  const px = (dx: number, dy: number): [number, number] => [x + 8 + dx * cs - dy * sn, y + 8 + dx * sn + dy * cs];
  const a = px(-2, -4);
  const b = px(2, 0);
  const d = px(-2, 4);
  r.line(a[0], a[1], b[0], b[1], c, 1.5);
  r.line(b[0], b[1], d[0], d[1], c, 1.5);
}

/** Square icon button 28×28 (or size), hover background */
export function iconButton(r: Renderer, th: Theme, name: IconName, x: number, y: number, hover: boolean, active = false, size = 28): void {
  if (active) r.fillRect(x, y, size, size, th.bgSelected);
  else if (hover) r.fillRect(x, y, size, size, th.bgHover);
  icon(r, name, x + (size - 16) / 2, y + (size - 16) / 2, hover || active ? th.text : th.textMuted);
}

/**
 * Text button with hairline border (primary = accent fill) and hard offset shadow.
 * When pressed, the face moves 1 px into the shadow.
 */
export function textButton(r: Renderer, th: Theme, str: string, x: number, y: number, w: number, h: number, hover: boolean, primary = false, danger = false, pressed = false): void {
  const o = pressed ? 1 : 2;
  const px = x + (pressed ? 1 : 0);
  const py = y + (pressed ? 1 : 0);
  r.fillRect(px + o, py + o, w, h, th.shadow);
  if (primary) {
    r.fillRect(px, py, w, h, danger ? th.danger : th.accent);
    if (hover && !pressed) r.strokeRect(px - 2, py - 2, w + 4, h + 4, danger ? th.danger : th.accent, 1);
  } else {
    r.fillRect(px, py, w, h, hover ? th.bgHover : th.bgElevated);
    r.strokeRect(px, py, w, h, hover ? th.textFaint : th.lineStrong, 1);
  }
  const f = fonts.ui;
  const tw = r.measure(str, f);
  r.text(str, Math.round(px + (w - tw) / 2), baseline(r, f, py, h), f, primary ? th.accentText : danger ? th.danger : th.text);
}

export function textButtonWidth(r: Renderer, str: string): number {
  return Math.ceil(r.measure(str, fonts.ui)) + 24;
}

/** Text with highlighted ranges (\u0001…\u0002) – for search snippets */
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
