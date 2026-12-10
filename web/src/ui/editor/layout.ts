/**
 * Block-Layout: erzeugt pro Block gecachte Zeichen-Items, Text-Boxen mit
 * Quelltext↔Anzeige-Mapping (für Caret, Selektion, Hit-Test) und klickbare Bereiche.
 * Markdown-Syntax wird NIE angezeigt – auch nicht im Block mit dem Caret.
 */
import type { Color, FontSpec, ImageHandle, Renderer, TextRun } from '../../contracts';
import { calloutPrefixLen, quotePrefixLen, type Block } from '../../core/md/blocks';
import { buildVisMap } from '../../core/editor/mapping';
import { BOLD, CODE, HIGHLIGHT, ITALIC, LINK, MARK, STRIKE, UNDER, WIKI, parseInline, type Span } from '../../core/md/inline';
import { splitRow, parseTable, type Align } from '../../core/md/table';
import { TOK_KINDS, highlightLine, tokColors, type TokKind } from '../code/highlight';
import { fonts, leading, withAlpha, type Theme } from '../theme';

export const K_RECT = 0;
export const K_STROKE = 1;
export const K_LINE = 2;
export const K_TEXT = 3;
export const K_IMAGE = 4;

export interface Item {
  k: number;
  x: number;
  y: number;
  w: number;
  h: number;
  c: Color;
  s: string;
  f: FontSpec | null;
  img: ImageHandle | null;
}

export interface Row {
  /** relativ zum Block */
  y: number;
  h: number;
  base: number;
  /** x-Versatz der Zeile innerhalb der Box (Ausrichtung) */
  x0: number;
  dStart: number;
  dEnd: number;
  /** x je Anzeige-Index dStart..dEnd (relativ zu box.x + x0) */
  xs: Float32Array;
}

export interface TBox {
  /** Zeile relativ zum Blockanfang */
  line: number;
  sStart: number;
  sEnd: number;
  /** Quelltext-Spalte (relativ zu sStart) → Anzeige-Index */
  s2d: Int32Array;
  /** Anzeige-Index → absolute Quelltext-Spalte (kanonische Caret-Positionen) */
  d2s: Int32Array;
  /** sichtbarer Text */
  disp: string;
  rows: Row[];
  x: number;
  y: number;
  w: number;
  h: number;
  /** Tabelle: Zeilenindex*1000 + Spalte, sonst -1 */
  cell: number;
}

export type HotKind = 'link' | 'wiki' | 'check';

export interface Hot {
  x: number;
  y: number;
  w: number;
  h: number;
  kind: HotKind;
  href: string;
  /** relative Zeile */
  line: number;
  /** Quelltext-Spalte des sichtbaren Bereichs (für Link-Bearbeitung) */
  src: number;
}

export interface TableGeom {
  x: number;
  y: number;
  w: number;
  h: number;
  colX: number[];
  colW: number[];
  rowY: number[];
  rowH: number[];
  /** rel. Quelltextzeile je Tabellenzeile (0 = Kopf) */
  rowLine: number[];
  align: Align[];
}

export interface BlockLayout {
  width: number;
  themeId: number;
  height: number;
  bg: Item[];
  fg: Item[];
  boxes: TBox[];
  hots: Hot[];
  img: ImageHandle | null;
  imgReady: boolean;
  table: TableGeom | null;
}

export interface LCtx {
  r: Renderer;
  th: Theme;
  themeId: number;
  lines: string[];
  image(url: string): ImageHandle;
}

// ------------------------------------------------------------------ Fonts / Metriken

const variantCache = new Map<string, FontSpec>();
export function variant(base: FontSpec, flags: number): FontSpec {
  const f = flags & (BOLD | ITALIC | CODE);
  if (!f) return base;
  const key = base.family + base.size + '/' + base.weight + (base.italic ? 'i' : '') + '/' + f;
  let v = variantCache.get(key);
  if (!v) {
    if (f & CODE) v = { family: 'mono', size: Math.round(base.size * 0.875), weight: (f & BOLD) || base.weight >= 600 ? 700 : 400 };
    else v = { family: base.family, size: base.size, weight: f & BOLD ? 700 : base.weight, italic: !!(f & ITALIC) || base.italic };
    variantCache.set(key, v);
  }
  return v;
}

