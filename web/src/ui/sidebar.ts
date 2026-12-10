/**
 * Sidebar: Seitenbaum (virtualisiert) + „Mit mir geteilt“, Auf-/Zuklappen animiert (Höhe + Pfeil),
 * gleitender Hover-Indikator, animierte Auswahl, Drag&Drop mit weich ausweichenden Zeilen,
 * Umbenennen, Breiten-Resize, Fußzeile mit Konto.
 */
import type { PageMeta, Renderer } from '../contracts';
import { invalidate } from '../core/scheduler';
import type { Store } from '../core/store';
import { DUR, Tween, ease } from './anim';
import { baseline, chevron, fit, icon, iconButton, label, type IconName } from './draw';
import type { Input } from './input';
import { Menu, type MenuItem } from './menu';
import { ScrollView } from './scroll';
import { TextField } from './textfield';
import { fonts, fontsX, layout, withAlpha, type Theme } from './theme';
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
  /** null = Abschnitts-Überschrift */
  meta: PageMeta | null;
  index: number;
  depth: number;
  /** Index der Elternzeile (-1 = Wurzel) */
  parent: number;
  /** Anzahl Zeilen im eigenen Block (Kinder, Enkel …) */
  block: number;
  /** Aufklapp-Fortschritt 0..1 (nur Zeilen mit Kindern) */
  open: Tween | null;
  /** Wurzel eines fremden Teilbaums */
  shared: boolean;
  /** Besitzername (für geteilte Wurzeln) */
  owner: string;
}

interface Gap {
  /** Zeilenindex, vor dem die Lücke liegt */
  at: number;
  h: number;
  t: Tween;
}

type DropKind = 'before' | 'after' | 'inside';

const FOOT: [string, IconName, string][] = [['graph', 'graph', 'Graph'], ['trash', 'trash', 'Papierkorb'], ['theme', 'theme', '']];

const HEADER_H = 48;
const FOOTER_ROW = 32;
const USER_ROW = 44;
const HEAD_ROW = 32;

export class Sidebar implements Handler {
  width: number;
  scroll = new ScrollView();
  private rows: Row[] = [];
  private rowsVersion = -1;
  private rowsDirty = false;
  private ys = new Float64Array(0);
  private totalH = 0;
  private layoutRowH = 0;
  /** Anzahl laufender Animationen, die die Zeilenpositionen beeinflussen */
  private moving = 0;
  private openTweens = new Map<string, Tween>();
  private gaps: Gap[] = [];
  private curGap: Gap | null = null;
  private renaming: { id: string; field: TextField } | null = null;
  private dragId: string | null = null;
  private dragActive = false;
  private dropTarget: { kind: DropKind; row: number } | null = null;
  private resizing = false;
  private listY = 0;
  private listH = 0;
  private rowH = 28;
  private menuRow: Row | null = null;
  // Indikatoren
  private hoverRow = -1;
  private hoverY = new Tween(0);
  private hoverA = new Tween(0);
  private selRow = -1;
  private selFor: string | null | undefined = undefined;
  private selActive = false;
  private selTweenRow = -1;
  private selY = new Tween(0);
  private selA = new Tween(0);
  private initial = '';
  private initialFor = '';
  private stack: number[] = [];
  private clipB: number[] = [];
  private scratch: number[] = [];

  // Teil-Handler (stabile Identität für Hover)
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

  // ---------------------------------------------------------------- Zeilen

  private openTween(id: string, expanded: boolean): Tween {
    let tw = this.openTweens.get(id);
    if (!tw) {
      tw = new Tween(expanded ? 1 : 0);
      tw.onDone = () => { this.moving--; this.rowsDirty = true; };
      this.openTweens.set(id, tw);
    } else {
      const want = expanded ? 1 : 0;
      if (tw.target !== want) {
        this.moving++;
        tw.to(want, DUR.base, ease.inOut);
      }
    }
    return tw;
  }

