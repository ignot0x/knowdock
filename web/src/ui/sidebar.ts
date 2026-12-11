/**
 * Sidebar: page tree (virtualized) + “Shared with me”, expand/collapse, hover and
 * selection highlight (all instant, no animation), drag & drop with drop indicator,
 * rename, width resize, footer with account.
 */
import type { PageMeta, Renderer } from '../contracts';
import { invalidate } from '../core/scheduler';
import type { Store } from '../core/store';
import { baseline, chevron, fit, icon, iconButton, label, type IconName } from './draw';
import type { Input } from './input';
import { Menu, type MenuItem } from './menu';
import { ScrollView } from './scroll';
import { TextField } from './textfield';
import { fonts, fontsX, layout, type Theme } from './theme';
import type { Handler, UI, UIEvent } from './ui';

export interface SidebarHost {
  r: Renderer;
  ui: UI;
  input: Input;
  store: Store;
  mobile(): boolean;
  openPage(id: string): void;
  newPage(parentId: string | null, afterId?: string | null): void;
  deletePage(id: string): void;
  openMenu(m: Menu): void;
  closeMenu(m?: Menu): void;
  promptIcon(id: string): void;
  openPalette(): void;
  openGraph(): void;
  openTrash(): void;
  openSettings(): void;
  openShare(id: string): void;
  toggleTheme(): void;
  themeName(): string;
  graphActive(): boolean;
  userName(): string;
}

interface Row {
  /** null = section heading */
  meta: PageMeta | null;
  index: number;
  depth: number;
  /** Index of the parent row (-1 = root) */
  parent: number;
  /** Number of rows in its own block (children, grandchildren…) */
  block: number;
  /** Root of another user's subtree */
  shared: boolean;
  /** Owner name (for shared roots) */
  owner: string;
}

type DropKind = 'before' | 'after' | 'inside';

const FOOT: [string, IconName, string][] = [['graph', 'graph', 'Graph'], ['trash', 'trash', 'Trash'], ['theme', 'theme', '']];

const HEADER_H = 48;
const FOOTER_ROW = 32;
const USER_ROW = 44;
const HEAD_ROW = 32;

export class Sidebar implements Handler {
  width: number;
  scroll = new ScrollView();
  private rows: Row[] = [];
  private rowsVersion = -1;
  private ys = new Float64Array(0);
  private totalH = 0;
  private layoutRowH = 0;
  private renaming: { id: string; field: TextField } | null = null;
  private dragId: string | null = null;
  private dragActive = false;
  private dropTarget: { kind: DropKind; row: number } | null = null;
  private resizing = false;
  private listY = 0;
  private listH = 0;
  private rowH = 28;
  private menuRow: Row | null = null;
  private selRow = -1;
  private selFor: string | null | undefined = undefined;
  private selActive = false;
  private initial = '';
  private initialFor = '';

  // part handlers (stable identity for hover)
  private hRow: Handler;
  private hChevron: Handler;
  private hPlus: Handler;
  private hDots: Handler;
  private hFoot: Handler;
  private hUser: Handler;
  private hHead: Handler;
  private hResize: Handler;

  constructor(private host: SidebarHost) {
    const w = Number(localStorage.getItem('kd-sidebar-w'));
    this.width = w >= layout.sidebarMin && w <= layout.sidebarMax ? w : layout.sidebarWidth;
    this.hRow = { ev: (e, a) => this.rowEv(e, a as Row) };
    this.hChevron = {
      ev: (e, a) => {
        if (e.type === 'click') {
          const m = (a as Row).meta;
          if (m) host.store.setExpanded(m.id, !host.store.expanded.has(m.id));
        }
        return true;
      },
    };
    this.hPlus = { ev: (e, a) => { if (e.type === 'click') host.newPage((a as Row).meta!.id); return true; } };
    this.hDots = {
      ev: (e, a) => {
        if (e.type === 'click') this.openRowMenu((a as Row).meta!, e.x, e.y);
        return true;
      },
    };
    this.hFoot = {
      ev: (e, a) => {
        if (e.type !== 'click') return true;
        if (a === 'graph') host.openGraph();
        else if (a === 'trash') host.openTrash();
        else if (a === 'theme') host.toggleTheme();
        return true;
      },
    };
    this.hUser = { ev: (e) => { if (e.type === 'click') host.openSettings(); return true; } };
    this.hHead = {
      ev: (e, a) => {
        if (e.type !== 'click') return true;
        if (a === 'search') host.openPalette();
        else if (a === 'new') host.newPage(null);
        return true;
      },
    };
    this.hResize = {
      ev: (e) => {
        if (e.type === 'down') this.resizing = true;
        else if (e.type === 'move' && this.resizing) {
          this.width = Math.max(layout.sidebarMin, Math.min(layout.sidebarMax, Math.round(e.x)));
        } else if (e.type === 'up' || e.type === 'cancel') {
          this.resizing = false;
          localStorage.setItem('kd-sidebar-w', String(this.width));
        }
        return true;
      },
    };
  }

