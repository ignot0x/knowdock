/**
 * WYSIWYG editor in the canvas: virtualized blocks with cached layout, caret/selection over
 * visible characters (Markdown syntax is never visible), undo/redo, shortcuts, list logic,
 * table editing, slash menu, wikilink autocomplete, search (Ctrl+F), backlinks, page title.
 */
import type { ImageHandle, Page, Renderer, SearchResult } from '../../contracts';
import { Doc, cmpPos, cursor, endOf, eqPos, pos, selEmpty, selFrom, selTo, type Pos, type Sel } from '../../core/editor/doc';
import { History, type Change, type EditKind } from '../../core/editor/history';
import { adjustPaste, backspaceAtStart, listContinuation, outdent, toggleTask, linePrefixLen } from '../../core/editor/commands';
import { blockAutoformat } from '../../core/editor/autofmt';
import { FMT, expandDelete, findLinkAt, formatState, removeLink, setLinkUrl, sliceMarkdown, toggleFormat, wrapLink } from '../../core/editor/format';
import { colAt, snapCol, stepCol, wordAtCol, wordStepCol } from '../../core/editor/mapping';
import { findBlock, isListType, parseBlocks, quotePrefixLen, reparse, SUBPAGES_MD, type Block } from '../../core/md/blocks';
import { splitRow, parseTable, serializeTable, emptyTable, insertRow, deleteRow, insertCol, deleteCol, escapeCell, type Align } from '../../core/md/table';
import { fuzzyFilter } from '../../core/fuzzy';
import { dataUrlToFile, domToMarkdown, htmlHasText, htmlIsSemantic } from '../../core/md/html';
import { markdownToHtml } from '../../core/md/toHtml';
import { linkTarget } from '../../core/md/inline';
import { imageLineOpts, setImageOpts, type ImageAlign } from '../../core/md/image';
import { invalidate, sched, type Animator } from '../../core/scheduler';
import type { Store } from '../../core/store';
import { baseline, fit, icon, iconButton, label, panel, snippet } from '../draw';
import type { Input, Key, TextTarget } from '../input';
import { Menu, type MenuItem } from '../menu';
import { ScrollView } from '../scroll';
import { TextField } from '../textfield';
import { fonts, fontsX, layout as L_, type Theme } from '../theme';
import type { Handler, UI, UIEvent } from '../ui';
import { K_IMAGE, K_LINE, K_RECT, K_STROKE, K_TEXT, estimateHeight, layoutBlock, type BlockLayout, type Hot, type Item, type LCtx, type TBox } from './layout';
import { LinkPopover, type LinkInfo } from './linkpopover';
import { BLOCK_KINDS, FormatToolbar, type FmtId } from './toolbar';
import { ImageBar } from './imagebar';
import { Lightbox } from '../lightbox';

export interface EditorHost {
  r: Renderer;
  ui: UI;
  input: Input;
  store: Store;
  theme(): Theme;
  themeId(): number;
  mobile(): boolean;
  image(url: string): ImageHandle;
  openMenu(m: Menu): void;
  closeMenu(m?: Menu): void;
  openPage(id: string): void;
  openByTitle(title: string): void;
  toast(msg: string, kind?: 'info' | 'error'): void;
  uploadImage(file: File): Promise<string | null>;
  pickImages(): Promise<File[]>;
}

interface Popup {
  kind: 'slash' | 'wiki';
  line: number;
  /** column of the trigger ('/' or the first '[') */
  col: number;
  menu: Menu;
}

interface SlashCmd {
  id: string;
  label: string;
  hint: string;
  keys: string;
}

const SLASH: SlashCmd[] = [
  { id: 'text', label: 'Text', hint: '', keys: 'text paragraph' },
  { id: 'h1', label: 'Heading 1', hint: '#', keys: 'h1 heading title' },
  { id: 'h2', label: 'Heading 2', hint: '##', keys: 'h2 heading' },
  { id: 'h3', label: 'Heading 3', hint: '###', keys: 'h3 heading' },
  { id: 'bullet', label: 'Bulleted list', hint: '-', keys: 'bullet list' },
  { id: 'ordered', label: 'Numbered list', hint: '1.', keys: 'number ordered list' },
  { id: 'task', label: 'To-do', hint: '[ ]', keys: 'todo checkbox task' },
  { id: 'table', label: 'Table', hint: '', keys: 'table grid' },
  { id: 'quote', label: 'Quote', hint: '>', keys: 'quote' },
  { id: 'callout', label: 'Callout', hint: '[!note]', keys: 'callout note' },
  { id: 'code', label: 'Code block', hint: '```', keys: 'code' },
  { id: 'hr', label: 'Divider', hint: '---', keys: 'hr divider line' },
  { id: 'image', label: 'Image', hint: '', keys: 'image upload photo' },
  { id: 'subpages', label: 'Subpages', hint: '', keys: 'subpages children child pages list overview' },
  { id: 'link', label: 'Link page', hint: '[[', keys: 'link wikilink page' },
];

export class EditorView implements TextTarget, Handler, Animator {
  pageId: string | null = null;
  doc = new Doc('');
  blocks: Block[] = [];
  sel: Sel = cursor(pos(0, 0));
  history = new History();
  scroll = new ScrollView();
  title: TextField;
  backlinks: SearchResult[] = [];
  private backlinksFor = '';
  /** the editor has text focus */
  hasFocus = false;
  readOnly = false;

  private tops = new Float64Array(1);
  private topsValid = false;
  private goalX = -1;
  /** caret affinity at a soft wrap: show the caret at the end of the upper visual row */
  private upKey = -1;
  /** set by posAt: the hit was past the end of a wrapped row */
  private posUp = false;
  private selKey = 0;
  private composing: string | null = null;
  private tx: Change[] | null = null;
  private txSel: Sel | null = null;
  private txKind: EditKind = 'other';
  private popup: Popup | null = null;
  private revealPending = false;
  private lastTableBlock: Block | null = null;
  private hoverTable = -1;
  private drag: 'none' | 'select' = 'none';
  private dragWord: [Pos, Pos] | null = null;
  private dragLineMode = false;
  private autoDy = 0;
  /** touch selection: handles/mini toolbar visible while selKey === touchKey */
  private touchKey = -1;
  /** 0 = no handle, 1 = start handle, 2 = end handle is being dragged */
  private hdrag = 0;
  /** offset finger ↔ caret centre while dragging a handle */
  private dragOffY = 0;
  private dragOffX = 0;
  private pendingHot: Hot | null = null;
  private pendingHotLine = -1;
  private ctx: LCtx;
  private themeIdSeen = -1;
  private dateCache = { t: -1, s: '' };
  layoutMs = 0;
  visibleBlocks = 0;

  /** formatting toolbar above the selection */
  private toolbar: FormatToolbar;
  /** link popover (hover) */
  private linkPop: LinkPopover;
  /** image bar (alignment / lightbox) on the hovered or selected image */
  private imageBar: ImageBar;
  /** doc line of the image the bar belongs to (-1 = none) */
  private barLine = -1;
  /** image line under pointer-down (click → lightbox) */
  private pendingImg = -1;
  /** last opened lightbox (null after it was closed via its own close()) */
  lightbox: Lightbox | null = null;
  /** content width: 0 = theme default, > 0 = fixed, < 0 = full width */
  private contentWidth = 0;
  private widthSeen = false;
  /** after setContentWidth: block at the top edge + offset, so the viewport stays anchored */
  private reflowAnchor = -1;
  private reflowOff = 0;

  // Geometry
  vx = 0;
  vy = 0;
  vw = 0;
  vh = 0;
  private cx = 0; // content left (screen)
  W = 0;
  private titleY = 0;
  private blocksY = 0;
  private backY = 0;

  // Search
  searchOpen = false;
  searchField: TextField;
  private matches: number[] = []; // [line, col]*
  private matchLen = 0;
  private matchVersion = -1;
  private matchQuery = '';
  private matchCur = -1;

  constructor(private host: EditorHost) {
    const r = host.r;
    this.ctx = { r, th: host.theme(), themeId: host.themeId(), lines: this.doc.lines, image: (u) => host.image(u),
      subpages: () => (this.pageId ? host.store.children(this.pageId) : []),
      treeVersion: () => host.store.treeVersion,
      source: false,
    };
    this.title = new TextField(r, host.input, {
      font: fonts.title,
      placeholder: 'Untitled',
      wrap: true,
      lineHeight: Math.round(fonts.title.size * 1.2),
      maxLength: 300,
      onChange: (v) => { if (this.pageId) host.store.edit(this.pageId, { title: v }); },
      onSubmit: () => { this.setSel(cursor(pos(0, 0))); this.focus(); },
      onKey: (k) => {
        if (k.key === 'ArrowDown' || (k.key === 'Tab' && !k.shift)) { this.setSel(cursor(pos(0, 0))); this.focus(); return true; }
        return false;
      },
    });
    this.searchField = new TextField(r, host.input, {
      font: fonts.ui,
      placeholder: 'Find in page',
      onChange: () => { this.matchVersion = -1; this.matchCur = -1; this.computeMatches(); this.gotoMatch(0, true); },
      onSubmit: (_v, k) => this.gotoMatch(k.shift ? -1 : 1, false),
      onCancel: () => this.closeSearch(),
    });
    this.toolbar = new FormatToolbar({
      formats: () => this.selFormats(),
      blockKind: () => this.selBlockKind(),
      toggle: (id) => this.toggleFormatId(id),
      openBlockMenu: (x, y) => this.openBlockMenu(x, y),
    });
    this.linkPop = new LinkPopover(r, host.input, {
      open: (info) => this.openLink(info),
      setUrl: (info, url) => this.applyLinkUrl(info, url),
      focusEditor: () => this.focus(),
    });
    this.imageBar = new ImageBar({
      align: () => this.imageAlignAt(this.barLine),
      setAlign: (a) => this.setImageAlign(this.barLine, a),
      open: () => this.openLightbox(this.barLine),
      editable: () => !this.readOnly,
    });
    this.scroll.onScroll = () => { if (this.popup) this.closePopup(); };
  }

  // ================================================================ Loading

  load(page: Page, remote: boolean): void {
    const same = page.id === this.pageId;
    const keepSel = same && remote ? this.sel : null;
    const keepScroll = same ? this.scroll.y : 0;
    this.pageId = page.id;
    this.doc = new Doc(page.content);
    this.ctx.lines = this.doc.lines;
    this.blocks = parseBlocks(this.doc.lines);
    this.topsValid = false;
    this.history.clear();
    this.closePopup();
    this.lastTableBlock = null;
    if (keepSel) {
      this.sel = { anchor: this.doc.clamp(keepSel.anchor), head: this.doc.clamp(keepSel.head) };
    } else {
      this.sel = cursor(pos(0, 0));
    }
    this.selKey++;
    this.matchVersion = -1;
    if (!same || !this.title.focused) this.title.set(page.title);
    if (!same) {
      this.scroll.stop();
      this.scroll.y = 0;
      this.backlinks = [];
      this.backlinksFor = '';
      this.loadBacklinks();
    } else this.scroll.y = keepScroll;
    this.snapSel();
    invalidate();
  }

  clear(): void {
    this.pageId = null;
    this.doc = new Doc('');
    this.ctx.lines = this.doc.lines;
    this.blocks = parseBlocks(this.doc.lines);
    this.topsValid = false;
    this.title.set('');
    this.backlinks = [];
  }

  loadBacklinks(): void {
    const id = this.pageId;
    if (!id) return;
    this.backlinksFor = id;
    this.host.store.api.backlinks(id).then((b) => {
      if (this.backlinksFor === id) { this.backlinks = b; this.topsValid = false; invalidate(); }
    }).catch(() => undefined);
  }

  // ================================================================ Focus

  focus(openKeyboard = true): void {
    this.hasFocus = true;
    this.host.input.focus(this, openKeyboard);
    invalidate();
  }

  blur(): void {
    if (!this.hasFocus) return;
    this.hasFocus = false;
    this.closePopup();
    this.realignLeftTable(null);
    this.lastTableBlock = null;
    this.touchKey = -1;
    this.hdrag = 0;
    this.drag = 'none';
    this.autoDy = 0;
    invalidate();
  }

  // ================================================================ Mode / width

  /** Read-only (shared pages with role `read`): no caret, no input, selection + copy allowed */
  setReadOnly(ro: boolean): void {
    if (this.readOnly === ro) return;
    this.readOnly = ro;
    if (ro) {
      this.closePopup();
      this.linkPop.hide();
    }
    invalidate();
  }

  /**
   * Set the content width: `px > 0` fixed width, `px <= 0` full width (up to the edge of the surface).
   * Without a call, the theme default applies (`layout.contentMaxWidth`).
   */
  setContentWidth(px: number): void {
    const v = Number.isFinite(px) ? px : 0;
    if (this.widthSeen && v === this.contentWidth) return;
    this.contentWidth = v;
    this.widthSeen = true;
    this.reflow();
  }

  /** Raw Markdown source view (plain text, every line editable) instead of the rendered page */
  get sourceMode(): boolean {
    return this.ctx.source;
  }

  /** Switch between the rendered page and the raw Markdown source; the caret stays */
  setSourceMode(on: boolean): void {
    if (this.ctx.source === on) return;
    this.ctx.source = on;
    this.invalidateLayout();
    for (const b of this.blocks) b.height = -1;
    this.topsValid = false;
    this.closePopup();
    this.linkPop.hide();
    this.barLine = -1;
    this.pendingImg = -1;
    this.lastTableBlock = null;
    this.hoverTable = -1;
    if (this.lightbox) this.lightbox.close();
    this.snapSel();
    this.selKey++;
    this.revealPending = true;
    invalidate();
  }

  /** Discard the layout for a new width; the visible viewport stays anchored */
  private reflow(): void {
    // anchor: remember the block at the top edge (restored in draw() after the new wrap)
    let anchor = -1;
    let off = 0;
    if (this.blocks.length && this.topsValid) {
      this.ensureTops();
      anchor = this.blockAtY(Math.max(0, this.scroll.y - this.blocksY));
      off = this.scroll.y - this.blocksY - this.tops[anchor];
    }
    for (const b of this.blocks) b.height = -1;
    this.topsValid = false;
    this.reflowAnchor = anchor;
    this.reflowOff = off;
    invalidate();
  }

  // ================================================================ Editing

  private beginTx(kind: EditKind): boolean {
    if (this.tx) return false;
    this.tx = [];
    this.txSel = { anchor: { ...this.sel.anchor }, head: { ...this.sel.head } };
    this.txKind = kind;
    return true;
  }

  private endTx(): void {
    const ch = this.tx!;
    this.tx = null;
    if (ch.length) {
      this.snapSel();
      this.history.record(ch, this.txSel!, this.sel, this.txKind, performance.now());
      this.changed();
    }
  }

  /** Runs fn as one undo unit. */
  transact(kind: EditKind, fn: () => void): void {
    const outer = this.beginTx(kind);
    try { fn(); } finally { if (outer) this.endTx(); }
  }

  /** Replaces [from, to) with text, returns the end position. Only inside transact()! */
  private rep(from: Pos, to: Pos, text: string): Pos {
    if (this.readOnly) return from;
    const info = this.doc.replace(from, to, text);
    this.tx?.push({ from: { ...from }, removed: info.removed, inserted: text });
    this.afterReplace(info.from.line, info.oldTo.line, info.newTo.line);
    return info.newTo;
  }

