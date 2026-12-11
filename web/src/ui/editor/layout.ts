/**
 * Block layout: produces cached draw items per block, text boxes with
 * source↔display mapping (for caret, selection, hit testing) and clickable areas.
 * Markdown syntax is NEVER shown – not even in the block with the caret.
 */
import type { Color, FontSpec, ImageHandle, Renderer, TextRun } from '../../contracts';
import { calloutPrefixLen, quotePrefixLen, type Block } from '../../core/md/blocks';
import { buildVisMap } from '../../core/editor/mapping';
import { BOLD, CODE, HIGHLIGHT, ITALIC, LINK, MARK, STRIKE, UNDER, WIKI, parseInline, type Span } from '../../core/md/inline';
import { splitRow, parseTable, type Align } from '../../core/md/table';
import { imageLineOpts, type ImageAlign } from '../../core/md/image';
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
  /** relative to the block */
  y: number;
  h: number;
  base: number;
  /** x offset of the row inside the box (alignment) */
  x0: number;
  dStart: number;
  dEnd: number;
  /** x per display index dStart..dEnd (relative to box.x + x0) */
  xs: Float32Array;
}

export interface TBox {
  /** line relative to the block start */
  line: number;
  sStart: number;
  sEnd: number;
  /** source column (relative to sStart) → display index */
  s2d: Int32Array;
  /** display index → absolute source column (canonical caret positions) */
  d2s: Int32Array;
  /** visible text */
  disp: string;
  rows: Row[];
  x: number;
  y: number;
  w: number;
  h: number;
  /** table: row index*1000 + column, otherwise -1 */
  cell: number;
}

export type HotKind = 'link' | 'wiki' | 'check' | 'page';

export interface Hot {
  x: number;
  y: number;
  w: number;
  h: number;
  kind: HotKind;
  href: string;
  /** relative line */
  line: number;
  /** source column of the visible range (for link editing) */
  src: number;
  /** kind 'page': page id */
  id?: string;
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
  /** relative source line per table row (0 = header) */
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
  /** image block: drawn rectangle (relative to the block) + alignment */
  media: MediaGeom | null;
  table: TableGeom | null;
  /** subpages block: page tree version the layout was built with (-1 = other block) */
  tree: number;
}

export interface MediaGeom {
  x: number;
  y: number;
  w: number;
  h: number;
  align: ImageAlign;
  /** width option from the Markdown (0 = natural) */
  width: number;
  /** image loaded (otherwise placeholder) */
  ready: boolean;
}

export interface LCtx {
  r: Renderer;
  th: Theme;
  themeId: number;
  lines: string[];
  image(url: string): ImageHandle;
  /** subpages of the open page (sorted like the sidebar) */
  subpages(): readonly SubpageInfo[];
  /** changes whenever titles/order of pages change */
  treeVersion(): number;
  /** raw Markdown source view: every line is plain text, no hidden syntax, no decorations */
  source: boolean;
}

export interface SubpageInfo {
  id: string;
  title: string;
  icon: string | null;
}

// ------------------------------------------------------------------ Fonts / metrics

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
/** Source view: padding above/below the lines of a block */
const SOURCE_PAD = 2;

// ------------------------------------------------------------------ Text box

interface BoxOpts {
  raw: boolean;
  /** source up to here is prefix syntax (always hidden) */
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
  /** syntax tokens of the line (code block): draw per token run */
  toks?: Uint32Array | null;
  /** colours per token kind */
  tokCols?: Record<TokKind, Color> | null;
}

const RAW_SPAN: Span[] = [];

// ------------------------------------------------------------------ Syntax tokens (cached per block)

interface TokLine {
  src: string;
  /** state at the start of the line */
  start: number;
  toks: Uint32Array;
  /** state at the end of the line */
  end: number;
}

interface TokCache {
  lang: string;
  lines: TokLine[];
}

const tokCache = new WeakMap<Block, TokCache>();