  // ---------------------------------------------------------------- Rows

  private ensureRows(): void {
    const st = this.host.store;
    if (this.rowsVersion === st.treeVersion) return;
    this.rowsVersion = st.treeVersion;
    const out: Row[] = [];
    const rec = (parent: string | null, depth: number, parentIdx: number): void => {
      for (const m of st.children(parent)) {
        const idx = out.length;
        out.push({ meta: m, index: idx, depth, parent: parentIdx, block: 0, shared: false, owner: '' });
        if (st.hasChildren(m.id) && st.expanded.has(m.id)) rec(m.id, depth + 1, idx);
      }
    };
    rec(null, 0, -1);
    const shared = st.sharedPages();
    if (shared.length) {
      const head = out.length;
      // depth -1: the heading's block contains the shared roots (depth 0)
      out.push({ meta: null, index: head, depth: -1, parent: -1, block: 0, shared: false, owner: '' });
      for (const m of shared) {
        const idx = out.length;
        out.push({ meta: m, index: idx, depth: 0, parent: head, block: 0, shared: true, owner: st.sharedOwner(m.id) });
        if (st.hasChildren(m.id) && st.expanded.has(m.id)) rec(m.id, 1, idx);
      }
    }
    for (let i = out.length - 1; i >= 0; i--) {
      const r = out[i];
      if (r.parent >= 0) out[r.parent].block += 1 + r.block;
    }
    this.rows = out;
    this.selFor = undefined; // recompute the selection index
    if (this.menuRow) this.menuRow = out.find((r) => r.meta?.id === this.menuRow?.meta?.id) ?? null;
    this.layoutRows();
  }

  /** Y positions of all rows */
  private layoutRows(): void {
    const rows = this.rows;
    const n = rows.length;
    const rh = this.rowH;
    if (this.ys.length < n + 1) this.ys = new Float64Array(Math.max(64, n * 2));
    const ys = this.ys;
    let y = 0;
    for (let i = 0; i < n; i++) {
      ys[i] = y;
      y += rows[i].meta ? rh : HEAD_ROW;
    }
    ys[n] = y;
    this.totalH = y;
    this.layoutRowH = rh;
  }