  private afterReplace(a: number, oldEnd: number, newEnd: number): void {
    const res = reparse(this.blocks, this.doc.lines, a, oldEnd, newEnd);
    for (let k = res.from; k < res.from + res.added; k++) {
      const b = this.blocks[k];
      // re-layout if content is affected
      if (b.start <= newEnd && b.start + b.count > a) b.lay = null;
      if (b.height < 0) b.height = estimateHeight(b, this.doc.lines, this.W || 600, this.ctx.source);
    }
    this.topsValid = false;
  }

  private changed(): void {
    if (this.pageId) {
      const d = this.doc;
      this.host.store.edit(this.pageId, { contentFn: () => d.text() });
    }
    this.selKey++;
    this.revealPending = true;
    this.updatePopup();
    invalidate();
  }

  setSel(s: Sel, keepGoal = false): void {
    this.sel = { anchor: this.doc.clamp(s.anchor), head: this.doc.clamp(s.head) };
    this.snapSel();
    if (!keepGoal) this.goalX = -1;
    this.selKey++;
    this.revealPending = true;
    this.history.breakGroup();
    this.updatePopup();
    if (!this.tx) this.realignLeftTable(this.sel.head);
    invalidate();
  }

  /**
   * Put the selection on visible positions: hidden syntax (delimiters, block prefixes, fences,
   * dividers, images) is skipped. Called after every change and every selection change –
   * so the caret is never in invisible text.
   */
  private snapSel(): void {
    if (!this.blocks.length) return;
    this.sel = { anchor: this.snap(this.sel.anchor), head: this.snap(this.sel.head) };
  }

  /** source position → nearest visible position */
  private snap(p: Pos): Pos {
    const q = this.doc.clamp(p);
    if (!this.blocks.length) return q;
    const bi = findBlock(this.blocks, q.line);
    const b = this.blocks[bi];
    if (!b) return q;
    const lay = this.layoutOf(bi);
    const rel = q.line - b.start;
    let best: TBox | null = null;
    let bestD = Infinity;
    for (const bx of lay.boxes) {
      if (bx.line !== rel) continue;
      const d = q.col < bx.sStart ? bx.sStart - q.col : q.col > bx.sEnd ? q.col - bx.sEnd : 0;
      if (d < bestD) { bestD = d; best = bx; }
    }
    if (best) return pos(q.line, snapCol(best, q.col));
    return this.nearestEditable(q.line, 1);
  }

  /** First/last visible position of a line (null = line has no visible text) */
  private linePos(l: number, dir: 1 | -1): Pos | null {
    if (l < 0 || l >= this.doc.lineCount) return null;
    const bi = findBlock(this.blocks, l);
    const b = this.blocks[bi];
    if (!b) return null;
    const lay = this.layoutOf(bi);
    const rel = l - b.start;
    let box: TBox | null = null;
    for (const bx of lay.boxes) {
      if (bx.line !== rel) continue;
      if (!box || (dir < 0 ? bx.sEnd > box.sEnd : bx.sStart < box.sStart)) box = bx;
    }
    if (!box) return null;
    return pos(l, snapCol(box, dir > 0 ? box.sStart : box.sEnd));
  }

  /** Next line with visible text (skips fences, dividers, images) */
  private nearestEditable(line: number, dir: 1 | -1): Pos {
    const n = this.doc.lineCount;
    for (let l = line + dir; l >= 0 && l < n; l += dir) {
      const p = this.linePos(l, dir);
      if (p) return p;
    }
    for (let l = line - dir; l >= 0 && l < n; l -= dir) {
      const p = this.linePos(l, dir);
      if (p) return p;
    }
    return this.doc.end();
  }

  private insertText(text: string, kind: EditKind = 'type'): void {
    if (this.readOnly) return;
    const from = selFrom(this.sel);
    const to = selTo(this.sel);
    this.transact(kind, () => {
      const end = this.rep(from, to, text);
      this.sel = cursor(end);
    });
  }

  onText(text: string): void {
    if (this.readOnly) return;
    if (text.includes('\n')) {
      // line breaks from IME/Android: one by one via the Enter logic
      const parts = text.split('\n');
      this.transact('other', () => {
        parts.forEach((p, i) => {
          if (i > 0) this.enter(false);
          if (p) this.typeChars(p);
        });
      });
      return;
    }
    this.typeChars(text);
  }

  private typeChars(text: string): void {
    const src = this.ctx.source;
    const cell = this.cellAt(this.sel.head);
    if (cell) text = text.replace(/\|/g, '\\|');
    // auto-pairs for Markdown characters on a selection
    if (!src && !selEmpty(this.sel) && (text === '*' || text === '_' || text === '`' || text === '~' || text === '=')) {
      const a = selFrom(this.sel), b = selTo(this.sel);
      if (a.line === b.line) {
        const m = text === '~' ? '~~' : text === '=' ? '==' : text;
        this.transact('other', () => {
          this.rep(b, b, m);
          this.rep(a, a, m);
          this.sel = { anchor: pos(a.line, a.col + m.length), head: pos(b.line, b.col + m.length) };
        });
        return;
      }
    }
    const prevType = this.currentBlock?.type;
    const from = selFrom(this.sel);
    const to = selTo(this.sel);
    let end: Pos | null = null;
    this.transact('type', () => {
      end = this.rep(from, to, text);
      this.sel = cursor(end);
    });
    // source view: everything stays literal (no input rules, no slash menu, no wikilink completion)
    if (src) return;
    // input rules (autoformat like Notion): block marker + space, ``` , --- , []
    // own undo unit → undo right after restores the typed characters
    if (end && prevType !== 'code' && prevType !== 'table') {
      const h = end as Pos;
      const r = blockAutoformat(this.doc.lines[h.line], h.col, text, h.line === this.doc.lineCount - 1);
      if (r) {
        const line = this.doc.lines[h.line];
        this.transact('other', () => {
          this.rep(pos(h.line, 0), pos(h.line, line.length), r.lines.join('\n'));
          this.sel = cursor(pos(h.line + r.caretLine, r.caretCol));
        });
      }
    }
    // Triggers
    const h = this.sel.head;
    const line = this.doc.lines[h.line];
    if (text === '/' && !cell) {
      const before = line.slice(0, h.col - 1);
      const pre = linePrefixLen(line);
      if (before.length === pre || /\s$/.test(before)) this.openPopup('slash', h.line, h.col - 1);
    } else if (text === '[' && line.slice(h.col - 2, h.col) === '[[') {
      // auto-complete ]]
      if (line.slice(h.col, h.col + 2) !== ']]') {
        this.transact('other', () => { this.rep(h, h, ']]'); this.sel = cursor(h); });
      }
      this.openPopup('wiki', h.line, h.col - 2);
    }
  }

  // ================================================================ Keyboard

  onKey(k: Key): boolean {
    if (this.popup && this.popup.menu.onKey(k)) return true;
    if (this.readOnly) return this.onKeyReadOnly(k);
    const mod = k.mod;
    const key = k.key;
    if (mod && k.alt) {
      // Ctrl+Alt+1..3 → headings
      const m = /^Digit([1-3])$/.exec(k.code);
      if (m) { this.setBlockKind('h' + m[1]); return true; }
    }
    if (mod && !k.alt) {
      switch (key.toLowerCase()) {
        case 'z': if (k.shift) this.redo(); else this.undo(); return true;
        case 'y': this.redo(); return true;
        case 'a': this.selectAll(); return true;
        case 'b': this.toggleFormatId('bold'); return true;
        case 'i': this.toggleFormatId('italic'); return true;
        case 'u': this.toggleFormatId('underline'); return true;
        case 'e': this.toggleFormatId('code'); return true;
        case 'h': if (k.shift) { this.toggleFormatId('highlight'); return true; } return false;
        case 's': if (k.shift) { this.toggleFormatId('strike'); return true; } this.host.store.flush(); return true;
        case 'k': if (!selEmpty(this.sel)) { this.makeLink(); return true; } return false;
        case 'd': if (k.shift) { this.toggleFormatId('strike'); return true; } return false;
        case 'f': this.openSearch(); return true;
        case 'enter': this.toggleTaskAtCaret(); return true;
      }
      if (key === 'Enter') { this.toggleTaskAtCaret(); return true; }
      // Ctrl+Shift+7/8/9 → numbered list / bulleted list / to-do (via the digit key code, layout-independent)
      if (k.shift) {
        if (k.code === 'Digit7') { this.setBlockKind('ordered'); return true; }
        if (k.code === 'Digit8') { this.setBlockKind('bullet'); return true; }
        if (k.code === 'Digit9') { this.setBlockKind('task'); return true; }
      }
    }
    switch (key) {
      case 'ArrowLeft': this.moveH(-1, k.shift, mod); return true;
      case 'ArrowRight': this.moveH(1, k.shift, mod); return true;
      case 'ArrowUp': if (k.alt) { this.moveLines(-1); return true; } this.moveV(-1, k.shift); return true;
      case 'ArrowDown': if (k.alt) { this.moveLines(1); return true; } this.moveV(1, k.shift); return true;
      case 'Home': this.home(k.shift, mod); return true;
      case 'End': this.end(k.shift, mod); return true;
      case 'PageUp': this.moveV(-1, k.shift, this.vh - 60); return true;
      case 'PageDown': this.moveV(1, k.shift, this.vh - 60); return true;
      case 'Backspace': this.backspace(mod); return true;
      case 'Delete': this.del(mod); return true;
      case 'Enter': this.enter(k.shift); return true;
      case 'Tab': this.tab(k.shift); return true;
      case 'Escape':
        if (this.searchOpen) { this.closeSearch(); return true; }
        if (!selEmpty(this.sel)) { this.setSel(cursor(this.sel.head)); return true; }
        return false;
    }
    return false;
  }

  /** Read-only: navigate, select, copy – everything else is swallowed */
  private onKeyReadOnly(k: Key): boolean {
    const mod = k.mod;
    switch (k.key) {
      case 'ArrowLeft': this.moveH(-1, k.shift, mod); return true;
      case 'ArrowRight': this.moveH(1, k.shift, mod); return true;
      case 'ArrowUp': this.moveV(-1, k.shift); return true;
      case 'ArrowDown': this.moveV(1, k.shift); return true;
      case 'Home': this.home(k.shift, mod); return true;
      case 'End': this.end(k.shift, mod); return true;
      case 'PageUp': this.moveV(-1, k.shift, this.vh - 60); return true;
      case 'PageDown': this.moveV(1, k.shift, this.vh - 60); return true;
      case 'Escape': if (!selEmpty(this.sel)) { this.setSel(cursor(this.sel.head)); return true; } return false;
    }
    if (mod && !k.alt) {
      const key = k.key.toLowerCase();
      if (key === 'a') { this.selectAll(); return true; }
      if (key === 'f') { this.openSearch(); return true; }
      if (key === 'c') return false; // leave copying to the browser
    }
    return true;
  }

  private moveTo(p: Pos, extend: boolean, keepGoal = false): void {
    this.setSel(extend ? { anchor: this.sel.anchor, head: p } : cursor(p), keepGoal);
  }

  /** Move the caret one visible character (or word) – only over visible characters */
  moveH(dir: 1 | -1, extend: boolean, word: boolean): void {
    if (!extend && !selEmpty(this.sel)) {
      this.moveTo(dir < 0 ? selFrom(this.sel) : selTo(this.sel), false);
      return;
    }
    const h = this.sel.head;
    const f = this.findBoxRow(h);
    let p: Pos | null = null;
    if (f) {
      const next = word ? wordStepCol(f.box, h.col, dir) : stepCol(f.box, h.col, dir);
      if (next !== null) p = pos(h.line, next);
    }
    // next box of the same line (table cells)
    if (!p) p = this.adjacentBoxPos(h.line, h.col, dir);
    if (!p) {
      // line change: next line with visible text (fences, dividers, images are skipped)
      const q = this.nearestEditable(h.line, dir);
      p = (dir > 0 ? q.line > h.line : q.line < h.line) ? q : h;
    }
    this.moveTo(p, extend);
  }

  /** Next box of the same line in direction dir (table cells) */
  private adjacentBoxPos(line: number, col: number, dir: 1 | -1): Pos | null {
    const bi = findBlock(this.blocks, line);
    const b = this.blocks[bi];
    if (!b) return null;
    const lay = this.layoutOf(bi);
    const rel = line - b.start;
    let best: TBox | null = null;
    for (const bx of lay.boxes) {
      if (bx.line !== rel) continue;
      if (dir > 0) {
        if (bx.sStart > col && (!best || bx.sStart < best.sStart)) best = bx;
      } else if (bx.sEnd < col && (!best || bx.sEnd > best.sEnd)) best = bx;
    }
    if (!best) return null;
    return pos(line, snapCol(best, dir > 0 ? best.sStart : best.sEnd));
  }

  moveV(dir: 1 | -1, extend: boolean, dist = 0): void {
    const c = this.caretCoords(this.sel.head);
    if (!c) return;
    if (this.goalX < 0) this.goalX = c.x;
    let y = dir < 0 ? c.y - 2 - dist : c.y + c.h + 2 + dist;
    let p: Pos;
    if (y < 0) p = this.nearestEditable(-1, 1);
    else if (y >= this.tops[this.blocks.length]) p = this.nearestEditable(this.doc.lineCount, -1);
    else {
      // skip separator rows/gaps: the hit must be a different visual row
      p = this.posAt(this.goalX, y);
      let guard = 0;
      while (eqPos(p, this.sel.head) && guard++ < 20) {
        y += dir * 8;
        if (y < 0 || y >= this.tops[this.blocks.length]) break;
        p = this.posAt(this.goalX, y);
      }
      // blocks without visible text (divider, image, fences) yield the next line – check the direction
      const h = this.sel.head;
      if (dir > 0 ? p.line < h.line : p.line > h.line) p = this.nearestEditable(h.line, dir);
    }
    const up = this.posUp;
    this.posUp = false;
    this.moveTo(p, extend, true);
    if (up) this.upKey = this.selKey;
  }

  private home(extend: boolean, doc: boolean): void {
    if (doc) { this.moveTo(this.nearestEditable(-1, 1), extend); return; }
    const h = this.sel.head;
    // visual row first, line start on the second press
    const f = this.findBoxRow(h, this.upKey === this.selKey);
    if (!f) { this.moveTo(this.nearestEditable(h.line, -1), extend); return; }
    const rowStart = colAt(f.box, f.row.dStart);
    const lineStart = colAt(f.box, 0);
    this.moveTo(pos(h.line, h.col === rowStart ? lineStart : rowStart), extend);
  }

  private end(extend: boolean, doc: boolean): void {
    if (doc) { this.moveTo(this.nearestEditable(this.doc.lineCount, -1), extend); return; }
    const h = this.sel.head;
    const f = this.findBoxRow(h, this.upKey === this.selKey);
    if (!f) { this.moveTo(this.nearestEditable(h.line, 1), extend); return; }
    const lastRow = f.box.rows[f.box.rows.length - 1];
    const rowEnd = colAt(f.box, f.row.dEnd);
    const lineEnd = colAt(f.box, f.box.disp.length);
    if (f.row !== lastRow) {
      // end of the visual row: after the space at the wrap, but shown on top
      if (rowEnd >= h.col) {
        this.moveTo(pos(h.line, rowEnd), extend);
        this.upKey = this.selKey;
        return;
      }
    }
    this.moveTo(pos(h.line, h.col === rowEnd ? lineEnd : rowEnd), extend);
  }

  selectAll(): void {
    this.setSel({ anchor: this.nearestEditable(-1, 1), head: this.nearestEditable(this.doc.lineCount, -1) });
  }

