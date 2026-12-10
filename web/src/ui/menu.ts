/** Listen-Menü (Kontextmenü, Slash-Menü, Autocomplete, „⋯“-Menü). Eckig, harter Schatten. */
import type { Renderer } from '../contracts';
import { invalidate } from '../core/scheduler';
import { baseline, fit, icon, label, panel, type IconName } from './draw';
import type { Key } from './input';
import { fonts, layout, type Theme } from './theme';
import type { Handler, UI, UIEvent } from './ui';

export interface MenuItem {
  label: string;
  hint?: string;
  icon?: IconName;
  /** Emoji/Zeichen statt Icon */
  glyph?: string;
  danger?: boolean;
  /** Abschnitts-Überschrift (nicht wählbar) */
  header?: boolean;
  /** Fuzzy-Treffer-Indizes im Label */
  matches?: number[];
  action?: () => void;
}

export class Menu implements Handler {
  items: MenuItem[] = [];
  sel = 0;
  /** Editor bekommt weiterhin Tastatureingaben (Slash/Autocomplete) */
  passthrough = false;
  onClose: (() => void) | null = null;
  title = '';
  private x = 0;
  private y = 0;
  /** Anker unterhalb dieser Höhe (für Platzierung über dem Anker, wenn unten kein Platz) */
  private anchorH = 0;
  private rx = 0;
  private ry = 0;
  private rw = 0;
  private rh = 0;
  private scroll = 0;
  minWidth = 200;
  touch = false;

  constructor(items: MenuItem[], x: number, y: number, anchorH = 0) {
    this.setItems(items);
    this.x = x;
    this.y = y;
    this.anchorH = anchorH;
  }

  /** Ankerpunkt (Klick-/Caret-Position) – Ursprung des Scale-Effekts beim Einblenden */
  get ax(): number { return this.x; }
  get ay(): number { return this.y; }

  setItems(items: MenuItem[]): void {
    this.items = items;
    this.sel = this.firstSelectable(0, 1);
    this.scroll = 0;
    invalidate();
  }

  moveTo(x: number, y: number, anchorH = 0): void {
    this.x = x;
    this.y = y;
    this.anchorH = anchorH;
  }

  private firstSelectable(from: number, dir: number): number {
    const n = this.items.length;
    for (let k = 0; k < n; k++) {
      const i = (((from + k * dir) % n) + n) % n;
      if (!this.items[i].header) return i;
    }
    return -1;
  }

  onKey(k: Key): boolean {
    if (k.key === 'ArrowDown') { this.sel = this.firstSelectable(this.sel + 1, 1); this.ensureVisible(); return true; }
    if (k.key === 'ArrowUp') { this.sel = this.firstSelectable(this.sel - 1, -1); this.ensureVisible(); return true; }
    if (k.key === 'Enter' || (k.key === 'Tab' && this.passthrough)) { this.choose(this.sel); return true; }
    if (k.key === 'Escape') { this.close(); return true; }
    return !this.passthrough && !k.mod;
  }

  choose(i: number): void {
    const it = this.items[i];
    if (!it || it.header) return;
    this.close();
    it.action?.();
  }

  close(): void {
    const c = this.onClose;
    this.onClose = null;
    c?.();
    invalidate();
  }

  private rowH(): number {
    return this.touch ? layout.touchRowHeight : 30;
  }

  private ensureVisible(): void {
    const rh = this.rowH();
    const vis = Math.floor((this.rh - 8) / rh);
    if (this.sel < this.scroll) this.scroll = this.sel;
    if (this.sel >= this.scroll + vis) this.scroll = this.sel - vis + 1;
  }

  draw(r: Renderer, ui: UI, th: Theme, vw: number, vh: number): void {
    const rh = this.rowH();
    const hdrH = this.title ? 26 : 0;
    let w = this.minWidth;
    for (const it of this.items) {
      const lw = r.measure(it.label, fonts.ui) + (it.hint ? r.measure(it.hint, fonts.uiLabel) + 24 : 0) + 56;
      if (lw > w) w = lw;
    }
    w = Math.min(Math.ceil(w), 360, vw - 16);
    const maxRows = Math.max(3, Math.min(this.items.length, Math.floor((vh * 0.6) / rh), 12));
    const h = maxRows * rh + 8 + hdrH;
    let x = Math.min(this.x, vw - w - 8);
    let y = this.y + this.anchorH;
    if (y + h > vh - 8) y = this.anchorH ? this.y - h - 4 : vh - h - 8;
    x = Math.max(8, x);
    y = Math.max(8, y);
    this.rx = x; this.ry = y; this.rw = w; this.rh = h;
    if (this.sel >= 0) this.ensureVisible();
    panel(r, th, x, y, w, h);
    ui.hit(x, y, w, h, this, -1);
    if (this.title) label(r, this.title, x + 12, y + 18, th.textFaint);
    ui.pushClip(x, y + 4 + hdrH, w, h - 8 - hdrH);
    for (let i = this.scroll; i < this.items.length && i < this.scroll + maxRows; i++) {
      const it = this.items[i];
      const iy = y + 4 + hdrH + (i - this.scroll) * rh;
      if (it.header) {
        label(r, it.label, x + 12, baseline(r, fonts.uiLabel, iy, rh) + 2, th.textFaint);
        continue;
      }
      const hover = ui.isHover(this, i);
      if (i === this.sel || hover) {
        r.fillRect(x + 1, iy, w - 2, rh, i === this.sel ? th.bgSelected : th.bgHover);
        if (i === this.sel) r.fillRect(x + 1, iy, 2, rh, th.accent);
      }
      const col = it.danger ? th.danger : th.text;
      let tx = x + 12;
      if (it.icon) { icon(r, it.icon, tx, iy + (rh - 16) / 2, it.danger ? th.danger : th.textMuted); tx += 24; }
      else if (it.glyph) { r.text(it.glyph, tx, baseline(r, fonts.ui, iy, rh), fonts.ui, th.textMuted); tx += 24; }
      const hintW = it.hint ? r.measure(it.hint, fonts.uiLabel) + 16 : 0;
      const lbl = fit(r, it.label, fonts.ui, x + w - tx - 12 - hintW);
      const by = baseline(r, fonts.ui, iy, rh);
      if (it.matches && it.matches.length && lbl === it.label) {
        const cp = r.caretPositions(lbl, fonts.ui);
        for (const m of it.matches) if (m < lbl.length) r.fillRect(tx + cp[m], by + 3, cp[m + 1] - cp[m], 2, th.accent);
      }
      r.text(lbl, tx, by, fonts.ui, col);
      if (it.hint) label(r, it.hint, x + w - 12 - (hintW - 16), by, th.textFaint);
      ui.hit(x, iy, w, rh, this, i, 'pointer');
    }
    ui.popClip();
  }

  ev(e: UIEvent, arg: unknown): boolean {
    const i = arg as number;
    if (e.type === 'wheel') {
      const rh = this.rowH();
      const vis = Math.floor((this.rh - 8) / rh);
      this.scroll = Math.max(0, Math.min(this.items.length - vis, this.scroll + Math.sign(e.dy)));
      return true;
    }
    if (i < 0) return true;
    if (e.type === 'click') this.choose(i);
    return true;
  }

  contains(x: number, y: number): boolean {
    return x >= this.rx && y >= this.ry && x < this.rx + this.rw && y < this.ry + this.rh;
  }
}
