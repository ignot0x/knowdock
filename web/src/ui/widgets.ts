/**
 * Kleine Formular-Bausteine für Canvas-Overlays (Einstellungen, Teilen): Layout-Cursor mit
 * Eingabefeld, Buttons, segmentierter Auswahl, Hinweisbox, Listenzeile, Code-Box und QR-Code.
 * Aktionen sind stabile Objekte (Hover/Pressed-Identität), der Cursor wird pro Frame wiederverwendet.
 */
import type { FontSpec, Renderer } from '../contracts';
import { baseline, fit, label, textButton, textButtonWidth } from './draw';
import { passwordStrength } from './password';
import type { QrCode } from './qr';
import type { TextField } from './textfield';
import { fonts, fontsX, withAlpha, type Theme } from './theme';
import type { Handler, UI } from './ui';

export interface Act {
  run: () => void;
}

export interface Btn {
  label: string;
  act: Act;
  primary?: boolean;
  danger?: boolean;
}

/** Schlüssel der Farb-Tokens */
type ColorKey = { [K in keyof Theme]: Theme[K] extends number ? K : never }[keyof Theme];

export function mkBtn(label: string, run: () => void, primary = false, danger = false): Btn {
  return { label, act: { run }, primary, danger };
}

/** Farbe der Stärke-Segmente je Score (0 = zu kurz) */
const METER_COLORS: ColorKey[] = ['danger', 'danger', 'warn', 'ok', 'ok'];

export class Ctx {
  r!: Renderer;
  ui!: UI;
  th!: Theme;
  x = 0;
  w = 0;
  y = 0;
  /** während einer laufenden Aktion sind Buttons gesperrt */
  busy = false;
  private wrapCache = new Map<string, string[]>();

  constructor(readonly h: Handler) {}

  /** Umgebrochene Zeilen (gecacht, damit pro Frame nicht neu umbrochen wird) */
  private wrapLines(t: string, font: FontSpec, w: number): string[] {
    const key = font.family + font.size + font.weight + '|' + Math.round(w) + '|' + t;
    let out = this.wrapCache.get(key);
    if (out) return out;
    out = [];
    for (const para of t.split('\n')) {
      const wl = this.r.wrap(para, font, w);
      if (!wl.length) out.push('');
      for (const l of wl) out.push(para.slice(l.start, l.end));
    }
    if (this.wrapCache.size > 300) this.wrapCache.clear();
    this.wrapCache.set(key, out);
    return out;
  }

  gap(n = 12): void {
    this.y += n;
  }

  head(t: string): void {
    label(this.r, t, this.x, this.y + 10, this.th.textFaint);
    this.y += 20;
  }

  /** Fließtext (umbruchend) */
  text(t: string, color: number = this.th.textMuted, font: FontSpec = fonts.ui): void {
    for (const line of this.wrapLines(t, font, this.w)) {
      this.r.text(line, this.x, this.y + 14, font, color);
      this.y += 20;
    }
    this.y += 4;
  }

  /** Hinweis-/Fehlermeldung */
  note(t: string, err: boolean): void {
    const lines = this.wrapLines(t, fonts.ui, this.w - 24);
    const h = Math.max(1, lines.length) * 20 + 16;
    this.r.fillRect(this.x, this.y, this.w, h, this.th.bg);
    this.r.fillRect(this.x, this.y, 2, h, err ? this.th.danger : this.th.ok);
    let yy = this.y + 8;
    for (const line of lines) {
      this.r.text(line, this.x + 12, yy + 14, fonts.ui, err ? this.th.danger : this.th.text);
      yy += 20;
    }
    this.y += h + 12;
  }

  /** Beschriftetes Eingabefeld */
  field(lbl: string, f: TextField): void {
    label(this.r, lbl, this.x, this.y + 10, this.th.textFaint);
    this.y += 18;
    this.r.fillRect(this.x, this.y, this.w, 36, this.th.bg);
    this.r.strokeRect(this.x, this.y, this.w, 36, f.focused ? this.th.accent : this.th.lineStrong, 1);
    f.draw(this.ui, this.th, this.x + 10, this.y + 7, this.w - 20, this.th.text, this.th.textFaint, this.r);
    this.y += 44;
  }

  /** Zeile von Buttons (linksbündig) */
  buttons(...items: (Btn | null)[]): void {
    let bx = this.x;
    for (const b of items) {
      if (!b) continue;
      const bw = textButtonWidth(this.r, b.label);
      textButton(this.r, this.th, b.label, bx, this.y, bw, 32, !this.busy && this.ui.isHover(this.h, b.act), !!b.primary, !!b.danger, !this.busy && this.ui.isActive(this.h, b.act));
      if (this.busy) this.r.fillRect(bx + 1, this.y + 1, bw, 32, withAlpha(this.th.bgElevated, 0.6));
      else this.ui.hit(bx, this.y, bw, 32, this.h, b.act, 'pointer');
      bx += bw + 8;
    }
    this.y += 40;
  }