  private ensureRows(): void {
    const st = this.host.store;
    if (this.rowsVersion === st.treeVersion && !this.rowsDirty) return;
    this.rowsVersion = st.treeVersion;
    this.rowsDirty = false;
    const out: Row[] = [];
    const rec = (parent: string | null, depth: number, parentIdx: number): void => {
      for (const m of st.children(parent)) {
        const idx = out.length;
        const row: Row = { meta: m, index: idx, depth, parent: parentIdx, block: 0, open: null, shared: false, owner: '' };
        out.push(row);
        if (st.hasChildren(m.id)) {
          const tw = this.openTween(m.id, st.expanded.has(m.id));
          row.open = tw;
          // Kinder bleiben enthalten, solange der Block noch zuklappt
          if (tw.value > 0 || tw.target > 0) rec(m.id, depth + 1, idx);
        }
      }
    };
    rec(null, 0, -1);
    const shared = st.sharedPages();
    if (shared.length) {
      const head = out.length;
      // Tiefe -1: der Block der Überschrift enthält die geteilten Wurzeln (Tiefe 0)
      out.push({ meta: null, index: head, depth: -1, parent: -1, block: 0, open: null, shared: false, owner: '' });
      for (const m of shared) {
        const idx = out.length;
        const row: Row = { meta: m, index: idx, depth: 0, parent: head, block: 0, open: null, shared: true, owner: st.sharedOwner(m.id) };
        out.push(row);
        if (st.hasChildren(m.id)) {
          const tw = this.openTween(m.id, st.expanded.has(m.id));
          row.open = tw;
          if (tw.value > 0 || tw.target > 0) rec(m.id, 1, idx);
        }
      }
    }
    for (let i = out.length - 1; i >= 0; i--) {
      const r = out[i];
      if (r.parent >= 0) out[r.parent].block += 1 + r.block;
    }
    this.rows = out;
    this.selFor = undefined; // Auswahl-Index neu bestimmen
    if (this.menuRow) this.menuRow = out.find((r) => r.meta?.id === this.menuRow?.meta?.id) ?? null;
    this.layoutRows();
  }

  /** Y-Positionen aller Zeilen (inkl. animierter Blockhöhen und Drag-Lücken) */
  private layoutRows(): void {
    const rows = this.rows;
    const n = rows.length;
    const rh = this.rowH;
    if (this.ys.length < n + 1) this.ys = new Float64Array(Math.max(64, n * 2));
    const ys = this.ys;
    const st = this.scratch;
    st.length = 0;
    let y = 0;
    for (let i = 0; i < n; i++) {
      const row = rows[i];
      for (let g = 0; g < this.gaps.length; g++) if (this.gaps[g].at === i) y += this.gaps[g].h * this.gaps[g].t.value;
      while (st.length && rows[st[st.length - 1]].depth >= row.depth) {
        const b = rows[st.pop()!];
        const start = ys[b.index] + rh;
        y = start + (y - start) * (b.open ? b.open.value : 1);
      }
      ys[i] = y;
      y += row.meta ? rh : HEAD_ROW;
      if (row.block) st.push(i);
    }
    while (st.length) {
      const b = rows[st.pop()!];
      const start = ys[b.index] + rh;
      y = start + (y - start) * (b.open ? b.open.value : 1);
    }
    for (let g = 0; g < this.gaps.length; g++) if (this.gaps[g].at === n) y += this.gaps[g].h * this.gaps[g].t.value;
    ys[n] = y;
    this.totalH = y;
    this.layoutRowH = rh;
  }

  /** Index der Zeile unter einer Inhaltskoordinate (-1 = oberhalb, n-1 = letzte) */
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