/**
 * Tokens of the code lines [from, to) of a block. Only lines whose text or entry state has
 * changed are re-tokenized (the cache hangs off the block object and is checked against the source).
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

  // visible text + source ↔ display mapping (syntax is always hidden)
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

  // Wrapping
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
  /** running token index (tokens are ascending, rows run in display order) */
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
      // items relative for now; x is set after alignment
      if (flags & CODE) bgItems.push(item(K_RECT, acc - 2, rowY + 3, w + 4, o.lh - 6, th.codeBg));
      if (flags & HIGHLIGHT) bgItems.push(item(K_RECT, acc - 1, rowY + 2, w + 2, o.lh - 4, withAlpha(th.accent, 0.24)));
      if (toks && tokCols) {
        // draw per token run
        const nt = toks.length;
        let k = a;
        while (k < b) {
          const s = d2s[k];
          while (ti + 1 < nt && (toks[ti + 1] >>> 8) <= s) ti++;
          const kind = toks[ti] & 0xff;
          let e = k + 1;
          while (e < b && (ti + 1 >= nt || (toks[ti + 1] >>> 8) > d2s[e])) e++;
          // do not draw leading whitespace, but include its width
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

// ------------------------------------------------------------------ Blocks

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
  return { width, themeId, height: 0, bg: [], fg: [], boxes: [], hots: [], img: null, imgReady: false, media: null, table: null, tree: -1 };
}

/**
 * Lays out a block. Markdown syntax is always hidden, so the layout no longer
 * depends on the caret (the cache stays valid across cursor movements).
 * In source mode (`L.source`) the block type is ignored: every line becomes its own raw text box.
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

  if (L.source) {
    // Raw Markdown: one text box per line (no hidden syntax, no hots, no table/media geometry)
    let y = SOURCE_PAD;
    for (let i = 0; i < b.count; i++) {
      const s = lines[b.start + i];
      const bx = buildBox(L, lay, i, s, 0, s.length, { ...base, raw: true, font: fonts.code, lh: CODE_LH, x: 0, maxW: W, markTo: 0, y });
      y += bx.h;
    }
    lay.height = y + SOURCE_PAD;
    return lay;
  }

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
      // Fences are syntax: only the code lines themselves get a box (no caret in the fences)
      const from = 1;
      const to = b.closed ? b.count - 1 : b.count;
      // tokens of the code lines (without fences); no language, no highlighting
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
      // pure syntax line: no box → the caret cannot be placed here
      lay.fg.push(item(K_RECT, 0, 14, W, 1, th.lineStrong));
      lay.height = 28;
      break;
    }
    case 'image': {
      let y = 4;
      const img = L.image(b.info);
      const opts = imageLineOpts(L.lines[b.start] ?? '');
      const align: ImageAlign = opts ? opts.align : 'left';
      const want = opts ? opts.width : 0;
      lay.img = img;
      lay.imgReady = img.ready || img.failed;
      if (img.ready && img.width > 0) {
        let w = Math.min(W, want > 0 ? want : img.width);
        let h = (w * img.height) / img.width;
        // without an explicit width: limit tall images
        if (!want && h > 560) { h = 560; w = (h * img.width) / img.height; }
        w = Math.round(w);
        h = Math.round(h);
        const x = imageX(align, W, w);
        lay.fg.push(item(K_IMAGE, x, y, w, h, 0, '', null, img));
        lay.bg.push(item(K_STROKE, x, y, w, h, th.line));
        lay.media = { x, y, w, h, align, width: want, ready: true };
        y += h;
      } else {
        const h = 120;
        const w = want > 0 ? Math.min(W, Math.max(160, want)) : W;
        const x = imageX(align, W, w);
        lay.bg.push(item(K_RECT, x, y, w, h, th.codeBg));
        lay.bg.push(item(K_STROKE, x, y, w, h, th.line));
        const lbl = img.failed ? 'IMAGE NOT FOUND' : 'IMAGE LOADING…';
        const lw = r.measure(lbl, fonts.uiLabel);
        lay.fg.push(item(K_TEXT, x + (w - lw) / 2, y + h / 2 + 4, lw, 0, img.failed ? th.danger : th.textFaint, lbl, fonts.uiLabel));
        lay.media = { x, y, w, h, align, width: want, ready: false };
        y += h;
      }
      lay.height = y + 8;
      break;
    }
    case 'table':
      layoutTable(L, lay, b, W);
      break;
    case 'subpages':
      layoutSubpages(L, lay, W);
      break;
  }
  return lay;
}

/** Subpages block: one link per line (pure syntax line like `---`: no text box, no caret). */
function layoutSubpages(L: LCtx, lay: BlockLayout, W: number): void {
  const r = L.r;
  const th = L.th;
  const kids = L.subpages();
  lay.tree = L.treeVersion();
  const f = fonts.body;
  const bo = baseOff(r, f, BODY_LH);
  let y = 4;
  if (!kids.length) {
    const lbl = 'No subpages';
    lay.fg.push(item(K_TEXT, 0, y + bo, r.measure(lbl, f), 0, th.textFaint, lbl, f));
    lay.height = y + BODY_LH + 4;
    return;
  }
  for (const k of kids) {
    const title = k.title || 'Untitled';
    let x = 0;
    if (k.icon) {
      const iw = Math.ceil(r.measure(k.icon, f));
      lay.fg.push(item(K_TEXT, 0, y + bo, iw, 0, th.text, k.icon, f));
      x = Math.max(LIST_INDENT, iw + 6);
    } else {
      const cy = y + Math.round(BODY_LH / 2);
      lay.fg.push(item(K_STROKE, 4, cy - 6, 10, 12, th.textMuted));
      x = LIST_INDENT;
    }
    const tw = Math.min(Math.ceil(r.measure(title, f)), Math.max(0, W - x));
    lay.fg.push(item(K_TEXT, x, y + bo, tw, 0, th.wikilink, title, f));
    lay.fg.push(item(K_RECT, x, y + bo + 2, tw, 1, withAlpha(th.wikilink, 0.5)));
    lay.hots.push({ x: 0, y, w: x + tw, h: BODY_LH, kind: 'page', href: title, line: 0, src: 0, id: k.id });
    y += BODY_LH + 2;
  }
  lay.height = y + 4;
}

/** x of an image of width w in a column of width W */
export function imageX(align: ImageAlign, W: number, w: number): number {
  return align === 'center' ? Math.round((W - w) / 2) : align === 'right' ? Math.max(0, W - w) : 0;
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
  // natural column widths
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
  // Grid
  lay.bg.unshift(item(K_RECT, 0, mt, tw, rowH[0], th.codeBg));
  lay.fg.push(item(K_STROKE, 0, mt, tw, h, th.lineStrong));
  for (let ri = 1; ri < rowY.length; ri++) lay.fg.push(item(K_RECT, 0, rowY[ri], tw, 1, ri === 1 ? th.lineStrong : th.line));
  for (let c = 1; c < nCols; c++) lay.fg.push(item(K_RECT, colX[c], mt, 1, h, th.line));
  lay.table = { x: 0, y: mt, w: tw, h, colX, colW, rowY, rowH, rowLine, align: model.align };
  lay.height = mt + h + 28; // room for "+ Row"
}

/** Estimate without layout (for virtualization); `source` = raw Markdown view */
export function estimateHeight(b: Block, lines: string[], W: number, source = false): number {
  if (source) return b.count * CODE_LH + SOURCE_PAD * 2;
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
    case 'subpages': return BODY_LH * 3 + 8;
  }
}