export function lineH(font: FontSpec, lead: number): number {
  return Math.round(font.size * lead);
}

function baseOff(r: Renderer, font: FontSpec, lh: number): number {
  const m = r.fontMetrics(font);
  return Math.round((lh - (m.ascent + m.descent)) / 2 + m.ascent);
}

function item(k: number, x: number, y: number, w: number, h: number, c: Color, s = '', f: FontSpec | null = null, img: ImageHandle | null = null): Item {
  return { k, x, y, w, h, c, s, f, img };
}

export const BODY_LH = lineH(fonts.body, leading.body);
export const CODE_LH = lineH(fonts.code, leading.code);
const LIST_INDENT = 24;
const PARA_PAD = 1;

// ------------------------------------------------------------------ Text-Box

interface BoxOpts {
  raw: boolean;
  /** Quelltext bis hierhin ist Präfix-Syntax (wird immer ausgeblendet) */
  markTo: number;
  font: FontSpec;
  color: Color;
  x: number;
  y: number;
  maxW: number;
  lh: number;
  extraFlags: number;
  align: Align;
  cell: number;
  /** Syntax-Tokens der Zeile (Codeblock): Zeichnen pro Token-Lauf */
  toks?: Uint32Array | null;
  /** Farben je Token-Art */
  tokCols?: Record<TokKind, Color> | null;
}

const RAW_SPAN: Span[] = [];

// ------------------------------------------------------------------ Syntax-Tokens (pro Block gecacht)

interface TokLine {
  src: string;
  /** Zustand am Zeilenanfang */
  start: number;
  toks: Uint32Array;
  /** Zustand am Zeilenende */
  end: number;
}

interface TokCache {
  lang: string;
  lines: TokLine[];
}

const tokCache = new WeakMap<Block, TokCache>();

/**
 * Tokens der Codezeilen [from, to) eines Blocks. Nur Zeilen, deren Text oder Eingangszustand sich
 * geändert hat, werden neu zerlegt (der Cache hängt am Block-Objekt und wird am Quelltext geprüft).
 */
export function tokensFor(b: Block, lang: string, lines: string[], from: number, to: number): TokCache {
  let c = tokCache.get(b);
  if (!c) {
    c = { lang, lines: [] };
    tokCache.set(b, c);
  } else if (c.lang !== lang) {
    c.lang = lang;
    c.lines.length = 0;
  }
  const n = to - from;
  let state = 0;
  for (let i = 0; i < n; i++) {
    const src = lines[from + i];
    const old = c.lines[i];
    if (old && old.src === src && old.start === state) {
      state = old.end;
      continue;
    }
    const r = highlightLine(lang, src, state);
    c.lines[i] = { src, start: state, toks: r.tokens, end: r.endState };
    state = r.endState;
  }
  c.lines.length = n;
  return c;
}

function colorFor(th: Theme, flags: number, base: Color): Color {
  if (flags & MARK) return th.textFaint;
  if (flags & WIKI) return th.wikilink;
  if (flags & LINK) return th.accent;
  return base;
}

