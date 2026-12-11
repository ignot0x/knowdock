/**
 * Hidden <textarea> for keyboard, IME, clipboard and mobile keyboard.
 * A sentinel character makes sure Backspace arrives on Android even when the field is “empty”.
 * With a selection, the selected text is mirrored so that copy/cut events fire reliably.
 */
import { invalidate } from '../core/scheduler';
import { zoom } from './zoom';

export interface Key {
  key: string;
  code: string;
  shift: boolean;
  /** Ctrl or Cmd */
  mod: boolean;
  alt: boolean;
  repeat: boolean;
}

export interface TextTarget {
  onText(text: string): void;
  onKey(k: Key): boolean;
  /** selected text as Markdown (null = no selection) */
  copyText(): string | null;
  /** selected text as plain text (optional, otherwise copyText) */
  copyPlain?(): string | null;
  /** selected text as simple rendered HTML (optional, for text/html) */
  copyHtml?(): string | null;
  cut(): void;
  paste(dt: DataTransfer): void;
  /** Running IME composition (null = finished) */
  composition?(text: string | null): void;
  /** Caret rectangle in CSS px (for IME window / mobile scroll) */
  caretRect(): { x: number; y: number; h: number } | null;
  /** changes when the selection changes (for mirroring) */
  selectionKey(): number;
  blur?(): void;
}

const SENT = '​';

export class Input {
  readonly ta: HTMLTextAreaElement;
  target: TextTarget | null = null;
  composing = false;
  /** global keys (before the target), true = handled */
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
    ta.setAttribute('aria-label', 'Editor input');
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
      // focus lost (e.g. window switch): keep the target, but redraw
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

  /** Touch device? (open the keyboard only on explicit interaction) */
  get coarse(): boolean {
    return matchMedia('(pointer: coarse)').matches;
  }

  private reset(): void {
    this.ta.value = SENT + this.mirrored;
    this.ta.setSelectionRange(SENT.length, this.ta.value.length);
  }

  /** After every frame: mirror the selection + move the textarea to the caret */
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
        const z = zoom();
        this.ta.style.left = Math.round(r.x * z) + 'px';
        this.ta.style.top = Math.round(r.y * z) + 'px';
        this.ta.style.height = Math.max(16, Math.round(r.h * z)) + 'px';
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
    // leave copy/cut/paste to the browser (events on the textarea)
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
      e.preventDefault(); // never lose focus from the canvas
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
    if (v === this.mirrored) return; // nothing new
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
