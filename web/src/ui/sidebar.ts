/** Sidebar: Seitenbaum (virtualisiert), auf/zu, Hover „+“/„⋯“, Drag&Drop, Umbenennen, Breiten-Resize, Fußzeile. */
import type { PageMeta, Renderer } from '../contracts';
import { invalidate } from '../core/scheduler';
import type { Store } from '../core/store';
import { baseline, fit, icon, iconButton, label, type IconName } from './draw';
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
  toggleTheme(): void;
  themeName(): string;
  graphActive(): boolean;
}

interface Row {
  meta: PageMeta;
  depth: number;
}

type DropKind = 'before' | 'after' | 'inside';

const FOOT: [string, IconName, string][] = [['graph', 'graph', 'Graph'], ['trash', 'trash', 'Papierkorb'], ['theme', 'theme', '']];

const HEADER_H = 48;
const FOOTER_ROW = 32;

export class Sidebar implements Handler {
  width: number;
  scroll = new ScrollView();
  private rows: Row[] = [];
  private rowsVersion = -1;
  private renaming: { id: string; field: TextField } | null = null;
  private dragId: string | null = null;
  private dragActive = false;
  private dropTarget: { kind: DropKind; row: number } | null = null;
  private resizing = false;
  private listY = 0;
  private listH = 0;
  private rowH = 28;
  private menuFor: string | null = null;

