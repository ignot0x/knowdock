/**
 * Versteckte <textarea> für Tastatur, IME, Clipboard und Mobile-Tastatur.
 * Ein Sentinel-Zeichen sorgt dafür, dass Rückschritt auf Android auch bei „leerem“ Feld ankommt.
 * Bei Selektion wird der markierte Text gespiegelt, damit copy/cut-Events zuverlässig feuern.
 */
import { invalidate } from '../core/scheduler';

export interface Key {
  key: string;
  code: string;
  shift: boolean;
  /** Strg oder Cmd */
  mod: boolean;
  alt: boolean;
  repeat: boolean;
}

export interface TextTarget {
  onText(text: string): void;
  onKey(k: Key): boolean;
  /** markierter Text als Markdown (null = keine Auswahl) */
  copyText(): string | null;
  /** markierter Text als einfacher Text (optional, sonst copyText) */
  copyPlain?(): string | null;
  /** markierter Text als einfaches gerendertes HTML (optional, für text/html) */
  copyHtml?(): string | null;
  cut(): void;
  paste(dt: DataTransfer): void;
  /** Laufende IME-Komposition (null = beendet) */
  composition?(text: string | null): void;
  /** Caret-Rechteck in CSS-px (für IME-Fenster / Mobile-Scroll) */
  caretRect(): { x: number; y: number; h: number } | null;
  /** ändert sich, wenn sich die Selektion ändert (für das Spiegeln) */
  selectionKey(): number;
  blur?(): void;
}

const SENT = '​';

export class Input {
  readonly ta: HTMLTextAreaElement;
  target: TextTarget | null = null;
  composing = false;
  /** globale Tasten (vor dem Ziel), true = verarbeitet */
  onGlobalKey: ((k: Key) => boolean) | null = null;
  private mirrorKey = -1;
  private mirrored = '';
  private lastRect = '';
  private k: Key = { key: '', code: '', shift: false, mod: false, alt: false, repeat: false };

  constructor() {
    const ta = (this.ta = document.createElement('textarea'));
    ta.setAttribute('autocomplete', 'off');
    ta.setAttribute('autocorrect', 'off');
    ta.setAttribute('autocapitalize', 'off');
    ta.setAttribute('spellcheck', 'false');
    ta.setAttribute('aria-label', 'Editor-Eingabe');
    ta.setAttribute('tabindex', '0');
    Object.assign(ta.style, {
      position: 'fixed', left: '0px', top: '0px', width: '2px', height: '20px', opacity: '0', padding: '0',
      border: '0', margin: '0', outline: 'none', resize: 'none', overflow: 'hidden', whiteSpace: 'pre',
      fontSize: '16px', lineHeight: '20px', color: 'transparent', background: 'transparent', caretColor: 'transparent',
      zIndex: '0', pointerEvents: 'none',
    } as Partial<CSSStyleDeclaration>);
    document.body.appendChild(ta);
    this.reset();

    window.addEventListener('keydown', this.onKeyDown, true);
    ta.addEventListener('beforeinput', this.onBeforeInput as EventListener);
    ta.addEventListener('input', this.onInput);
    ta.addEventListener('compositionstart', () => { this.composing = true; });
    ta.addEventListener('compositionupdate', (e) => { this.target?.composition?.((e as CompositionEvent).data); invalidate(); });
    ta.addEventListener('compositionend', (e) => {
      this.composing = false;
      this.target?.composition?.(null);
      const data = (e as CompositionEvent).data;
      if (data) this.target?.onText(data);
      this.reset();
      invalidate();
    });
    ta.addEventListener('copy', (e) => this.onCopy(e, false));
    ta.addEventListener('cut', (e) => this.onCopy(e, true));
    ta.addEventListener('paste', (e) => {
      e.preventDefault();
      if (e.clipboardData && this.target) this.target.paste(e.clipboardData);
      this.reset();
      invalidate();
    });
    ta.addEventListener('blur', () => {
      // Fokus verloren (z.B. Fensterwechsel): Ziel behalten, aber Caret nicht blinken lassen
      invalidate();
    });
  }

  get focused(): boolean {
    return document.activeElement === this.ta;
  }

  focus(target: TextTarget, openKeyboard = true): void {
    if (this.target !== target) {
      this.target?.blur?.();
      this.target = target;
      this.mirrorKey = -1;
      this.reset();
    }
    if (openKeyboard || !this.coarse) {
      if (document.activeElement !== this.ta) this.ta.focus({ preventScroll: true });
    }
    invalidate();
  }

