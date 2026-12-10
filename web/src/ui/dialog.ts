/** Modale Dialoge (Konflikt, Bestätigung, Eingabe) und Toasts. */
import type { Renderer } from '../contracts';
import { invalidate, sched, type Animator } from '../core/scheduler';
import { clamp01, ease, reducedMotion } from './anim';
import { baseline, label, panel, textButton, textButtonWidth } from './draw';
import type { Input, Key } from './input';
import { OverlayFx } from './overlay';
import { TextField } from './textfield';
import { fonts, fontsX, withAlpha, type Theme } from './theme';
import type { Handler, UI, UIEvent } from './ui';

export interface DialogButton {
  label: string;
  primary?: boolean;
  danger?: boolean;
  action: () => void;
}

export interface DialogOpts {
  title: string;
  message?: string;
  /** Eingabefeld */
  field?: { value: string; placeholder?: string };
  buttons: DialogButton[];
  /** Escape/Klick daneben */
  onCancel?: () => void;
  /** Schnellauswahl (z.B. Emojis) */
  chips?: string[];
  onChip?: (c: string) => void;
}

export class Dialog implements Handler {
  field: TextField | null = null;
  onClose: (() => void) | null = null;
  private lines: string[] = [];
  private linesW = -1;

  constructor(private r: Renderer, input: Input, public opts: DialogOpts) {
    if (opts.field) {
      this.field = new TextField(r, input, {
        font: fonts.body,
        placeholder: opts.field.placeholder,
        onSubmit: () => this.primary(),
        onCancel: () => this.cancel(),
      });
      this.field.set(opts.field.value);
    }
  }

  open(): void {
    this.field?.focus(true);
  }

  private primary(): void {
    const b = this.opts.buttons.find((x) => x.primary) ?? this.opts.buttons[this.opts.buttons.length - 1];
    if (b) this.press(b);
  }

  private press(b: DialogButton): void {
    this.close();
    b.action();
  }

  cancel(): void {
    this.close();
    this.opts.onCancel?.();
  }

  close(): void {
    const c = this.onClose;
    this.onClose = null;
    c?.();
    invalidate();
  }

  onKey(k: Key): boolean {
    if (k.key === 'Escape') { this.cancel(); return true; }
    if (k.key === 'Enter' && !this.field) { this.primary(); return true; }
    return false;
  }

  /** `r` nur angeben, wenn über einen Proxy-Renderer gezeichnet wird (Overlay-Animation). */
  draw(ui: UI, th: Theme, vw: number, vh: number, r: Renderer = this.r): void {
    r.fillRect(0, 0, vw, vh, withAlpha(th.shadow, 0.45));
    ui.hit(0, 0, vw, vh, this, 'scrim');
    const w = Math.min(460, vw - 32);
    const pad = 20;
    const msg = this.opts.message ?? '';
    if (this.linesW !== w) {
      this.linesW = w;
      this.lines = [];
      for (const para of msg.split('\n')) {
        const wl = r.wrap(para, fonts.ui, w - pad * 2);
        if (!wl.length) this.lines.push('');
        for (const l of wl) this.lines.push(para.slice(l.start, l.end));
      }
    }
    const lh = 20;
    let h = pad + 28 + (msg ? this.lines.length * lh + 8 : 0) + (this.field ? 48 : 0) + (this.opts.chips ? 44 : 0) + 52;
    h = Math.min(h, vh - 32);
    const x = Math.round((vw - w) / 2);
    const y = Math.round(Math.max(16, vh * 0.22 - 40));
    panel(r, th, x, y, w, h);
    ui.hit(x, y, w, h, this, 'panel');
    let yy = y + pad;
    r.text(this.opts.title, x + pad, yy + 16, fontsX.uiLarge, th.text);
    yy += 28;
    if (msg) {
      for (const l of this.lines) { r.text(l, x + pad, yy + 14, fonts.ui, th.textMuted); yy += lh; }
      yy += 8;
    }
    if (this.field) {
      r.fillRect(x + pad, yy, w - pad * 2, 36, th.bg);
      r.strokeRect(x + pad, yy, w - pad * 2, 36, this.field.focused ? th.accent : th.lineStrong, 1);
      this.field.draw(ui, th, x + pad + 10, yy + 7, w - pad * 2 - 20, th.text, th.textFaint, r);
      yy += 48;
    }
    if (this.opts.chips) {
      let cx = x + pad;
      for (const c of this.opts.chips) {
        const hov = ui.isHover(this, c);
        if (hov) r.fillRect(cx, yy, 32, 32, th.bgHover);
        r.strokeRect(cx, yy, 32, 32, hov ? th.lineStrong : th.line, 1);
        const tw = r.measure(c, fonts.body);
        r.text(c, cx + (32 - tw) / 2, baseline(r, fonts.body, yy, 32), fonts.body, th.text);
        ui.hit(cx, yy, 32, 32, this, c, 'pointer');
        cx += 36;
        if (cx + 32 > x + w - pad) break;
      }
      yy += 44;
    }
    // Buttons rechtsbündig
    let bx = x + w - pad;
    const by = y + h - pad - 32;
    for (let i = this.opts.buttons.length - 1; i >= 0; i--) {
      const b = this.opts.buttons[i];
      const bw = textButtonWidth(r, b.label);
      bx -= bw;
      textButton(r, th, b.label, bx, by, bw, 32, ui.isHover(this, b), !!b.primary, !!b.danger, ui.isActive(this, b));
      ui.hit(bx, by, bw, 32, this, b, 'pointer');
      bx -= 8;
    }
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type !== 'click') return true;
    if (arg === 'scrim') { this.cancel(); return true; }
    if (typeof arg === 'string' && arg !== 'panel') {
      this.opts.onChip?.(arg);
      this.close();
      return true;
    }
    if (arg && typeof arg === 'object' && 'action' in (arg as object)) this.press(arg as DialogButton);
    return true;
  }
}