  undo(): void {
    if (this.readOnly) return;
    const e = this.history.popUndo();
    if (!e) return;
    for (let i = e.changes.length - 1; i >= 0; i--) {
      const c = e.changes[i];
      const info = this.doc.replace(c.from, endOf(c.from, c.inserted), c.removed);
      this.afterReplace(info.from.line, info.oldTo.line, info.newTo.line);
    }
    this.sel = { anchor: this.doc.clamp(e.selBefore.anchor), head: this.doc.clamp(e.selBefore.head) };
    this.snapSel();
    this.changed();
  }

  redo(): void {
    if (this.readOnly) return;
    const e = this.history.popRedo();
    if (!e) return;
    for (const c of e.changes) {
      const info = this.doc.replace(c.from, endOf(c.from, c.removed), c.inserted);
      this.afterReplace(info.from.line, info.oldTo.line, info.newTo.line);
    }
    this.sel = { anchor: this.doc.clamp(e.selAfter.anchor), head: this.doc.clamp(e.selAfter.head) };
    this.snapSel();
    this.changed();
  }

  /** Deletes [from, to) and takes along the delimiters of fully deleted spans */
  private deleteRange(from: Pos, to: Pos): Pos {
    const lines = this.doc.lines;
    let a = from;
    let z = to;
    // source view: delete exactly what is selected (nothing is hidden)
    if (!this.ctx.source) {
      if (a.line === z.line) {
        const [s, e] = expandDelete(lines[a.line], a.col, z.col);
        a = pos(a.line, s);
        z = pos(a.line, e);
      } else {
        a = pos(a.line, expandDelete(lines[a.line], a.col, lines[a.line].length)[0]);
        z = pos(z.line, expandDelete(lines[z.line], 0, z.col)[1]);
      }
    }
    this.transact('del', () => { this.rep(a, z, ''); this.sel = cursor(a); });
    return a;
  }

  private backspace(word: boolean): void {
    if (this.readOnly) return;
    if (!selEmpty(this.sel)) { this.deleteRange(selFrom(this.sel), selTo(this.sel)); return; }
    const h = this.sel.head;
    const line = this.doc.lines[h.line];
    const bi = findBlock(this.blocks, h.line);
    const b = this.blocks[bi];
    // table: do not delete across cell boundaries
    const cell = this.cellAt(h);
    if (cell && h.col <= cell.cells[cell.c].start) {
      if (cell.c > 0 || cell.row > 0) this.tableMove(-1);
      // first cell of a completely empty table: the table itself goes
      else if (this.tableIsEmpty(cell.b)) this.deleteTable(cell.b);
      return;
    }
    const f = this.findBoxRow(h);
    // start of the visible content: heading/list item/quote → paragraph (like Notion)
    if (!this.ctx.source && b && f && h.col === colAt(f.box, 0) && (isListType(b.type) || b.type === 'heading' || b.type === 'quote' || b.type === 'callout')) {
      const first = b.start === h.line;
      const prefix = first ? b.prefix : b.type === 'quote' ? quotePrefixLen(line) : 0;
      const r = backspaceAtStart(line, prefix, isListType(b.type));
      if (r) {
        this.transact('other', () => {
          this.rep(pos(h.line, 0), pos(h.line, line.length), r.line);
          this.sel = cursor(pos(h.line, r.col));
        });
        return;
      }
    }
    if (f) {
      const prev = word ? wordStepCol(f.box, h.col, -1) : stepCol(f.box, h.col, -1);
      if (prev !== null) { this.deleteRange(pos(h.line, prev), h); return; }
    }
    if (h.line === 0) return;
    const pb = this.blocks[findBlock(this.blocks, h.line - 1)];
    // directly below a table: never merge text into the last table row
    if (!this.ctx.source && h.col === 0 && pb && pb.type === 'table' && pb.start + pb.count === h.line) {
      const tl = this.tableLastLine(pb);
      if (line.trim() === '') {
        // the empty line disappears, the caret goes to the end of the last cell
        this.transact('other', () => {
          this.rep(pos(h.line - 1, this.doc.lines[h.line - 1].length), pos(h.line, line.length), '');
          this.sel = cursor(pos(tl, this.lastCellEnd(tl)));
        });
      } else {
        // not empty: only the caret moves into the last cell
        this.setSel(cursor(pos(tl, this.lastCellEnd(tl))));
      }
      return;
    }
    // line start: join with the previous line
    if (this.linePos(h.line - 1, 1) !== null) {
      this.deleteRange(pos(h.line - 1, this.doc.lines[h.line - 1].length), h);
      return;
    }
    // previous line is pure syntax (divider, image): remove the block; fences stay untouched
    if (pb && (pb.type === 'hr' || pb.type === 'image' || pb.type === 'subpages')) this.deleteRange(pos(h.line - 1, 0), pos(h.line, 0));
  }

  private del(word: boolean): void {
    if (this.readOnly) return;
    if (!selEmpty(this.sel)) { this.deleteRange(selFrom(this.sel), selTo(this.sel)); return; }
    const h = this.sel.head;
    const cell = this.cellAt(h);
    if (cell && h.col >= cell.cells[cell.c].end) return;
    const f = this.findBoxRow(h);
    if (f) {
      const next = word ? wordStepCol(f.box, h.col, 1) : stepCol(f.box, h.col, 1);
      if (next !== null) { this.deleteRange(h, pos(h.line, next)); return; }
    }
    // line end: join with the next line
    if (h.line >= this.doc.lineCount - 1) return;
    if (this.linePos(h.line + 1, 1) !== null) {
      this.deleteRange(h, pos(h.line + 1, 0));
      return;
    }
    const nb = this.blocks[findBlock(this.blocks, h.line + 1)];
    if (nb && (nb.type === 'hr' || nb.type === 'image' || nb.type === 'subpages')) this.deleteRange(h, pos(h.line + 1, 0));
  }

  private enter(shift: boolean): void {
    const cell = this.cellAt(this.sel.head);
    if (cell) { this.tableEnter(cell, shift); return; }
    const h0 = selFrom(this.sel);
    const bi = findBlock(this.blocks, h0.line);
    const b = this.blocks[bi];
    this.transact('other', () => {
      if (!selEmpty(this.sel)) {
        const e = this.rep(selFrom(this.sel), selTo(this.sel), '');
        this.sel = cursor(e);
      }
      const h = this.sel.head;
      const line = this.doc.lines[h.line];
      if (b && b.type === 'code') {
        const ind = /^[ \t]*/.exec(line)![0];
        const e = this.rep(h, h, '\n' + (h.line === b.start ? '' : ind));
        this.sel = cursor(e);
        return;
      }
      if (!shift) {
        const c = listContinuation(line, h.col);
        if (c && c.kind === 'exit') {
          this.rep(pos(h.line, 0), pos(h.line, line.length), c.replaceWith);
          this.sel = cursor(pos(h.line, c.replaceWith.length));
          return;
        }
        if (c && c.kind === 'continue') {
          const e = this.rep(h, h, '\n' + c.prefix);
          this.sel = cursor(e);
          return;
        }
      }
      const e = this.rep(h, h, '\n');
      this.sel = cursor(e);
    });
  }

  private tab(shift: boolean): void {
    // source view: plain text – Tab inserts a tab, with a selection the lines are indented
    if (this.ctx.source) {
      if (selEmpty(this.sel) && !shift) { this.insertText('\t', 'type'); return; }
      this.indentLines(shift ? -1 : 1);
      return;
    }
    const cell = this.cellAt(this.sel.head);
    if (cell) { this.tableMove(shift ? -1 : 1); return; }
    const a = selFrom(this.sel);
    const z = selTo(this.sel);
    const bi = findBlock(this.blocks, a.line);
    const b = this.blocks[bi];
    if (b && b.type === 'code' && selEmpty(this.sel) && !shift) { this.insertText('\t', 'type'); return; }
    let anyList = false;
    for (let l = a.line; l <= z.line; l++) {
      const bb = this.blocks[findBlock(this.blocks, l)];
      if (bb && isListType(bb.type)) anyList = true;
    }
    if (!anyList && selEmpty(this.sel) && !shift) { this.insertText('\t', 'type'); return; }
    this.indentLines(shift ? -1 : 1);
  }

  indentLines(dir: 1 | -1): void {
    if (this.readOnly) return;
    const a = selFrom(this.sel);
    const z = selTo(this.sel);
    const anchor = { ...this.sel.anchor };
    const head = { ...this.sel.head };
    this.transact('other', () => {
      for (let l = a.line; l <= z.line; l++) {
        const line = this.doc.lines[l];
        let d = 0;
        if (dir > 0) { this.rep(pos(l, 0), pos(l, 0), '\t'); d = 1; }
        else {
          const nl = outdent(line);
          d = nl.length - line.length;
          if (d) this.rep(pos(l, 0), pos(l, -d), '');
        }
        if (anchor.line === l) anchor.col = Math.max(0, anchor.col + d);
        if (head.line === l) head.col = Math.max(0, head.col + d);
      }
      this.sel = { anchor, head };
    });
  }

  private moveLines(dir: 1 | -1): void {
    if (this.readOnly) return;
    const a = selFrom(this.sel).line;
    const z = selTo(this.sel).line;
    if ((dir < 0 && a === 0) || (dir > 0 && z >= this.doc.lineCount - 1)) return;
    this.transact('other', () => {
      const block = this.doc.lines.slice(a, z + 1).join('\n');
      if (dir < 0) {
        const prev = this.doc.lines[a - 1];
        this.rep(pos(a - 1, 0), pos(z, this.doc.lines[z].length), block + '\n' + prev);
      } else {
        const next = this.doc.lines[z + 1];
        this.rep(pos(a, 0), pos(z + 1, next.length), next + '\n' + block);
      }
      const s = this.sel;
      this.sel = { anchor: pos(s.anchor.line + dir, s.anchor.col), head: pos(s.head.line + dir, s.head.col) };
    });
  }

  /** Toggle a format on the selection (bold, italic, underline, strikethrough, code, highlight) */
  toggleFormatId(id: FmtId): void {
    if (this.readOnly) return;
    if (id === 'link') { this.makeLink(); return; }
    const fmt = FMT[id];
    if (!fmt) return;
    if (this.currentBlock?.type === 'code') return;
    if (selEmpty(this.sel)) {
      // format the word under the caret
      const f = this.findBoxRow(this.sel.head);
      if (!f) return;
      const [ws, we] = wordAtCol(f.box, this.sel.head.col);
      if (we <= ws) return;
      this.sel = { anchor: pos(this.sel.head.line, ws), head: pos(this.sel.head.line, we) };
    }
    const from = selFrom(this.sel);
    const to = selTo(this.sel);
    this.transact('other', () => {
      // bottom to top: earlier lines keep their positions
      let newAnchor = { ...this.sel.anchor };
      let newHead = { ...this.sel.head };
      for (let l = to.line; l >= from.line; l--) {
        const line = this.doc.lines[l];
        const s = l === from.line ? from.col : 0;
        const e = l === to.line ? to.col : line.length;
        if (e <= s) continue;
        const res = toggleFormat(line, s, e, fmt);
        if (res.line === line) continue;
        this.rep(pos(l, 0), pos(l, line.length), res.line);
        if (newAnchor.line === l) newAnchor = pos(l, newAnchor.col === s ? res.a : res.b);
        if (newHead.line === l) newHead = pos(l, newHead.col === s ? res.a : res.b);
      }
      this.sel = { anchor: newAnchor, head: newHead };
    });
    this.focus(false);
  }

  /** Compatibility (mobile toolbar): `**`, `*`, `` ` ``, `~~`, `==`, `<u>` */
  wrapSel(mark: string): void {
    const id: FmtId | null = mark === '**' ? 'bold' : mark === '*' ? 'italic' : mark === '`' ? 'code'
      : mark === '~~' ? 'strike' : mark === '==' ? 'highlight' : mark === '<u>' ? 'underline' : null;
    if (id) this.toggleFormatId(id);
  }

  /** Active inline formats of the selection (bit mask) – for the formatting toolbar */
  private selFormats(): number {
    const a = selFrom(this.sel);
    const z = selTo(this.sel);
    if (a.line === z.line) {
      const f = this.findBoxRow(a);
      if (!f) return 0;
      return formatState(this.doc.lines[a.line], a.col, z.col);
    }
    let all = -1;
    let any = false;
    for (let l = a.line; l <= z.line; l++) {
      const line = this.doc.lines[l];
      const s = l === a.line ? a.col : 0;
      const e = l === z.line ? z.col : line.length;
      if (e <= s) continue;
      const st = formatState(line, s, e);
      if (!st) continue;
      any = true;
      all &= st;
    }
    return any ? all : 0;
  }

  /** Block type of the selection – for the formatting toolbar dropdown */
  private selBlockKind(): string {
    const b = this.blocks.length ? this.blocks[findBlock(this.blocks, selFrom(this.sel).line)] : null;
    if (!b) return 'text';
    switch (b.type) {
      case 'heading': return b.level <= 3 ? 'h' + b.level : 'text';
      case 'bullet': return 'bullet';
      case 'ordered': return 'ordered';
      case 'task': return 'task';
      case 'quote': case 'callout': return 'quote';
      case 'code': return 'code';
      default: return 'text';
    }
  }

  /** Block type dropdown of the formatting toolbar */
  private openBlockMenu(x: number, y: number): void {
    const cur = this.selBlockKind();
    const items: MenuItem[] = BLOCK_KINDS.map(([id, label]) => ({
      label, hint: id === cur ? '✓' : undefined, action: () => { this.setBlockKind(id); this.focus(false); },
    }));
    const m = new Menu(items, x, y);
    m.touch = this.host.mobile();
    m.onClose = () => this.host.closeMenu(m);
    this.host.openMenu(m);
  }

  /** Apply the block type to all lines of the selection (or remove it if all already have it) */
  setBlockKind(kind: string): void {
    if (this.readOnly) return;
    const a = selFrom(this.sel).line;
    const z = selTo(this.sel).line;
    if (kind === 'code') { this.toggleCodeBlock(a, z); return; }
    let all = true;
    for (let l = a; l <= z; l++) {
      const b = this.blocks[findBlock(this.blocks, l)];
      const k = !b ? 'text' : b.type === 'heading' ? 'h' + b.level : b.type === 'callout' ? 'quote' : b.type;
      if (k !== kind) { all = false; break; }
    }
    this.transact('other', () => {
      for (let l = z; l >= a; l--) this.setLineKind(all ? 'text' : kind, l);
    });
    this.focus(false);
  }

  /** Turn the selection into a code block, or unwrap it again */
  private toggleCodeBlock(a: number, z: number): void {
    const ba = this.blocks[findBlock(this.blocks, a)];
    const bz = this.blocks[findBlock(this.blocks, z)];
    const inside = ba?.type === 'code' && bz?.type === 'code';
    this.transact('other', () => {
      if (inside) {
        const first = ba.start;
        const last = ba.start + ba.count - 1;
        const from = ba.closed ? first + 1 : first;
        const to = ba.closed ? last : last + 1;
        const body = this.doc.lines.slice(from, to);
        this.rep(pos(first, 0), pos(last, this.doc.lines[last].length), body.join('\n'));
        this.sel = cursor(pos(first, 0));
      } else {
        const body = this.doc.lines.slice(a, z + 1);
        this.rep(pos(a, 0), pos(z, this.doc.lines[z].length), ['```', ...body, '```'].join('\n'));
        this.sel = cursor(pos(a + 1, 0));
      }
    });
    this.focus(false);
  }