  blur(target?: TextTarget): void {
    if (target && this.target !== target) return;
    this.target?.blur?.();
    this.target = null;
    this.ta.blur();
    invalidate();
  }

  /** Touch-Gerät? (Tastatur nur bei expliziter Interaktion öffnen) */
  get coarse(): boolean {
    return matchMedia('(pointer: coarse)').matches;
  }

  private reset(): void {
    this.ta.value = SENT + this.mirrored;
    this.ta.setSelectionRange(SENT.length, this.ta.value.length);
  }

  /** Nach jedem Frame: Selektion spiegeln + Textarea an den Caret setzen */
  sync(): void {
    const t = this.target;
    if (!t || this.composing) return;
    const key = t.selectionKey();
    if (key !== this.mirrorKey) {
      this.mirrorKey = key;
      const s = t.copyText();
      const m = s ? (s.length > 2000 ? s.slice(0, 2000) : s) : '';
      if (m !== this.mirrored) {
        this.mirrored = m;
        if (this.focused) this.reset();
      }
    }
    const r = t.caretRect();
    if (r) {
      const key2 = `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.h)}`;
      if (key2 !== this.lastRect) {
        this.lastRect = key2;
        this.ta.style.left = Math.round(r.x) + 'px';
        this.ta.style.top = Math.round(r.y) + 'px';
        this.ta.style.height = Math.max(16, Math.round(r.h)) + 'px';
      }
    }
  }

  private fillKey(e: KeyboardEvent): Key {
    const k = this.k;
    k.key = e.key;
    k.code = e.code;
    k.shift = e.shiftKey;
    k.mod = e.ctrlKey || e.metaKey;
    k.alt = e.altKey;
    k.repeat = e.repeat;
    return k;
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    const tgt = e.target as HTMLElement | null;
    if (tgt && tgt !== this.ta && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA')) return;
    if (e.isComposing || e.keyCode === 229) return;
    const k = this.fillKey(e);
    // Copy/Cut/Paste der Browser-Logik überlassen (Events auf der Textarea)
    if (k.mod && !k.shift && !k.alt && (k.key === 'c' || k.key === 'x' || k.key === 'v' || k.key === 'C' || k.key === 'X' || k.key === 'V')) {
      if (this.target && !this.focused) this.ta.focus({ preventScroll: true });
      return;
    }
    let handled = this.onGlobalKey?.(k) ?? false;
    if (!handled && this.target) handled = this.target.onKey(k);
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
      invalidate();
    } else if (k.key === 'Tab') {
      e.preventDefault(); // Fokus nie aus dem Canvas verlieren
    }
  };

  private onBeforeInput = (e: InputEvent): void => {
    if (!this.target || this.composing) return;
    const t = e.inputType;
    let key = '';
    if (t === 'deleteContentBackward') key = 'Backspace';
    else if (t === 'deleteContentForward') key = 'Delete';
    else if (t === 'insertLineBreak' || t === 'insertParagraph') key = 'Enter';
    else if (t === 'deleteWordBackward') key = 'Backspace';
    if (!key) return;
    e.preventDefault();
    const k = this.k;
    k.key = key;
    k.code = key;
    k.shift = false;
    k.mod = t === 'deleteWordBackward';
    k.alt = false;
    k.repeat = false;
    this.target.onKey(k);
    this.reset();
    invalidate();
  };

  private onInput = (): void => {
    if (this.composing || !this.target) return;
    let v = this.ta.value;
    if (v.startsWith(SENT)) v = v.slice(SENT.length);
    else v = v.replace(SENT, '');
    if (v === this.mirrored) return; // nichts Neues
    if (v) this.target.onText(v.replace(/\r\n?/g, '\n'));
    this.reset();
    invalidate();
  };

  private onCopy(e: ClipboardEvent, cut: boolean): void {
    const t = this.target;
    if (!t || !e.clipboardData) return;
    const md = t.copyText();
    if (md == null) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', t.copyPlain?.() ?? md);
    e.clipboardData.setData('text/markdown', md);
    const html = t.copyHtml?.();
    if (html) e.clipboardData.setData('text/html', html);
    if (cut) {
      t.cut();
      invalidate();
    }
  }
}