  /** Segmentierte Auswahl (optional rechtsbündig) */
  seg(options: string[], sel: number, acts: Act[], right = false, compact = false): void {
    const h = compact ? 28 : 32;
    const pad = compact ? 20 : 28;
    let total = 0;
    for (const o of options) total += Math.ceil(this.r.measure(o, fonts.ui)) + pad - 1;
    let bx = right ? this.x + this.w - total : this.x;
    for (let i = 0; i < options.length; i++) {
      const w = Math.ceil(this.r.measure(options[i], fonts.ui)) + pad;
      const on = i === sel;
      const hov = this.ui.isHover(this.h, acts[i]);
      this.r.fillRect(bx, this.y, w, h, on ? this.th.bgSelected : hov ? this.th.bgHover : this.th.bgElevated);
      if (on) this.r.fillRect(bx, this.y + h - 2, w, 2, this.th.accent);
      this.r.strokeRect(bx, this.y, w, h, on ? this.th.lineStrong : this.th.line, 1);
      const tw = this.r.measure(options[i], fonts.ui);
      this.r.text(options[i], Math.round(bx + (w - tw) / 2), baseline(this.r, fonts.ui, this.y, h), fonts.ui, on ? this.th.text : this.th.textMuted);
      this.ui.hit(bx, this.y, w, h, this.h, acts[i], 'pointer');
      bx += w - 1;
    }
    this.y += h + (compact ? 0 : 8);
  }

  /** Passwort-Stärke */
  meter(pw: string): void {
    const s = passwordStrength(pw);
    const segW = (this.w - 12) / 4;
    const col = this.th[METER_COLORS[s.score]];
    for (let i = 0; i < 4; i++) this.r.fillRect(this.x + i * (segW + 4), this.y, segW, 3, i < s.score ? col : this.th.lineStrong);
    this.y += 9;
    if (pw) label(this.r, s.hint ? `${s.label} · ${s.hint}` : s.label, this.x, this.y + 10, this.th.textFaint);
    this.y += 18;
  }

  kv(k: string, v: string): void {
    const kw = this.r.measure(k, fonts.ui);
    const t = fit(this.r, v, fonts.ui, this.w - kw - 16);
    this.r.text(k, this.x, this.y + 14, fonts.ui, this.th.textMuted);
    this.r.text(t, this.x + this.w - this.r.measure(t, fonts.ui), this.y + 14, fonts.ui, this.th.text);
    this.y += 24;
  }

  /** Monospace-Box (Befehle, Tokens, Links) */
  code(text: string): void {
    const pad = 10;
    const lines = this.wrapLines(text, fontsX.codeSmall, this.w - pad * 2);
    const h = lines.length * 18 + pad * 2 - 4;
    this.r.fillRect(this.x, this.y, this.w, h, this.th.bg);
    this.r.strokeRect(this.x, this.y, this.w, h, this.th.line, 1);
    let yy = this.y + pad;
    for (const l of lines) {
      this.r.text(l, this.x + pad, yy + 12, fontsX.codeSmall, this.th.text);
      yy += 18;
    }
    this.y += h + 8;
  }

  /** Listenzeile: Titel + Metazeile, rechts Buttons */
  row(title: string, sub: string, btns: Btn[]): void {
    let bw = 0;
    for (const b of btns) bw += textButtonWidth(this.r, b.label) + 8;
    const maxW = this.w - bw - 12;
    this.r.text(fit(this.r, title, fonts.ui, maxW), this.x, this.y + 14, fonts.ui, this.th.text);
    label(this.r, fit(this.r, sub, fonts.uiLabel, maxW), this.x, this.y + 32, this.th.textFaint);
    let bx = this.x + this.w - bw + 8;
    for (const b of btns) {
      const w = textButtonWidth(this.r, b.label);
      textButton(this.r, this.th, b.label, bx, this.y + 6, w, 28, this.ui.isHover(this.h, b.act), !!b.primary, !!b.danger, this.ui.isActive(this.h, b.act));
      this.ui.hit(bx, this.y + 6, w, 28, this.h, b.act, 'pointer');
      bx += w + 8;
    }
    this.y += 44;
    this.r.fillRect(this.x, this.y - 1, this.w, 1, this.th.line);
  }

  /** QR-Code (dunkel auf weiß, mit Ruhezone) */
  qr(qr: QrCode, m: number): void {
    const q = 4;
    const size = (qr.size + q * 2) * m;
    const x = this.x + Math.round((this.w - size) / 2);
    this.r.fillRect(x, this.y, size, size, 0xffffffff);
    for (let row = 0; row < qr.size; row++) {
      let start = -1;
      for (let col = 0; col <= qr.size; col++) {
        const dark = col < qr.size && qr.modules[row * qr.size + col] === 1;
        if (dark) {
          if (start < 0) start = col;
        } else if (start >= 0) {
          // zusammenhängende dunkle Module einer Zeile zu einem Rechteck zusammenfassen
          this.r.fillRect(x + (start + q) * m, this.y + (row + q) * m, (col - start) * m, m, 0x000000ff);
          start = -1;
        }
      }
    }
    this.y += size + 12;
  }
}