  private makeLink(): void {
    if (this.readOnly || this.ctx.source) return;
    const a = selFrom(this.sel);
    const z = selTo(this.sel);
    if (a.line !== z.line || selEmpty(this.sel)) return;
    const line = this.doc.lines[a.line];
    const text = line.slice(a.col, z.col);
    const url = /^https?:\/\//.test(text.trim()) ? text.trim() : '';
    const res = wrapLink(line, a.col, z.col, url);
    this.transact('other', () => {
      this.rep(pos(a.line, 0), pos(a.line, line.length), res.line);
      this.sel = { anchor: pos(a.line, res.a), head: pos(a.line, res.b) };
    });
    // edit the URL directly (popover in edit mode)
    const c = this.caretCoords(pos(a.line, res.a));
    this.linkPop.edit({
      line: a.line, col: res.a, href: url, wiki: false,
      x: c ? this.cx + c.x : this.cx, y: c ? this.screenY(c.y) : this.vy, w: 4, h: c ? c.h : 20,
    });
  }

  /** Open a link (Ctrl/Cmd+click or tap) */
  private openLink(info: LinkInfo): void {
    if (info.wiki) { this.host.openByTitle(info.href); return; }
    const target = linkTarget(info.href);
    if (target) window.open(target, '_blank', 'noopener');
  }

  /** Set the URL of a link (empty = remove link) */
  private applyLinkUrl(info: LinkInfo, url: string): void {
    if (this.readOnly) return;
    const line = this.doc.lines[info.line];
    if (line === undefined) return;
    const ref = findLinkAt(line, info.col);
    if (!ref) return;
    const next = url.trim() ? setLinkUrl(line, ref, url) : removeLink(line, ref);
    if (next === line) return;
    const col = Math.min(info.col, next.length);
    this.transact('other', () => {
      this.rep(pos(info.line, 0), pos(info.line, line.length), next);
      this.sel = cursor(pos(info.line, col));
    });
  }

  toggleTaskAtCaret(line = this.sel.head.line): void {
    if (this.readOnly) return;
    const l = this.doc.lines[line];
    const res = toggleTask(l);
    this.transact('other', () => {
      this.rep(pos(line, 0), pos(line, l.length), res.line);
      if (line === this.sel.head.line) {
        const h = this.sel.head;
        this.sel = cursor(pos(line, Math.max(0, h.col + res.delta)));
      }
    });
  }

  /** Set the line prefix (toolbar/slash): 'bullet' | 'ordered' | 'task' | 'quote' | 'h1'.. | 'text' */
  setLineKind(kind: string, line = this.sel.head.line): void {
    if (this.readOnly) return;
    const l = this.doc.lines[line];
    const pl = linePrefixLen(l);
    const ws = /^[ \t]*/.exec(l)![0];
    const isList = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/.test(l);
    const indent = isList ? ws : '';
    let p = '';
    switch (kind) {
      case 'h1': p = '# '; break;
      case 'h2': p = '## '; break;
      case 'h3': p = '### '; break;
      case 'bullet': p = indent + '- '; break;
      case 'ordered': p = indent + '1. '; break;
      case 'task': p = indent + '- [ ] '; break;
      case 'quote': p = '> '; break;
      case 'text': p = ''; break;
    }
    const cur = l.slice(0, pl);
    if (cur === p && kind !== 'text') p = indent; // again = remove
    this.transact('other', () => {
      this.rep(pos(line, 0), pos(line, pl), p);
      const h = this.sel.head;
      if (h.line === line) this.sel = cursor(pos(line, Math.max(p.length, h.col - pl + p.length)));
    });
  }

  /** Insert a multi-line block (replaces an empty line or goes after it). Caret relative to the insert start. */
  insertBlock(lines: string[], caretLine: number, caretCol: number): void {
    if (this.readOnly) return;
    const h = this.sel.head;
    const cur = this.doc.lines[h.line];
    this.transact('other', () => {
      let startLine: number;
      if (cur.slice(linePrefixLen(cur)).trim() === '') {
        this.rep(pos(h.line, 0), pos(h.line, cur.length), lines.join('\n'));
        startLine = h.line;
      } else {
        this.rep(pos(h.line, cur.length), pos(h.line, cur.length), '\n' + lines.join('\n'));
        startLine = h.line + 1;
      }
      // empty line after the block if at the end of the document
      const after = startLine + lines.length;
      if (after >= this.doc.lineCount) this.rep(pos(after - 1, this.doc.lines[after - 1].length), pos(after - 1, this.doc.lines[after - 1].length), '\n');
      this.sel = cursor(pos(startLine + caretLine, caretCol));
    });
  }

  insertTable(): void {
    if (this.readOnly) return;
    const t = serializeTable(emptyTable(3, 2));
    const cells = splitRow(t[0]);
    this.insertBlock(t, 0, cells[0].end);
    const h = this.sel.head;
    this.setSel({ anchor: pos(h.line, cells[0].start), head: pos(h.line, cells[0].end) });
  }

  async insertImages(files: File[], at?: Pos): Promise<void> {
    if (!files.length || this.readOnly) return;
    if (at) this.setSel(cursor(at));
    for (const f of files) {
      if (!f.type.startsWith('image/')) continue;
      this.host.toast('Uploading image…');
      const url = await this.host.uploadImage(f);
      if (!url) continue;
      const alt = f.name.replace(/\.[^.]+$/, '').replace(/[[\]]/g, '') || 'Image';
      this.insertBlock([`![${alt}](${url})`], 0, 0);
      const h = this.sel.head;
      this.setSel(cursor(pos(h.line, this.doc.lines[h.line].length)));
    }
  }

  // ================================================================ Tables

  /** cell under the caret */
  cellAt(p: Pos): { bi: number; b: Block; row: number; c: number; cells: ReturnType<typeof splitRow> } | null {
    if (!this.blocks.length || this.ctx.source) return null;
    const bi = findBlock(this.blocks, p.line);
    const b = this.blocks[bi];
    if (!b || b.type !== 'table') return null;
    const rel = p.line - b.start;
    if (rel === 1 || rel < 0 || rel >= b.count) return null;
    const cells = splitRow(this.doc.lines[p.line]);
    for (let c = 0; c < cells.length; c++) {
      if (p.col >= cells[c].from && p.col <= cells[c].to) return { bi, b, row: rel === 0 ? 0 : rel - 1, c, cells };
    }
    return null;
  }

  private cellPos(b: Block, row: number, c: number, offset = Infinity): Pos {
    const line = b.start + (row === 0 ? 0 : row + 1);
    const cells = splitRow(this.doc.lines[line]);
    const cell = cells[Math.min(c, cells.length - 1)];
    if (!cell) return pos(line, 0);
    return pos(line, cell.start + Math.min(offset, cell.end - cell.start));
  }

  /** Rewrite the table as an aligned GFM table; the caret stays at (row, c, offset). */
  private rewriteTable(b: Block, mutate: ((t: ReturnType<typeof parseTable>) => void) | null, caret: { row: number; c: number; off: number } | null): void {
    const lines = this.doc.lines.slice(b.start, b.start + b.count);
    const t = parseTable(lines);
    mutate?.(t);
    const out = serializeTable(t);
    const start = b.start;
    if (out.join('\n') !== lines.join('\n')) {
      this.transact('other', () => {
        const last = start + b.count - 1;
        this.rep(pos(start, 0), pos(last, this.doc.lines[last].length), out.join('\n'));
      });
    }
    if (caret) {
      const nb = this.blocks[findBlock(this.blocks, start)];
      const rows = nb.count - 1;
      const row = Math.max(0, Math.min(rows - 1, caret.row));
      const p = this.cellPos(nb, row, Math.max(0, Math.min(t.header.length - 1, caret.c)), caret.off);
      this.sel = cursor(p);
      this.snapSel();
      this.selKey++;
      this.revealPending = true;
      this.lastTableBlock = nb;
    }
  }

  private realignLeftTable(head: Pos | null): void {
    if (this.ctx.source) { this.lastTableBlock = null; return; } // never rewrite the source
    const tb = this.lastTableBlock;
    if (!head) { this.lastTableBlock = null; }
    if (tb && this.blocks.includes(tb) && tb.type === 'table') {
      const inside = head && head.line >= tb.start && head.line < tb.start + tb.count;
      if (!inside) {
        const lines = this.doc.lines.slice(tb.start, tb.start + tb.count);
        const out = serializeTable(parseTable(lines));
        if (out.join('\n') !== lines.join('\n')) {
          const sel = this.sel;
          this.transact('other', () => {
            const last = tb.start + tb.count - 1;
            this.rep(pos(tb.start, 0), pos(last, this.doc.lines[last].length), out.join('\n'));
            this.sel = sel;
          });
        }
      }
    }
    if (head) {
      const c = this.cellAt(head);
      this.lastTableBlock = c ? c.b : null;
    }
  }

  private tableMove(dir: 1 | -1): void {
    const cell = this.cellAt(this.sel.head);
    if (!cell) return;
    const cols = splitRow(this.doc.lines[cell.b.start]).length;
    const rows = cell.b.count - 1;
    let row = cell.row;
    let c = cell.c + dir;
    let addRow = false;
    if (c >= cols) { c = 0; row++; if (row >= rows) addRow = true; }
    if (c < 0) { c = cols - 1; row--; if (row < 0) { row = 0; c = 0; } }
    this.rewriteTable(cell.b, addRow ? (t) => insertRow(t, t.rows.length) : null, { row, c, off: Infinity });
    // select the whole cell (like Tab in spreadsheets)
    const h = this.sel.head;
    const cc = this.cellAt(h);
    if (cc) this.setSel({ anchor: pos(h.line, cc.cells[cc.c].start), head: pos(h.line, cc.cells[cc.c].end) });
  }

  private tableEnter(cell: NonNullable<ReturnType<EditorView['cellAt']>>, shift: boolean): void {
    const rows = cell.b.count - 1;
    let row = cell.row + (shift ? -1 : 1);
    if (row < 0) row = 0;
    const add = row >= rows;
    this.rewriteTable(cell.b, add ? (t) => insertRow(t, t.rows.length) : null, { row, c: cell.c, off: Infinity });
    this.changed();
  }

  /** Is every cell (header and body) of the table block empty? */
  private tableIsEmpty(b: Block): boolean {
    const t = parseTable(this.doc.lines.slice(b.start, b.start + b.count));
    for (const c of t.header) if (c.trim() !== '') return false;
    for (const r of t.rows) for (const c of r) if (c.trim() !== '') return false;
    return true;
  }

  /** Last line of a table that has cells (the delimiter row has none) */
  private tableLastLine(b: Block): number {
    return b.count > 2 ? b.start + b.count - 1 : b.start;
  }

  /** End of the last cell of a table line */
  private lastCellEnd(line: number): number {
    const l = this.doc.lines[line];
    const cells = splitRow(l);
    const c = cells[cells.length - 1];
    return c ? c.end : l.length;
  }

  /**
   * Removes all lines of a table block in one undo unit. The caret goes to the start of the line
   * that now occupies that position (end of the previous line if the table was at the end);
   * one adjacent blank line goes as well if two blank lines would otherwise meet.
   */
  private deleteTable(b: Block): void {
    if (this.readOnly || this.ctx.source) return;
    if (!this.blocks.includes(b) || b.type !== 'table') return;
    const start = b.start;
    const end = b.start + b.count - 1;
    const atEnd = end + 1 >= this.doc.lineCount;
    this.lastTableBlock = null;
    this.hoverTable = -1;
    this.transact('other', () => {
      const lines = this.doc.lines;
      if (atEnd) {
        if (start > 0) this.rep(pos(start - 1, lines[start - 1].length), pos(end, lines[end].length), '');
        else this.rep(pos(0, 0), pos(end, lines[end].length), '');
      } else {
        this.rep(pos(start, 0), pos(end + 1, 0), '');
        // two blank lines around the gap → one of them goes as well
        const l = this.doc.lines;
        if (start > 0 && start < l.length && !l[start - 1].trim() && !l[start].trim()) {
          this.rep(pos(start - 1, l[start - 1].length), pos(start, l[start].length), '');
        }
      }
      const l = this.doc.lines;
      this.sel = cursor(atEnd && start > 0 ? pos(start - 1, l[start - 1].length) : pos(Math.min(start, l.length - 1), 0));
    });
    this.focus();
  }

  tableOp(op: string, bi: number, row: number, col: number): void {
    if (this.readOnly) return;
    const b = this.blocks[bi];
    if (!b || b.type !== 'table') return;
    // the last column goes → the whole table goes
    if (op === 'colDel' && parseTable(this.doc.lines.slice(b.start, b.start + b.count)).header.length <= 1) op = 'tableDel';
    if (op === 'tableDel') { this.deleteTable(b); return; }
    const dataRow = row - 1; // header = 0
    let caret = { row, c: col, off: Infinity };
    this.rewriteTable(b, (t) => {
      switch (op) {
        case 'rowAbove': if (dataRow >= 0) insertRow(t, dataRow); else insertRow(t, 0); caret = { row: Math.max(1, row), c: col, off: 0 }; break;
        case 'rowBelow': insertRow(t, dataRow + 1); caret = { row: row + 1, c: col, off: 0 }; break;
        case 'rowEnd': insertRow(t, t.rows.length); caret = { row: t.rows.length, c: 0, off: 0 }; break;
        case 'rowDel': if (dataRow >= 0) deleteRow(t, dataRow); caret = { row: Math.max(0, row - 1), c: col, off: Infinity }; break;
        case 'colLeft': insertCol(t, col); caret = { row, c: col, off: 0 }; break;
        case 'colRight': insertCol(t, col + 1); caret = { row, c: col + 1, off: 0 }; break;
        case 'colEnd': insertCol(t, t.header.length); caret = { row: 0, c: t.header.length - 1, off: 0 }; break;
        case 'colDel': deleteCol(t, col); caret = { row, c: Math.max(0, col - 1), off: Infinity }; break;
        case 'alignLeft': case 'alignCenter': case 'alignRight': case 'alignNone':
          t.align[col] = (op === 'alignLeft' ? 'left' : op === 'alignCenter' ? 'center' : op === 'alignRight' ? 'right' : null) as Align;
          break;
      }
    }, null);
    const nb = this.blocks[findBlock(this.blocks, b.start)];
    if (nb.type === 'table') {
      const rows = nb.count - 1;
      const p = this.cellPos(nb, Math.max(0, Math.min(rows - 1, caret.row)), caret.c, caret.off);
      this.setSel(cursor(p));
      this.lastTableBlock = nb;
    }
    this.focus();
  }

  private tableMenu(bi: number, row: number, col: number, x: number, y: number): void {
    const it = (label: string, op: string, icon?: MenuItem['icon'], danger = false): MenuItem => ({ label, icon, danger, action: () => this.tableOp(op, bi, row, col) });
    const items: MenuItem[] = [
      { label: 'Row', header: true },
      it('Insert row above', 'rowAbove', 'up'),
      it('Insert row below', 'rowBelow', 'down'),
      ...(row > 0 ? [it('Delete row', 'rowDel', 'trash', true)] : []),
      { label: 'Column', header: true },
      it('Insert column left', 'colLeft', 'plus'),
      it('Insert column right', 'colRight', 'plus'),
      it('Delete column', 'colDel', 'trash', true),
      { label: 'Alignment', header: true },
      it('Left', 'alignLeft'),
      it('Center', 'alignCenter'),
      it('Right', 'alignRight'),
      { label: 'Table', header: true },
      it('Delete table', 'tableDel', 'trash', true),
    ];
    this.openContext(items, x, y);
  }

  // ================================================================ Popups (Slash, Wikilink)

