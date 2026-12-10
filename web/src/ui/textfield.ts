/**
 * Einfaches Textfeld (einzeilig oder umbrechend) für Titel, Palette, Suche, Umbenennen.
 * Zeichnet in den Canvas, Eingabe über die versteckte Textarea (TextTarget).
 */
import type { Color, FontSpec, Renderer, WrappedLine } from '../contracts';
import { charStep, wordStep } from '../core/editor/doc';
import { invalidate } from '../core/scheduler';
import type { Input, Key, TextTarget } from './input';
import type { Theme } from './theme';
import type { Handler, UI, UIEvent } from './ui';

export interface FieldOpts {
  font: FontSpec;
  placeholder?: string;
  wrap?: boolean;
  /** Zeichen als Punkte darstellen (Passwortfelder); Kopieren/Ausschneiden ist dann gesperrt */
  mask?: boolean;
  lineHeight?: number;
  onChange?: (v: string) => void;
  onSubmit?: (v: string, k: Key) => void;
  onCancel?: () => void;
  /** zusätzliche Tasten (Pfeile in Paletten etc.), true = verarbeitet */
  onKey?: (k: Key) => boolean;
  onBlur?: () => void;
  maxLength?: number;
}

export class TextField implements TextTarget, Handler {
  value = '';
  caret = 0;
  anchor = 0;
  focused = false;
  private selKey = 0;
  private lines: WrappedLine[] = [];
  private linesFor = '';
  private linesW = -1;
  private cps: Float32Array[] = [];
  private x = 0;
  private y = 0;
  private w = 0;
  private scrollX = 0;
  private lh = 20;
  private composing: string | null = null;
  private blinkOn = true;
  private blinkTimer = 0;
  private dragging = false;
  height = 20;

  constructor(private r: Renderer, private input: Input, public opts: FieldOpts) {
    this.lh = opts.lineHeight ?? Math.round(opts.font.size * 1.4);
  }

  set(v: string, caretToEnd = true): void {
    this.value = v;
    if (caretToEnd) this.caret = this.anchor = v.length;
    else { this.caret = Math.min(this.caret, v.length); this.anchor = Math.min(this.anchor, v.length); }
    this.selKey++;
    invalidate();
  }

  focus(selectAll = false): void {
    this.focused = true;
    if (selectAll) { this.anchor = 0; this.caret = this.value.length; }
    this.input.focus(this);
    this.kick();
  }

  blur(): void {
    if (!this.focused) return;
    this.focused = false;
    clearInterval(this.blinkTimer);
    this.opts.onBlur?.();
    invalidate();
  }

  private kick(): void {
    this.blinkOn = true;
    clearInterval(this.blinkTimer);
    this.blinkTimer = window.setInterval(() => {
      if (!this.focused) { clearInterval(this.blinkTimer); return; }
      this.blinkOn = !this.blinkOn;
      invalidate();
    }, 530);
    invalidate();
  }

  private get selA(): number { return Math.min(this.caret, this.anchor); }
  private get selB(): number { return Math.max(this.caret, this.anchor); }

  private replaceSel(text: string): void {
    if (this.opts.maxLength && this.value.length - (this.selB - this.selA) + text.length > this.opts.maxLength) {
      text = text.slice(0, Math.max(0, this.opts.maxLength - (this.value.length - (this.selB - this.selA))));
    }
    const a = this.selA;
    this.value = this.value.slice(0, a) + text + this.value.slice(this.selB);
    this.caret = this.anchor = a + text.length;
    this.selKey++;
    this.kick();
    this.opts.onChange?.(this.value);
  }

  // ------------------------------------------------------------ TextTarget

  onText(text: string): void {
    if (!this.opts.wrap || !this.opts.onSubmit) text = text.replace(/\n/g, ' ');
    if (text.includes('\n') && this.opts.onSubmit) {
      const parts = text.split('\n');
      this.replaceSel(parts[0]);
      return;
    }
    this.replaceSel(text);
  }