  /** Index of the row under a content coordinate (-1 = above, n-1 = last) */
  private rowAt(y: number): number {
    const ys = this.ys;
    const n = this.rows.length;
    if (!n || y < ys[0]) return -1;
    let lo = 0;
    let hi = n;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (ys[mid] <= y) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  /** Make a page visible in the tree (expand ancestors, scroll to it) */
  reveal(id: string): void {
    const st = this.host.store;
    for (const a of st.ancestors(id)) if (!st.expanded.has(a.id)) st.setExpanded(a.id, true);
    this.ensureRows();
    const i = this.rows.findIndex((r) => r.meta?.id === id);
    if (i >= 0) {
      const y = this.ys[i];
      this.scroll.reveal(y, y + this.rowH, this.rowH);
    }
  }

  startRename(id: string): void {
    const m = this.host.store.pages.get(id);
    if (!m || !this.host.store.canEdit(id)) return;
    const field = new TextField(this.host.r, this.host.input, {
      font: fonts.ui,
      placeholder: 'Untitled',
      maxLength: 300,
      onSubmit: (v) => this.finishRename(v),
      onCancel: () => { this.renaming = null; invalidate(); },
      onBlur: () => { if (this.renaming?.field === field) this.finishRename(field.value); },
    });
    field.set(m.title);
    this.renaming = { id, field };
    field.focus(true);
    this.reveal(id);
  }

  private finishRename(v: string): void {
    const rn = this.renaming;
    if (!rn) return;
    this.renaming = null;
    const m = this.host.store.pages.get(rn.id);
    if (m && m.title !== v.trim()) this.host.store.edit(rn.id, { title: v.trim() });
    invalidate();
  }

  private openRowMenu(m: PageMeta, x: number, y: number): void {
    const st = this.host.store;
    if (m.role === 'read') return; // read-only: no actions
    const root = m.role !== 'owner' && m.parentId === null; // share root
    const items: MenuItem[] = [
      { label: 'Subpage', icon: 'plus', action: () => this.host.newPage(m.id) },
      ...(root ? [] : [{ label: 'Page after', icon: 'page' as IconName, action: () => this.host.newPage(m.parentId, m.id) }]),
      { label: 'Rename', icon: 'page', action: () => this.startRename(m.id) },
      { label: 'Change icon', glyph: m.icon || '☺', action: () => this.host.promptIcon(m.id) },
      ...(m.icon ? [{ label: 'Remove icon', icon: 'close' as IconName, action: () => st.edit(m.id, { icon: null }) }] : []),
      ...(m.role === 'owner' ? [{ label: 'Share…', icon: 'share' as IconName, action: () => this.host.openShare(m.id) }] : []),
      ...(st.canDelete(m.id) ? [{ label: 'Delete', icon: 'trash' as IconName, danger: true, action: () => this.host.deletePage(m.id) }] : []),
    ];
    this.menuRow = this.rows.find((r) => r.meta?.id === m.id) ?? null;
    const menu = new Menu(items, x, y);
    menu.touch = this.host.mobile();
    menu.onClose = () => { this.menuRow = null; this.host.closeMenu(menu); };
    this.host.openMenu(menu);
  }

  // ---------------------------------------------------------------- Drawing

  draw(ui: UI, th: Theme, x: number, y: number, w: number, h: number): void {
    const r = this.host.r;
    const st = this.host.store;
    const mobile = this.host.mobile();
    const rh = (this.rowH = mobile ? layout.touchRowHeight : layout.treeRowHeight);
    r.fillRect(x, y, w, h, th.bgSidebar);
    r.fillRect(x + w - 1, y, 1, h, th.line);
    ui.hit(x, y, w, h, this, 'bg');

    // header
    r.fillRect(x + 16, y + 18, 10, 10, th.accent);
    label(r, 'knowdock', x + 34, y + 28, th.text, fontsX.uiLabelBold);
    const bs = mobile ? 36 : 28;
    const bx = x + w - 12 - bs * 2;
    const by = y + (HEADER_H - bs) / 2;
    iconButton(r, th, 'search', bx, by, ui.isHover(this.hHead, 'search'), false, bs);
    iconButton(r, th, 'plus', bx + bs, by, ui.isHover(this.hHead, 'new'), false, bs);
    ui.hit(bx, by, bs, bs, this.hHead, 'search', 'pointer');
    ui.hit(bx + bs, by, bs, bs, this.hHead, 'new', 'pointer');
    label(r, 'Pages', x + 16, y + HEADER_H + 14, th.textFaint);

    // list
    const footH = FOOTER_ROW * FOOT.length + 9 + USER_ROW;
    const ly = y + HEADER_H + 24;
    const lh = Math.max(0, h - (HEADER_H + 24) - footH);
    this.listY = ly;
    this.listH = lh;
    this.ensureRows();
    if (this.layoutRowH !== rh) this.layoutRows();
    this.scroll.contentH = this.totalH + 8;
    this.scroll.area(ui, x, ly, w, lh);
    ui.pushClip(x, ly, w, lh);

    const rows = this.rows;
    const n = rows.length;
    const ys = this.ys;
    const top = this.scroll.y;
    const cur = st.currentId;
    const active = cur !== null && !this.host.graphActive();

    // selection highlight
    if (cur !== this.selFor || active !== this.selActive) {
      this.selFor = cur;
      this.selActive = active;
      this.selRow = active ? rows.findIndex((row) => row.meta?.id === cur) : -1;
    }
    if (this.selRow >= 0 && this.selRow < n) {
      const sy = ly + ys[this.selRow] - top;
      r.fillRect(x, sy, w - 1, rh, th.bgSelected);
      r.fillRect(x, sy, 2, rh, th.accent);
    }

    // hover indicator (instant, no animation)
    const hv = ui.hoverH;
    const hov = !this.dragActive && (hv === this.hRow || hv === this.hChevron || hv === this.hPlus || hv === this.hDots)
      ? (ui.hoverArg as Row)
      : this.menuRow;
    // the selected row keeps its look (background + accent bar) while hovered
    if (hov && hov.meta && rows[hov.index] === hov && hov.index !== this.selRow) {
      r.fillRect(x, ly + ys[hov.index] - top, w - 1, rh, th.bgHover);
    }

    // visible rows (binary search for the first)
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ys[mid + 1] <= top) lo = mid + 1;
      else hi = mid;
    }
    const bottom = top + lh;

