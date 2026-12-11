/**
 * Image bar: small square floating bar on a hovered/selected image – alignment left / center /
 * right and "open in lightbox". Same look as the formatting toolbar (hard offset shadow, hairlines).
 */
import type { Color, Renderer } from '../../contracts';
import type { ImageAlign } from '../../core/md/image';
import { icon, panel } from '../draw';
import type { Theme } from '../theme';
import type { Handler, UI, UIEvent } from '../ui';

export interface ImageBarApi {
  /** current alignment of the image */
  align(): ImageAlign;
  setAlign(a: ImageAlign): void;
  /** open the lightbox */
  open(): void;
  /** alignment buttons active (not read-only) */
  editable(): boolean;
}

export type ImageBarId = ImageAlign | 'open';

const H = 36;
const BTN = 28;
const PAD = 4;
const ALIGNS: ImageAlign[] = ['left', 'center', 'right'];

/** 16×16 alignment icon: image block (filled) + text lines, from primitives */
export function drawAlignIcon(r: Renderer, a: ImageAlign, x: number, y: number, c: Color): void {
  x = Math.round(x);
  y = Math.round(y);
  const bw = 8;
  const bx = a === 'left' ? x + 1 : a === 'center' ? x + 4 : x + 7;
  r.fillRect(x + 1, y + 2, 14, 1.5, c);
  r.strokeRect(bx, y + 5, bw, 6, c, 1.5);
  r.fillRect(x + 1, y + 12.5, 14, 1.5, c);
}

export class ImageBar implements Handler {
  x = 0;
  y = 0;
  w = 0;
  h = H;

  constructor(private api: ImageBarApi) {}

  /** width of the bar */
  width(): number {
    return PAD * 2 + (this.api.editable() ? ALIGNS.length * BTN + 1 : 0) + BTN;
  }

  /**
   * Draw for the image rectangle (screen): inside the top-right corner if it fits, otherwise
   * above the image (below it when there is no room above).
   */
  draw(ui: UI, th: Theme, r: Renderer, img: { x: number; y: number; w: number; h: number }, vx: number, vy: number, vw: number, vh: number): void {
    const edit = this.api.editable();
    this.w = this.width();
    let x: number;
    let y: number;
    if (img.w >= this.w + 16 && img.h >= H + 16) {
      x = img.x + img.w - this.w - 8;
      // sticks to the top edge of the viewport when the image is partly scrolled out
      y = Math.min(Math.max(img.y + 8, vy + 8), img.y + img.h - H - 8);
    } else {
      x = img.x + img.w - this.w;
      y = img.y - H - 6;
      if (y < vy + 4) y = img.y + img.h + 6;
    }
    x = Math.round(Math.max(vx + 8, Math.min(vx + vw - this.w - 8, x)));
    y = Math.round(Math.min(y, vy + vh - H - 8));
    this.x = x;
    this.y = y;
    panel(r, th, x, y, this.w, H);
    ui.hit(x, y, this.w, H, this, null, 'default');
    let bx = x + PAD;
    const by = y + (H - BTN) / 2;
    if (edit) {
      const cur = this.api.align();
      for (const a of ALIGNS) {
        const hover = ui.isHover(this, a);
        const on = a === cur;
        if (on) r.fillRect(bx, by, BTN, BTN, th.bgSelected);
        else if (hover) r.fillRect(bx, by, BTN, BTN, th.bgHover);
        if (on) r.fillRect(bx, by + BTN - 2, BTN, 2, th.accent);
        drawAlignIcon(r, a, bx + (BTN - 16) / 2, by + (BTN - 16) / 2, on ? th.accent : hover ? th.text : th.textMuted);
        ui.hit(bx, by, BTN, BTN, this, a, 'pointer');
        bx += BTN;
      }
      r.fillRect(bx, y + 8, 1, H - 16, th.line);
      bx += 1;
    }
    const hov = ui.isHover(this, 'open');
    if (hov) r.fillRect(bx, by, BTN, BTN, th.bgHover);
    icon(r, 'zoomIn', bx + (BTN - 16) / 2, by + (BTN - 16) / 2, hov ? th.text : th.textMuted);
    ui.hit(bx, by, BTN, BTN, this, 'open', 'pointer');
  }

  contains(x: number, y: number): boolean {
    return x >= this.x && y >= this.y && x < this.x + this.w && y < this.y + this.h;
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type === 'wheel') return false; // do not swallow scrolling
    if (e.type === 'click' && arg) {
      if (arg === 'open') this.api.open();
      else if (this.api.editable()) this.api.setAlign(arg as ImageAlign);
    }
    return true;
  }
}