// ------------------------------------------------------------------ Toasts

interface Toast {
  msg: string;
  kind: 'info' | 'error';
  t0: number;
  /** Zeitpunkt, ab dem ausgeblendet wird (0 = noch sichtbar) */
  outAt: number;
  action?: { label: string; fn: () => void };
}

const TOAST_MS = 4200;
const IN_MS = 120;
const OUT_MS = 80;

export class Toasts implements Handler, Animator {
  private list: Toast[] = [];
  private timer = 0;
  private fx: OverlayFx | null = null;

  constructor(private r: Renderer) {}

  show(msg: string, kind: 'info' | 'error' = 'info', action?: { label: string; fn: () => void }): void {
    // gleiche Nachricht nicht stapeln
    this.list = this.list.filter((t) => t.msg !== msg);
    this.list.push({ msg, kind, t0: performance.now(), outAt: 0, action });
    if (this.list.length > 4) this.list.shift();
    sched.animate(this);
    this.schedule();
    invalidate();
  }

  /** hält den Scheduler am Laufen, solange ein Toast ein- oder ausblendet */
  step(): boolean {
    const n = performance.now();
    for (const t of this.list) {
      if (n - t.t0 < IN_MS || (t.outAt && n - t.outAt < OUT_MS)) return true;
    }
    return false;
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.list.length) return;
    const now = performance.now();
    let next = Infinity;
    for (const t of this.list) next = Math.min(next, t.outAt ? t.outAt + OUT_MS : t.t0 + TOAST_MS);
    this.timer = window.setTimeout(() => {
      const n = performance.now();
      let anim = false;
      this.list = this.list.filter((t) => {
        if (!t.outAt) {
          if (n - t.t0 < TOAST_MS) return true;
          if (reducedMotion()) return false;
          t.outAt = n;
        }
        if (n - t.outAt >= OUT_MS) return false;
        anim = true;
        return true;
      });
      invalidate();
      if (anim) sched.animate(this);
      this.schedule();
    }, Math.max(16, next - now));
  }

  private dismiss(t: Toast): void {
    if (!t.outAt) t.outAt = performance.now();
    if (reducedMotion()) this.list = this.list.filter((x) => x !== t);
    else sched.animate(this);
    this.schedule();
    invalidate();
  }

  /** Sichtbarkeit 0..1: Einblenden (Scale + Fade, 120 ms) und schnelleres Ausblenden */
  private phase(t: Toast, now: number): number {
    if (reducedMotion()) return 1;
    const a = ease.out(clamp01((now - t.t0) / IN_MS));
    const b = t.outAt ? 1 - clamp01((now - t.outAt) / OUT_MS) : 1;
    return a * b;
  }

  draw(ui: UI, th: Theme, vw: number, bottom: number, mobile: boolean): void {
    const now = performance.now();
    if (!this.fx) this.fx = new OverlayFx(this.r, ui);
    this.fx.vw = vw;
    this.fx.vh = bottom;
    let y = bottom - 16;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const t = this.list[i];
      const aw = t.action ? this.r.measure(t.action.label.toUpperCase(), fonts.uiLabel) + 24 : 0;
      const w = Math.min(vw - 32, Math.ceil(this.r.measure(t.msg, fonts.ui)) + 48 + aw);
      const h = 40;
      y -= h;
      const x = mobile ? Math.round((vw - w) / 2) : vw - w - 16;
      const slide = reducedMotion() ? 0 : (1 - ease.out(clamp01((now - t.t0) / IN_MS))) * 8;
      this.fx.drawAt((r, u) => this.drawOne(r, u, th, t, x, y + slide, w, h), this.phase(t, now), true, x + w / 2, y + h / 2);
      y -= 8;
    }
  }

  private drawOne(r: Renderer, ui: UI, th: Theme, t: Toast, x: number, y: number, w: number, h: number): void {
    panel(r, th, x, y, w, h);
    r.fillRect(x, y, 3, h, t.kind === 'error' ? th.danger : th.accent);
    r.text(t.msg, x + 16, baseline(r, fonts.ui, y, h), fonts.ui, th.text);
    ui.hit(x, y, w, h, this, t, 'default');
    if (t.action) {
      const aw = r.measure(t.action.label.toUpperCase(), fonts.uiLabel) + 24;
      const ax = x + w - aw;
      const hov = ui.isHover(this, t.action);
      if (hov) r.fillRect(ax, y + 1, aw - 1, h - 2, th.bgHover);
      label(r, t.action.label, ax + 12, baseline(r, fonts.uiLabel, y, h), th.accent);
      ui.hit(ax, y, aw, h, this, t.action, 'pointer');
    }
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type !== 'click') return true;
    const a = arg as { fn?: () => void };
    if (a && typeof a.fn === 'function') a.fn();
    this.dismiss(arg as Toast);
    return true;
  }
}
