/**
 * Immediate-Mode-UI-Schicht: Hit-Regionen (pro Frame neu registriert, aus Pool), Hover, aktive
 * Pointer-Capture, Mehrfachklicks, Long-Press, Touch-Scroll-Übergabe, Cursor-Style auf dem Canvas.
 *
 * Hit-Tests nutzen die Regionen des letzten gezeichneten Frames (klassisches IMGUI).
 */
import type { Renderer } from '../contracts';
import { invalidate } from '../core/scheduler';

export type EvType = 'down' | 'move' | 'up' | 'click' | 'wheel' | 'context' | 'long' | 'cancel' | 'hover';

export interface UIEvent {
  type: EvType;
  x: number;
  y: number;
  /** relativ zur Region */
  rx: number;
  ry: number;
  button: number;
  shift: boolean;
  /** Strg oder Cmd */
  mod: boolean;
  alt: boolean;
  /** 1, 2, 3 bei Mehrfachklick */
  clicks: number;
  touch: boolean;
  dx: number;
  dy: number;
  /** Bewegung seit 'down' */
  totalDx: number;
  totalDy: number;
  /** WheelEvent.deltaMode: 0 = Pixel (Touchpad), 1 = Zeilen (Mausrad), 2 = Seiten */
  deltaMode: number;
}

/** Langlebiges Objekt, das Ereignisse für Regionen empfängt. Rückgabe true = verarbeitet. */
export interface Handler {
  ev(e: UIEvent, arg: unknown): boolean | void;
  /** optional: Cursor abhängig von der Position */
  cursorAt?(x: number, y: number, arg: unknown): string | null;
}

interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
  handler: Handler;
  arg: unknown;
  cursor: string;
  /** Scroll-Container: übernimmt Touch-Gesten mit Bewegung */
  scroll: boolean;
}

const LONG_MS = 480;
const TOUCH_SLOP = 8;

export class UI {
  private regions: Region[] = [];
  private n = 0;
  /** Regionen des letzten Frames (für Hit-Tests) */
  private prev: Region[] = [];
  private prevN = 0;
  private clipX: number[] = [];
  private clipY: number[] = [];
  private clipW: number[] = [];
  private clipH: number[] = [];
  private clipDepth = 0;

  px = -1;
  py = -1;
  pointerInside = false;
  touch = false;
  hoverH: Handler | null = null;
  hoverArg: unknown = null;
  activeH: Handler | null = null;
  activeArg: unknown = null;
  private activeRect = { x: 0, y: 0, w: 0, h: 0 };
  private activeScroll: Region | null = null;
  private downX = 0;
  private downY = 0;
  private lastX = 0;
  private lastY = 0;
  private downTime = 0;
  private moved = false;
  private longFired = false;
  private longTimer = 0;
  private clickCount = 0;
  private lastClickTime = 0;
  private lastClickX = 0;
  private lastClickY = 0;
  private pointerId = -1;
  private cursor = 'default';
  private mods = { shift: false, mod: false, alt: false };
  private ev: UIEvent = {
    type: 'down', x: 0, y: 0, rx: 0, ry: 0, button: 0, shift: false, mod: false, alt: false, clicks: 1,
    touch: false, dx: 0, dy: 0, totalDx: 0, totalDy: 0, deltaMode: 0,
  };
  /** wird vor jedem Pointer-Down aufgerufen (z.B. um Menüs zu schließen) */
  onAnyDown: ((x: number, y: number) => void) | null = null;

  constructor(private r: Renderer, private canvas: HTMLCanvasElement) {
    canvas.addEventListener('pointerdown', this.onDown);
    canvas.addEventListener('pointermove', this.onMove);
    canvas.addEventListener('pointerup', this.onUp);
    canvas.addEventListener('pointercancel', this.onCancel);
    canvas.addEventListener('pointerleave', this.onLeave);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('contextmenu', this.onContext);
    canvas.addEventListener('dblclick', (e) => e.preventDefault());
  }

  // ------------------------------------------------------------ Frame-API

  begin(): void {
    this.n = 0;
    this.clipDepth = 0;
  }

  end(): void {
    // Regionen tauschen
    const t = this.prev;
    this.prev = this.regions;
    this.prevN = this.n;
    this.regions = t;
    this.updateHover();
    this.applyCursor();
  }