    for (let i = lo; i < n && ys[i] < bottom; i++) {
      const row = rows[i];
      const ry = ly + ys[i] - top;
      const m = row.meta;
      if (!m) {
        label(r, 'Shared with me', x + 16, ry + 21, th.textFaint);
        continue;
      }
      const hover = hov === row;
      const dragging = this.dragActive && this.dragId === m.id;
      const editable = m.role !== 'read';
      const ix = x + 8 + Math.min(row.depth, 12) * layout.treeIndent;
      ui.hit(x, ry, w - 1, rh, this.hRow, row, 'pointer');
      if (st.hasChildren(m.id)) {
        const ch = ui.isHover(this.hChevron, row);
        if (ch) r.fillRect(ix, ry + (rh - 20) / 2, 20, 20, th.bgSelected);
        chevron(r, ix + 2, ry + (rh - 16) / 2, st.expanded.has(m.id) ? Math.PI / 2 : 0, ch ? th.text : th.textFaint);
        ui.hit(ix, ry, 20, rh, this.hChevron, row, 'pointer');
      }
      const tx = ix + 22;
      if (m.icon) r.text(m.icon, tx, baseline(r, fonts.ui, ry, rh), fonts.ui, th.text);
      else icon(r, 'page', tx - 1, ry + (rh - 16) / 2, m.id === cur && active ? th.textMuted : th.textFaint);
      const titleX = tx + 22;
      const btnW = hover && editable && !this.dragActive ? 52 : 0;
      let right = x + w - 10 - btnW;
      if (m.shared) {
        icon(r, 'share', right - 16, ry + (rh - 16) / 2, th.textFaint);
        right -= 20;
      }
      if (row.shared && row.owner) {
        const ow = Math.min(120, r.measure('by ' + row.owner, fonts.uiSmall));
        r.text(fit(r, 'by ' + row.owner, fonts.uiSmall, ow), right - ow, baseline(r, fonts.uiSmall, ry, rh), fonts.uiSmall, th.textFaint);
        right -= ow + 8;
      }
      if (this.renaming && this.renaming.id === m.id) {
        r.fillRect(titleX - 4, ry + 3, x + w - titleX - 8, rh - 6, th.bg);
        r.strokeRect(titleX - 4, ry + 3, x + w - titleX - 8, rh - 6, th.accent, 1);
        this.renaming.field.draw(ui, th, titleX, ry + (rh - 18) / 2, x + w - titleX - 16, th.text, th.textFaint);
      } else {
        const t = fit(r, m.title || 'Untitled', fonts.ui, right - titleX);
        r.text(t, titleX, baseline(r, fonts.ui, ry, rh), fonts.ui, dragging ? th.textFaint : m.title ? (m.id === cur && active ? th.text : th.textMuted) : th.textFaint);
      }
      if (btnW) {
        const b1 = x + w - 8 - 48;
        const s = 24;
        const yy = ry + (rh - s) / 2;
        iconButton(r, th, 'plus', b1, yy, ui.isHover(this.hPlus, row), false, s);
        iconButton(r, th, 'dots', b1 + s, yy, ui.isHover(this.hDots, row) || this.menuRow === row, false, s);
        ui.hit(b1, yy, s, s, this.hPlus, row, 'pointer');
        ui.hit(b1 + s, yy, s, s, this.hDots, row, 'pointer');
      }
    }

