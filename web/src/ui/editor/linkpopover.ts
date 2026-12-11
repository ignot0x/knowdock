/**
 * Link popover: appears when hovering a link, shows the URL and offers "Edit"
 * (change the URL or remove the link). Clicking the URL opens it.
 */
import type { Renderer } from '../../contracts';
import { invalidate } from '../../core/scheduler';
import { baseline, fit, panel } from '../draw';
import type { Input } from '../input';
import { TextField } from '../textfield';
import { fonts, type Theme } from '../theme';
import type { Handler, UI, UIEvent } from '../ui';

export interface LinkInfo {
  /** absolute line */
  line: number;
  /** source column inside the link */
  col: number;
  href: string;
  wiki: boolean;
  /** screen rectangle of the visible link text */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LinkHost {
  open(info: LinkInfo): void;
  /** set the URL (empty = remove link) */
  setUrl(info: LinkInfo, url: string): void;
  /** focus back into the editor */
  focusEditor(): void;
}

const H = 36;
const MAXW = 420;

export class LinkPopover implements Handler {
  info: LinkInfo | null = null;
  editing = false;
  private field: TextField;
  private x = 0;
  private y = 0;
  private w = 0;
  private h = H;

  constructor(private r: Renderer, input: Input, private host: LinkHost) {
    this.field = new TextField(r, input, {
      font: fonts.ui,
      placeholder: 'https://…',
      onSubmit: (v) => this.apply(v),
      onCancel: () => this.stopEdit(true),
      onBlur: () => this.stopEdit(false),
    });
  }

  show(info: LinkInfo): void {
    if (this.editing) return;
    if (!this.info || this.info.line !== info.line || this.info.col !== info.col || this.info.href !== info.href) {
      this.info = info;
      invalidate();
    } else {
      this.info = info;
    }
  }

  hide(): void {
    if (this.editing) return;
    if (this.info) {
      this.info = null;
      invalidate();
    }
  }

  /** Is the pointer over the popover? (so it does not vanish when moving over from the link) */
  pointerOver(ui: UI): boolean {
    return this.info !== null && ui.pointerInside && ui.px >= this.x && ui.py >= this.y && ui.px < this.x + this.w && ui.py < this.y + this.h;
  }

  /** Start edit mode (also for "Ctrl+K" with a selection) */
  edit(info: LinkInfo): void {
    this.info = info;
    this.editing = true;
    this.field.set(info.href);
    this.field.focus(true);
    invalidate();
  }

  private apply(v: string): void {
    const info = this.info;
    this.editing = false;
    this.info = null;
    this.field.blur();
    if (info) this.host.setUrl(info, v);
    this.host.focusEditor();
    invalidate();
  }

  private stopEdit(refocus: boolean): void {
    if (!this.editing) return;
    this.editing = false;
    if (refocus) this.host.focusEditor();
    invalidate();
  }

  draw(ui: UI, th: Theme, vx: number, vy: number, vw: number, vh: number, canEdit: boolean): void {
    const info = this.info;
    if (!info) return;
    const r = this.r;
    const url = info.href || (info.wiki ? 'Page' : '—');
    const btnW = canEdit ? 96 : 0;
    const urlW = Math.min(MAXW - btnW - 24, Math.max(120, Math.ceil(r.measure(url, fonts.ui))));
    this.w = urlW + btnW + 24;
    this.h = H;
    let x = Math.round(Math.max(vx + 8, Math.min(vx + vw - this.w - 8, info.x)));
    let y = Math.round(info.y + info.h + 6);
    if (y + H > vy + vh - 4) y = Math.round(Math.max(vy + 4, info.y - H - 6));
    this.x = x;
    this.y = y;
    panel(r, th, x, y, this.w, H);
    if (this.editing) {
      this.field.draw(ui, th, x + 12, y + 8, this.w - 24, th.text, th.textFaint);
      return;
    }
    const hov = ui.isHover(this, 'url');
    r.text(fit(r, url, fonts.ui, urlW), x + 12, baseline(r, fonts.ui, y, H), fonts.ui, hov ? th.accent : th.textMuted);
    ui.hit(x + 4, y, urlW + 16, H, this, 'url', 'pointer');
    if (canEdit) {
      const bx = x + urlW + 20;
      const bh = ui.isHover(this, 'edit');
      if (bh) r.fillRect(bx, y + 4, btnW - 8, H - 8, th.bgHover);
      r.strokeRect(bx, y + 4, btnW - 8, H - 8, bh ? th.textFaint : th.lineStrong, 1);
      r.text('Edit', bx + 10, baseline(r, fonts.ui, y, H), fonts.ui, th.text);
      ui.hit(bx, y + 4, btnW - 8, H - 8, this, 'edit', 'pointer');
    }
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type === 'wheel') return false; // do not swallow scrolling
    if (e.type !== 'click') return true;
    const info = this.info;
    if (!info) return true;
    if (arg === 'url') this.host.open(info);
    else if (arg === 'edit') this.edit(info);
    return true;
  }
}