function buildBox(L: LCtx, lay: BlockLayout, relLine: number, s: string, s0: number, s1: number, o: BoxOpts): TBox {
  const r = L.r;
  const th = L.th;
  let spans: Span[];
  if (o.raw) {
    RAW_SPAN.length = 0;
    if (o.markTo > s0) RAW_SPAN.push({ start: s0, end: o.markTo, flags: MARK, href: null });
    if (s1 > Math.max(s0, o.markTo)) RAW_SPAN.push({ start: Math.max(s0, o.markTo), end: s1, flags: 0, href: null });
    spans = RAW_SPAN;
  } else {
    spans = o.markTo > s0 ? [{ start: s0, end: o.markTo, flags: MARK, href: null }] : [];
    const inl = parseInline(s, Math.max(s0, o.markTo), s1);
    for (let i = 0; i < inl.length; i++) spans.push(inl[i]);
  }

  // Sichtbarer Text + Mapping Quelltext ↔ Anzeige (Syntax ist immer ausgeblendet)
  const map = buildVisMap(s, s0, s1, spans);
  const { s2d, d2s, disp } = map;
  const runs: TextRun[] = [];
  const runFlags: number[] = [];
  const runHref: (string | null)[] = [];
  for (let si = 0; si < spans.length; si++) {
    const sp = spans[si];
    if (sp.flags & MARK) continue;
    const a = Math.max(s0, sp.start);
    const b = Math.min(s1, sp.end);
    if (b <= a) continue;
    const d0 = s2d[a - s0];
    const d1 = s2d[b - s0];
    if (d1 <= d0) continue;
    const flags = sp.flags | o.extraFlags;
    const font = variant(o.font, flags);
    const last = runs.length - 1;
    if (last >= 0 && runs[last].font === font && runFlags[last] === flags && runHref[last] === sp.href) runs[last].end = d1;
    else {
      runs.push({ start: d0, end: d1, font });
      runFlags.push(flags);
      runHref.push(sp.href);
    }
  }

  // Umbruch
  let wl: { start: number; end: number }[];
  if (!disp.length) wl = [{ start: 0, end: 0 }];
  else if (runs.length === 1) wl = r.wrap(disp, runs[0].font, o.maxW);
  else wl = r.wrapRuns(disp, runs, o.maxW);
  if (!wl.length) wl = [{ start: 0, end: disp.length }];

  const box: TBox = { line: relLine, sStart: s0, sEnd: s1, s2d, d2s, disp, rows: [], x: o.x, y: o.y, w: o.maxW, h: 0, cell: o.cell };
  const bo = baseOff(r, o.font, o.lh);
  const fm = r.fontMetrics(o.font);
  const toks = o.toks ?? null;
  const tokCols = o.tokCols ?? null;
  /** laufender Token-Index (Tokens sind aufsteigend, die Zeilen laufen in Anzeige-Reihenfolge) */
  let ti = 0;
  for (let li = 0; li < wl.length; li++) {
    const dStart = li === 0 ? 0 : wl[li].start;
    const dEnd = li === wl.length - 1 ? disp.length : wl[li + 1].start;
    const xs = new Float32Array(dEnd - dStart + 1);
    let acc = 0;
    const rowY = o.y + li * o.lh;
    const textItems: Item[] = [];
    const bgItems: Item[] = [];
    const rowHots: Hot[] = [];
    for (let ri = 0; ri < runs.length; ri++) {
      const run = runs[ri];
      const a = Math.max(run.start, dStart);
      const b = Math.min(run.end, dEnd);
      if (b <= a) continue;
      const sub = disp.slice(a, b);
      const cp = r.caretPositions(sub, run.font);
      for (let k = a; k <= b; k++) xs[k - dStart] = acc + cp[k - a];
      const w = cp[b - a];
      const flags = runFlags[ri];
      const col = colorFor(th, flags, o.color);
      // Items vorerst relativ; x wird nach Ausrichtung gesetzt
      if (flags & CODE) bgItems.push(item(K_RECT, acc - 2, rowY + 3, w + 4, o.lh - 6, th.codeBg));
      if (flags & HIGHLIGHT) bgItems.push(item(K_RECT, acc - 1, rowY + 2, w + 2, o.lh - 4, withAlpha(th.accent, 0.24)));
      if (toks && tokCols) {
        // Zeichnen pro Token-Lauf
        const nt = toks.length;
        let k = a;
        while (k < b) {
          const s = d2s[k];
          while (ti + 1 < nt && (toks[ti + 1] >>> 8) <= s) ti++;
          const kind = toks[ti] & 0xff;
          let e = k + 1;
          while (e < b && (ti + 1 >= nt || (toks[ti + 1] >>> 8) > d2s[e])) e++;
          // führenden Leerraum nicht mitzeichnen, aber seine Breite einrechnen
          const seg = disp.slice(k, e);
          const txt = seg.trimEnd();
          const lead = seg.length - seg.trimStart().length;
          if (txt.length > lead) {
            const x = acc + cp[k + lead - a];
            textItems.push(item(K_TEXT, x, rowY + bo, acc + cp[e - a] - x, 0, tokCols[TOK_KINDS[kind]] ?? col, txt.slice(lead), run.font));
          }
          k = e;
        }
      } else {
        const trimmed = sub.trimEnd();
        if (trimmed.length) textItems.push(item(K_TEXT, acc, rowY + bo, w, 0, col, trimmed, run.font));
      }
      if (flags & STRIKE) textItems.push(item(K_LINE, acc, rowY + bo - Math.round(fm.ascent * 0.32), w, 0, col));
      if (flags & UNDER) textItems.push(item(K_LINE, acc, rowY + bo + 2, w, 0, col));
      if (flags & (LINK | WIKI)) {
        textItems.push(item(K_RECT, acc, rowY + bo + 2, w, 1, withAlpha(col, 0.5)));
        rowHots.push({ x: acc, y: rowY, w, h: o.lh, kind: flags & WIKI ? 'wiki' : 'link', href: runHref[ri] ?? '', line: relLine, src: d2s[a] });
      }
      acc += w;
    }
    if (!runs.length) xs[0] = 0;
    const rowW = acc;
    let x0 = 0;
    if (o.align === 'right') x0 = Math.max(0, o.maxW - rowW);
    else if (o.align === 'center') x0 = Math.max(0, (o.maxW - rowW) / 2);
    const dx = o.x + x0;
    for (const it of bgItems) {
      it.x += dx;
      lay.bg.push(it);
    }
    for (const it of textItems) {
      it.x += dx;
      lay.fg.push(it);
    }
    for (const h of rowHots) {
      h.x += dx;
      lay.hots.push(h);
    }
    box.rows.push({ y: rowY, h: o.lh, base: rowY + bo, x0, dStart, dEnd, xs });
  }
  box.h = wl.length * o.lh;
  lay.boxes.push(box);
  return box;
}