    // drop indicator
    const dt = this.dropTarget;
    if (this.dragActive && dt && rows[dt.row]) {
      if (dt.kind === 'inside') {
        r.strokeRect(x + 2, ly + ys[dt.row] - top, w - 5, rh, th.accent, 2);
      } else {
        const ix = x + 8 + Math.min(rows[dt.row].depth, 12) * layout.treeIndent + 22;
        const at = dt.kind === 'before' ? dt.row : Math.min(n, dt.row + 1 + rows[dt.row].block);
        const gy = ly + ys[at] - top;
        r.fillRect(ix, gy - 1, x + w - ix - 8, 2, th.accent);
        r.fillRect(ix - 4, gy - 3, 6, 6, th.accent);
      }
    }
    if (!n && st.treeLoaded) r.text('No pages yet', x + 16, ly + 24, fonts.ui, th.textFaint);
    ui.popClip();
    this.scroll.bar(r, ui, th, x + w - 1, ly, lh);

    // footer
    const fy = y + h - footH;
    r.fillRect(x, fy, w - 1, 1, th.line);
    for (let k = 0; k < FOOT.length; k++) {
      const [id, ic, t0] = FOOT[k];
      const txt = id === 'theme' ? (this.host.themeName() === 'dark' ? 'Light theme' : 'Dark theme') : t0;
      const yy = fy + 5 + k * FOOTER_ROW;
      const hovF = ui.isHover(this.hFoot, id);
      const act = id === 'graph' && this.host.graphActive();
      if (hovF || act) r.fillRect(x, yy, w - 1, FOOTER_ROW, act ? th.bgSelected : th.bgHover);
      icon(r, ic, x + 16, yy + (FOOTER_ROW - 16) / 2, hovF || act ? th.text : th.textMuted);
      r.text(txt, x + 42, baseline(r, fonts.ui, yy, FOOTER_ROW), fonts.ui, hovF || act ? th.text : th.textMuted);
      ui.hit(x, yy, w - 1, FOOTER_ROW, this.hFoot, id, 'pointer');
    }
    // account
    const uy = y + h - USER_ROW;
    const hu = ui.isHover(this.hUser);
    if (hu) r.fillRect(x, uy, w - 1, USER_ROW, th.bgHover);
    const name = this.host.userName();
    if (name !== this.initialFor) {
      this.initialFor = name;
      this.initial = ([...new Intl.Segmenter().segment(name.trim())][0]?.segment ?? '?').toUpperCase();
    }
    r.fillRect(x + 12, uy + 10, 24, 24, th.accent);
    const iw = r.measure(this.initial, fontsX.uiBold);
    r.text(this.initial, x + 12 + (24 - iw) / 2, baseline(r, fontsX.uiBold, uy + 10, 24), fontsX.uiBold, th.accentText);
    r.text(fit(r, name || 'Account', fonts.ui, w - 46 - 40), x + 46, baseline(r, fonts.ui, uy, USER_ROW), fonts.ui, th.text);
    icon(r, 'settings', x + w - 12 - 16 - 4, uy + (USER_ROW - 16) / 2, hu ? th.text : th.textFaint);
    ui.hit(x, uy, w - 1, USER_ROW, this.hUser, 'pointer');