  onKey(k: Key): boolean {
    if (this.opts.onKey?.(k)) return true;
    const v = this.value;
    const move = (to: number) => {
      this.caret = Math.max(0, Math.min(v.length, to));
      if (!k.shift) this.anchor = this.caret;
      this.selKey++;
      this.kick();
    };
    switch (k.key) {
      case 'Enter':
        this.opts.onSubmit?.(this.value, k);
        return true;
      case 'Escape':
        if (this.opts.onCancel) { this.opts.onCancel(); return true; }
        return false;
      case 'ArrowLeft': {
        if (!k.shift && this.caret !== this.anchor) { move(this.selA); return true; }
        const c = k.mod ? wordStep(v, this.caret, -1) : charStep(v, this.caret, -1);
        move(c < 0 ? 0 : c);
        return true;
      }
      case 'ArrowRight': {
        if (!k.shift && this.caret !== this.anchor) { move(this.selB); return true; }
        const c = k.mod ? wordStep(v, this.caret, 1) : charStep(v, this.caret, 1);
        move(Math.min(v.length, c));
        return true;
      }
      case 'Home': move(0); return true;
      case 'End': move(v.length); return true;
      case 'Backspace': {
        if (this.caret === this.anchor) {
          const c = k.mod ? wordStep(v, this.caret, -1) : charStep(v, this.caret, -1);
          if (c < 0) return true;
          this.anchor = c;
        }
        this.replaceSel('');
        return true;
      }
      case 'Delete': {
        if (this.caret === this.anchor) {
          const c = k.mod ? wordStep(v, this.caret, 1) : charStep(v, this.caret, 1);
          if (c > v.length) return true;
          this.anchor = c;
        }
        this.replaceSel('');
        return true;
      }
    }
    if (k.mod && (k.key === 'a' || k.key === 'A')) {
      this.anchor = 0;
      this.caret = v.length;
      this.selKey++;
      return true;
    }
    if (k.key === 'Tab') return true;
    return false;
  }

  copyText(): string | null {
    if (this.opts.mask) return null;
    return this.caret === this.anchor ? null : this.value.slice(this.selA, this.selB);
  }

  cut(): void {
    if (this.opts.mask) return;
    this.replaceSel('');
  }

  paste(dt: DataTransfer): void {
    const t = dt.getData('text/plain');
    if (t) this.replaceSel(t.replace(/\r?\n/g, ' '));
  }

  composition(text: string | null): void {
    this.composing = text;
  }

  selectionKey(): number {
    return this.selKey;
  }

  caretRect(): { x: number; y: number; h: number } | null {
    const p = this.caretXY(this.caret);
    return { x: p[0], y: p[1], h: this.lh };
  }

  // ------------------------------------------------------------ Layout

  private ensureLines(w: number): void {
    if (this.linesFor === this.value && this.linesW === w) return;
    this.linesFor = this.value;
    this.linesW = w;
    const f = this.opts.font;
    const src = this.opts.mask ? '•'.repeat(this.value.length) : this.value;
    if (this.opts.wrap && src) {
      this.lines = this.r.wrap(src, f, w).map((l) => ({ ...l }));
    } else {
      this.lines = [{ start: 0, end: src.length, width: this.r.measure(src, f) }];
    }
    this.cps = this.lines.map((l) => Float32Array.from(this.r.caretPositions(src.slice(l.start, l.end), f)));
  }

  /** Höhe für eine Breite (vor draw aufrufbar) */
  measureHeight(w: number): number {
    this.ensureLines(w);
    return Math.max(1, this.lines.length) * this.lh;
  }

  private lineOf(i: number): number {
    for (let l = 0; l < this.lines.length; l++) {
      const ln = this.lines[l];
      if (i < ln.end || l === this.lines.length - 1) return l;
      if (i === ln.end && (l + 1 >= this.lines.length || this.lines[l + 1].start > i)) return l;
    }
    return 0;
  }

  private caretXY(i: number): [number, number] {
    const l = this.lineOf(i);
    const ln = this.lines[l] ?? { start: 0, end: 0 };
    const cp = this.cps[l];
    const x = cp ? cp[Math.max(0, Math.min(cp.length - 1, i - ln.start))] : 0;
    return [this.x + x - this.scrollX, this.y + l * this.lh];
  }