  // Teil-Handler (stabile Identität für Hover)
  private hRow: Handler;
  private hChevron: Handler;
  private hPlus: Handler;
  private hDots: Handler;
  private hFoot: Handler;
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
          host.store.setExpanded(m.id, !host.store.expanded.has(m.id));
        }
        return true;
      },
    };
    this.hPlus = { ev: (e, a) => { if (e.type === 'click') host.newPage((a as Row).meta.id); return true; } };
    this.hDots = {
      ev: (e, a) => {
        if (e.type === 'click') this.openRowMenu((a as Row).meta, e.x, e.y);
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

  private ensureRows(): void {
    const st = this.host.store;
    if (this.rowsVersion === st.treeVersion) return;
    this.rowsVersion = st.treeVersion;
    const out: Row[] = [];
    const rec = (parent: string | null, depth: number) => {
      for (const m of st.children(parent)) {
        out.push({ meta: m, depth });
        if (st.expanded.has(m.id) && st.hasChildren(m.id)) rec(m.id, depth + 1);
      }
    };
    rec(null, 0);
    this.rows = out;
  }

  /** Seite im Baum sichtbar machen (Vorfahren aufklappen, hinscrollen) */
  reveal(id: string): void {
    const st = this.host.store;
    for (const a of st.ancestors(id)) if (!st.expanded.has(a.id)) st.setExpanded(a.id, true);
    this.ensureRows();
    const i = this.rows.findIndex((r) => r.meta.id === id);
    if (i >= 0) this.scroll.reveal(i * this.rowH, (i + 1) * this.rowH, this.rowH);
  }

  startRename(id: string): void {
    const m = this.host.store.pages.get(id);
    if (!m) return;
    const field = new TextField(this.host.r, this.host.input, {
      font: fonts.ui,
      placeholder: 'Ohne Titel',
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
    this.menuFor = m.id;
    const items: MenuItem[] = [
      { label: 'Unterseite', icon: 'plus', action: () => this.host.newPage(m.id) },
      { label: 'Seite danach', icon: 'page', action: () => this.host.newPage(m.parentId, m.id) },
      { label: 'Umbenennen', icon: 'page', action: () => this.startRename(m.id) },
      { label: 'Icon ändern', glyph: m.icon || '☺', action: () => this.host.promptIcon(m.id) },
      ...(m.icon ? [{ label: 'Icon entfernen', icon: 'close' as IconName, action: () => this.host.store.edit(m.id, { icon: null }) }] : []),
      { label: 'Löschen', icon: 'trash', danger: true, action: () => this.host.deletePage(m.id) },
    ];
    const menu = new Menu(items, x, y);
    menu.touch = this.host.mobile();
    menu.onClose = () => { this.menuFor = null; this.host.closeMenu(menu); };
    this.host.openMenu(menu);
  }

  draw(ui: UI, th: Theme, x: number, y: number, w: number, h: number): void {
    const r = this.host.r;
    const st = this.host.store;
    const mobile = this.host.mobile();
    this.rowH = mobile ? layout.touchRowHeight : layout.treeRowHeight;
    const rh = this.rowH;
    r.fillRect(x, y, w, h, th.bgSidebar);
    r.fillRect(x + w - 1, y, 1, h, th.line);
    ui.hit(x, y, w, h, this, 'bg');

    // Kopf
    r.fillRect(x + 16, y + 18, 10, 10, th.accent);
    label(r, 'knowdock', x + 34, y + 28, th.text, fontsX.uiLabelBold);
    const bs = mobile ? 36 : 28;
    const bx = x + w - 12 - bs * 2;
    const by = y + (HEADER_H - bs) / 2;
    iconButton(r, th, 'search', bx, by, ui.isHover(this.hHead, 'search'), false, bs);
    iconButton(r, th, 'plus', bx + bs, by, ui.isHover(this.hHead, 'new'), false, bs);
    ui.hit(bx, by, bs, bs, this.hHead, 'search', 'pointer');
    ui.hit(bx + bs, by, bs, bs, this.hHead, 'new', 'pointer');
    label(r, 'Seiten', x + 16, y + HEADER_H + 14, th.textFaint);

    // Liste
    const footH = FOOTER_ROW * 3 + 9;
    const ly = y + HEADER_H + 24;
    const lh = h - (HEADER_H + 24) - footH;
    this.listY = ly;
    this.listH = lh;
    this.ensureRows();
    this.scroll.contentH = this.rows.length * rh + 8;
    this.scroll.area(ui, x, ly, w, lh);
    ui.pushClip(x, ly, w, lh);
    const first = Math.max(0, Math.floor(this.scroll.y / rh));
    const last = Math.min(this.rows.length, Math.ceil((this.scroll.y + lh) / rh));
    const cur = st.currentId;
    for (let i = first; i < last; i++) {
      const row = this.rows[i];
      const m = row.meta;
      const ry = ly + i * rh - this.scroll.y;
      const hover = ui.isHover(this.hRow, row) || ui.isHover(this.hPlus, row) || ui.isHover(this.hDots, row) || ui.isHover(this.hChevron, row) || this.menuFor === m.id;
      const active = m.id === cur && !this.host.graphActive();
      const dragging = this.dragActive && this.dragId === m.id;
      if (active) {
        r.fillRect(x, ry, w - 1, rh, th.bgSelected);
        r.fillRect(x, ry, 2, rh, th.accent);
      } else if (hover && !this.dragActive) r.fillRect(x, ry, w - 1, rh, th.bgHover);
      const ix = x + 8 + Math.min(row.depth, 12) * layout.treeIndent;
      ui.hit(x, ry, w - 1, rh, this.hRow, row, 'pointer');
      const kids = st.hasChildren(m.id);
      if (kids) {
        const open = st.expanded.has(m.id);
        const ch = ui.isHover(this.hChevron, row);
        if (ch) r.fillRect(ix, ry + (rh - 20) / 2, 20, 20, th.bgSelected);
        icon(r, open ? 'chevronDown' : 'chevronRight', ix + 2, ry + (rh - 16) / 2, ch ? th.text : th.textFaint);
        ui.hit(ix, ry, 20, rh, this.hChevron, row, 'pointer');
      }
      const tx = ix + 22;
      if (m.icon) r.text(m.icon, tx, baseline(r, fonts.ui, ry, rh), fonts.ui, th.text);
      else icon(r, 'page', tx - 1, ry + (rh - 16) / 2, active ? th.textMuted : th.textFaint);
      const titleX = tx + 22;
      const btnW = hover && !this.dragActive ? 52 : 0;
      if (this.renaming && this.renaming.id === m.id) {
        r.fillRect(titleX - 4, ry + 3, w - titleX + x - 8, rh - 6, th.bg);
        r.strokeRect(titleX - 4, ry + 3, w - titleX + x - 8, rh - 6, th.accent, 1);
        this.renaming.field.draw(ui, th, titleX, ry + (rh - 18) / 2, w - titleX + x - 16, th.text, th.textFaint);
      } else {
        const t = fit(r, m.title || 'Ohne Titel', fonts.ui, x + w - titleX - 10 - btnW);
        r.text(t, titleX, baseline(r, fonts.ui, ry, rh), fonts.ui, dragging ? th.textFaint : m.title ? (active ? th.text : th.textMuted) : th.textFaint);
      }
      if (btnW) {
        const b1 = x + w - 8 - 48;
        const s = 24;
        const yy = ry + (rh - s) / 2;
        iconButton(r, th, 'plus', b1, yy, ui.isHover(this.hPlus, row), false, s);
        iconButton(r, th, 'dots', b1 + s, yy, ui.isHover(this.hDots, row) || this.menuFor === m.id, false, s);
        ui.hit(b1, yy, s, s, this.hPlus, row, 'pointer');
        ui.hit(b1 + s, yy, s, s, this.hDots, row, 'pointer');
      }
    }
    // Drop-Indikator
    if (this.dragActive && this.dropTarget) {
      const t = this.dropTarget;
      const row = this.rows[t.row];
      if (row) {
        const ry = ly + t.row * rh - this.scroll.y;
        const ix = x + 8 + Math.min(row.depth, 12) * layout.treeIndent + 22;
        if (t.kind === 'inside') r.strokeRect(x + 2, ry, w - 5, rh, th.accent, 2);
        else {
          const yy = t.kind === 'before' ? ry - 1 : ry + rh - 1;
          r.fillRect(ix, yy, x + w - ix - 8, 2, th.accent);
          r.fillRect(ix - 4, yy - 2, 6, 6, th.accent);
        }
      }
    }
    if (!this.rows.length && st.treeLoaded) {
      r.text('Noch keine Seiten', x + 16, ly + 24, fonts.ui, th.textFaint);
    }
    ui.popClip();
    this.scroll.bar(r, ui, th, x + w - 1, ly, lh);

    // Fuß
    const fy = y + h - footH;
    r.fillRect(x, fy, w - 1, 1, th.line);
    for (let k = 0; k < FOOT.length; k++) {
      const [id, ic, t0] = FOOT[k];
      const txt = id === 'theme' ? (this.host.themeName() === 'dark' ? 'Helles Design' : 'Dunkles Design') : t0;
      const yy = fy + 5 + k * FOOTER_ROW;
      const hov = ui.isHover(this.hFoot, id);
      const act = id === 'graph' && this.host.graphActive();
      if (hov || act) r.fillRect(x, yy, w - 1, FOOTER_ROW, act ? th.bgSelected : th.bgHover);
      icon(r, ic, x + 16, yy + (FOOTER_ROW - 16) / 2, hov || act ? th.text : th.textMuted);
      r.text(txt, x + 42, baseline(r, fonts.ui, yy, FOOTER_ROW), fonts.ui, hov || act ? th.text : th.textMuted);
      ui.hit(x, yy, w - 1, FOOTER_ROW, this.hFoot, id, 'pointer');
    }

    // Resize-Griff
    if (!mobile) {
      const hov = ui.isHover(this.hResize) || this.resizing;
      if (hov) r.fillRect(x + w - 2, y, 3, h, th.accent);
      ui.hit(x + w - 4, y, 8, h, this.hResize, null, 'col-resize');
    }
  }

  ev(e: UIEvent): boolean {
    return e.type !== 'wheel';
  }

  private rowEv(e: UIEvent, row: Row): boolean {
    const m = row.meta;
    switch (e.type) {
      case 'down':
        this.dragId = m.id;
        this.dragActive = false;
        return true;
      case 'move': {
        if (e.touch && !this.dragActive) return false; // Touch → Scrollen
        if (this.renaming) return true;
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
        this.dropTarget = null;
        return true;
      case 'cancel':
        this.dragActive = false;
        this.dragId = null;
        this.dropTarget = null;
        return true;
      case 'click':
        if (e.clicks === 2 && !e.touch) this.startRename(m.id);
        else this.host.openPage(m.id);
        return true;
      case 'context':
        this.openRowMenu(m, e.x, e.y);
        return true;
      case 'long':
        // Long-Press: Kontextmenü; danach Ziehen erlaubt
        this.openRowMenu(m, e.x, e.y);
        return true;
    }
    return false;
  }

  private updateDrop(py: number): void {
    const rh = this.rowH;
    const yy = py - this.listY + this.scroll.y;
    const i = Math.floor(yy / rh);
    if (i < 0 || i >= this.rows.length) {
      this.dropTarget = this.rows.length ? { kind: 'after', row: this.rows.length - 1 } : null;
      if (this.dropTarget) {
        // ans Ende der Wurzel
        let k = this.rows.length - 1;
        while (k > 0 && this.rows[k].depth > 0) k--;
        this.dropTarget.row = k;
      }
      return;
    }
    const row = this.rows[i];
    const st = this.host.store;
    if (!this.dragId || row.meta.id === this.dragId || st.isDescendant(row.meta.id, this.dragId)) {
      this.dropTarget = null;
      return;
    }
    const f = (yy - i * rh) / rh;
    this.dropTarget = { kind: f < 0.28 ? 'before' : f > 0.72 ? 'after' : 'inside', row: i };
  }

  private drop(): void {
    const t = this.dropTarget;
    const id = this.dragId;
    if (!t || !id) return;
    const target = this.rows[t.row]?.meta;
    if (!target) return;
    const st = this.host.store;
    if (t.kind === 'inside') void st.move(id, target.id, null, null);
    else if (t.kind === 'before') void st.move(id, target.parentId, target.id, null);
    else {
      // nach einer aufgeklappten Seite mit Kindern → als erstes Kind
      if (st.expanded.has(target.id) && st.hasChildren(target.id)) {
        const first = st.children(target.id)[0];
        void st.move(id, target.id, first.id === id ? null : first.id, null);
      } else void st.move(id, target.parentId, null, target.id);
    }
  }
}