    // resize handle
    if (!mobile) {
      const hovR = ui.isHover(this.hResize) || this.resizing;
      if (hovR) r.fillRect(x + w - 2, y, 3, h, th.accent);
      ui.hit(x + w - 4, y, 8, h, this.hResize, null, 'col-resize');
    }
  }

  ev(e: UIEvent): boolean {
    return e.type !== 'wheel';
  }

  private rowEv(e: UIEvent, row: Row): boolean {
    const m = row.meta;
    if (!m) return false;
    const st = this.host.store;
    switch (e.type) {
      case 'down':
        this.dragId = m.id;
        this.dragActive = false;
        return true;
      case 'move': {
        if (e.touch && !this.dragActive) return false; // touch → scroll
        if (this.renaming) return true;
        if (!st.canEdit(m.id)) return true; // read-only: no dragging
        this.dragActive = true;
        this.updateDrop(e.y);
        if (e.y < this.listY + 16) this.scroll.setY(this.scroll.y - 8);
        else if (e.y > this.listY + this.listH - 16) this.scroll.setY(this.scroll.y + 8);
        return true;
      }
      case 'up':
        if (this.dragActive) this.drop();
        this.dragActive = false;
        this.dragId = null;
        this.setDropTarget(null);
        return true;
      case 'cancel':
        this.dragActive = false;
        this.dragId = null;
        this.setDropTarget(null);
        return true;
      case 'click':
        if (e.clicks === 2 && !e.touch) this.startRename(m.id);
        else this.host.openPage(m.id);
        return true;
      case 'context':
        this.openRowMenu(m, e.x, e.y);
        return true;
      case 'long':
        // long press: context menu; dragging allowed afterwards
        this.openRowMenu(m, e.x, e.y);
        return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- Drag&Drop

  private updateDrop(py: number): void {
    const id = this.dragId;
    const rows = this.rows;
    if (!id || !rows.length) { this.setDropTarget(null); return; }
    const st = this.host.store;
    const yy = py - this.listY + this.scroll.y;
    let i = this.rowAt(yy);
    if (i < 0) { this.setDropTarget(null); return; }
    if (yy >= this.ys[rows.length]) {
      // below the list: to the end of the root level
      while (i > 0 && rows[i].depth > 0) i--;
      if (!rows[i].meta) { this.setDropTarget(null); return; }
      this.offer({ kind: 'after', row: i });
      return;
    }
    const row = rows[i];
    const m = row.meta;
    if (!m || m.id === id || st.isDescendant(m.id, id)) { this.setDropTarget(null); return; }
    const f = (yy - this.ys[i]) / this.rowH;
    let kind: DropKind = f < 0.28 ? 'before' : f > 0.72 ? 'after' : 'inside';
    if (kind === 'inside' && !st.canCreate(m.id)) kind = f < 0.5 ? 'before' : 'after';
    this.offer({ kind, row: i });
  }

  private offer(t: { kind: DropKind; row: number }): void {
    const d = this.resolveDrop(t);
    if (!d || !this.dragId || !this.host.store.canMove(this.dragId, d.parentId)) this.setDropTarget(null);
    else this.setDropTarget(t);
  }

  private setDropTarget(t: { kind: DropKind; row: number } | null): void {
    const cur = this.dropTarget;
    if ((cur === null && t === null) || (cur && t && cur.kind === t.kind && cur.row === t.row)) return;
    this.dropTarget = t;
  }

  private resolveDrop(t: { kind: DropKind; row: number }): { parentId: string | null; beforeId: string | null; afterId: string | null } | null {
    const target = this.rows[t.row]?.meta;
    const id = this.dragId;
    if (!target || !id) return null;
    const st = this.host.store;
    if (t.kind === 'inside') return { parentId: target.id, beforeId: null, afterId: null };
    if (t.kind === 'before') return { parentId: target.parentId, beforeId: target.id, afterId: null };
    // after an expanded page with children → as the first child
    if (st.expanded.has(target.id) && st.hasChildren(target.id)) {
      const first = st.children(target.id)[0];
      return { parentId: target.id, beforeId: first.id === id ? null : first.id, afterId: null };
    }
    return { parentId: target.parentId, beforeId: null, afterId: target.id };
  }

  private drop(): void {
    const t = this.dropTarget;
    const id = this.dragId;
    if (!t || !id) return;
    const d = this.resolveDrop(t);
    if (d) void this.host.store.move(id, d.parentId, d.beforeId, d.afterId);
  }
}
