/**
 * Formatierungsleiste bei Selektion: eckige schwebende Leiste über der Auswahl (unter ihr, wenn oben
 * kein Platz ist), harter Versatz-Schatten wie im Theme. Zustand zeigt die aktiven Formate.
 */
import type { Color, Renderer } from '../../contracts';
import { BOLD, CODE, HIGHLIGHT, ITALIC, LINK, STRIKE, UNDER } from '../../core/md/inline';
import { baseline, panel } from '../draw';
import { fonts, type Theme } from '../theme';
import type { Handler, UI, UIEvent } from '../ui';

export type FmtId = 'bold' | 'italic' | 'underline' | 'strike' | 'code' | 'highlight' | 'link';

export interface ToolbarApi {
  /** Bitmaske der aktiven Inline-Formate (Flags aus core/md/inline) */
  formats(): number;
  /** aktueller Blocktyp: text | h1 | h2 | h3 | bullet | ordered | task | quote | code */
  blockKind(): string;
  /** Format an/aus */
  toggle(id: FmtId): void;
  /** Blocktyp-Dropdown an (x, y) öffnen */
  openBlockMenu(x: number, y: number): void;
}

export const BLOCK_KINDS: [string, string][] = [
  ['text', 'Text'], ['h1', 'Überschrift 1'], ['h2', 'Überschrift 2'], ['h3', 'Überschrift 3'],
  ['bullet', 'Aufzählung'], ['ordered', 'Nummerierung'], ['task', 'Checkliste'], ['quote', 'Zitat'], ['code', 'Code'],
];

const H = 40;
const BTN = 32;
const PAD = 4;
/** Flag-Bits (core/md/inline) je Button */
const FLAG: Record<FmtId, number> = {
  bold: BOLD, italic: ITALIC, underline: UNDER, strike: STRIKE, code: CODE, highlight: HIGHLIGHT, link: LINK,
};

const BUTTONS: FmtId[] = ['bold', 'italic', 'underline', 'strike', 'code', 'highlight', 'link'];

/** 16×16-Icons aus Primitiven (eckig, wie im Theme) */
function drawIcon(r: Renderer, id: FmtId | 'chevron', x: number, y: number, c: Color): void {
  x = Math.round(x);
  y = Math.round(y);
  switch (id) {
    case 'bold':
      r.fillRect(x + 4, y + 2, 2.5, 12, c);
      r.strokeRect(x + 4, y + 2, 7, 6, c, 2);
      r.strokeRect(x + 4, y + 7, 8, 7, c, 2);
      break;
    case 'italic':
      r.line(x + 10, y + 3, x + 6, y + 13, c, 2);
      r.fillRect(x + 5, y + 2, 6, 1.5, c);
      r.fillRect(x + 5, y + 12.5, 6, 1.5, c);
      break;
    case 'underline':
      r.fillRect(x + 4, y + 2, 2, 7, c);
      r.fillRect(x + 10, y + 2, 2, 7, c);
      r.fillRect(x + 4, y + 8, 8, 2, c);
      r.fillRect(x + 3, y + 13, 10, 1.5, c);
      break;
    case 'strike':
      r.fillRect(x + 4, y + 2, 8, 2, c);
      r.fillRect(x + 4, y + 12, 8, 2, c);
      r.fillRect(x + 2, y + 7.25, 12, 1.5, c);
      break;
    case 'code':
      r.line(x + 6, y + 4, x + 2.5, y + 8, c, 1.5);
      r.line(x + 2.5, y + 8, x + 6, y + 12, c, 1.5);
      r.line(x + 10, y + 4, x + 13.5, y + 8, c, 1.5);
      r.line(x + 13.5, y + 8, x + 10, y + 12, c, 1.5);
      break;
    case 'highlight':
      r.fillRect(x + 2, y + 4, 12, 8, c);
      r.fillRect(x + 2, y + 2, 12, 1.5, c);
      break;
    case 'link':
      r.strokeRect(x + 1.5, y + 5.5, 6, 5, c, 1.5);
      r.strokeRect(x + 8.5, y + 5.5, 6, 5, c, 1.5);
      r.fillRect(x + 6, y + 7.25, 4, 1.5, c);
      break;
    case 'chevron':
      r.line(x + 4, y + 6, x + 8, y + 10, c, 1.5);
      r.line(x + 8, y + 10, x + 12, y + 6, c, 1.5);
      break;
  }
}

export class FormatToolbar implements Handler {
  private x = 0;
  private y = 0;
  private w = 0;
  private h = H;
  private blockW = 0;

  constructor(private api: ToolbarApi) {}

  /** Leiste über (oder unter) dem Rechteck der Auswahl zeichnen */
  draw(ui: UI, th: Theme, r: Renderer, sel: { x: number; y: number; w: number; h: number }, vx: number, vy: number, vw: number, vh: number): void {
    const kind = this.api.blockKind();
    const label = BLOCK_KINDS.find((k) => k[0] === kind)?.[1] ?? 'Text';
    this.blockW = Math.ceil(r.measure(label, fonts.ui)) + 40;
    this.w = PAD * 2 + BUTTONS.length * BTN + 1 + this.blockW;
    this.h = H;
    let x = Math.round(sel.x + sel.w / 2 - this.w / 2);
    x = Math.max(vx + 8, Math.min(vx + vw - this.w - 8, x));
    let y = Math.round(sel.y - H - 8);
    if (y < vy + 4) y = Math.round(Math.min(sel.y + sel.h + 8, vy + vh - H - 8));
    this.x = x;
    this.y = y;
    panel(r, th, x, y, this.w, H);
    const flags = this.api.formats();
    let bx = x + PAD;
    const by = y + (H - BTN) / 2;
    for (const id of BUTTONS) {
      const hover = ui.isHover(this, id);
      const on = (flags & FLAG[id]) !== 0;
      if (on) r.fillRect(bx, by, BTN, BTN, th.bgSelected);
      else if (hover) r.fillRect(bx, by, BTN, BTN, th.bgHover);
      if (on) r.fillRect(bx, by + BTN - 2, BTN, 2, th.accent);
      drawIcon(r, id, bx + (BTN - 16) / 2, by + (BTN - 16) / 2, on ? th.accent : hover ? th.text : th.textMuted);
      ui.hit(bx, by, BTN, BTN, this, id, 'pointer');
      bx += BTN;
    }
    // Trennlinie + Blocktyp-Dropdown
    r.fillRect(bx, y + 8, 1, H - 16, th.line);
    bx += 1;
    const hov = ui.isHover(this, 'block');
    if (hov) r.fillRect(bx, y + 1, this.blockW, H - 2, th.bgHover);
    r.text(label, bx + 10, baseline(r, fonts.ui, y, H), fonts.ui, th.text);
    drawIcon(r, 'chevron', bx + this.blockW - 26, y + (H - 16) / 2, th.textMuted);
    ui.hit(bx, y + 1, this.blockW, H - 2, this, 'block', 'pointer');
  }

  contains(x: number, y: number): boolean {
    return x >= this.x && y >= this.y && x < this.x + this.w && y < this.y + this.h;
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type === 'wheel') return false; // Scrollen nicht schlucken
    if (e.type === 'click') {
      if (arg === 'block') this.api.openBlockMenu(this.x + this.w - this.blockW, this.y + this.h);
      else this.api.toggle(arg as FmtId);
    }
    return true;
  }
}