  /** Seite im Baum sichtbar machen (Vorfahren aufklappen, hinscrollen) */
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
    const st = this.host.store;
    if (m.role === 'read') return; // nur lesen: keine Aktionen
    const root = m.role !== 'owner' && m.parentId === null; // Freigabe-Wurzel
    const items: MenuItem[] = [
      { label: 'Unterseite', icon: 'plus', action: () => this.host.newPage(m.id) },
      ...(root ? [] : [{ label: 'Seite danach', icon: 'page' as IconName, action: () => this.host.newPage(m.parentId, m.id) }]),
      { label: 'Umbenennen', icon: 'page', action: () => this.startRename(m.id) },
      { label: 'Icon ändern', glyph: m.icon || '☺', action: () => this.host.promptIcon(m.id) },
      ...(m.icon ? [{ label: 'Icon entfernen', icon: 'close' as IconName, action: () => st.edit(m.id, { icon: null }) }] : []),
      ...(m.role === 'owner' ? [{ label: 'Teilen …', icon: 'share' as IconName, action: () => this.host.openShare(m.id) }] : []),
      ...(st.canDelete(m.id) ? [{ label: 'Löschen', icon: 'trash' as IconName, danger: true, action: () => this.host.deletePage(m.id) }] : []),
    ];
    this.menuRow = this.rows.find((r) => r.meta?.id === m.id) ?? null;
    const menu = new Menu(items, x, y);
    menu.touch = this.host.mobile();
    menu.onClose = () => { this.menuRow = null; this.host.closeMenu(menu); };
    this.host.openMenu(menu);
  }

  // ---------------------------------------------------------------- Zeichnen

  draw(ui: UI, th: Theme, x: number, y: number, w: number, h: number): void {
    const r = this.host.r;
    const st = this.host.store;
    const mobile = this.host.mobile();
    const rh = (this.rowH = mobile ? layout.touchRowHeight : layout.treeRowHeight);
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
    const footH = FOOTER_ROW * FOOT.length + 9 + USER_ROW;
    const ly = y + HEADER_H + 24;
    const lh = Math.max(0, h - (HEADER_H + 24) - footH);
    this.listY = ly;
    this.listH = lh;
    this.ensureRows();
    if (this.moving > 0 || this.layoutRowH !== rh) this.layoutRows();
    this.scroll.contentH = this.totalH + 8;
    this.scroll.area(ui, x, ly, w, lh);
    ui.pushClip(x, ly, w, lh);

    const rows = this.rows;
    const n = rows.length;
    const ys = this.ys;
    const top = this.scroll.y;
    const cur = st.currentId;
    const active = cur !== null && !this.host.graphActive();

    // Auswahlmarkierung (gleitet zur aktiven Zeile)
    if (cur !== this.selFor || active !== this.selActive) {
      this.selFor = cur;
      this.selActive = active;
      this.selRow = active ? rows.findIndex((row) => row.meta?.id === cur) : -1;
    }
    if (this.selRow >= 0 && this.selRow < n) {
      const ty = ys[this.selRow];
      if (this.selRow !== this.selTweenRow) {
        this.selTweenRow = this.selRow;
        if (this.selA.value < 0.05 || Math.abs(this.selY.value - ty) > rh * 6) this.selY.set(ty);
        this.selY.to(ty, DUR.page, ease.inOut);
      } else if (this.selY.target !== ty) this.selY.to(ty, 60);
      this.selA.to(1, DUR.page);
    } else this.selA.to(0, DUR.fast);

    // Hover-Indikator (gleitet weich zwischen Zeilen)
    const hv = ui.hoverH;
    const hov = !this.dragActive && (hv === this.hRow || hv === this.hChevron || hv === this.hPlus || hv === this.hDots)
      ? (ui.hoverArg as Row)
      : this.menuRow;
    if (hov && hov.meta && hov.index < n) {
      const ty = ys[hov.index];
      if (hov.index !== this.hoverRow) {
        this.hoverRow = hov.index;
        if (Math.abs(this.hoverY.value - ty) > rh * 4) this.hoverY.set(ty); // großer Sprung: nicht gleiten
        this.hoverY.to(ty, 90);
      } else if (this.hoverY.target !== ty) this.hoverY.to(ty, 60);
      this.hoverA.to(1, 70);
    } else {
      this.hoverRow = -1;
      this.hoverA.to(0, 110);
    }
    if (this.selA.value > 0.01) {
      const sy = ly + this.selY.value - top;
      r.fillRect(x, sy, w - 1, rh, withAlpha(th.bgSelected, this.selA.value));
      r.fillRect(x, sy, 2, rh, withAlpha(th.accent, this.selA.value));
    }
    if (this.hoverA.value > 0.01) r.fillRect(x, ly + this.hoverY.value - top, w - 1, rh, withAlpha(th.bgHover, this.hoverA.value));

    // sichtbare Zeilen (binäre Suche nach der ersten)
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ys[mid + 1] <= top) lo = mid + 1;
      else hi = mid;
    }
    const bottom = top + lh;
    const stack = this.stack;
    const clipB = this.clipB;
    const anc = this.scratch;
    stack.length = 0;
    clipB.length = 0;
    anc.length = 0;
    // Blöcke, in denen die erste sichtbare Zeile liegt
    for (let p = rows[lo]?.parent ?? -1; p >= 0; p = rows[p].parent) if (rows[p].block) anc.push(p);
    for (let k = anc.length - 1; k >= 0; k--) this.pushBlock(ui, x, ly - top, w, anc[k]);
    let cb = clipB.length ? clipB[clipB.length - 1] : Infinity;

    for (let i = lo; i < n && ys[i] < bottom; i++) {
      const row = rows[i];
      while (stack.length && rows[stack[stack.length - 1]].depth >= row.depth) {
        ui.popClip();
        stack.pop();
        clipB.pop();
        cb = clipB.length ? clipB[clipB.length - 1] : Infinity;
      }
      const ry = ly + ys[i] - top;
      if (ry >= cb) continue; // im zuklappenden Block bereits abgeschnitten
      const m = row.meta;
      if (!m) {
        label(r, 'Mit mir geteilt', x + 16, ry + 21, th.textFaint);
        if (row.block) { this.pushBlock(ui, x, ly - top, w, i); cb = clipB[clipB.length - 1]; }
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
        chevron(r, ix + 2, ry + (rh - 16) / 2, (row.open ? row.open.value : st.expanded.has(m.id) ? 1 : 0) * (Math.PI / 2), ch ? th.text : th.textFaint);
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
        const ow = Math.min(120, r.measure('von ' + row.owner, fonts.uiSmall));
        r.text(fit(r, 'von ' + row.owner, fonts.uiSmall, ow), right - ow, baseline(r, fonts.uiSmall, ry, rh), fonts.uiSmall, th.textFaint);
        right -= ow + 8;
      }
      if (this.renaming && this.renaming.id === m.id) {
        r.fillRect(titleX - 4, ry + 3, x + w - titleX - 8, rh - 6, th.bg);
        r.strokeRect(titleX - 4, ry + 3, x + w - titleX - 8, rh - 6, th.accent, 1);
        this.renaming.field.draw(ui, th, titleX, ry + (rh - 18) / 2, x + w - titleX - 16, th.text, th.textFaint);
      } else {
        const t = fit(r, m.title || 'Ohne Titel', fonts.ui, right - titleX);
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
      if (row.block) {
        this.pushBlock(ui, x, ly - top, w, i);
        cb = clipB[clipB.length - 1];
      }
    }
    while (stack.length) {
      ui.popClip();
      stack.pop();
      clipB.pop();
    }

    // Drop-Indikator
    const dt = this.dropTarget;
    if (this.dragActive && dt && rows[dt.row]) {
      const g = this.curGap;
      if (dt.kind === 'inside') {
        r.strokeRect(x + 2, ly + ys[dt.row] - top, w - 5, rh, th.accent, 2);
      } else if (g) {
        const ix = x + 8 + Math.min(rows[dt.row].depth, 12) * layout.treeIndent + 22;
        const gy = ly + ys[Math.min(n, g.at)] - top - (g.h * g.t.value) / 2;
        r.fillRect(ix, gy - 1, x + w - ix - 8, 2, th.accent);
        r.fillRect(ix - 4, gy - 3, 6, 6, th.accent);
      }
    }
    if (!n && st.treeLoaded) r.text('Noch keine Seiten', x + 16, ly + 24, fonts.ui, th.textFaint);
    ui.popClip();
    this.scroll.bar(r, ui, th, x + w - 1, ly, lh);

    // Fuß
    const fy = y + h - footH;
    r.fillRect(x, fy, w - 1, 1, th.line);
    for (let k = 0; k < FOOT.length; k++) {
      const [id, ic, t0] = FOOT[k];
      const txt = id === 'theme' ? (this.host.themeName() === 'dark' ? 'Helles Design' : 'Dunkles Design') : t0;
      const yy = fy + 5 + k * FOOTER_ROW;
      const hovF = ui.isHover(this.hFoot, id);
      const act = id === 'graph' && this.host.graphActive();
      if (hovF || act) r.fillRect(x, yy, w - 1, FOOTER_ROW, act ? th.bgSelected : th.bgHover);
      icon(r, ic, x + 16, yy + (FOOTER_ROW - 16) / 2, hovF || act ? th.text : th.textMuted);
      r.text(txt, x + 42, baseline(r, fonts.ui, yy, FOOTER_ROW), fonts.ui, hovF || act ? th.text : th.textMuted);
      ui.hit(x, yy, w - 1, FOOTER_ROW, this.hFoot, id, 'pointer');
    }
    // Konto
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
    r.text(fit(r, name || 'Konto', fonts.ui, w - 46 - 40), x + 46, baseline(r, fonts.ui, uy, USER_ROW), fonts.ui, th.text);
    icon(r, 'settings', x + w - 12 - 16 - 4, uy + (USER_ROW - 16) / 2, hu ? th.text : th.textFaint);
    ui.hit(x, uy, w - 1, USER_ROW, this.hUser, 'pointer');

    // Resize-Griff
    if (!mobile) {
      const hovR = ui.isHover(this.hResize) || this.resizing;
      if (hovR) r.fillRect(x + w - 2, y, 3, h, th.accent);
      ui.hit(x + w - 4, y, 8, h, this.hResize, null, 'col-resize');
    }
  }

  /** Clip für den Kind-Block einer Zeile (Höhe animiert) */
  private pushBlock(ui: UI, x: number, base: number, w: number, b: number): void {
    const row = this.rows[b];
    const start = this.ys[b] + (row.meta ? this.rowH : HEAD_ROW) + base;
    const hgt = row.block * this.rowH * (row.open ? row.open.value : 1);
    ui.pushClip(x, start, w, hgt);
    this.stack.push(b);
    this.clipB.push(start + hgt);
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
        if (e.touch && !this.dragActive) return false; // Touch → Scrollen
        if (this.renaming) return true;
        if (!st.canEdit(m.id)) return true; // nur lesen: kein Ziehen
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
        // Long-Press: Kontextmenü; danach Ziehen erlaubt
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
      // unterhalb der Liste: ans Ende der Wurzelebene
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
    // alte Lücken schließen, neue öffnen – Zeilen weichen weich aus
    for (const g of this.gaps) {
      if (g.t.target === 0) continue;
      g.t.onDone = () => { this.moving--; this.gaps = this.gaps.filter((x) => x !== g); };
      g.t.to(0, DUR.fast);
    }
    this.curGap = null;
    if (!t) return;
    const row = this.rows[t.row];
    if (!row) return;
    const g: Gap = { at: t.row + 1 + row.block, h: t.kind === 'inside' ? this.rowH * 0.5 : this.rowH, t: new Tween(0) };
    g.t.onDone = () => { this.moving--; };
    this.gaps.push(g);
    this.curGap = g;
    this.moving++;
    g.t.to(1, DUR.fast);
  }

  private resolveDrop(t: { kind: DropKind; row: number }): { parentId: string | null; beforeId: string | null; afterId: string | null } | null {
    const target = this.rows[t.row]?.meta;
    const id = this.dragId;
    if (!target || !id) return null;
    const st = this.host.store;
    if (t.kind === 'inside') return { parentId: target.id, beforeId: null, afterId: null };
    if (t.kind === 'before') return { parentId: target.parentId, beforeId: target.id, afterId: null };
    // nach einer aufgeklappten Seite mit Kindern → als erstes Kind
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