  private openPopup(kind: 'slash' | 'wiki', line: number, col: number): void {
    if (this.ctx.source) return;
    this.closePopup();
    const m = new Menu([], 0, 0);
    m.passthrough = true;
    m.touch = this.host.mobile();
    m.title = kind === 'slash' ? 'Blocks' : 'Link page';
    const p: Popup = { kind, line, col, menu: m };
    m.onClose = () => { if (this.popup === p) this.popup = null; this.host.closeMenu(m); };
    this.popup = p;
    this.host.openMenu(m);
    this.updatePopup();
  }

  closePopup(): void {
    const p = this.popup;
    if (!p) return;
    this.popup = null;
    p.menu.onClose = null;
    this.host.closeMenu(p.menu);
  }

  private updatePopup(): void {
    const p = this.popup;
    if (!p) return;
    const h = this.sel.head;
    const line = this.doc.lines[h.line];
    if (h.line !== p.line || !selEmpty(this.sel)) { this.closePopup(); return; }
    if (p.kind === 'slash') {
      if (h.col <= p.col || line[p.col] !== '/') { this.closePopup(); return; }
      const q = line.slice(p.col + 1, h.col);
      if (/\s/.test(q) || q.length > 24) { this.closePopup(); return; }
      const res = fuzzyFilter(q, SLASH, (c) => c.label + ' ' + c.keys, 20);
      if (!res.length) { this.closePopup(); return; }
      p.menu.setItems(res.map(({ item, match }) => ({
        label: item.label, hint: item.hint, matches: match.indices.filter((i) => i < item.label.length),
        action: () => this.applySlash(item.id, p),
      })));
    } else {
      if (h.col < p.col + 2 || line.slice(p.col, p.col + 2) !== '[[') { this.closePopup(); return; }
      const q = line.slice(p.col + 2, h.col);
      if (q.includes(']') || q.includes('|') || q.length > 120) { this.closePopup(); return; }
      const pages = [...this.host.store.pages.values()].filter((x) => x.id !== this.pageId);
      const res = fuzzyFilter(q, pages, (x) => x.title || 'Untitled', 8);
      const items: MenuItem[] = res.map(({ item, match }) => ({
        label: item.title || 'Untitled', glyph: item.icon ?? undefined, icon: item.icon ? undefined : 'page',
        matches: match.indices, action: () => this.applyWiki(item.title, p),
      }));
      if (q.trim() && !res.some((r) => r.item.title.toLowerCase() === q.trim().toLowerCase())) {
        items.push({ label: `New page "${q.trim()}"`, icon: 'plus', action: () => { this.applyWiki(q.trim(), p); void this.host.store.create(null, null, q.trim()); } });
      }
      if (!items.length) items.push({ label: 'No pages', header: true });
      p.menu.setItems(items);
    }
    const c = this.caretCoords(pos(p.line, p.col));
    if (c) p.menu.moveTo(this.cx + c.x, this.screenY(c.y), c.h + 4);
  }

  private applyWiki(title: string, p: Popup): void {
    const h = this.sel.head;
    const line = this.doc.lines[p.line];
    let end = h.col;
    if (line.slice(end, end + 2) === ']]') end += 2;
    this.transact('other', () => {
      const e = this.rep(pos(p.line, p.col), pos(p.line, end), `[[${title}]]`);
      this.sel = cursor(e);
    });
  }

  private applySlash(id: string, p: Popup): void {
    const h = this.sel.head;
    this.transact('other', () => {
      this.rep(pos(p.line, p.col), pos(p.line, h.col), '');
      this.sel = cursor(pos(p.line, p.col));
    });
    const line = this.doc.lines[p.line];
    const empty = line.slice(linePrefixLen(line)).trim() === '';
    switch (id) {
      case 'text': case 'h1': case 'h2': case 'h3': case 'bullet': case 'ordered': case 'task': case 'quote':
        this.setLineKind(id);
        break;
      case 'callout':
        if (empty) this.insertBlock(['> [!note] Note', '> '], 1, 2);
        else this.setLineKind('quote');
        break;
      case 'code':
        this.insertBlock(['```', '', '```'], 1, 0);
        break;
      case 'table':
        this.insertTable();
        break;
      case 'hr':
        this.insertBlock(['---', ''], 1, 0);
        break;
      case 'subpages':
        this.insertBlock([SUBPAGES_MD, ''], 1, 0);
        break;
      case 'image':
        void this.host.pickImages().then((files) => this.insertImages(files));
        break;
      case 'link': {
        const hh = this.sel.head;
        this.transact('other', () => { this.rep(hh, hh, '[[]]'); this.sel = cursor(pos(hh.line, hh.col + 2)); });
        this.openPopup('wiki', hh.line, hh.col);
        break;
      }
    }
    this.focus();
  }

  // ================================================================ Clipboard

  /** Selection as Markdown (visible characters; partially selected formatting is copied as plain text) */
  copyText(): string | null {
    if (selEmpty(this.sel)) return null;
    const a = selFrom(this.sel);
    const z = selTo(this.sel);
    const lines = this.doc.lines;
    if (this.ctx.source) {
      // source view: the selected source text, verbatim
      if (a.line === z.line) return lines[a.line].slice(a.col, z.col);
      const raw = [lines[a.line].slice(a.col)];
      for (let i = a.line + 1; i < z.line; i++) raw.push(lines[i]);
      raw.push(lines[z.line].slice(0, z.col));
      return raw.join('\n');
    }
    if (a.line === z.line) {
      const line = lines[a.line];
      const s = a.col <= linePrefixLen(line) ? 0 : a.col;
      return sliceMarkdown(line, s, z.col);
    }
    const first = lines[a.line];
    const parts = [sliceMarkdown(first, a.col <= linePrefixLen(first) ? 0 : a.col, first.length)];
    for (let i = a.line + 1; i < z.line; i++) parts.push(lines[i]);
    parts.push(sliceMarkdown(lines[z.line], 0, z.col));
    return parts.join('\n');
  }

  /** Selection as simple rendered HTML (for `text/html` in the clipboard) */
  copyHtml(): string | null {
    if (this.ctx.source) return null; // raw source is copied as plain text only
    const t = this.copyText();
    return t == null ? null : markdownToHtml(t);
  }

  cut(): void {
    if (this.readOnly) return;
    if (!selEmpty(this.sel)) this.deleteRange(selFrom(this.sel), selTo(this.sel));
  }