  pushClip(x: number, y: number, w: number, h: number): void {
    let x0 = x, y0 = y, x1 = x + w, y1 = y + h;
    if (this.clipDepth > 0) {
      const d = this.clipDepth - 1;
      x0 = Math.max(x0, this.clipX[d]);
      y0 = Math.max(y0, this.clipY[d]);
      x1 = Math.min(x1, this.clipX[d] + this.clipW[d]);
      y1 = Math.min(y1, this.clipY[d] + this.clipH[d]);
    }
    const d = this.clipDepth++;
    this.clipX[d] = x0;
    this.clipY[d] = y0;
    this.clipW[d] = Math.max(0, x1 - x0);
    this.clipH[d] = Math.max(0, y1 - y0);
    this.r.pushClip(x, y, w, h);
  }

  popClip(): void {
    this.clipDepth--;
    this.r.popClip();
  }

  /** Registriert eine Hit-Region (oben = zuletzt registriert). */
  hit(x: number, y: number, w: number, h: number, handler: Handler, arg: unknown = null, cursor = 'default', scroll = false): void {
    if (this.clipDepth > 0) {
      const d = this.clipDepth - 1;
      const x0 = Math.max(x, this.clipX[d]);
      const y0 = Math.max(y, this.clipY[d]);
      const x1 = Math.min(x + w, this.clipX[d] + this.clipW[d]);
      const y1 = Math.min(y + h, this.clipY[d] + this.clipH[d]);
      if (x1 <= x0 || y1 <= y0) return;
      x = x0; y = y0; w = x1 - x0; h = y1 - y0;
    }
    let reg = this.regions[this.n];
    if (!reg) reg = this.regions[this.n] = { x: 0, y: 0, w: 0, h: 0, handler, arg: null, cursor: '', scroll: false };
    this.n++;
    reg.x = x; reg.y = y; reg.w = w; reg.h = h;
    reg.handler = handler; reg.arg = arg; reg.cursor = cursor; reg.scroll = scroll;
  }

  isHover(h: Handler, arg: unknown = null): boolean {
    return this.hoverH === h && this.hoverArg === arg && (this.activeH === null || this.activeH === h);
  }

  isActive(h: Handler, arg: unknown = null): boolean {
    return this.activeH === h && this.activeArg === arg;
  }

  /** Pointer innerhalb eines Rechtecks (unabhängig von Regionen) */
  pointerIn(x: number, y: number, w: number, h: number): boolean {
    return this.pointerInside && this.px >= x && this.py >= y && this.px < x + w && this.py < y + h;
  }

  /** Handler der obersten Region unter einem Punkt (letzter Frame) */
  handlerAt(x: number, y: number): Handler | null {
    const r = this.top(x, y);
    return r ? r.handler : null;
  }

  get dragging(): boolean {
    return this.activeH !== null && this.moved;
  }

  // ------------------------------------------------------------ Hit-Test

  private top(x: number, y: number): Region | null {
    for (let i = this.prevN - 1; i >= 0; i--) {
      const r = this.prev[i];
      if (x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h) return r;
    }
    return null;
  }

  private topScroll(x: number, y: number): Region | null {
    for (let i = this.prevN - 1; i >= 0; i--) {
      const r = this.prev[i];
      if (r.scroll && x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h) return r;
    }
    return null;
  }

  private updateHover(): void {
    let h: Handler | null = null;
    let a: unknown = null;
    let cursor = 'default';
    if (this.pointerInside && !(this.touch && this.activeH === null)) {
      const r = this.top(this.px, this.py);
      if (r) {
        h = r.handler;
        a = r.arg;
        cursor = r.cursor;
        if (r.handler.cursorAt) cursor = r.handler.cursorAt(this.px, this.py, r.arg) ?? cursor;
      }
    }
    if (this.activeH) {
      // während Drag: Cursor der aktiven Region
      const ar = this.findPrev(this.activeH, this.activeArg);
      if (ar) cursor = ar.handler.cursorAt?.(this.px, this.py, ar.arg) ?? ar.cursor;
    }
    if (h !== this.hoverH || a !== this.hoverArg) {
      const oldH = this.hoverH;
      const oldA = this.hoverArg;
      this.hoverH = h;
      this.hoverArg = a;
      if (oldH) this.send(oldH, oldA, 'hover', this.px, this.py, null);
      invalidate();
    }
    this.cursor = cursor;
  }