// ------------------------------------------------------------------ Blöcke

function headingFont(level: number): FontSpec {
  return level === 1 ? fonts.h1 : level === 2 ? fonts.h2 : level === 3 ? fonts.h3 : fonts.h4;
}

export function calloutColor(th: Theme, kind: string): Color {
  switch (kind) {
    case 'tip': case 'success': case 'done': case 'check': return th.ok;
    case 'warning': case 'caution': case 'attention': case 'question': case 'help': return th.warn;
    case 'danger': case 'error': case 'bug': case 'failure': case 'fail': return th.danger;
    default: return th.accent;
  }
}

function newLayout(width: number, themeId: number): BlockLayout {
  return { width, themeId, height: 0, bg: [], fg: [], boxes: [], hots: [], img: null, imgReady: false, table: null };
}

/**
 * Layoutet einen Block. Markdown-Syntax wird immer ausgeblendet; das Layout hängt daher nicht
 * mehr vom Caret ab (Cache bleibt über Cursor-Bewegungen hinweg gültig).
 */
export function layoutBlock(L: LCtx, b: Block, W: number): BlockLayout {
  const lay = newLayout(W, L.themeId);
  const th = L.th;
  const r = L.r;
  const lines = L.lines;
  const first = lines[b.start];
  const base: BoxOpts = {
    raw: false, markTo: 0, font: fonts.body, color: th.text, x: 0, y: 0, maxW: W, lh: BODY_LH, extraFlags: 0, align: null, cell: -1,
  };

  switch (b.type) {
    case 'blank':
    case 'para': {
      const bx = buildBox(L, lay, 0, first, 0, first.length, { ...base, y: PARA_PAD });
      lay.height = bx.h + PARA_PAD * 2;
      break;
    }
    case 'heading': {
      const f = headingFont(b.level);
      const lh = lineH(f, leading.heading);
      const mt = b.level === 1 ? 28 : b.level === 2 ? 22 : b.level === 3 ? 16 : 12;
      const bx = buildBox(L, lay, 0, first, 0, first.length, { ...base, font: f, lh, y: mt, markTo: b.prefix });
      lay.height = mt + bx.h + 6;
      break;
    }
    case 'bullet':
    case 'ordered':
    case 'task': {
      const ix = Math.min(b.level, 8) * LIST_INDENT;
      let mw = LIST_INDENT;
      let numStr = '';
      if (b.type === 'ordered') {
        numStr = b.info;
        mw = Math.max(LIST_INDENT, Math.ceil(r.measure(numStr, fonts.body)) + 8);
      } else if (b.type === 'task') mw = 28;
      const done = b.type === 'task' && b.checked;
      const bx = buildBox(L, lay, 0, first, b.prefix, first.length, {
        ...base, x: ix + mw, y: PARA_PAD, maxW: Math.max(40, W - ix - mw), color: done ? th.textMuted : th.text, extraFlags: done ? STRIKE : 0,
      });
      const cy = PARA_PAD + Math.round(BODY_LH / 2);
      if (b.type === 'bullet') {
        const lvl = b.level % 3;
        if (lvl === 0) lay.fg.push(item(K_RECT, ix + 8, cy - 3, 6, 6, th.text));
        else if (lvl === 1) lay.fg.push(item(K_STROKE, ix + 8, cy - 3, 6, 6, th.text));
        else lay.fg.push(item(K_RECT, ix + 7, cy - 1, 8, 2, th.text));
      } else if (b.type === 'ordered') {
        const nw = r.measure(numStr, fonts.body);
        lay.fg.push(item(K_TEXT, ix + mw - 8 - nw, bx.rows[0].base, nw, 0, th.textMuted, numStr, fonts.body));
      } else {
        const s = 16;
        const x = ix + 2;
        const y = cy - s / 2;
        if (b.checked) {
          lay.fg.push(item(K_RECT, x, y, s, s, th.checkboxOn));
          lay.fg.push(item(K_LINE, x + 3.5, y + 8, 3.5, 3.5, th.accentText));
          lay.fg.push(item(K_LINE, x + 7, y + 11.5, 5.5, -7, th.accentText));
        } else {
          lay.fg.push(item(K_STROKE, x, y, s, s, th.lineStrong));
        }
        lay.hots.push({ x: x - 4, y: y - 4, w: s + 8, h: s + 8, kind: 'check', href: '', line: 0, src: b.prefix });
      }
      lay.height = bx.h + PARA_PAD * 2;
      break;
    }
    case 'quote':
    case 'callout': {
      const isC = b.type === 'callout';
      const kc = isC ? calloutColor(th, b.info) : th.quoteBar;
      const pad = isC ? 12 : 0;
      let y = isC ? 8 : 2;
      const x0 = isC ? 16 : 18;
      for (let i = 0; i < b.count; i++) {
        const s = lines[b.start + i];
        if (i === 0 && isC) {
          const pl = calloutPrefixLen(s);
          const lbl = b.info.toUpperCase();
          const lf = fonts.uiLabel;
          const lw = Math.ceil(r.measure(lbl, lf));
          lay.fg.push(item(K_TEXT, x0, y + baseOff(r, lf, BODY_LH), lw, 0, kc, lbl, lf));
          const bx = buildBox(L, lay, 0, s, pl, s.length, { ...base, x: x0 + lw + 10, y, maxW: W - x0 - lw - 10 - pad, font: fonts.bodyBold });
          y += bx.h + 2;
          continue;
        }
        const pl = quotePrefixLen(s);
        const bx = buildBox(L, lay, i, s, 0, s.length, {
          ...base, x: x0, y, maxW: W - x0 - pad, markTo: pl, color: isC ? th.text : th.textMuted,
        });
        y += bx.h;
      }
      y += isC ? 8 : 2;
      if (isC) {
        lay.bg.unshift(item(K_RECT, 0, 4, W, y - 4, withAlpha(kc, 0.07)));
        lay.bg.splice(1, 0, item(K_RECT, 0, 4, 3, y - 4, kc));
      } else {
        lay.bg.unshift(item(K_RECT, 0, 4, 3, y - 8, kc));
      }
      lay.height = y + 4;
      break;
    }
    case 'code': {
      const pad = 12;
      const mt = 6;
      let y = mt + pad;
      // Fences sind Syntax: nur die Codezeilen selbst bekommen eine Box (kein Caret in den Fences)
      const from = 1;
      const to = b.closed ? b.count - 1 : b.count;
      // Tokens der Codezeilen (ohne Fences); ohne Sprache kein Highlighting
      const toks = b.info ? tokensFor(b, b.info, lines, b.start + 1, b.start + b.count - (b.closed ? 1 : 0)) : null;
      const tokCols = toks ? tokColors(th) : null;
      for (let i = from; i < to; i++) {
        const s = lines[b.start + i];
        const bx = buildBox(L, lay, i, s, 0, s.length, {
          ...base, raw: true, x: pad, y, maxW: W - pad * 2, font: fonts.code, lh: CODE_LH, color: th.text, markTo: 0,
          toks: toks ? toks.lines[i - 1].toks : null, tokCols,
        });
        y += bx.h;
      }
      if (to <= from) y += CODE_LH;
      y += pad;
      lay.bg.unshift(item(K_RECT, 0, mt, W, y - mt, th.codeBg));
      lay.bg.splice(1, 0, item(K_STROKE, 0, mt, W, y - mt, th.line));
      if (b.info) {
        const lbl = b.info.toUpperCase();
        const lw = r.measure(lbl, fonts.uiLabel);
        lay.fg.push(item(K_TEXT, W - pad - lw, mt + 16, lw, 0, th.textFaint, lbl, fonts.uiLabel));
      }
      lay.height = y + 6;
      break;
    }
    case 'hr': {
      // reine Syntax-Zeile: keine Box → der Caret kann hier nicht stehen
      lay.fg.push(item(K_RECT, 0, 14, W, 1, th.lineStrong));
      lay.height = 28;
      break;
    }
    case 'image': {
      let y = 4;
      const img = L.image(b.info);
      lay.img = img;
      lay.imgReady = img.ready || img.failed;
      if (img.ready && img.width > 0) {
        let w = Math.min(W, img.width);
        let h = (w * img.height) / img.width;
        if (h > 560) { h = 560; w = (h * img.width) / img.height; }
        lay.fg.push(item(K_IMAGE, 0, y, Math.round(w), Math.round(h), 0, '', null, img));
        lay.bg.push(item(K_STROKE, 0, y, Math.round(w), Math.round(h), th.line));
        y += Math.round(h);
      } else {
        const h = 120;
        lay.bg.push(item(K_RECT, 0, y, W, h, th.codeBg));
        lay.bg.push(item(K_STROKE, 0, y, W, h, th.line));
        const lbl = img.failed ? 'BILD NICHT GEFUNDEN' : 'BILD LÄDT …';
        const lw = r.measure(lbl, fonts.uiLabel);
        lay.fg.push(item(K_TEXT, (W - lw) / 2, y + h / 2 + 4, lw, 0, img.failed ? th.danger : th.textFaint, lbl, fonts.uiLabel));
        y += h;
      }
      lay.height = y + 8;
      break;
    }
    case 'table':
      layoutTable(L, lay, b, W);
      break;
  }
  return lay;
}