  paste(dt: DataTransfer): void {
    if (this.readOnly) return;
    // image files in the clipboard → upload
    const files: File[] = [];
    for (let i = 0; i < dt.files.length; i++) if (dt.files[i].type.startsWith('image/')) files.push(dt.files[i]);
    if (!files.length) {
      // some browsers only provide clipboard images via items
      for (let i = 0; i < dt.items.length; i++) {
        const it = dt.items[i];
        if (it.kind !== 'file' || !it.type.startsWith('image/')) continue;
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
    const inCell = !!this.cellAt(this.sel.head);
    // source view: plain text only (no HTML conversion, no paste adjustment)
    const inCode = this.ctx.source || this.currentBlock?.type === 'code';
    let t = dt.getData('text/markdown');
    const html = !t && !inCode ? dt.getData('text/html') : '';
    const useHtml = !!html && htmlIsSemantic(html);
    // Office & co. also put a preview image of the text in the clipboard: prefer HTML
    // if it contains real text or embedded images (otherwise the image is the actual content)
    if (files.length && !(useHtml && (htmlHasText(html) || RE_DATA_IMG.test(html)))) { void this.insertImages(files); return; }
    if (useHtml) {
      if (RE_DATA_IMG.test(html)) { void this.pasteHtmlImages(html, dt.getData('text/plain'), inCell); return; }
      t = domToMarkdown(html);
    }
    if (!t) t = dt.getData('text/plain');
    if (t) this.pasteMarkdown(t, inCell, inCode);
  }

  /** inserts (converted) text; block content in the middle of a line gets its own lines */
  pasteMarkdown(t: string, inCell = false, inCode = false): void {
    t = t.replace(/\r\n?/g, '\n');
    if (inCell) {
      this.insertText(escapeCell(t.replace(/\n+/g, ' ')), 'other');
      return;
    }
    if (!inCode) {
      const from = selFrom(this.sel);
      const to = selTo(this.sel);
      t = adjustPaste(this.doc.lines[from.line].slice(0, from.col), this.doc.lines[to.line].slice(to.col), t);
    }
    this.insertText(t, 'other');
  }

  /** HTML with embedded data: images (Google Docs, chat apps): upload, insert URLs, convert */
  private async pasteHtmlImages(html: string, plain: string, inCell: boolean): Promise<void> {
    const re = new RegExp(RE_DATA_IMG.source, 'gi');
    const urls = new Map<string, string>();
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) {
      const src = m[1] ?? m[2];
      if (urls.has(src)) continue;
      urls.set(src, ''); // placeholder against duplicate uploads
      const file = dataUrlToFile(src, `image-${urls.size}`);
      if (!file) continue;
      this.host.toast('Uploading image…');
      urls.set(src, (await this.host.uploadImage(file)) ?? '');
    }
    let out = '';
    let last = 0;
    re.lastIndex = 0;
    while ((m = re.exec(html))) {
      const src = m[1] ?? m[2];
      out += html.slice(last, m.index);
      const u = urls.get(src);
      if (u) out += m[0].replace(src, u); // without a URL (upload failed) the image is dropped
      last = m.index + m[0].length;
    }
    out += html.slice(last);
    let t = domToMarkdown(out);
    if (!t) t = plain;
    if (t) this.pasteMarkdown(t, inCell, false);
  }

  async pasteFromClipboard(): Promise<void> {
    try {
      const inCell = !!this.cellAt(this.sel.head);
      const inCode = this.ctx.source || this.currentBlock?.type === 'code';
      let t = '';
      const clip = navigator.clipboard as Clipboard | undefined;
      if (clip?.read) {
        try {
          const items = await clip.read();
          for (const it of items) {
            const img = it.types.find((x) => x.startsWith('image/'));
            if (it.types.includes('text/markdown')) {
              try { t = await (await it.getType('text/markdown')).text(); } catch { /* format not readable */ }
              if (t) break;
            }
            const html = !inCode && it.types.includes('text/html') ? await (await it.getType('text/html')).text() : '';
            const useHtml = !!html && htmlIsSemantic(html);
            if (img && !(useHtml && (htmlHasText(html) || RE_DATA_IMG.test(html)))) {
              await this.insertImages([imageFile(await it.getType(img), img)]);
              return;
            }
            if (useHtml) {
              if (RE_DATA_IMG.test(html)) { await this.pasteHtmlImages(html, '', inCell); return; }
              t = domToMarkdown(html);
              break;
            }
            if (it.types.includes('text/plain')) { t = await (await it.getType('text/plain')).text(); break; }
          }
        } catch { t = ''; }
      }
      if (!t) t = await navigator.clipboard.readText();
      if (t) this.pasteMarkdown(t, inCell, inCode);
    } catch {
      this.host.toast('Pasting from the clipboard is not allowed', 'error');
    }
  }

  composition(text: string | null): void {
    this.composing = text;
    if (text && !this.readOnly && !selEmpty(this.sel)) this.insertText('', 'other');
  }

  selectionKey(): number {
    return this.selKey;
  }

  caretRect(): { x: number; y: number; h: number } | null {
    const c = this.caretCoords(this.sel.head);
    if (!c) return null;
    return { x: this.cx + c.x, y: this.screenY(c.y), h: c.h };
  }

  // ================================================================ Search

  openSearch(): void {
    this.searchOpen = true;
    const s = this.copyText();
    if (s && !s.includes('\n') && s.length < 100) this.searchField.set(s);
    this.searchField.focus(true);
    this.matchVersion = -1;
    this.computeMatches();
    this.searchField.opts.onChange?.(this.searchField.value);
  }

  closeSearch(): void {
    this.searchOpen = false;
    this.matches.length = 0;
    this.focus();
  }

  private computeMatches(): void {
    const q = this.searchField.value.toLowerCase();
    if (this.matchVersion === this.doc.version && q === this.matchQuery) return;
    this.matchVersion = this.doc.version;
    this.matchQuery = q;
    this.matches.length = 0;
    this.matchLen = q.length;
    if (!q) return;
    const lines = this.doc.lines;
    for (let l = 0; l < lines.length; l++) {
      const s = lines[l].toLowerCase();
      let i = s.indexOf(q);
      while (i >= 0) {
        this.matches.push(l, i);
        if (this.matches.length > 20000) return;
        i = s.indexOf(q, i + Math.max(1, q.length));
      }
    }
  }

  private gotoMatch(dir: number, fromCaret: boolean): void {
    this.computeMatches();
    const n = this.matches.length / 2;
    if (!n) { this.matchCur = -1; return; }
    if (fromCaret || this.matchCur < 0) {
      const h = selFrom(this.sel);
      let k = 0;
      while (k < n && cmpPos(pos(this.matches[k * 2], this.matches[k * 2 + 1]), h) < 0) k++;
      this.matchCur = k % n;
    } else this.matchCur = (this.matchCur + dir + n) % n;
    const l = this.matches[this.matchCur * 2];
    const c = this.matches[this.matchCur * 2 + 1];
    this.sel = { anchor: pos(l, c), head: pos(l, c + this.matchLen) };
    this.snapSel();
    this.selKey++;
    this.revealPending = true;
    invalidate();
  }

  // ================================================================ Geometry / layout

  private screenY(contentY: number): number {
    return this.vy + this.blocksY + contentY - this.scroll.y;
  }

  layoutOf(i: number): BlockLayout {
    const b = this.blocks[i];
    let lay = b.lay as BlockLayout | null;
    if (!lay || lay.width !== this.W || lay.themeId !== this.ctx.themeId || (lay.tree >= 0 && lay.tree !== this.host.store.treeVersion) || (lay.img && !lay.imgReady && (lay.img.ready || lay.img.failed))) {
      const t0 = performance.now();
      lay = layoutBlock(this.ctx, b, this.W);
      this.layoutMs += performance.now() - t0;
      b.lay = lay;
      if (b.height !== lay.height) {
        if (this.topsValid && this.blocksY + this.tops[i] + Math.max(0, b.height) <= this.scroll.y + 0.5 && b.height >= 0) {
          this.scroll.y += lay.height - b.height; // keep the anchor
        }
        b.height = lay.height;
        this.topsValid = false;
      }
    }
    return lay;
  }

  private ensureTops(): void {
    if (this.topsValid) return;
    const n = this.blocks.length;
    if (this.tops.length < n + 1) this.tops = new Float64Array(Math.max(n + 1, this.tops.length * 2));
    let y = 0;
    for (let i = 0; i < n; i++) {
      this.tops[i] = y;
      const b = this.blocks[i];
      if (b.height < 0) b.height = estimateHeight(b, this.doc.lines, this.W || 600, this.ctx.source);
      y += b.height;
    }
    this.tops[n] = y;
    this.topsValid = true;
  }

  private blockAtY(y: number): number {
    this.ensureTops();
    let lo = 0;
    let hi = this.blocks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.tops[mid] <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  private findBoxRow(p: Pos, up = false): { box: TBox; row: TBox['rows'][number]; d: number; bi: number } | null {
    const bi = findBlock(this.blocks, p.line);
    const b = this.blocks[bi];
    if (!b) return null;
    const lay = this.layoutOf(bi);
    const rel = p.line - b.start;
    let box: TBox | null = null;
    let fallback: TBox | null = null;
    for (const bx of lay.boxes) {
      if (bx.line !== rel) continue;
      if (!fallback) fallback = bx;
      if (p.col >= bx.sStart && p.col <= bx.sEnd) { box = bx; break; }
      if (p.col > bx.sEnd) fallback = bx;
    }
    box = box ?? fallback;
    if (!box) return null;
    const col = Math.max(box.sStart, Math.min(box.sEnd, p.col));
    const d = box.s2d[col - box.sStart];
    let row = box.rows[box.rows.length - 1];
    for (let k = 0; k < box.rows.length; k++) {
      const rw = box.rows[k];
      if (d >= rw.dStart && (d < rw.dEnd || (up && d === rw.dEnd && d > rw.dStart) || k === box.rows.length - 1)) { row = rw; break; }
    }
    return { box, row, d, bi };
  }

  /** Caret coordinates relative to content left / blocks top (null = line has no visible text) */
  caretCoords(p: Pos): { x: number; y: number; h: number } | null {
    if (!this.blocks.length || this.W <= 0) return null;
    this.ensureTops();
    const f = this.findBoxRow(p, this.upKey === this.selKey && eqPos(p, this.sel.head));
    this.ensureTops();
    if (!f) return null;
    const { box, row, d, bi } = f;
    const x = box.x + row.x0 + row.xs[Math.max(0, Math.min(row.xs.length - 1, d - row.dStart))];
    return { x, y: this.tops[bi] + row.y, h: row.h };
  }

  /** Position from content coordinates (x rel. content left, y rel. blocks top) */
  posAt(x: number, y: number): Pos {
    this.ensureTops();
    this.posUp = false;
    if (y < 0) return this.nearestEditable(-1, 1);
    if (y >= this.tops[this.blocks.length]) return this.nearestEditable(this.doc.lineCount, -1);
    const bi = this.blockAtY(y);
    const b = this.blocks[bi];
    const lay = this.layoutOf(bi);
    this.ensureTops();
    const ly = y - this.tops[bi];
    let best: TBox | null = null;
    let bestRow = 0;
    let bestScore = Infinity;
    for (const bx of lay.boxes) {
      for (let k = 0; k < bx.rows.length; k++) {
        const rw = bx.rows[k];
        const dy = ly < rw.y ? rw.y - ly : ly >= rw.y + rw.h ? ly - rw.y - rw.h + 1 : 0;
        const dx = bx.cell >= 0 ? (x < bx.x - 10 ? bx.x - 10 - x : x > bx.x + bx.w + 10 ? x - bx.x - bx.w - 10 : 0) : 0;
        const score = dy * 1000 + dx;
        if (score < bestScore) { bestScore = score; best = bx; bestRow = k; }
      }
    }
    // block without visible text (divider, image): next line with text
    if (!best) return this.nearestEditable(b.start, 1);
    const rw = best.rows[bestRow];
    const rx = x - best.x - rw.x0;
    const n = rw.dEnd - rw.dStart;
    let di = 0;
    for (let k = 1; k <= n; k++) {
      if (Math.abs(rw.xs[k] - rx) < Math.abs(rw.xs[di] - rx)) di = k;
      else if (rw.xs[k] > rx) break;
    }
    // past the end of a wrapped row: caret after the space, but shown on top
    this.posUp = di === n && bestRow < best.rows.length - 1 && n > 0;
    const col = best.d2s[rw.dStart + di];
    return pos(b.start + best.line, col);
  }

  private hotAt(x: number, y: number): { hot: Hot; bi: number } | null {
    if (!this.blocks.length) return null;
    this.ensureTops();
    if (y < 0 || y >= this.tops[this.blocks.length]) return null;
    const bi = this.blockAtY(y);
    const lay = this.blocks[bi].lay as BlockLayout | null;
    if (!lay) return null;
    const ly = y - this.tops[bi];
    for (const h of lay.hots) if (x >= h.x && x < h.x + h.w && ly >= h.y && ly < h.y + h.h) return { hot: h, bi };
    return null;
  }

  // ================================================================ Drawing

  draw(ui: UI, th: Theme, x: number, y: number, w: number, h: number): void {
    const r = this.host.r;
    this.layoutMs = 0;
    if (this.ctx.th !== th || this.themeIdSeen !== this.host.themeId()) {
      this.ctx.th = th;
      this.ctx.themeId = this.host.themeId();
      this.themeIdSeen = this.ctx.themeId;
    }
    const mobile = this.host.mobile();
    const pad = mobile ? 20 : 56;
    // content width: fixed (setContentWidth), full (<= 0) or theme default
    const maxW = !this.widthSeen ? L_.contentMaxWidth : this.contentWidth > 0 ? this.contentWidth : Infinity;
    const W = Math.max(120, Math.min(maxW, w - pad * 2));
    if (W !== this.W) {
      this.W = W;
      this.topsValid = false;
    }
    this.vx = x;
    this.vy = y;
    this.vw = w;
    this.vh = h;
    this.cx = Math.round(x + (w - W) / 2);
    this.titleY = mobile ? 28 : 64;
    const titleH = this.title.measureHeight(W);
    this.blocksY = this.titleY + titleH + 48;

    // lay out visible blocks (until stable)
    this.ensureTops();
    if (this.reflowAnchor >= 0) {
      // width change: anchor the viewport at the previous top block
      const a = this.reflowAnchor;
      this.reflowAnchor = -1;
      if (a < this.blocks.length) this.scroll.setY(this.blocksY + this.tops[a] + Math.max(0, this.reflowOff));
    }
    for (let pass = 0; pass < 3; pass++) {
      const before = this.scroll.y;
      this.ensureTops();
      const top = this.scroll.y - this.blocksY;
      const n = this.blocks.length;
      let i = this.blockAtY(Math.max(0, top));
      for (; i < n && this.tops[i] < top + h; i++) this.layoutOf(i);
      this.ensureTops();
      if (this.topsValid && before === this.scroll.y) break;
    }
    // caret into view
    if (this.revealPending) {
      this.revealPending = false;
      const c = this.caretCoords(this.sel.head);
      if (c) {
        this.scroll.contentH = this.blocksY + this.tops[this.blocks.length] + h;
        this.scroll.viewH = h;
        this.scroll.reveal(this.blocksY + c.y, this.blocksY + c.y + c.h, Math.min(80, h / 4));
        this.ensureTops();
        const top = this.scroll.y - this.blocksY;
        let i = this.blockAtY(Math.max(0, top));
        for (; i < this.blocks.length && this.tops[i] < top + h; i++) this.layoutOf(i);
        this.ensureTops();
      }
    }
    const blocksH = this.tops[this.blocks.length];
    this.backY = this.blocksY + blocksH + 56;
    const backH = this.backlinks.length ? 36 + this.backlinks.length * 52 : 0;
    this.scroll.contentH = this.backY + backH + Math.max(120, h * 0.4);
    this.scroll.area(ui, x, y, w, h);
    ui.hit(x, y, w, h, this, 'doc', 'text');

    ui.pushClip(x, y, w, h);
    const sy = y - this.scroll.y;
    // Title
    const ty = sy + this.titleY;
    if (ty + titleH > y && ty < y + h) this.title.draw(ui, th, this.cx, ty, W, th.text, th.textFaint);
    // Meta line
    const metaY = ty + titleH + 22;
    const cur = this.host.store.current;
    if (cur && cur.id === this.pageId && metaY > y - 20 && metaY < y + h + 20) {
      if (this.dateCache.t !== cur.updated) {
        this.dateCache.t = cur.updated;
        this.dateCache.s = 'Edited ' + new Date(cur.updated).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
      }
      label(r, this.dateCache.s, this.cx, metaY, th.textFaint);
      r.fillRect(this.cx, metaY + 12, W, 1, th.line);
    }

    // Blocks
    const by0 = sy + this.blocksY;
    const top = this.scroll.y - this.blocksY;
    const n = this.blocks.length;
    let i = this.blockAtY(Math.max(0, top));
    let vis = 0;
    const sa = selFrom(this.sel);
    const sz = selTo(this.sel);
    const hasSel = !selEmpty(this.sel);
    if (this.searchOpen) this.computeMatches();
    this.hoverTable = -1;
    for (; i < n && this.tops[i] < top + h; i++) {
      const b = this.blocks[i];
      const lay = this.layoutOf(i);
      const bx = this.cx;
      const byy = by0 + this.tops[i];
      vis++;
      this.drawItems(lay.bg, bx, byy);
      if (this.searchOpen && this.matches.length) this.drawMatches(i, lay, bx, byy, th);
      if (hasSel && sa.line < b.start + b.count && sz.line >= b.start) this.drawRange(i, lay, sa, sz, bx, byy, th.selection, true);
      this.drawItems(lay.fg, bx, byy);
      if (lay.table) this.drawTableControls(ui, th, i, lay, bx, byy);
      const md = lay.media;
      if (md) ui.hit(bx + md.x, byy + md.y, md.w, md.h, this, 'img', 'zoom-in');
    }
    this.visibleBlocks = vis;

    // Caret (steady, does not blink)
    if (this.hasFocus && !this.readOnly && this.host.input.target === this) {
      const c = this.caretCoords(this.sel.head);
      if (c) {
        const cx = this.cx + c.x;
        const cy = by0 + c.y;
        const ch = c.h;
        if (this.composing) {
          const f = fonts.body;
          const cw = r.measure(this.composing, f);
          r.fillRect(cx, cy, cw + 2, ch, th.bg);
          r.text(this.composing, cx, cy + Math.round(ch * 0.7), f, th.text);
          r.fillRect(cx, cy + ch - 3, cw, 1, th.accent);
        } else if (this.host.input.focused) {
          r.fillRect(Math.round(cx), cy + 2, 2, Math.max(4, ch - 4), th.accent);
        }
      }
      if (this.touchActive() && !selEmpty(this.sel)) this.drawHandles(ui, th, by0);
    }

    // Backlinks
    if (this.backlinks.length) {
      let yy = sy + this.backY;
      r.fillRect(this.cx, yy, W, 1, th.line);
      label(r, `Backlinks · ${this.backlinks.length}`, this.cx, yy + 22, th.textFaint);
      yy += 36;
      for (let k = 0; k < this.backlinks.length; k++) {
        const bl = this.backlinks[k];
        if (yy > y + h) break;
        if (yy + 52 > y) {
          const hov = ui.isHover(this, bl);
          if (hov) r.fillRect(this.cx - 8, yy, W + 16, 48, th.bgHover);
          r.fillRect(this.cx - 8, yy, 2, 48, hov ? th.accent : th.line);
          r.text(fit(r, bl.title || 'Untitled', fontsX.uiBold, W), this.cx + 4, yy + 18, fontsX.uiBold, th.text);
          snippet(r, th, bl.snippet, this.cx + 4, yy + 38, W - 8, fonts.uiSmall, th.textMuted);
          ui.hit(this.cx - 8, yy, W + 16, 48, this, bl, 'pointer');
        }
        yy += 52;
      }
    }
    ui.popClip();
    this.scroll.bar(r, ui, th, x + w, y, h);
    if (this.hasFocus && this.touchActive() && !this.hdrag && !this.popup) this.drawTouchBar(ui, th, by0);
    // formatting toolbar above the selection (on touch devices the mini toolbar takes over)
    if (hasSel && !this.readOnly && !this.ctx.source && this.drag === 'none' && !this.searchOpen && !this.touchActive() && this.currentBlock?.type !== 'code') {
      const a = this.caretCoords(sa);
      const z = this.caretCoords(sz);
      if (a && z && by0 + z.y + z.h > y && by0 + a.y < y + h) {
        const sameLine = a.y === z.y;
        this.toolbar.draw(ui, th, r, {
          x: this.cx + a.x, y: by0 + a.y, w: Math.max(8, sameLine ? z.x - a.x : this.W), h: a.h,
        }, x, y, w, h);
      }
    }
    // image bar (hover / selection)
    this.drawImageBar(ui, th, by0, x, y, w, h);
    // link popover (hover)
    this.updateLinkHover(ui, by0);
    this.linkPop.draw(ui, th, x, y, w, h, !this.readOnly);
    if (this.searchOpen) this.drawSearch(ui, th);
    if (this.popup) this.updatePopupPosition();
  }

  /** Link under the pointer → show the popover; otherwise hide it (unless the pointer is on it) */
  private updateLinkHover(ui: UI, by0: number): void {
    if (this.drag !== 'none' || this.hdrag || this.linkPop.editing) return;
    if (this.ctx.source) { this.linkPop.hide(); return; } // no links in the source view
    let info: LinkInfo | null = null;
    if (ui.pointerInside && !ui.touch && !this.popup) {
      const hit = this.hotAt(ui.px - this.cx, ui.py - this.vy - this.blocksY + this.scroll.y);
      if (hit && hit.hot.kind !== 'check' && hit.hot.kind !== 'page') {
        const b = this.blocks[hit.bi];
        info = {
          line: b.start + hit.hot.line,
          col: hit.hot.src,
          href: hit.hot.href,
          wiki: hit.hot.kind === 'wiki',
          x: this.cx + hit.hot.x,
          y: by0 + this.tops[hit.bi] + hit.hot.y,
          w: hit.hot.w,
          h: hit.hot.h,
        };
      }
    }
    if (info) this.linkPop.show(info);
    else if (!this.linkPop.pointerOver(ui)) this.linkPop.hide();
  }

  // ================================================================ Images

  /** Image block at a screen point (inside the drawn image rectangle) */
  private mediaAt(sx: number, sy: number): { bi: number; line: number } | null {
    if (this.ctx.source || !this.blocks.length || sy < this.vy || sy >= this.vy + this.vh) return null;
    this.ensureTops();
    const cx = sx - this.cx;
    const cy = sy - this.vy - this.blocksY + this.scroll.y;
    if (cy < 0 || cy >= this.tops[this.blocks.length]) return null;
    const bi = this.blockAtY(cy);
    const b = this.blocks[bi];
    const m = b && b.type === 'image' ? (b.lay as BlockLayout | null)?.media : null;
    if (!m) return null;
    const ly = cy - this.tops[bi];
    return cx >= m.x && cx < m.x + m.w && ly >= m.y && ly < m.y + m.h ? { bi, line: b.start } : null;
  }

  /** Index of the image block starting at `line` (-1 = no image there) */
  private imageBlock(line: number): number {
    if (this.ctx.source || line < 0 || line >= this.doc.lineCount || !this.blocks.length) return -1;
    const bi = findBlock(this.blocks, line);
    const b = this.blocks[bi];
    return b && b.type === 'image' && b.start === line ? bi : -1;
  }

  /** The only image block inside a non-empty selection (-1 = none or several) */
  private selectedImageLine(): number {
    const a = selFrom(this.sel);
    const z = selTo(this.sel);
    let found = -1;
    const n = this.blocks.length;
    for (let bi = findBlock(this.blocks, a.line), k = 0; bi < n && k < 400; bi++, k++) {
      const b = this.blocks[bi];
      if (b.start > z.line) break;
      if (b.type !== 'image') continue;
      // the image line must lie inside the selection (not only touched at its end)
      if (b.start === z.line && z.col === 0 && z.line > a.line && b.start !== a.line) continue;
      if (found >= 0) return -1;
      found = b.start;
    }
    return found;
  }

  /** Alignment of the image in `line` (left if there is none) */
  imageAlignAt(line: number): ImageAlign {
    const l = this.doc.lines[line];
    return (l !== undefined && imageLineOpts(l)?.align) || 'left';
  }

  /** Set the alignment of the image in `line` (Markdown: `![alt|center](url)`); caret/scroll stay */
  setImageAlign(line: number, a: ImageAlign): void {
    if (this.readOnly || this.imageBlock(line) < 0) return;
    const l = this.doc.lines[line];
    const next = setImageOpts(l, { align: a });
    if (next === l) return;
    const keep = this.sel;
    this.transact('other', () => {
      this.rep(pos(line, 0), pos(line, l.length), next);
      this.sel = keep;
    });
    this.revealPending = false;
    invalidate();
  }

  /** Open the image in `line` in the full-screen lightbox */
  openLightbox(line: number): void {
    const bi = this.imageBlock(line);
    if (bi < 0) return;
    const url = this.blocks[bi].info;
    const opts = imageLineOpts(this.doc.lines[line]);
    const lb = new Lightbox(this.host.image(url), url, opts ? opts.alt : '');
    lb.onClose = () => {
      if (this.lightbox === lb) this.lightbox = null;
      this.host.closeMenu(lb);
    };
    this.closePopup();
    this.linkPop.hide();
    this.barLine = -1;
    this.lightbox = lb;
    this.host.openMenu(lb);
  }

  /** Delete the image line (context menu) */
  private deleteImage(line: number): void {
    if (this.readOnly || this.imageBlock(line) < 0) return;
    const last = line + 1 >= this.doc.lineCount;
    this.transact('other', () => {
      if (!last) this.rep(pos(line, 0), pos(line + 1, 0), '');
      else if (line > 0) this.rep(pos(line - 1, this.doc.lines[line - 1].length), pos(line, this.doc.lines[line].length), '');
      else this.rep(pos(0, 0), pos(0, this.doc.lines[0].length), '');
      this.sel = cursor(pos(Math.min(line, this.doc.lineCount - 1), 0)); // snapped in endTx
    });
  }

  private imageMenu(line: number, x: number, y: number): void {
    const cur = this.imageAlignAt(line);
    const items: MenuItem[] = [{ label: 'Open image', icon: 'zoomIn', action: () => this.openLightbox(line) }];
    if (!this.readOnly) {
      items.push({ label: 'Align', header: true });
      items.push({ label: 'Left', hint: cur === 'left' ? '●' : '', action: () => this.setImageAlign(line, 'left') });
      items.push({ label: 'Center', hint: cur === 'center' ? '●' : '', action: () => this.setImageAlign(line, 'center') });
      items.push({ label: 'Right', hint: cur === 'right' ? '●' : '', action: () => this.setImageAlign(line, 'right') });
      items.push({ label: 'Delete image', icon: 'trash', danger: true, action: () => this.deleteImage(line) });
    }
    this.openContext(items, x, y);
  }

  private imageEv(e: UIEvent): boolean {
    if (e.type === 'wheel' || e.type === 'hover' || e.type === 'move') return false; // scrolling / touch handoff
    const hit = this.mediaAt(e.x, e.y);
    switch (e.type) {
      case 'down':
        this.pendingImg = hit ? hit.line : -1;
        if (this.popup) this.closePopup();
        return true;
      case 'click': {
        const l = this.pendingImg;
        this.pendingImg = -1;
        if (hit && hit.line === l) this.openLightbox(l);
        return true;
      }
      case 'long':
      case 'context':
        this.pendingImg = -1;
        if (hit) this.imageMenu(hit.line, e.x, e.y);
        return true;
    }
    return true;
  }

  /** Image bar on the image under the pointer (or on the bar itself) or the selected image */
  private drawImageBar(ui: UI, th: Theme, by0: number, x: number, y: number, w: number, h: number): void {
    if (this.ctx.source) { this.barLine = -1; return; } // no images in the source view
    let line = -1;
    if (this.drag === 'none' && !this.hdrag && !this.searchOpen && !this.popup) {
      if (ui.pointerInside && !ui.touch) {
        const hit = this.mediaAt(ui.px, ui.py);
        if (hit) line = hit.line;
        else if (this.barLine >= 0 && this.imageBar.contains(ui.px, ui.py)) line = this.barLine;
      }
      if (line < 0 && !selEmpty(this.sel)) line = this.selectedImageLine();
    }
    const bi = this.imageBlock(line);
    const m = bi >= 0 ? (this.blocks[bi].lay as BlockLayout | null)?.media : null;
    if (!m) { this.barLine = -1; return; }
    const g = { x: this.cx + m.x, y: by0 + this.tops[bi] + m.y, w: m.w, h: m.h };
    if (g.y + g.h < y || g.y > y + h) { this.barLine = -1; return; }
    this.barLine = line;
    this.imageBar.draw(ui, th, this.host.r, g, x, y, w, h);
  }

  // ================================================================ Touch selection

  private touchActive(): boolean {
    return this.hdrag !== 0 || this.touchKey === this.selKey;
  }

  /** Enable touch selection mode for the current selection */
  private touchMode(): void {
    this.touchKey = this.selKey;
    invalidate();
  }

  /** Handle: stem (caret height) + square below, left- or right-aligned to the caret line */
  private drawHandle(ui: UI, th: Theme, c: { x: number; y: number; h: number }, by0: number, left: boolean): void {
    const r = this.host.r;
    const y = by0 + c.y;
    if (y + c.h <= this.vy || y >= this.vy + this.vh) return;
    const S = 12;
    const x = Math.round(this.cx + c.x);
    const sx = left ? x - S + 1 : x - 1;
    const sy = y + c.h + 4;
    r.fillRect(x - 1, y, 2, c.h + 4, th.accent);
    r.strokeRect(sx - 1, sy - 1, S + 2, S + 2, th.bg, 1);
    r.fillRect(sx, sy, S, S, th.accent);
    // generous touch target, offset sideways so the two handles do not overlap
    ui.hit(left ? sx - 16 : sx - 4, sy - 14, S + 20, S + 28, this, left ? 'hA' : 'hB', 'grab');
  }

  private drawHandles(ui: UI, th: Theme, by0: number): void {
    const a = this.caretCoords(selFrom(this.sel));
    const z = this.caretCoords(selTo(this.sel));
    if (a) this.drawHandle(ui, th, a, by0, true);
    if (z) this.drawHandle(ui, th, z, by0, false);
  }

  private touchTools(): [string, string][] {
    const has = !selEmpty(this.sel);
    TB_ITEMS.length = 0;
    if (has) { TB_ITEMS.push(TB_ALL[0], TB_ALL[1]); }
    TB_ITEMS.push(TB_ALL[2]);
    if (has && !this.ctx.source) { TB_ITEMS.push(TB_ALL[3], TB_ALL[4]); } // no formatting in the source view
    if (this.cellAt(this.sel.head)) TB_ITEMS.push(TB_ALL[5]);
    return TB_ITEMS;
  }

  private drawTouchBar(ui: UI, th: Theme, by0: number): void {
    const r = this.host.r;
    const a = this.caretCoords(selFrom(this.sel));
    const z = this.caretCoords(selTo(this.sel));
    if (!a || !z) return;
    const items = this.touchTools();
    const H = 40;
    const f = fonts.ui;
    // inner padding per button: tighter on narrow screens
    let pad = 24;
    let w = items.length - 1;
    for (const it of items) w += Math.ceil(r.measure(it[1], f)) + pad;
    if (w > this.vw - 16) {
      pad = 14;
      w = items.length - 1;
      for (const it of items) w += Math.ceil(r.measure(it[1], f)) + pad;
    }
    const topY = by0 + a.y;
    const botY = by0 + z.y + z.h + 20;
    let y = topY - H - 12;
    if (y < this.vy + 4) y = Math.min(botY + 8, this.vy + this.vh - H - 8);
    if (topY > this.vy + this.vh || botY < this.vy) return;
    const mid = a.y === z.y ? (a.x + z.x) / 2 : a.x;
    const x = Math.round(Math.max(this.vx + 8, Math.min(this.vx + this.vw - w - 8, this.cx + mid - w / 2)));
    panel(r, th, x, y, w, H);
    let xx = x;
    for (let k = 0; k < items.length; k++) {
      const [id, txt] = items[k];
      const bw = Math.ceil(r.measure(txt, f)) + pad;
      if (k > 0) { r.fillRect(xx, y + 8, 1, H - 16, th.line); xx += 1; }
      if (ui.isActive(this, id)) r.fillRect(xx, y + 1, bw, H - 2, th.bgHover);
      r.text(txt, xx + pad / 2, baseline(r, f, y, H), id === 'tb:bold' ? fontsX.uiBold : f, th.text);
      ui.hit(xx, y, bw, H, this, id, 'pointer');
      xx += bw;
    }
  }

  private touchAction(id: string): void {
    switch (id) {
      // after the action the mini toolbar stays active (selection stays, otherwise only "Paste")
      case 'tb:copy': void this.copyToClipboard(false).then(() => this.touchMode()); break;
      case 'tb:cut': void this.copyToClipboard(true).then(() => this.touchMode()); break;
      case 'tb:paste': void this.pasteFromClipboard().then(() => this.touchMode()); break;
      case 'tb:bold': this.wrapSel('**'); this.touchMode(); break;
      case 'tb:link': this.makeLink(); this.touchMode(); break;
      case 'tb:table': {
        this.touchKey = -1;
        const cell = this.cellAt(this.sel.head);
        const c = this.caretCoords(this.sel.head);
        if (cell && c) this.tableMenu(cell.bi, cell.row, cell.c, this.cx + c.x, this.screenY(c.y) + c.h);
        break;
      }
    }
    invalidate();
  }

  /** Next visible position before/after p (also across lines); null = end of document */
  private stepPos(p: Pos, dir: 1 | -1): Pos | null {
    const f = this.findBoxRow(p);
    if (f) {
      const c = stepCol(f.box, p.col, dir);
      if (c !== null) return pos(p.line, c);
    }
    const q = this.nearestEditable(p.line, dir);
    if (eqPos(q, p) || q.line !== p.line + dir) return null;
    return q;
  }

  private handleEv(e: UIEvent, which: 'hA' | 'hB'): boolean {
    switch (e.type) {
      case 'down': {
        const from = selFrom(this.sel);
        const to = selTo(this.sel);
        const moving = which === 'hA' ? from : to;
        const c = this.caretCoords(moving);
        // dragged handle = head, the other stays the anchor
        this.sel = { anchor: which === 'hA' ? to : from, head: moving };
        this.selKey++;
        this.hdrag = which === 'hA' ? 1 : 2;
        this.drag = 'select';
        this.dragWord = null;
        this.dragLineMode = false;
        this.dragOffX = c ? e.x - (this.cx + c.x) : 0;
        this.dragOffY = c ? e.y - (this.screenY(c.y) + c.h / 2) : 0;
        invalidate();
        return true;
      }
      case 'move': {
        if (!this.hdrag) return true;
        this.autoDy = e.y < this.vy + 24 ? -(this.vy + 24 - e.y) : e.y > this.vy + this.vh - 24 ? e.y - (this.vy + this.vh - 24) : 0;
        if (this.autoDy) sched.animate(this);
        this.dragTo(e.x, e.y);
        // do not let the handles cross: the dragged one stays before (A) or after (B) the fixed end
        const a = this.sel.anchor;
        if (this.hdrag === 1 ? cmpPos(this.sel.head, a) >= 0 : cmpPos(this.sel.head, a) <= 0) {
          const q = this.stepPos(a, this.hdrag === 1 ? -1 : 1);
          if (q) this.sel = { anchor: a, head: q };
        }
        return true;
      }
      case 'up':
      case 'cancel':
        this.hdrag = 0;
        this.drag = 'none';
        this.autoDy = 0;
        this.dragOffX = 0;
        this.dragOffY = 0;
        this.history.breakGroup();
        this.host.input.sync();
        this.touchMode();
        return true;
    }
    return true;
  }

  private updatePopupPosition(): void {
    const p = this.popup!;
    const c = this.caretCoords(pos(p.line, p.col));
    if (c) p.menu.moveTo(this.cx + c.x, this.screenY(c.y), c.h + 4);
  }

  private drawItems(items: Item[], ox: number, oy: number): void {
    const r = this.host.r;
    const top = this.vy - 40;
    const bot = this.vy + this.vh + 40;
    for (let k = 0; k < items.length; k++) {
      const it = items[k];
      const y = oy + it.y;
      if (it.k === K_TEXT) {
        if (y < top || y - 40 > bot) continue;
        r.text(it.s, ox + it.x, y, it.f!, it.c);
      } else if (it.k === K_RECT) {
        if (y > bot || y + it.h < top) continue;
        r.fillRect(ox + it.x, y, it.w, it.h, it.c);
      } else if (it.k === K_STROKE) {
        r.strokeRect(ox + it.x, y, it.w, it.h, it.c, 1);
      } else if (it.k === K_LINE) {
        r.line(ox + it.x, y, ox + it.x + it.w, y + it.h, it.c, it.h === 0 ? 1.5 : 2);
      } else if (it.k === K_IMAGE) {
        if (it.img && it.img.ready) r.image(it.img, ox + it.x, y, it.w, it.h);
      }
    }
  }

  /** Highlight the range [a, z] in a block (selection) */
  private drawRange(_i: number, lay: BlockLayout, a: Pos, z: Pos, ox: number, oy: number, color: number, eol: boolean): void {
    const r = this.host.r;
    const b = this.blocks[_i];
    for (const box of lay.boxes) {
      const line = b.start + box.line;
      if (line < a.line || line > z.line) continue;
      const c0 = line === a.line ? Math.max(box.sStart, Math.min(box.sEnd, a.col)) : box.sStart;
      const c1 = line === z.line ? Math.max(box.sStart, Math.min(box.sEnd, z.col)) : box.sEnd;
      if (line === a.line && a.col > box.sEnd) continue;
      if (line === z.line && z.col < box.sStart) continue;
      const d0 = box.s2d[c0 - box.sStart];
      const d1 = box.s2d[c1 - box.sStart];
      const lastRow = box.rows.length - 1;
      for (let k = 0; k <= lastRow; k++) {
        const rw = box.rows[k];
        const s = Math.max(d0, rw.dStart);
        const e = Math.min(d1, rw.dEnd);
        const cont = eol && line < z.line && k === lastRow && box.cell < 0;
        if (e < s || (e === s && !cont && !(d0 < rw.dStart && d1 > rw.dEnd))) continue;
        const x0 = rw.xs[s - rw.dStart];
        const x1 = rw.xs[e - rw.dStart];
        r.fillRect(ox + box.x + rw.x0 + x0, oy + rw.y, Math.max(1, x1 - x0) + (cont ? 6 : 0), rw.h, color);
      }
    }
  }

  private drawMatches(i: number, lay: BlockLayout, ox: number, oy: number, th: Theme): void {
    const b = this.blocks[i];
    const m = this.matches;
    const n = m.length / 2;
    let lo = 0, hi = n;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (m[mid * 2] < b.start) lo = mid + 1; else hi = mid; }
    for (let k = lo; k < n && m[k * 2] < b.start + b.count; k++) {
      const l = m[k * 2], c = m[k * 2 + 1];
      this.drawRange(i, lay, pos(l, c), pos(l, c + this.matchLen), ox, oy, k === this.matchCur ? th.searchCur : th.searchHit, false);
    }
  }

  private drawTableControls(ui: UI, th: Theme, i: number, lay: BlockLayout, ox: number, oy: number): void {
    const t = lay.table!;
    const r = this.host.r;
    const tx = ox + t.x;
    const ty = oy + t.y;
    const hovering = ui.pointerIn(tx - 4, ty - 4, Math.max(t.w, this.W) + 40, t.h + 32) || ui.isHover(this, 'addRow') || ui.isHover(this, 'addCol');
    if (!hovering && !this.host.mobile()) return;
    this.hoverTable = i;
    // + Row
    const ry = ty + t.h + 4;
    const hr = ui.isHover(this, 'addRow');
    r.fillRect(tx, ry, t.w, 20, hr ? th.bgHover : th.bg);
    r.strokeRect(tx, ry, t.w, 20, hr ? th.lineStrong : th.line, 1);
    label(r, '+ Row', tx + t.w / 2 - 17, ry + 14, hr ? th.text : th.textFaint);
    ui.hit(tx, ry, t.w, 20, this, 'addRow', 'pointer');
    // + Column
    const cxx = tx + t.w + 4;
    if (cxx + 20 <= ox + this.W + 40) {
      const hc = ui.isHover(this, 'addCol');
      r.fillRect(cxx, ty, 20, t.h, hc ? th.bgHover : th.bg);
      r.strokeRect(cxx, ty, 20, t.h, hc ? th.lineStrong : th.line, 1);
      icon(r, 'plus', cxx + 2, ty + t.h / 2 - 8, hc ? th.text : th.textFaint);
      ui.hit(cxx, ty, 20, t.h, this, 'addCol', 'pointer');
    }
  }

  private drawSearch(ui: UI, th: Theme): void {
    const r = this.host.r;
    const w = Math.min(380, this.vw - 16);
    const x = this.vx + this.vw - w - 12;
    const y = this.vy + 8;
    const h = 40;
    panel(r, th, x, y, w, h);
    const n = this.matches.length / 2;
    const info = this.searchField.value ? (n ? `${this.matchCur + 1}/${n}` : '0') : '';
    const iw = info ? r.measure(info, fonts.uiLabel) + 12 : 0;
    const fw = w - 24 - 3 * 28 - iw;
    icon(r, 'search', x + 10, y + 12, th.textFaint);
    this.searchField.draw(ui, th, x + 32, y + 10, fw - 20, th.text, th.textFaint);
    if (info) label(r, info, x + w - 3 * 28 - iw - 4, baseline(r, fonts.uiLabel, y, h), n ? th.textMuted : th.danger);
    const bx = x + w - 3 * 28 - 6;
    iconButton(r, th, 'up', bx, y + 6, ui.isHover(this, 'sPrev'));
    iconButton(r, th, 'down', bx + 28, y + 6, ui.isHover(this, 'sNext'));
    iconButton(r, th, 'close', bx + 56, y + 6, ui.isHover(this, 'sClose'));
    ui.hit(x, y, w, h, this, 'sPanel');
    ui.hit(x + 28, y, fw, h, this.searchField, null, 'text');
    ui.hit(bx, y + 6, 28, 28, this, 'sPrev', 'pointer');
    ui.hit(bx + 28, y + 6, 28, 28, this, 'sNext', 'pointer');
    ui.hit(bx + 56, y + 6, 28, 28, this, 'sClose', 'pointer');
  }

  // ================================================================ Pointer

  cursorAt(x: number, y: number, arg: unknown): string | null {
    if (arg !== 'doc') return null;
    const cx = x - this.cx;
    const cy = y - this.vy - this.blocksY + this.scroll.y;
    const h = this.hotAt(cx, cy);
    if (h) {
      if (h.hot.kind === 'check') return this.readOnly ? 'default' : 'pointer';
      if (h.hot.kind === 'page') return 'pointer';
      if (this.readOnly) return 'pointer';
    }
    return 'text';
  }

  /** Visible word at a position (double click / long press) */
  private wordAtPos(p: Pos): [number, number] {
    const f = this.findBoxRow(p);
    if (!f) return [p.col, p.col];
    return wordAtCol(f.box, p.col);
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (arg === 'addRow' || arg === 'addCol') {
      if (e.type === 'click' && this.hoverTable >= 0 && !this.readOnly) {
        const b = this.blocks[this.hoverTable];
        const cols = splitRow(this.doc.lines[b.start]).length;
        this.tableOp(arg === 'addRow' ? 'rowEnd' : 'colEnd', this.hoverTable, arg === 'addRow' ? b.count - 1 : 0, cols - 1);
      }
      return true;
    }
    if (arg === 'sPrev' || arg === 'sNext' || arg === 'sClose' || arg === 'sPanel') {
      if (e.type === 'click') {
        if (arg === 'sPrev') this.gotoMatch(-1, false);
        else if (arg === 'sNext') this.gotoMatch(1, false);
        else if (arg === 'sClose') this.closeSearch();
      }
      return true;
    }
    if (arg && typeof arg === 'object' && 'snippet' in (arg as object)) {
      if (e.type === 'click') this.host.openPage((arg as SearchResult).id);
      return true;
    }
    if (arg === 'hA' || arg === 'hB') return this.handleEv(e, arg);
    if (arg === 'img') return this.imageEv(e);
    if (typeof arg === 'string' && arg.startsWith('tb:')) {
      if (e.type === 'click') this.touchAction(arg);
      return true;
    }
    if (arg !== 'doc') return false;
    if (e.type === 'wheel' || e.type === 'hover') return false;
    const cx = e.x - this.cx;
    const cy = e.y - this.vy - this.blocksY + this.scroll.y;
    switch (e.type) {
      case 'down': {
        if (e.y < this.vy + this.blocksY - this.scroll.y - 8 && cy < -8) {
          // click above the blocks (title area edge) → focus the title
          if (!this.readOnly) this.title.focus();
          return true;
        }
        const hit = this.hotAt(cx, cy);
        this.pendingHot = null;
        if (hit) {
          if (hit.hot.kind === 'page') {
            // subpages block has no caret position: a plain click opens the page
            this.pendingHot = hit.hot;
            this.pendingHotLine = this.blocks[hit.bi].start;
            return true;
          }
          if (hit.hot.kind === 'check') {
            if (!this.readOnly) {
              this.pendingHot = hit.hot;
              this.pendingHotLine = this.blocks[hit.bi].start + hit.hot.line;
            }
            return true;
          }
          // links: Ctrl/Cmd+click, tap (or read-only) opens; otherwise the click sets the caret
          if (e.mod || e.touch || this.readOnly) {
            this.pendingHot = hit.hot;
            this.pendingHotLine = this.blocks[hit.bi].start + hit.hot.line;
            if (!e.touch) return true;
          }
        }
        if (e.touch) return true; // caret only on tap (no scroll)
        const p = this.posAt(cx, cy);
        const up = this.posUp;
        if (e.clicks === 2) {
          const [a, z] = this.wordAtPos(p);
          this.dragWord = [pos(p.line, a), pos(p.line, z)];
          this.dragLineMode = false;
          this.setSel({ anchor: pos(p.line, a), head: pos(p.line, z) });
        } else if (e.clicks === 3) {
          this.dragLineMode = true;
          this.dragWord = null;
          const endP = p.line + 1 < this.doc.lineCount ? pos(p.line + 1, 0) : pos(p.line, this.doc.lines[p.line].length);
          this.setSel({ anchor: pos(p.line, 0), head: endP });
        } else {
          this.dragWord = null;
          this.dragLineMode = false;
          this.setSel(e.shift ? { anchor: this.sel.anchor, head: p } : cursor(p));
          if (up) this.upKey = this.selKey;
        }
        this.drag = 'select';
        this.focus();
        return true;
      }
      case 'move': {
        if (this.drag !== 'select' || e.touch) return false;
        this.autoDy = e.y < this.vy + 24 ? -(this.vy + 24 - e.y) : e.y > this.vy + this.vh - 24 ? e.y - (this.vy + this.vh - 24) : 0;
        if (this.autoDy) sched.animate(this);
        this.dragTo(e.x, e.y);
        return true;
      }
      case 'up':
      case 'cancel':
        this.drag = 'none';
        this.autoDy = 0;
        return true;
      case 'click': {
        const ph = this.pendingHot;
        this.pendingHot = null;
        if (ph) {
          if (ph.kind === 'check') { this.toggleTaskAtCaret(this.pendingHotLine); return true; }
          if (ph.kind === 'wiki') { this.host.openByTitle(ph.href); return true; }
          if (ph.kind === 'page') { if (ph.id) this.host.openPage(ph.id); return true; }
          if (ph.kind === 'link') {
            const target = linkTarget(ph.href);
            if (target) window.open(target, '_blank', 'noopener');
            return true;
          }
        }
        if (e.touch) {
          const p = this.posAt(cx, cy);
          const up = this.posUp;
          if (e.clicks === 2) {
            const [a, z] = this.wordAtPos(p);
            this.setSel({ anchor: pos(p.line, a), head: pos(p.line, z) });
            this.touchMode();
            this.focus(false); // word selection: no keyboard
          } else {
            this.setSel(cursor(p));
            if (up) this.upKey = this.selKey;
            this.focus(!this.readOnly);
          }
        }
        return true;
      }
      case 'long':
      case 'context': {
        if (e.type === 'long') {
          // touch: select the word under the finger + mini toolbar (no context menu)
          const p = this.posAt(cx, cy);
          const [a, z] = this.wordAtPos(p);
          const word = this.doc.lines[p.line].slice(a, z);
          this.setSel(z > a && word.trim() ? { anchor: pos(p.line, a), head: pos(p.line, z) } : cursor(p));
          this.focus(false);
          this.touchMode();
          return true;
        }
        const cell = this.cellAt(this.posAt(cx, cy));
        if (selEmpty(this.sel)) {
          const p = this.posAt(cx, cy);
          const inside = cmpPos(p, selFrom(this.sel)) >= 0 && cmpPos(p, selTo(this.sel)) <= 0;
          if (!inside) this.setSel(cursor(p));
          this.focus(!this.readOnly);
        }
        if (cell && !this.readOnly) {
          this.tableMenu(cell.bi, cell.row, cell.c, e.x, e.y);
          return true;
        }
        const items: MenuItem[] = [];
        const has = !selEmpty(this.sel);
        if (has) {
          items.push({ label: 'Copy', hint: 'Ctrl+C', action: () => void this.copyToClipboard(false) });
          if (!this.readOnly) items.push({ label: 'Cut', hint: 'Ctrl+X', action: () => void this.copyToClipboard(true) });
        }
        if (!this.readOnly) items.push({ label: 'Paste', hint: 'Ctrl+V', action: () => void this.pasteFromClipboard() });
        items.push({ label: 'Select all', hint: 'Ctrl+A', action: () => this.selectAll() });
        if (has && !this.readOnly && !this.ctx.source) {
          items.push({ label: 'Format', header: true });
          items.push({ label: 'Bold', hint: 'Ctrl+B', icon: 'bold', action: () => this.toggleFormatId('bold') });
          items.push({ label: 'Italic', hint: 'Ctrl+I', action: () => this.toggleFormatId('italic') });
          items.push({ label: 'Underline', hint: 'Ctrl+U', action: () => this.toggleFormatId('underline') });
          items.push({ label: 'Strikethrough', hint: 'Ctrl+Shift+S', action: () => this.toggleFormatId('strike') });
          items.push({ label: 'Code', hint: 'Ctrl+E', action: () => this.toggleFormatId('code') });
          items.push({ label: 'Highlight', hint: 'Ctrl+Shift+H', action: () => this.toggleFormatId('highlight') });
          items.push({ label: 'Link', hint: 'Ctrl+K', action: () => this.makeLink() });
        }
        this.openContext(items, e.x, e.y);
        return true;
      }
    }
    return false;
  }

  private openContext(items: MenuItem[], x: number, y: number): void {
    const m = new Menu(items, x, y);
    m.touch = this.host.mobile();
    m.onClose = () => this.host.closeMenu(m);
    this.host.openMenu(m);
  }

  /** Copy/cut via the async Clipboard API (menu, mini toolbar): Markdown + HTML */
  async copyToClipboard(cut: boolean): Promise<void> {
    const t = this.copyText();
    if (t == null) return;
    try {
      const clip = navigator.clipboard;
      let ok = false;
      const html = this.copyHtml(); // null in the source view (plain text only)
      if (clip?.write && typeof ClipboardItem !== 'undefined') {
        try {
          const data: Record<string, Blob> = { 'text/plain': new Blob([t], { type: 'text/plain' }) };
          if (html) data['text/html'] = new Blob([html], { type: 'text/html' });
          await clip.write([new ClipboardItem(data)]);
          ok = true;
        } catch { /* older browsers: text only */ }
      }
      if (!ok) await clip.writeText(t);
      if (cut && !this.readOnly) this.deleteRange(selFrom(this.sel), selTo(this.sel));
    } catch {
      this.host.toast('Clipboard not available', 'error');
    }
  }

  private dragTo(sx: number, sy: number): void {
    sx -= this.dragOffX;
    sy -= this.dragOffY;
    const cy = Math.max(this.vy, Math.min(this.vy + this.vh - 1, sy));
    const p = this.posAt(sx - this.cx, cy - this.vy - this.blocksY + this.scroll.y);
    let anchor = this.sel.anchor;
    let head = p;
    if (this.dragWord) {
      const [a, z] = this.dragWord;
      const [wa, wz] = this.wordAtPos(p);
      if (cmpPos(p, a) < 0) { anchor = z; head = pos(p.line, wa); }
      else { anchor = a; head = cmpPos(p, z) > 0 ? pos(p.line, wz) : z; }
    } else if (this.dragLineMode) {
      const a = this.sel.anchor;
      if (p.line >= a.line) head = p.line + 1 < this.doc.lineCount ? pos(p.line + 1, 0) : pos(p.line, this.doc.lines[p.line].length);
      else head = pos(p.line, 0);
    }
    const up = this.posUp && !this.dragWord && !this.dragLineMode;
    this.sel = { anchor, head };
    this.snapSel();
    this.selKey++;
    if (up) this.upKey = this.selKey;
    this.goalX = -1;
    invalidate();
  }

  /** Auto-scroll while dragging past the edge */
  step(): boolean {
    if (this.drag !== 'select' || !this.autoDy) return false;
    this.scroll.setY(this.scroll.y + Math.sign(this.autoDy) * Math.min(30, Math.abs(this.autoDy) / 2 + 2));
    this.dragTo(this.host.ui.px, this.host.ui.py);
    return true;
  }

  /** Called when the theme is switched/reloaded */
  invalidateLayout(): void {
    for (const b of this.blocks) b.lay = null;
    this.topsValid = false;
  }

  /** Position in the document under a screen point (for drop) */
  posAtScreen(x: number, y: number): Pos {
    return this.posAt(x - this.cx, y - this.vy - this.blocksY + this.scroll.y);
  }

  get currentBlock(): Block | null {
    if (!this.blocks.length) return null;
    return this.blocks[findBlock(this.blocks, this.sel.head.line)];
  }

  /** for performance tests: number of lines */
  get lineCount(): number {
    return this.doc.lineCount;
  }
}

const TB_ALL: [string, string][] = [
  ['tb:copy', 'Copy'], ['tb:cut', 'Cut'], ['tb:paste', 'Paste'], ['tb:bold', 'Bold'], ['tb:link', 'Link'], ['tb:table', 'Table'],
];
const TB_ITEMS: [string, string][] = [];

/** <img> with a data: URI (embedded image from Google Docs, chat apps…) */
const RE_DATA_IMG = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*?\bsrc\s*=\s*(?:"(data:image\/[^"]*)"|'(data:image\/[^']*)')(?:[^>"']|"[^"]*"|'[^']*')*>/i;

/** File name for an image from the clipboard */
function imageFile(b: Blob, mime: string): File {
  const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/svg+xml' ? 'svg' : mime.slice(6).replace(/[^\w]/g, '') || 'png';
  return new File([b], `image.${ext}`, { type: mime });
}

export { selEmpty };
