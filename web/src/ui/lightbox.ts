/**
 * Image lightbox: full-screen overlay on the canvas, image fitted into the viewport (never scaled
 * up beyond its natural size), hairline border + hard offset shadow, alt text as caption.
 * Click outside the image, the close button or Esc closes it.
 *
 * Integration: the lightbox is a `Menu` subclass, so it runs through the host's existing menu
 * overlay (`host.openMenu(lb)`): drawn on top of everything with the full canvas size, gets the
 * keys (Esc) and stays open on pointer-down (contains() covers the whole screen).
 */
import type { ImageHandle, Renderer } from '../contracts';
import { invalidate } from '../core/scheduler';
import { baseline, fit, icon, label, type IconName } from './draw';
import type { Key } from './input';
import { Menu } from './menu';
import { fonts, layout, withAlpha, type Theme } from './theme';
import type { UI, UIEvent } from './ui';

const MARGIN = 48;
const MARGIN_MOBILE = 12;
const BTN = 36;
const CAPTION_H = 32;

/** Fits (iw, ih) into (maxW, maxH) without scaling up */
export function fitRect(iw: number, ih: number, maxW: number, maxH: number): { w: number; h: number } {
  if (iw <= 0 || ih <= 0 || maxW <= 0 || maxH <= 0) return { w: 0, h: 0 };
  const s = Math.min(1, maxW / iw, maxH / ih);
  return { w: Math.max(1, Math.round(iw * s)), h: Math.max(1, Math.round(ih * s)) };
}

type LbArg = 'bg' | 'img' | 'close' | 'open';

export class Lightbox extends Menu {
  /** last drawn image rectangle (screen) */
  ix = 0;
  iy = 0;
  iw = 0;
  ih = 0;

  constructor(public readonly img: ImageHandle, public readonly url: string, public readonly alt: string) {
    super([], 0, 0);
  }

  override draw(r: Renderer, ui: UI, th: Theme, vw: number, vh: number): void {
    const small = vw < layout.mobileBreakpoint;
    const m = small ? MARGIN_MOBILE : MARGIN;
    // scrim over everything (also catches all pointer events)
    r.fillRect(0, 0, vw, vh, withAlpha(th.bg, 0.94));
    ui.hit(0, 0, vw, vh, this, 'bg', 'zoom-out');

    const capH = this.alt ? CAPTION_H : 0;
    const top = m + (small ? BTN + 8 : 0);
    const maxW = vw - m * 2;
    const maxH = vh - top - m - capH;
    const img = this.img;
    let w: number;
    let h: number;
    if (img.ready && img.width > 0) {
      const f = fitRect(img.width, img.height, maxW, maxH);
      w = f.w;
      h = f.h;
    } else {
      w = Math.min(maxW, 320);
      h = Math.min(maxH, 180);
    }
    const x = Math.round((vw - w) / 2);
    const y = Math.round(top + (maxH - h) / 2);
    this.ix = x; this.iy = y; this.iw = w; this.ih = h;
    const o = layout.overlayShadowOffset;
    r.fillRect(x + o, y + o, w, h, th.shadow);
    if (img.ready && img.width > 0) {
      r.fillRect(x, y, w, h, th.bgElevated);
      r.image(img, x, y, w, h);
    } else {
      r.fillRect(x, y, w, h, th.codeBg);
      const lbl = img.failed ? 'IMAGE NOT FOUND' : 'IMAGE LOADING…';
      const lw = r.measure(lbl, fonts.uiLabel);
      r.text(lbl, x + (w - lw) / 2, y + h / 2 + 4, fonts.uiLabel, img.failed ? th.danger : th.textFaint);
    }
    r.strokeRect(x, y, w, h, th.lineStrong, 1);
    ui.hit(x, y, w, h, this, 'img', 'default');

    // caption
    if (this.alt) {
      const t = fit(r, this.alt, fonts.ui, Math.max(40, maxW));
      const tw = r.measure(t, fonts.ui);
      r.text(t, Math.round((vw - tw) / 2), baseline(r, fonts.ui, y + h + 8, CAPTION_H - 8), fonts.ui, th.textMuted);
    }

    // buttons top right: open original, close (square panel, hard shadow)
    const bx = vw - m - BTN * 2 - 1;
    const by = small ? m : Math.max(8, m - BTN - 4);
    r.fillRect(bx + o, by + o, BTN * 2 + 1, BTN, th.shadow);
    r.fillRect(bx, by, BTN * 2 + 1, BTN, th.bgElevated);
    r.strokeRect(bx, by, BTN * 2 + 1, BTN, th.lineStrong, 1);
    this.button(r, ui, th, 'open', 'download', bx, by);
    r.fillRect(bx + BTN, by + 6, 1, BTN - 12, th.line);
    this.button(r, ui, th, 'close', 'close', bx + BTN + 1, by);
    if (!small) label(r, 'Esc', bx - 36, baseline(r, fonts.uiLabel, by, BTN), th.textFaint);
  }

  private button(r: Renderer, ui: UI, th: Theme, arg: LbArg, name: IconName, x: number, y: number): void {
    const hov = ui.isHover(this, arg);
    if (hov) r.fillRect(x + 1, y + 1, BTN - 2, BTN - 2, th.bgHover);
    icon(r, name, x + (BTN - 16) / 2, y + (BTN - 16) / 2, hov ? th.text : th.textMuted);
    ui.hit(x, y, BTN, BTN, this, arg, 'pointer');
  }

  override ev(e: UIEvent, arg: unknown): boolean {
    if (e.type !== 'click') return true; // swallow everything (wheel, hover, down…) while open
    switch (arg as LbArg) {
      case 'bg':
      case 'close':
        this.close();
        break;
      case 'open':
        if (/^https?:|^\//.test(this.url)) window.open(this.url, '_blank', 'noopener');
        break;
      case 'img':
        break;
    }
    invalidate();
    return true;
  }

  override onKey(k: Key): boolean {
    if (k.key === 'Escape' || k.key === 'Enter' || k.key === ' ') this.close();
    return true; // modal: swallow all keys
  }

  /** covers the whole screen: the host must not close it on pointer-down */
  override contains(): boolean {
    return true;
  }
}