function layoutTable(L: LCtx, lay: BlockLayout, b: Block, W: number): void {
  const th = L.th;
  const r = L.r;
  const lines = L.lines;
  const model = parseTable(lines.slice(b.start, b.start + b.count));
  const nCols = model.header.length;
  const rowLine: number[] = [0];
  for (let i = 2; i < b.count; i++) rowLine.push(i);
  const cellsPerRow = rowLine.map((rl) => splitRow(lines[b.start + rl]));
  const PADX = 10;
  const PADY = 6;
  // natürliche Spaltenbreiten
  const nat: number[] = new Array(nCols).fill(48);
  for (let ri = 0; ri < cellsPerRow.length; ri++) {
    const cells = cellsPerRow[ri];
    for (let c = 0; c < nCols && c < cells.length; c++) {
      const w = r.measure(cells[c].text, ri === 0 ? fonts.bodyBold : fonts.body) + PADX * 2 + 2;
      if (w > nat[c]) nat[c] = Math.min(360, w);
    }
  }
  let sum = 0;
  for (const w of nat) sum += w;
  const colW = nat.slice();
  if (sum > W) {
    const flex = sum - nCols * 48;
    const excess = sum - W;
    for (let c = 0; c < nCols; c++) colW[c] = Math.max(48, nat[c] - (flex > 0 ? (excess * (nat[c] - 48)) / flex : 0));
  }
  const colX: number[] = [];
  let cx = 0;
  for (let c = 0; c < nCols; c++) { colX.push(cx); cx += colW[c]; }
  const tw = Math.min(cx, Math.max(W, cx));
  const mt = 8;
  let y = mt;
  const rowY: number[] = [];
  const rowH: number[] = [];
  for (let ri = 0; ri < rowLine.length; ri++) {
    const rl = rowLine[ri];
    const s = lines[b.start + rl];
    const cells = cellsPerRow[ri];
    let maxH = BODY_LH;
    for (let c = 0; c < nCols && c < cells.length; c++) {
      const cell = cells[c];
      const id = ri * 1000 + c;
      const bx = buildBox(L, lay, rl, s, cell.start, cell.end, {
        raw: false, markTo: 0, font: ri === 0 ? fonts.bodyBold : fonts.body, color: th.text,
        x: colX[c] + PADX, y: y + PADY, maxW: Math.max(16, colW[c] - PADX * 2), lh: BODY_LH, extraFlags: 0, align: model.align[c], cell: id,
      });
      maxH = Math.max(maxH, bx.h);
    }
    rowY.push(y);
    rowH.push(maxH + PADY * 2);
    y += maxH + PADY * 2;
  }
  const h = y - mt;
  // Gitter
  lay.bg.unshift(item(K_RECT, 0, mt, tw, rowH[0], th.codeBg));
  lay.fg.push(item(K_STROKE, 0, mt, tw, h, th.lineStrong));
  for (let ri = 1; ri < rowY.length; ri++) lay.fg.push(item(K_RECT, 0, rowY[ri], tw, 1, ri === 1 ? th.lineStrong : th.line));
  for (let c = 1; c < nCols; c++) lay.fg.push(item(K_RECT, colX[c], mt, 1, h, th.line));
  lay.table = { x: 0, y: mt, w: tw, h, colX, colW, rowY, rowH, rowLine, align: model.align };
  lay.height = mt + h + 28; // Platz für „+ Zeile“
}

/** Schätzung ohne Layout (für Virtualisierung) */
export function estimateHeight(b: Block, lines: string[], W: number): number {
  const cpl = Math.max(20, W / 8.6);
  switch (b.type) {
    case 'blank': return BODY_LH + 2 * PARA_PAD;
    case 'para': return Math.max(1, Math.ceil(lines[b.start].length / cpl)) * BODY_LH + 2 * PARA_PAD;
    case 'heading': return b.level === 1 ? 77 : b.level === 2 ? 61 : b.level === 3 ? 48 : 41;
    case 'bullet': case 'ordered': case 'task': return Math.max(1, Math.ceil(lines[b.start].length / (cpl - 4))) * BODY_LH + 2 * PARA_PAD;
    case 'quote': case 'callout': return b.count * BODY_LH + 20;
    case 'code': return Math.max(1, b.count - 2) * CODE_LH + 36;
    case 'hr': return 28;
    case 'image': return 240;
    case 'table': return (b.count - 1) * (BODY_LH + 12) + 44;
  }
}