  private findPrev(h: Handler, arg: unknown): Region | null {
    for (let i = this.prevN - 1; i >= 0; i--) {
      const r = this.prev[i];
      if (r.handler === h && r.arg === arg) return r;
    }
    return null;
  }

  private applyCursor(): void {
    if (this.canvas.style.cursor !== this.cursor) this.canvas.style.cursor = this.cursor;
  }

  // ------------------------------------------------------------ Dispatch

  private fill(type: EvType, x: number, y: number, rect: { x: number; y: number } | null): UIEvent {
    const e = this.ev;
    e.type = type;
    e.x = x;
    e.y = y;
    e.rx = rect ? x - rect.x : 0;
    e.ry = rect ? y - rect.y : 0;
    e.shift = this.mods.shift;
    e.mod = this.mods.mod;
    e.alt = this.mods.alt;
    e.touch = this.touch;
    e.totalDx = x - this.downX;
    e.totalDy = y - this.downY;
    return e;
  }

  private send(h: Handler, arg: unknown, type: EvType, x: number, y: number, rect: { x: number; y: number } | null): boolean {
    const r = h.ev(this.fill(type, x, y, rect), arg);
    invalidate();
    return r === true;
  }

  private setMods(e: MouseEvent): void {
    this.mods.shift = e.shiftKey;
    this.mods.mod = e.ctrlKey || e.metaKey;
    this.mods.alt = e.altKey;
  }

  private pos(e: PointerEvent | WheelEvent | MouseEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    this.px = e.clientX - rect.left;
    this.py = e.clientY - rect.top;
  }