  private indexAt(px: number, py: number): number {
    const l = Math.max(0, Math.min(this.lines.length - 1, Math.floor((py - this.y) / this.lh)));
    const ln = this.lines[l];
    const cp = this.cps[l];
    if (!ln || !cp) return 0;
    const x = px - this.x + this.scrollX;
    let best = 0;
    for (let i = 0; i < cp.length; i++) if (Math.abs(cp[i] - x) < Math.abs(cp[best] - x)) best = i;
    return ln.start + best;
  }

  /** `r` nur angeben, wenn über einen Proxy-Renderer gezeichnet wird (Overlay-Animation). */
  draw(ui: UI, th: Theme, x: number, y: number, w: number, color: Color, placeholderColor: Color, r: Renderer = this.r): number {
    this.x = x;
    this.y = y;
    this.w = w;
    const f = this.opts.font;
    this.ensureLines(w);
    const h = Math.max(1, this.lines.length) * this.lh;
    this.height = h;
    const m = this.r.fontMetrics(f);
    const baseOff = Math.round((this.lh - (m.ascent + m.descent)) / 2 + m.ascent);
    // horizontales Scrollen (einzeilig)
    if (!this.opts.wrap) {
      const cp = this.cps[0];
      const cx = cp ? cp[Math.min(cp.length - 1, this.caret)] : 0;
      if (cx - this.scrollX > w - 4) this.scrollX = cx - w + 4;
      if (cx - this.scrollX < 0) this.scrollX = cx;
      if (this.lines[0].width < w) this.scrollX = 0;
    } else this.scrollX = 0;

    ui.pushClip(x - 2, y, w + 4, h);
    if (!this.value && !this.composing && this.opts.placeholder) {
      r.text(this.opts.placeholder, x, y + baseOff, f, placeholderColor);
    }
    const src = this.opts.mask ? '•'.repeat(this.value.length) : this.value;
    const a = this.selA;
    const b = this.selB;
    for (let l = 0; l < this.lines.length; l++) {
      const ln = this.lines[l];
      const cp = this.cps[l];
      const ly = y + l * this.lh;
      if (this.focused && a !== b && b > ln.start && a <= ln.end) {
        const s0 = Math.max(a, ln.start) - ln.start;
        const s1 = Math.min(b, ln.end) - ln.start;
        r.fillRect(x + cp[s0] - this.scrollX, ly, Math.max(2, cp[s1] - cp[s0]), this.lh, th.selection);
      }
      if (ln.end > ln.start) r.text(src.slice(ln.start, ln.end), x - this.scrollX, ly + baseOff, f, color);
    }
    if (this.focused && this.input.focused) {
      const [cx, cy] = this.caretXY(this.caret);
      if (this.composing) {
        const cw = this.r.measure(this.composing, f);
        r.fillRect(cx, cy, cw, this.lh, th.bg);
        r.text(this.composing, cx, cy + baseOff, f, color);
        r.fillRect(cx, cy + this.lh - 2, cw, 1, th.accent);
      } else if (this.blinkOn) {
        r.fillRect(Math.round(cx), cy + 1, 2, this.lh - 2, th.accent);
      }
    }
    ui.popClip();
    ui.hit(x, y, w, h, this, null, 'text');
    return h;
  }

  ev(e: UIEvent): boolean {
    if (e.type === 'down') {
      const i = this.indexAt(e.x, e.y);
      if (!this.focused) this.focus();
      if (e.clicks === 2) {
        const v = this.value;
        let s = i, t = i;
        while (s > 0 && /[\p{L}\p{N}_]/u.test(v[s - 1])) s--;
        while (t < v.length && /[\p{L}\p{N}_]/u.test(v[t])) t++;
        this.anchor = s;
        this.caret = t;
      } else if (e.clicks === 3) {
        this.anchor = 0;
        this.caret = this.value.length;
      } else {
        this.caret = i;
        if (!e.shift) this.anchor = i;
      }
      this.dragging = true;
      this.selKey++;
      this.kick();
      return true;
    }
    if (e.type === 'move' && this.dragging && !e.touch) {
      this.caret = this.indexAt(e.x, e.y);
      this.selKey++;
      return true;
    }
    if (e.type === 'up' || e.type === 'cancel') {
      this.dragging = false;
      if (e.type === 'up') this.input.focus(this, true);
    }
    return e.type !== 'hover' && e.type !== 'wheel';
  }

  get width(): number {
    return this.w;
  }
}