  private onDown = (e: PointerEvent): void => {
    if (this.activeH && this.pointerId !== e.pointerId) return; // Multi-Touch ignorieren
    this.pos(e);
    this.setMods(e);
    this.touch = e.pointerType !== 'mouse';
    this.pointerInside = true;
    this.ev.button = e.button;
    if (e.button !== 0 && e.button !== 2) return;
    this.onAnyDown?.(this.px, this.py);
    const r = this.top(this.px, this.py);
    if (e.button === 2) return; // Kontextmenü über 'contextmenu'
    e.preventDefault();
    this.pointerId = e.pointerId;
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* */ }
    this.downX = this.lastX = this.px;
    this.downY = this.lastY = this.py;
    this.downTime = performance.now();
    this.moved = false;
    this.longFired = false;
    // Mehrfachklick
    const now = this.downTime;
    if (now - this.lastClickTime < 450 && Math.abs(this.px - this.lastClickX) < 6 && Math.abs(this.py - this.lastClickY) < 6) {
      this.clickCount = this.clickCount >= 3 ? 1 : this.clickCount + 1;
    } else this.clickCount = 1;
    this.lastClickTime = now;
    this.lastClickX = this.px;
    this.lastClickY = this.py;
    this.ev.clicks = this.clickCount;
    this.activeScroll = this.touch ? this.topScroll(this.px, this.py) : null;
    if (r) {
      this.activeH = r.handler;
      this.activeArg = r.arg;
      this.activeRect.x = r.x; this.activeRect.y = r.y; this.activeRect.w = r.w; this.activeRect.h = r.h;
      this.send(r.handler, r.arg, 'down', this.px, this.py, this.activeRect);
      if (this.touch) {
        clearTimeout(this.longTimer);
        this.longTimer = window.setTimeout(() => {
          if (this.activeH && !this.moved) {
            this.longFired = true;
            this.send(this.activeH, this.activeArg, 'long', this.px, this.py, this.activeRect);
          }
        }, LONG_MS);
      }
    } else {
      this.activeH = null;
    }
    this.updateHover();
    this.applyCursor();
  };

  private onMove = (e: PointerEvent): void => {
    if (this.activeH && e.pointerId !== this.pointerId) return;
    this.pos(e);
    this.setMods(e);
    if (e.pointerType === 'mouse') this.touch = false;
    this.pointerInside = true;
    if (this.activeH) {
      const dx = this.px - this.lastX;
      const dy = this.py - this.lastY;
      this.lastX = this.px;
      this.lastY = this.py;
      if (!this.moved && (Math.abs(this.px - this.downX) > (this.touch ? TOUCH_SLOP : 3) || Math.abs(this.py - this.downY) > (this.touch ? TOUCH_SLOP : 3))) {
        this.moved = true;
        clearTimeout(this.longTimer);
        // Touch-Geste an Scroll-Container übergeben, wenn die Region nicht selbst zieht
        if (this.touch && !this.longFired && this.activeScroll && this.activeScroll.handler !== this.activeH) {
          const handled = this.send(this.activeH, this.activeArg, 'move', this.px, this.py, this.activeRect);
          if (!handled) {
            this.send(this.activeH, this.activeArg, 'cancel', this.px, this.py, this.activeRect);
            const s = this.activeScroll;
            this.activeH = s.handler;
            this.activeArg = s.arg;
            this.activeRect.x = s.x; this.activeRect.y = s.y; this.activeRect.w = s.w; this.activeRect.h = s.h;
            const cx = this.px, cy = this.py;
            this.send(s.handler, s.arg, 'down', this.downX, this.downY, this.activeRect);
            this.send(s.handler, s.arg, 'move', cx, cy, this.activeRect);
          }
          this.updateHover();
          this.applyCursor();
          return;
        }
      }
      const ev = this.fill('move', this.px, this.py, this.activeRect);
      ev.dx = dx;
      ev.dy = dy;
      if (this.moved) {
        this.activeH.ev(ev, this.activeArg);
        invalidate();
      }
    }
    this.updateHover();
    this.applyCursor();
  };

  private onUp = (e: PointerEvent): void => {
    if (e.pointerId !== this.pointerId) return;
    this.pos(e);
    this.setMods(e);
    clearTimeout(this.longTimer);
    const h = this.activeH;
    const a = this.activeArg;
    this.pointerId = -1;
    if (h) {
      this.send(h, a, 'up', this.px, this.py, this.activeRect);
      const r = this.activeRect;
      const inside = this.px >= r.x && this.py >= r.y && this.px < r.x + r.w && this.py < r.y + r.h;
      if (!this.longFired && inside && !this.moved) this.send(h, a, 'click', this.px, this.py, this.activeRect);
    }
    this.activeH = null;
    this.activeArg = null;
    this.moved = false;
    if (this.touch) this.pointerInside = false;
    this.updateHover();
    this.applyCursor();
  };

  private onCancel = (e: PointerEvent): void => {
    if (e.pointerId !== this.pointerId) return;
    clearTimeout(this.longTimer);
    if (this.activeH) this.send(this.activeH, this.activeArg, 'cancel', this.px, this.py, this.activeRect);
    this.activeH = null;
    this.pointerId = -1;
    this.updateHover();
  };

  private onLeave = (e: PointerEvent): void => {
    if (e.pointerType !== 'mouse' || this.activeH) return;
    this.pointerInside = false;
    this.updateHover();
    this.applyCursor();
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    this.pos(e);
    this.setMods(e);
    let dx = e.deltaX;
    let dy = e.deltaY;
    if (e.deltaMode === 1) { dx *= 16; dy *= 16; }
    else if (e.deltaMode === 2) { dx *= 400; dy *= 400; }
    if (e.shiftKey && dx === 0) { dx = dy; dy = 0; }
    for (let i = this.prevN - 1; i >= 0; i--) {
      const r = this.prev[i];
      if (!(this.px >= r.x && this.py >= r.y && this.px < r.x + r.w && this.py < r.y + r.h)) continue;
      const ev = this.fill('wheel', this.px, this.py, r);
      ev.dx = dx;
      ev.dy = dy;
      ev.deltaMode = e.deltaMode;
      ev.mod = e.ctrlKey || e.metaKey; // Pinch-Zoom auf Trackpads = ctrl+wheel
      if (r.handler.ev(ev, r.arg) === true) {
        invalidate();
        break;
      }
    }
  };

  private onContext = (e: MouseEvent): void => {
    e.preventDefault();
    this.pos(e);
    this.setMods(e);
    if (this.longFired) return; // Touch: Long-Press bereits behandelt
    const r = this.top(this.px, this.py);
    if (r) this.send(r.handler, r.arg, 'context', this.px, this.py, r);
  };

  destroy(): void {
    this.canvas.removeEventListener('pointerdown', this.onDown);
    this.canvas.removeEventListener('pointermove', this.onMove);
    this.canvas.removeEventListener('pointerup', this.onUp);
    this.canvas.removeEventListener('pointercancel', this.onCancel);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('contextmenu', this.onContext);
  }
}
