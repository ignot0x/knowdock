/**
 * App-Wurzel: verbindet Renderer, UI-Schicht, Eingabe, Store und alle Ansichten.
 * Gezeichnet wird nur bei Bedarf (Scheduler, dirty flag).
 */
import type { FrameStats, GraphData, ImageHandle, Page, Renderer, User } from '../contracts';
import type { Api } from '../core/api';
import { invalidate, sched, type Animator } from '../core/scheduler';
import { Store, type SaveState } from '../core/store';
import { DUR, Tween, ease } from './anim';
import { announce } from './aria';
import { Dialog, Toasts, type DialogOpts } from './dialog';
import { baseline, fit, icon, iconButton, label, labelWidth, panel, textButton, textButtonWidth, type IconName } from './draw';
import { EditorView, type EditorHost } from './editor/view';
import { Input } from './input';
import { Menu } from './menu';
import { OverlayFx } from './overlay';
import { Palette, type Command } from './palette';
import { SettingsView, type SettingsHost } from './settings';
import { ShareView, type ShareHost } from './share';
import { Sidebar, type SidebarHost } from './sidebar';
import { css, fonts, layout, themes, withAlpha, type Theme } from './theme';
import { UI, type Handler, type UIEvent } from './ui';

type ThemePref = 'dark' | 'light' | null;

interface GraphLike {
  setData(d: GraphData): void;
  setTheme(t: Theme): void;
  layout(x: number, y: number, w: number, h: number): void;
  draw(): void;
  onPointer(e: {
    type: 'down' | 'move' | 'up' | 'wheel'; x: number; y: number; dx?: number; dy?: number; deltaY?: number; button?: number;
    pointerId?: number; pointerType?: string;
  }): boolean;
  destroy(): void;
}

/** Methoden, die Agent `wys` am Editor bereitstellt (bis dahin optional) */
interface EditorExtras {
  setReadOnly?: (ro: boolean) => void;
  setContentWidth?: (px: number) => void;
}

const TOOLS: [string, IconName][] = [
  ['bold', 'bold'], ['list', 'list'], ['task', 'task'], ['table', 'table'], ['outdent', 'outdent'], ['indent', 'indent'], ['undo', 'up'], ['hide', 'keyboard'],
];

const ICONS = ['📄', '📁', '⭐', '📌', '💡', '✅', '📝', '🔥', '🎯', '📚', '🧪', '🗂️'];

/** Benutzer ohne Konto (offline, falls /api/me nicht erreichbar ist) */
const GUEST: User = { id: '', email: '', name: 'Offline', isAdmin: false, totpEnabled: false, created: 0 };

export class App implements EditorHost, SidebarHost, SettingsHost, ShareHost {
  ui: UI;
  input: Input;
  store: Store;
  editor: EditorView;
  sidebar: Sidebar;
  toasts: Toasts;
  private palette: Palette | null = null;
  private dialog: Dialog | null = null;
  private menu: Menu | null = null;
  private trash: TrashView | null = null;
  private settings: SettingsView | null = null;
  private share: ShareView | null = null;
  private fx: OverlayFx;
  private graph: GraphLike | null = null;
  private graphLoading = false;
  view: 'page' | 'graph' = 'page';
  private themeSel: ThemePref;
  private th: Theme;
  private themeN = 0;
  w = 0;
  h = 0;
  private dpr = 1;
  private sidebarVisible: boolean;
  private sidebarT: Tween;
  private drawer = new Tween(0);
  private drawerDrag = false;
  /** Seitenwechsel: Fade + Slide */
  private pageT = new Tween(1);
  private pageShown: string | null = null;
  /** Inhaltsbreite (animiert), -1 = noch nicht initialisiert */
  private contentW = new Tween(-1);
  private widthMode = -1;
  private wide: boolean;
  private readOnly = false;
  /** Speichern-Badge: kurzer Slide/Fade bei Statuswechsel */
  private badgeT = new Tween(1);
  private lastSave: SaveState = 'saved';
  private pulse: Animator = { step: () => this.store.saveState === 'saving' };
  private kbH = 0;
  private debug = false;
  private frameTimes = new Float32Array(120);
  private frameIdx = 0;
  private stats: FrameStats = { frameMs: 0, drawCalls: 0, quads: 0, atlasPages: 0, atlasFill: 0 };
  private cpuMs = 0;
  private images = new Map<string, ImageHandle>();
  private graphPointers = new Set<number>();
  private graphTimer = 0;
  private hTop: Handler;
  private hGraph: Handler;
  private hEdge: Handler;
  private hScrim: Handler;
  private hTool: Handler;
  private hEmpty: Handler;
  private hDebug: Handler;

  constructor(public canvas: HTMLCanvasElement, public r: Renderer, public api: Api, private me: User | null) {
    this.ui = new UI(r, canvas);
    this.input = new Input();
    this.store = new Store(api);
    const tp = localStorage.getItem('kd-theme');
    this.themeSel = tp === 'dark' || tp === 'light' ? tp : null;
    this.th = this.resolveTheme();
    this.sidebarVisible = localStorage.getItem('kd-sidebar') !== '0';
    this.sidebarT = new Tween(this.sidebarVisible ? 1 : 0);
    this.wide = localStorage.getItem('kd-width') === 'full';
    this.toasts = new Toasts(r);
    this.fx = new OverlayFx(r, this.ui);
    this.editor = new EditorView(this);
    this.sidebar = new Sidebar(this);

    this.hTop = { ev: (e, a) => this.topEv(e, a) };
    this.hGraph = { ev: (e) => e.type !== 'hover' };
    this.hEdge = { ev: (e) => this.edgeEv(e) };
    this.hScrim = { ev: (e) => this.scrimEv(e) };
    this.hTool = { ev: (e, a) => { if (e.type === 'click') this.toolAction(a as string); return true; } };
    this.hEmpty = { ev: (e) => { if (e.type === 'click') this.newPage(null); return true; } };
    this.hDebug = { ev: () => true };

    this.input.onGlobalKey = (k) => this.globalKey(k);
    this.ui.onAnyDown = (x, y) => {
      if (this.menu && !this.menu.contains(x, y)) this.closeMenu(this.menu);
    };
    r.onInvalidate = invalidate;
    sched.onFrame = (now) => this.frame(now);

    this.store.on((e) => {
      switch (e.type) {
        case 'page': this.onPageLoaded(e.page, e.remote); this.applyRole(); break;
        case 'conflict': this.showConflict(); break;
        case 'error': this.toast(e.message, 'error'); break;
        case 'current-deleted': this.openFallback(); break;
        case 'status': this.onStatus(); break;
        case 'tree': {
          this.updateDocTitle();
          // Titel von außen geändert (Sidebar, anderes Gerät) → Editor-Titel nachziehen
          const id = this.editor.pageId;
          const m = id ? this.store.pages.get(id) : null;
          if (m && !this.editor.title.focused && m.title !== this.editor.title.value) this.editor.title.set(m.title);
          if (this.view === 'graph') this.refreshGraphSoon();
          this.applyRole();
          break;
        }
      }
      invalidate();
    });

    // Größe / Tastatur (visualViewport)
    const onResize = () => this.resize();
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('scroll', onResize);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (!this.themeSel) this.applyTheme(); });
    window.addEventListener('popstate', () => this.route());
    this.setupDrop();
    this.setupGraphPointers();
    this.resize();
    this.applyThemeChrome();
  }

  async init(): Promise<void> {
    await this.store.loadTree();
    await this.store.restoreQueue();
    this.store.connect();
    this.route();
    invalidate();
  }

  // ================================================================ Host-API

  theme(): Theme { return this.th; }
  themeId(): number { return this.themeN; }
  themeName(): string { return this.th.name; }
  mobile(): boolean { return this.w < layout.mobileBreakpoint; }
  graphActive(): boolean { return this.view === 'graph'; }
  userName(): string { return this.me?.name ?? GUEST.name; }

  image(url: string): ImageHandle {
    let h = this.images.get(url);
    if (!h) {
      h = this.r.loadImage(url);
      this.images.set(url, h);
    }
    return h;
  }

  openMenu(m: Menu): void {
    if (this.menu && this.menu !== m) this.closeMenu(this.menu);
    this.menu = m;
    this.fx.open(m, (r, ui) => m.draw(r, ui, this.th, this.w, this.h - this.kbH));
    invalidate();
  }

  closeMenu(m?: Menu): void {
    const cur = this.menu;
    if (cur && (!m || cur === m)) {
      this.menu = null;
      this.fx.close(cur);
    }
    invalidate();
  }

  toast(msg: string, kind: 'info' | 'error' = 'info'): void {
    this.toasts.show(msg, kind);
    announce(msg);
  }

  async uploadImage(file: File): Promise<string | null> {
    try {
      const res = await this.store.api.uploadAsset(file, file.name || 'bild.png');
      return res.url;
    } catch (e) {
      this.toast('Upload fehlgeschlagen: ' + (e instanceof Error ? e.message : e), 'error');
      return null;
    }
  }

  pickImages(): Promise<File[]> {
    return new Promise((resolve) => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = 'image/*';
      inp.multiple = true;
      inp.style.display = 'none';
      document.body.appendChild(inp);
      let done = false;
      const finish = (files: File[]) => { if (done) return; done = true; inp.remove(); resolve(files); };
      inp.addEventListener('change', () => finish(inp.files ? [...inp.files] : []));
      inp.addEventListener('cancel', () => finish([]));
      inp.click();
    });
  }

  openPage(id: string, push = true): void {
    if (this.view === 'graph') this.view = 'page';
    if (this.mobile()) this.drawer.to(0, 160);
    if (id === this.store.currentId && this.editor.pageId === id) { invalidate(); return; }
    this.editor.blur();
    this.input.blur();
    void this.store.open(id);
    try { localStorage.setItem('kd-last', id); } catch { /* */ }
    if (push && location.hash !== '#/p/' + id) history.pushState(null, '', '#/p/' + id);
    invalidate();
  }

  openByTitle(title: string): void {
    const m = this.store.findByTitle(title);
    if (m) { this.openPage(m.id); return; }
    if (this.readOnly) { this.toast(`Seite „${title}“ existiert nicht`, 'error'); return; }
    void this.store.create(null, null, title).then((p) => {
      if (p) {
        this.toast(`Seite „${title}“ erstellt`);
        this.openPage(p.id);
      }
    });
  }

  newPage(parentId: string | null, afterId: string | null = null): void {
    void this.store.create(parentId, afterId).then((p) => {
      if (!p) return;
      this.openPage(p.id);
      // Titel fokussieren, sobald geladen
      const t = setInterval(() => {
        if (this.editor.pageId === p.id) {
          clearInterval(t);
          this.editor.title.focus();
        }
      }, 30);
      setTimeout(() => clearInterval(t), 3000);
    });
  }

  deletePage(id: string): void {
    const m = this.store.pages.get(id);
    void this.store.remove(id).then((ok) => {
      if (ok) this.toasts.show(`„${m?.title || 'Ohne Titel'}“ im Papierkorb`, 'info', { label: 'Rückgängig', fn: () => void this.store.restore(id) });
    });
  }

  promptIcon(id: string): void {
    const m = this.store.pages.get(id);
    if (!m || !this.store.canEdit(id)) return;
    const set = (v: string) => this.store.edit(id, { icon: v.trim() ? [...new Intl.Segmenter().segment(v.trim())][0].segment : null });
    this.openDialog({
      title: 'Icon',
      message: 'Emoji oder Zeichen für „' + (m.title || 'Ohne Titel') + '“',
      field: { value: m?.icon ?? '', placeholder: 'z.B. 📚' },
      chips: ICONS,
      onChip: (c) => set(c),
      buttons: [
        { label: 'Abbrechen', action: () => undefined },
        { label: 'Übernehmen', primary: true, action: () => set(this.dialogField()) },
      ],
    });
  }

  private dialogField(): string {
    return this.lastDialogValue;
  }
  private lastDialogValue = '';

  openDialog(o: DialogOpts): void {
    const d = new Dialog(this.r, this.input, o);
    // Wert vor dem Schließen sichern
    const wrapButtons = o.buttons.map((b) => ({ ...b, action: () => { this.lastDialogValue = d.field?.value ?? ''; b.action(); } }));
    d.opts = { ...o, buttons: wrapButtons };
    d.onClose = () => {
      this.lastDialogValue = d.field?.value ?? '';
      if (this.dialog === d) {
        this.dialog = null;
        this.fx.close(d);
      }
      this.restoreFocus();
    };
    this.dialog = d;
    this.fx.open(d, (r, ui) => d.draw(ui, this.th, this.w, this.h, r));
    d.open();
  }

  /** Bestätigungsdialog (z.B. Benutzer löschen) */
  confirm(o: { title: string; message: string; confirm: string; danger?: boolean; onConfirm: () => void }): void {
    this.openDialog({
      title: o.title,
      message: o.message,
      buttons: [
        { label: 'Abbrechen', action: () => undefined },
        { label: o.confirm, primary: !o.danger, danger: o.danger, action: o.onConfirm },
      ],
    });
  }

  private restoreFocus(): void {
    if (this.editor.pageId && !this.mobile() && !this.readOnly) this.editor.focus(false);
    else this.input.blur();
  }

  openPalette(): void {
    if (this.palette) return;
    this.closeMenu();
    const p = new Palette(this.r, this.input, this.store, () => this.commands(), (id) => this.openPage(id));
    p.onClose = () => {
      if (this.palette === p) {
        this.palette = null;
        this.fx.close(p);
      }
      if (this.view === 'page') this.restoreFocus();
    };
    this.palette = p;
    this.fx.open(p, (r, ui) => p.draw(ui, this.th, this.w, this.h - this.kbH, this.mobile(), r));
    p.open();
  }

  openGraph(): void {
    this.view = 'graph';
    if (this.mobile()) this.drawer.to(0, 160);
    this.editor.blur();
    this.input.blur();
    if (location.hash !== '#/graph') history.pushState(null, '', '#/graph');
    this.ensureGraph();
    invalidate();
  }

  openTrash(): void {
    if (this.mobile()) this.drawer.to(0, 160);
    if (this.trash) return;
    const t = new TrashView(this);
    t.onClose = () => {
      if (this.trash === t) {
        this.trash = null;
        this.fx.close(t);
      }
    };
    this.trash = t;
    this.fx.open(t, (r, ui) => t.draw(ui, this.th, this.w, this.h, r));
    void t.load();
  }

  openSettings(): void {
    if (this.settings) return;
    this.closeMenu();
    this.editor.blur();
    this.input.blur();
    if (this.mobile()) this.drawer.to(0, 160);
    const s = new SettingsView(this);
    s.onClose = () => {
      if (this.settings === s) {
        this.settings = null;
        this.fx.close(s);
      }
      this.restoreFocus();
    };
    this.settings = s;
    this.fx.open(s, (r, ui) => s.draw(r, ui, this.th, this.w, this.h));
    s.open();
  }

  openShare(id: string): void {
    const m = this.store.pages.get(id);
    if (!m || !this.store.canShare(id) || this.share) return;
    this.closeMenu();
    this.editor.blur();
    this.input.blur();
    const s = new ShareView(this, id, m.title);
    s.onClose = () => {
      if (this.share === s) {
        this.share = null;
        this.fx.close(s);
      }
      this.restoreFocus();
    };
    this.share = s;
    this.fx.open(s, (r, ui) => s.draw(r, ui, this.th, this.w, this.h));
    s.open();
  }

  // ---- SettingsHost
  user(): User { return this.me ?? GUEST; }
  setUser(u: User): void { this.me = u; invalidate(); }
  themePref(): ThemePref { return this.themeSel; }
  setTheme(pref: ThemePref): void {
    this.themeSel = pref;
    try {
      if (pref) localStorage.setItem('kd-theme', pref);
      else localStorage.removeItem('kd-theme');
    } catch { /* */ }
    this.applyTheme();
  }
  fullWidth(): boolean { return this.wide; }
  setFullWidth(on: boolean): void {
    this.wide = on;
    try { localStorage.setItem('kd-width', on ? 'full' : 'normal'); } catch { /* */ }
    invalidate();
  }
  logout(): void { void this.doLogout(); }

  // ---- ShareHost
  changed(): void { void this.store.loadTree(); }

  toggleTheme(): void {
    this.setTheme(this.th.name === 'dark' ? 'light' : 'dark');
  }

  toggleWidth(): void {
    this.setFullWidth(!this.wide);
    this.toast(this.wide ? 'Volle Inhaltsbreite' : 'Normale Inhaltsbreite');
  }

  // ================================================================ Intern

  private resolveTheme(): Theme {
    if (this.themeSel) return themes[this.themeSel];
    return matchMedia('(prefers-color-scheme: light)').matches ? themes.light : themes.dark;
  }

  private applyTheme(): void {
    this.th = this.resolveTheme();
    this.themeN++;
    this.editor.invalidateLayout();
    this.graph?.setTheme(this.th);
    this.applyThemeChrome();
    invalidate();
  }

  private applyThemeChrome(): void {
    const bg = css(this.th.bg);
    document.body.style.background = bg;
    document.documentElement.style.background = bg;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg);
    document.documentElement.style.colorScheme = this.th.name;
  }

  private resize(): void {
    const vv = window.visualViewport;
    const w = Math.round(vv ? vv.width : window.innerWidth);
    const h = Math.round(vv ? vv.height : window.innerHeight);
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    this.canvas.style.height = h + 'px';
    this.canvas.style.width = w + 'px';
    this.canvas.style.top = (vv ? Math.round(vv.offsetTop) : 0) + 'px';
    this.canvas.style.left = (vv ? Math.round(vv.offsetLeft) : 0) + 'px';
    if (w !== this.w || h !== this.h || dpr !== this.dpr) {
      const wasMobile = this.mobile();
      this.w = w;
      this.h = h;
      this.dpr = dpr;
      this.r.resize(w, h, dpr);
      if (wasMobile !== this.mobile()) this.drawer.set(0);
      // Caret nach Tastatur-Öffnung sichtbar halten
      if (this.editor.hasFocus) this.editor.setSel(this.editor.sel, true);
    }
    invalidate();
  }

  private route(): void {
    const hsh = location.hash;
    if (hsh === '#/graph') { this.openGraph(); return; }
    const m = /^#\/p\/(.+)$/.exec(hsh);
    if (m && this.store.pages.has(m[1])) { this.openPage(m[1], false); return; }
    if (m && !this.store.treeLoaded) return;
    if (this.view === 'graph') this.view = 'page';
    this.openFallback();
  }

  private openFallback(): void {
    const last = localStorage.getItem('kd-last');
    const cur = this.store.currentId;
    if (last && last !== cur && this.store.pages.has(last)) { this.openPage(last, true); return; }
    const roots = this.store.children(null);
    if (roots.length) {
      const first = roots.find((p) => p.id !== cur) ?? roots[0];
      if (this.store.pages.has(first.id)) { this.openPage(first.id, true); return; }
    }
    this.store.currentId = null;
    this.store.current = null;
    this.editor.clear();
    this.pageShown = null;
    this.applyRole();
    invalidate();
  }

  private onPageLoaded(p: Page, remote: boolean): void {
    if (p.id !== this.store.currentId) return;
    const wasFocused = this.editor.hasFocus && this.editor.pageId === p.id;
    this.editor.load(p, remote);
    if (p.id !== this.pageShown) {
      // Seitenwechsel: kurzer Fade + Slide
      this.pageShown = p.id;
      this.pageT.set(0);
      this.pageT.to(1, DUR.page);
    }
    if (!remote) this.sidebar.reveal(p.id);
    if (wasFocused) this.editor.focus(false);
    else if (!this.mobile() && !this.palette && !this.dialog && !this.settings && !this.share && this.view === 'page' && !this.editor.title.focused && p.role !== 'read') {
      this.editor.focus(false);
    }
    if (remote && this.editor.pageId === p.id) this.toast('Seite wurde aktualisiert');
    else if (!remote) announce('Seite geöffnet: ' + (p.title || 'Ohne Titel'));
    this.updateDocTitle();
  }

  /** Rolle der geöffneten Seite → Editor read-only (nur lesen) */
  private applyRole(): void {
    const id = this.store.currentId;
    const ro = !!id && this.store.role(id) === 'read';
    if (ro === this.readOnly) return;
    this.readOnly = ro;
    const ed = this.editor as unknown as EditorExtras;
    if (ed.setReadOnly) ed.setReadOnly(ro);
    else this.editor.readOnly = ro;
    if (ro) {
      this.editor.blur();
      this.input.blur();
    }
  }

  private onStatus(): void {
    const s = this.store.saveState;
    if (s === this.lastSave) return;
    this.lastSave = s;
    this.badgeT.set(0);
    this.badgeT.to(1, DUR.base);
    if (s === 'saving') sched.animate(this.pulse);
  }

  private updateDocTitle(): void {
    const cur = this.store.currentId ? this.store.pages.get(this.store.currentId) : null;
    const t = this.view === 'graph' ? 'Graph' : cur ? cur.title || 'Ohne Titel' : '';
    const full = t ? `${t} – knowdock` : 'knowdock';
    if (document.title !== full) document.title = full;
  }

  private showConflict(): void {
    const c = this.store.conflict;
    if (!c) return;
    const p = this.store.pages.get(c.id);
    this.openDialog({
      title: 'Konflikt beim Speichern',
      message: `„${p?.title || 'Ohne Titel'}“ wurde inzwischen an anderer Stelle geändert (Server-Version ${c.server.rev}).\nWelche Version soll gelten?`,
      buttons: [
        {
          label: 'Server-Version übernehmen',
          action: () => this.store.resolveConflict(false),
        },
        {
          label: 'Meine Version behalten',
          primary: true,
          action: () => {
            const doc = this.editor.pageId === c.id ? this.editor.doc : null;
            this.store.resolveConflict(true, doc ? () => doc.text() : undefined);
          },
        },
      ],
      onCancel: () => undefined,
    });
  }

  private ensureGraph(): void {
    if (this.graph) { this.refreshGraph(); return; }
    if (this.graphLoading) return;
    this.graphLoading = true;
    import('./graph/view').then((mod) => {
      const g = new mod.GraphView(this.r, this.th, {
        onOpen: (id: string) => this.openPage(id),
        requestFrame: invalidate,
      }) as unknown as GraphLike;
      this.graph = g;
      this.graphLoading = false;
      this.refreshGraph();
    }).catch((e) => {
      this.graphLoading = false;
      this.toast('Graph konnte nicht geladen werden: ' + e, 'error');
    });
  }

  private refreshGraph(): void {
    this.store.api.graph().then((d) => { this.graph?.setData(d); invalidate(); }).catch(() => this.toast('Graph: offline', 'error'));
  }

  private refreshGraphSoon(): void {
    clearTimeout(this.graphTimer);
    this.graphTimer = window.setTimeout(() => this.refreshGraph(), 800);
  }

  private commands(): Command[] {
    const cur = this.store.currentId;
    const cmds: Command[] = [
      { id: 'new', label: 'Neue Seite', icon: 'plus', keys: 'erstellen anlegen', run: () => this.newPage(null) },
    ];
    if (cur && this.store.canCreate(cur)) cmds.push({ id: 'sub', label: 'Neue Unterseite', icon: 'plus', keys: 'kind child', run: () => this.newPage(cur) });
    cmds.push(
      { id: 'settings', label: 'Einstellungen', icon: 'settings', keys: 'einstellungen konto profil account passwort', run: () => this.openSettings() },
      { id: 'theme', label: 'Theme umschalten', icon: 'theme', keys: 'dark light hell dunkel design', run: () => this.toggleTheme() },
      { id: 'width', label: 'Inhaltsbreite umschalten', icon: 'width', hint: 'Strg+Shift+F', keys: 'breite voll full width', run: () => this.toggleWidth() },
      { id: 'graph', label: 'Graph-Ansicht', icon: 'graph', keys: 'netz links', run: () => this.openGraph() },
      { id: 'find', label: 'In Seite suchen', icon: 'search', hint: 'Strg+F', keys: 'find suchen', run: () => { this.view = 'page'; this.editor.openSearch(); } },
      { id: 'export', label: 'Exportieren (ZIP)', icon: 'down', keys: 'export download backup', run: () => void this.store.api.exportAll() },
      { id: 'trash', label: 'Papierkorb', icon: 'trash', keys: 'trash gelöscht', run: () => this.openTrash() },
      { id: 'sidebar', label: 'Sidebar ein/aus', icon: 'sidebar', hint: 'Strg+\\', keys: 'seitenleiste', run: () => this.toggleSidebar() },
      { id: 'debug', label: 'Debug-Overlay', icon: 'dots', hint: 'F2', keys: 'fps performance', run: () => { this.debug = !this.debug; } },
    );
    if (cur && this.store.canShare(cur)) cmds.push({ id: 'share', label: 'Seite teilen', icon: 'share', keys: 'teilen share freigabe', run: () => this.openShare(cur) });
    if (cur && this.store.canEdit(cur)) cmds.push({ id: 'rename', label: 'Seite umbenennen', icon: 'page', keys: 'titel', run: () => this.editor.title.focus(true) });
    if (cur && this.store.canDelete(cur)) cmds.push({ id: 'del', label: 'Seite löschen', icon: 'trash', keys: 'entfernen', run: () => this.deletePage(cur) });
    if (this.me) cmds.push({ id: 'logout', label: 'Abmelden', icon: 'logout', keys: 'logout', run: () => void this.doLogout() });
    return cmds;
  }

  private async doLogout(): Promise<void> {
    this.store.flush();
    try { await this.store.api.logout(); } catch { /* */ }
    location.reload();
  }

  private toggleSidebar(): void {
    if (this.mobile()) {
      const open = this.drawer.target <= 0.5;
      if (open) { this.editor.blur(); this.input.blur(); }
      this.drawer.to(open ? 1 : 0, DUR.slow);
      return;
    }
    this.sidebarVisible = !this.sidebarVisible;
    localStorage.setItem('kd-sidebar', this.sidebarVisible ? '1' : '0');
    this.sidebarT.to(this.sidebarVisible ? 1 : 0, DUR.slow, ease.inOut);
    invalidate();
  }

  private globalKey(k: import('./input').Key): boolean {
    if (k.key === 'F2') { this.debug = !this.debug; return true; }
    if (this.dialog) {
      if (k.key === 'Escape') { this.dialog.cancel(); return true; }
      if (!this.dialog.field) return k.key === 'Enter' ? this.dialog.onKey(k) : !k.mod;
      return false;
    }
    if (this.settings) { if (k.key === 'Escape') { this.settings.close(); return true; } return false; }
    if (this.share) { if (k.key === 'Escape') { this.share.close(); return true; } return false; }
    if (this.palette) return false;
    if (this.trash) { if (k.key === 'Escape') { this.trash.close(); return true; } return false; }
    if (this.menu && !this.menu.passthrough) return this.menu.onKey(k);
    const key = k.key.toLowerCase();
    if (k.mod && !k.alt && key === 'k') {
      if (this.input.target === this.editor && this.editor.copyText()) return false; // Link
      this.openPalette();
      return true;
    }
    if (k.mod && !k.alt && key === 'p') { this.openPalette(); return true; }
    if (k.mod && (k.key === '\\' || k.code === 'Backslash')) { this.toggleSidebar(); return true; }
    if (k.mod && k.shift && key === 'f') { this.toggleWidth(); return true; }
    if (k.mod && !k.shift && key === 'f' && this.input.target !== this.editor && this.view === 'page' && this.editor.pageId) {
      this.editor.openSearch();
      return true;
    }
    if (k.key === 'Escape') {
      if (this.menu) { this.menu.close(); return true; }
      if (this.mobile() && this.drawer.target > 0) { this.drawer.to(0, 160); return true; }
      if (this.view === 'graph') { history.back(); return true; }
    }
    // Tippen ohne Fokus → in den Editor
    if (!this.input.target && this.view === 'page' && this.editor.pageId && !this.readOnly && !k.mod && !k.alt && k.key.length === 1) {
      this.editor.focus();
      return false;
    }
    return false;
  }

  // ================================================================ Drag&Drop von Dateien

  private setupDrop(): void {
    const c = this.canvas;
    c.addEventListener('dragover', (e) => {
      if (e.dataTransfer && [...e.dataTransfer.items].some((i) => i.kind === 'file')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    });
    c.addEventListener('drop', (e) => {
      if (!e.dataTransfer || !e.dataTransfer.files.length) return;
      e.preventDefault();
      if (this.view !== 'page' || !this.editor.pageId || this.readOnly) return;
      const rect = c.getBoundingClientRect();
      const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'));
      if (!files.length) { this.toast('Nur Bilder können eingefügt werden', 'error'); return; }
      this.editor.focus(false);
      void this.editor.insertImages(files, this.editor.posAtScreen(e.clientX - rect.left, e.clientY - rect.top));
    });
  }

  // ================================================================ Graph-Pointer (roh, für Multi-Touch-Pinch)

  private setupGraphPointers(): void {
    const c = this.canvas;
    const pt = (e: PointerEvent | WheelEvent) => {
      const rect = c.getBoundingClientRect();
      return [e.clientX - rect.left, e.clientY - rect.top] as const;
    };
    const handle = (e: PointerEvent) => {
      if (this.view !== 'graph' || !this.graph) return;
      const [x, y] = pt(e);
      const tracked = this.graphPointers.has(e.pointerId);
      const onGraph = e.target === c && this.ui.handlerAt(x, y) === this.hGraph;
      let type: 'down' | 'move' | 'up';
      if (e.type === 'pointerdown') { if (!onGraph) return; type = 'down'; }
      else if (e.type === 'pointermove') { if (!tracked && !onGraph) return; type = 'move'; }
      else { if (!tracked) return; type = 'up'; }
      const used = this.graph.onPointer({ type, x, y, button: e.button, pointerId: e.pointerId, pointerType: e.pointerType });
      if (type === 'down' && used) {
        this.graphPointers.add(e.pointerId);
        try { c.setPointerCapture(e.pointerId); } catch { /* */ }
      }
      if (type === 'up') this.graphPointers.delete(e.pointerId);
      if (tracked || (type === 'down' && used)) {
        e.stopImmediatePropagation();
        e.preventDefault();
      }
      invalidate();
    };
    for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) window.addEventListener(t, handle as EventListener, true);
    window.addEventListener('wheel', (e) => {
      if (this.view !== 'graph' || !this.graph || e.target !== c) return;
      const [x, y] = pt(e);
      if (this.ui.handlerAt(x, y) !== this.hGraph) return;
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16;
      else if (e.deltaMode === 2) dy *= 400;
      if (this.graph.onPointer({ type: 'wheel', x, y, deltaY: dy, dx: e.deltaX, dy })) {
        e.preventDefault();
        e.stopImmediatePropagation();
        invalidate();
      }
    }, { capture: true, passive: false });
  }

  // ================================================================ Frame

  private frame(now: number): void {
    const t0 = performance.now();
    const r = this.r;
    const ui = this.ui;
    const th = this.th;
    const w = this.w;
    const h = this.h;
    const mobile = this.mobile();
    r.beginFrame(th.bg);
    ui.begin();

    // Sidebar (Desktop: Breite animiert)
    const sbFull = mobile ? 0 : Math.min(this.sidebar.width, Math.max(layout.sidebarMin, w - 360));
    const sbT = mobile ? 0 : this.sidebarT.value;
    const sbW = Math.round(sbFull * sbT);
    const mx = sbW;
    const mw = w - sbW;
    const tbH = mobile ? 48 : layout.topbarHeight;
    const toolbar = mobile && this.drawer.value === 0 && this.editor.hasFocus && this.input.focused && this.view === 'page' && !this.palette && !this.dialog && !this.readOnly;
    const kbH = toolbar ? 44 : 0;
    this.kbH = kbH;

    // Inhaltsbreite: normal (900 px) oder voll. Der Editor rechnet den Seitenrand selbst
    // (setContentWidth(900) bzw. setContentWidth(0)); für den animierten Übergang werden
    // Zwischenwerte in px übergeben.
    const fullPx = Math.max(240, mw - (mobile ? 20 : 56) * 2);
    const mode = this.wide ? 1 : 0;
    const cw = mode === 1 ? fullPx : Math.min(layout.contentMaxWidth, fullPx);
    if (this.contentW.target < 0) {
      this.contentW.set(cw);
      this.widthMode = mode;
    } else if (mode !== this.widthMode) {
      this.widthMode = mode;
      this.contentW.to(cw, DUR.slow, ease.inOut); // Umschalten: animiert
    } else if (cw !== this.contentW.target) this.contentW.set(cw); // Fenstergröße: sofort
    (this.editor as unknown as EditorExtras).setContentWidth?.(
      this.contentW.running ? Math.round(this.contentW.value) : mode === 1 ? 0 : layout.contentMaxWidth,
    );

    // Inhalt
    if (this.view === 'graph') {
      if (this.graph) {
        this.graph.layout(mx, tbH, mw, h - tbH);
        this.graph.draw();
      } else {
        label(r, 'Graph lädt …', mx + 24, tbH + 32, th.textFaint);
      }
      ui.hit(mx, tbH, mw, h - tbH, this.hGraph, null, 'grab');
    } else if (this.editor.pageId) {
      // Seitenwechsel: kurzer Fade + Slide (8 px)
      const pt = this.pageT.value;
      if (pt < 1) {
        r.pushAlpha(pt);
        this.editor.draw(ui, th, mx + Math.round((1 - pt) * 8), tbH, mw, h - tbH - kbH);
        r.popAlpha();
      } else this.editor.draw(ui, th, mx, tbH, mw, h - tbH - kbH);
    } else {
      this.drawEmpty(mx, tbH, mw, h - tbH);
    }
    this.drawTopbar(mx, 0, mw, tbH, mobile, now);

    // Sidebar
    if (!mobile && sbW > 0) {
      ui.pushClip(0, 0, sbW, h);
      this.sidebar.draw(ui, th, -Math.round(sbFull * (1 - sbT)), 0, sbFull, h);
      ui.popClip();
    }
    if (mobile) {
      const dv = this.drawer.value;
      const dw = Math.min(320, Math.round(w * 0.86));
      if (dv > 0) {
        r.fillRect(0, 0, w, h, withAlpha(th.shadow, 0.5 * dv));
        ui.hit(0, 0, w, h, this.hScrim, null, 'default');
        const dx = Math.round(-dw + dw * dv);
        ui.pushClip(0, 0, dx + dw + layout.overlayShadowOffset, h);
        r.fillRect(dx + layout.overlayShadowOffset, 0, dw, h, th.shadow);
        this.sidebar.draw(ui, th, dx, 0, dw, h);
        ui.popClip();
      } else if (this.view === 'page') {
        // Wischen vom linken Rand öffnet den Drawer
        ui.hit(0, tbH, 14, h - tbH, this.hEdge, null, 'default');
      }
    }

    if (toolbar) this.drawToolbar(0, h - kbH, w, kbH);
    this.toasts.draw(ui, th, w, h - kbH, mobile);
    // Overlays: schließende zuerst (neue liegen darüber)
    this.fx.vw = w;
    this.fx.vh = h - kbH;
    this.fx.drawClosing();
    if (this.menu) this.fx.draw(this.menu, this.menu.ax, this.menu.ay);
    if (this.trash) this.fx.draw(this.trash);
    if (this.palette) this.fx.draw(this.palette);
    if (this.settings) this.fx.draw(this.settings);
    if (this.share) this.fx.draw(this.share);
    if (this.dialog) this.fx.draw(this.dialog);
    if (this.debug) this.drawDebug(w, tbH);

    ui.end();
    const st = r.endFrame();
    this.stats.frameMs = st.frameMs;
    this.stats.drawCalls = st.drawCalls;
    this.stats.quads = st.quads;
    this.stats.atlasPages = st.atlasPages;
    this.stats.atlasFill = st.atlasFill;
    this.input.sync();
    this.cpuMs = performance.now() - t0;
    this.frameTimes[this.frameIdx++ % this.frameTimes.length] = this.cpuMs;
    this.updateDocTitle();
  }

  private drawEmpty(x: number, y: number, w: number, h: number): void {
    const r = this.r;
    const th = this.th;
    const cx = x + w / 2;
    const cy = y + h * 0.38;
    if (!this.store.treeLoaded) {
      label(r, 'Lädt …', cx - labelWidth(r, 'Lädt …') / 2, cy, th.textFaint);
      return;
    }
    const t = 'Keine Seite geöffnet';
    r.text(t, cx - r.measure(t, fonts.h4) / 2, cy, fonts.h4, th.textMuted);
    const bl = 'Neue Seite';
    const bw = textButtonWidth(r, bl) + 8;
    textButton(r, th, bl, cx - bw / 2, cy + 24, bw, 36, this.ui.isHover(this.hEmpty), true, false, this.ui.isActive(this.hEmpty));
    this.ui.hit(cx - bw / 2, cy + 24, bw, 36, this.hEmpty, null, 'pointer');
  }

  // ---------------------------------------------------------------- Topbar

  private drawTopbar(x: number, y: number, w: number, h: number, mobile: boolean, now: number): void {
    const r = this.r;
    const ui = this.ui;
    const th = this.th;
    r.fillRect(x, y, w, h, th.bg);
    r.fillRect(x, y + h - 1, w, 1, th.line);
    ui.hit(x, y, w, h, this.hTop, 'bar');
    const bs = mobile ? 40 : 28;
    const by = y + (h - bs) / 2;
    let lx = x + 8;
    if (mobile || !this.sidebarVisible) {
      const name: IconName = mobile ? 'menu' : 'sidebar';
      iconButton(r, th, name, lx, by, ui.isHover(this.hTop, 'menu'), false, bs);
      ui.hit(lx, by, bs, bs, this.hTop, 'menu', 'pointer');
      lx += bs + 4;
    }
    const cur = this.view === 'page' && this.store.currentId ? this.store.pages.get(this.store.currentId) : null;
    // rechts: Buttons
    let rx = x + w - 8;
    const btn = (id: string, ic: IconName, active = false) => {
      rx -= bs;
      iconButton(r, th, ic, rx, by, ui.isHover(this.hTop, id), active, bs);
      ui.hit(rx, by, bs, bs, this.hTop, id, 'pointer');
    };
    if (!mobile) btn('theme', 'theme');
    btn('graph', 'graph', this.view === 'graph');
    btn('search', 'search');
    if (!mobile) btn('width', 'width', this.wide);
    if (cur && this.store.canShare(cur.id)) btn('share', 'share');
    rx -= 8;
    // Status-Badge (Slide/Fade bei Wechsel, Punkt pulsiert beim Speichern)
    const st = this.store.saveState;
    const [txt, col] = this.statusInfo(st);
    const lw = labelWidth(r, txt);
    const bw = Math.ceil(lw) + 26;
    const bh = 22;
    const bx = rx - bw;
    const byy = y + (h - bh) / 2;
    if (!mobile || st !== 'saved') {
      const hov = ui.isHover(this.hTop, 'status');
      const bt = this.badgeT.value;
      r.fillRect(bx, byy, bw, bh, hov ? th.bgHover : th.bg);
      r.strokeRect(bx, byy, bw, bh, st === 'saved' ? th.line : col, 1);
      const pulse = st === 'saving' ? 0.45 + 0.55 * Math.abs(Math.sin(now / 170)) : 1;
      r.fillRect(bx + 8, byy + bh / 2 - 3, 6, 6, withAlpha(col, pulse));
      label(r, txt, bx + 20, baseline(r, fonts.uiLabel, byy, bh) + Math.round((1 - bt) * 5), withAlpha(st === 'saved' ? th.textFaint : th.text, bt));
      ui.hit(bx, byy, bw, bh, this.hTop, 'status', st === 'conflict' || st === 'error' ? 'pointer' : 'default');
      rx = bx - 12;
    }
    // Nur-lesen-Badge
    if (cur && cur.role === 'read') {
      const t = 'Nur lesen';
      const w2 = Math.ceil(labelWidth(r, t)) + 34;
      const x2 = rx - w2;
      r.strokeRect(x2, byy, w2, bh, th.lineStrong, 1);
      icon(r, 'lock', x2 + 8, byy + 3, th.textMuted);
      label(r, t, x2 + 28, baseline(r, fonts.uiLabel, byy, bh), th.textMuted);
      rx = x2 - 12;
    }

    // Breadcrumbs
    const maxX = rx;
    const crumbs = this.view === 'graph' ? [] : this.crumbs();
    let cx = lx + 4;
    if (this.view === 'graph') {
      label(r, 'Graph', cx, baseline(r, fonts.uiLabel, y, h), th.text);
      return;
    }
    // ggf. vorne kürzen
    let start = 0;
    const widths = crumbs.map((c) => Math.min(200, r.measure((c.icon ? c.icon + ' ' : '') + (c.title || 'Ohne Titel'), fonts.ui)) + 18);
    let total = widths.reduce((a, b) => a + b, 0);
    while (start < crumbs.length - 1 && total > maxX - cx - 30) { total -= widths[start]; start++; }
    if (start > 0) {
      r.text('… /', cx, baseline(r, fonts.ui, y, h), fonts.ui, th.textFaint);
      cx += r.measure('… /', fonts.ui) + 8;
    }
    for (let i = start; i < crumbs.length; i++) {
      const c = crumbs[i];
      const last = i === crumbs.length - 1;
      const t = fit(r, (c.icon ? c.icon + ' ' : '') + (c.title || 'Ohne Titel'), fonts.ui, Math.min(200, maxX - cx - 10));
      const tw = r.measure(t, fonts.ui);
      const hov = ui.isHover(this.hTop, c);
      if (hov && !last) r.fillRect(cx - 6, y + (h - 24) / 2, tw + 12, 24, th.bgHover);
      r.text(t, cx, baseline(r, fonts.ui, y, h), fonts.ui, last ? th.text : th.textMuted);
      if (!last) ui.hit(cx - 6, y, tw + 12, h, this.hTop, c, 'pointer');
      cx += tw + 6;
      if (!last) {
        r.text('/', cx, baseline(r, fonts.ui, y, h), fonts.ui, th.textFaint);
        cx += 12;
      }
      if (cx > maxX) break;
    }
  }

  private crumbCache: { v: number; id: string | null; list: { id: string; title: string; icon: string | null }[] } = { v: -1, id: null, list: [] };
  private crumbs(): { id: string; title: string; icon: string | null }[] {
    const id = this.store.currentId;
    const c = this.crumbCache;
    if (c.v === this.store.treeVersion && c.id === id) return c.list;
    c.v = this.store.treeVersion;
    c.id = id;
    c.list = [];
    if (id) {
      for (const a of this.store.ancestors(id)) c.list.push({ id: a.id, title: a.title, icon: a.icon });
      const m = this.store.pages.get(id);
      if (m) c.list.push({ id: m.id, title: m.title, icon: m.icon });
    }
    return c.list;
  }

  private statusInfo(s: SaveState): [string, number] {
    const th = this.th;
    switch (s) {
      case 'saved': return ['Gespeichert', th.ok];
      case 'pending': return ['Geändert', th.textMuted];
      case 'saving': return ['Speichert …', th.accent];
      case 'offline': return ['Offline', th.warn];
      case 'conflict': return ['Konflikt', th.danger];
      case 'error': return ['Fehler', th.danger];
    }
  }

  private topEv(e: UIEvent, a: unknown): boolean {
    if (e.type !== 'click') return true;
    if (a === 'menu') this.toggleSidebar();
    else if (a === 'theme') this.toggleTheme();
    else if (a === 'width') this.toggleWidth();
    else if (a === 'share') { const id = this.store.currentId; if (id) this.openShare(id); }
    else if (a === 'graph') { if (this.view === 'graph') history.back(); else this.openGraph(); }
    else if (a === 'search') this.openPalette();
    else if (a === 'status') {
      if (this.store.saveState === 'conflict') this.showConflict();
      else if (this.store.saveState === 'error') { this.toast(this.store.lastError || 'Fehler', 'error'); this.store.clearError(); }
      else this.store.flush();
    } else if (a && typeof a === 'object' && 'id' in (a as object)) this.openPage((a as { id: string }).id);
    return true;
  }

  // ---------------------------------------------------------------- Mobile: Drawer & Toolbar

  private edgeEv(e: UIEvent): boolean {
    if (e.type === 'down') { this.drawerDrag = true; this.editor.blur(); this.input.blur(); return true; }
    if (e.type === 'move' && this.drawerDrag) {
      const dw = Math.min(320, Math.round(this.w * 0.86));
      this.drawer.set(Math.max(0, Math.min(1, e.x / dw)));
      return true;
    }
    if (e.type === 'up' || e.type === 'cancel') {
      this.drawerDrag = false;
      this.drawer.to(this.drawer.value > 0.35 ? 1 : 0, 160);
      return true;
    }
    return true;
  }

  private scrimEv(e: UIEvent): boolean {
    const dw = Math.min(320, Math.round(this.w * 0.86));
    if (e.type === 'move') {
      this.drawer.set(Math.max(0, Math.min(1, 1 + e.totalDx / dw)));
      return true;
    }
    if (e.type === 'up' || e.type === 'cancel') {
      if (Math.abs(e.totalDx) > 6) this.drawer.to(this.drawer.value > 0.6 ? 1 : 0, 160);
      return true;
    }
    if (e.type === 'click') this.drawer.to(0, 160);
    return true;
  }

  private drawToolbar(x: number, y: number, w: number, h: number): void {
    const r = this.r;
    const th = this.th;
    const ui = this.ui;
    r.fillRect(x, y, w, h, th.bgElevated);
    r.fillRect(x, y, w, 1, th.lineStrong);
    const tools = TOOLS;
    const bw = Math.min(56, Math.floor(w / tools.length));
    for (let i = 0; i < tools.length; i++) {
      const [id, ic] = tools[i];
      const bx = x + i * bw;
      const hov = ui.isActive(this.hTool, id);
      if (hov) r.fillRect(bx, y + 1, bw, h - 1, th.bgSelected);
      if (id === 'undo') {
        label(r, '↶', bx + bw / 2 - 5, baseline(r, fonts.uiLabel, y, h), th.text);
      } else icon(r, ic, bx + (bw - 16) / 2, y + (h - 16) / 2, th.text);
      ui.hit(bx, y, bw, h, this.hTool, id, 'pointer');
    }
  }

  private toolAction(a: string): void {
    if (this.readOnly) return;
    const ed = this.editor;
    switch (a) {
      case 'bold': ed.wrapSel('**'); break;
      case 'list': ed.setLineKind('bullet'); break;
      case 'task': ed.toggleTaskAtCaret(); break;
      case 'table': ed.insertTable(); break;
      case 'indent': ed.indentLines(1); break;
      case 'outdent': ed.indentLines(-1); break;
      case 'undo': ed.undo(); break;
      case 'hide': ed.blur(); this.input.blur(); return;
    }
    ed.focus(true);
  }

  // ---------------------------------------------------------------- Debug-Overlay (F2)

  private drawDebug(w: number, top: number): void {
    const r = this.r;
    const th = this.th;
    const pw = 320;
    const ph = 196;
    const x = w - pw - 12;
    const y = top + 56;
    panel(r, th, x, y, pw, ph);
    this.ui.hit(x, y, pw, ph, this.hDebug);
    const s = this.stats;
    let avg = 0, max = 0, n = 0;
    for (let i = 0; i < this.frameTimes.length; i++) {
      const v = this.frameTimes[i];
      if (v > 0) { avg += v; n++; if (v > max) max = v; }
    }
    avg = n ? avg / n : 0;
    const rows: [string, string][] = [
      ['Renderer', this.r.kind],
      ['Frame (CPU)', `${this.cpuMs.toFixed(2)} ms · Ø ${avg.toFixed(2)} · max ${max.toFixed(1)}`],
      ['GPU-Submit', `${s.frameMs.toFixed(2)} ms`],
      ['Draw-Calls / Quads', `${s.drawCalls} / ${s.quads}`],
      ['Atlas', `${s.atlasPages} Seiten · ${(s.atlasFill * 100).toFixed(0)} %`],
      ['Layout', `${this.editor.layoutMs.toFixed(2)} ms`],
      ['Blöcke sichtbar', `${this.editor.visibleBlocks} / ${this.editor.blocks.length} · ${this.editor.lineCount} Z.`],
      ['Frames', String(sched.frames)],
    ];
    let yy = y + 20;
    label(r, 'Debug · F2', x + 12, yy, th.accent);
    yy += 18;
    for (const [k, v] of rows) {
      r.text(k, x + 12, yy, fonts.uiSmall, th.textMuted);
      r.text(fit(r, v, fonts.uiSmall, pw - 136), x + 128, yy, fonts.uiSmall, th.text);
      yy += 15;
    }
    // Frametime-Balken (16,7 ms = volle Höhe)
    const gy = y + ph - 34;
    const gh = 24;
    r.fillRect(x + 12, gy, pw - 24, gh, th.bg);
    const bw = (pw - 24) / this.frameTimes.length;
    for (let i = 0; i < this.frameTimes.length; i++) {
      const v = this.frameTimes[(this.frameIdx + i) % this.frameTimes.length];
      const bh = Math.min(gh, (v / 16.7) * gh);
      r.fillRect(x + 12 + i * bw, gy + gh - bh, Math.max(1, bw - 0.5), bh, v > 8 ? th.danger : th.accent);
    }
    r.fillRect(x + 12, gy + gh - (8 / 16.7) * gh, pw - 24, 1, th.warn);
  }
}


// ------------------------------------------------------------------ Papierkorb

class TrashView implements Handler {
  onClose: (() => void) | null = null;
  private pages: import('../contracts').PageMeta[] | null = null;
  private scroll = 0;

  constructor(private app: App) {}

  async load(): Promise<void> {
    this.pages = (await this.app.store.trash()) ?? [];
    this.pages.sort((a, b) => b.updated - a.updated);
    invalidate();
  }

  close(): void {
    const c = this.onClose;
    this.onClose = null;
    c?.();
  }

  draw(ui: import('./ui').UI, th: Theme, vw: number, vh: number, r: Renderer = this.app.r): void {
    r.fillRect(0, 0, vw, vh, withAlpha(th.shadow, 0.45));
    ui.hit(0, 0, vw, vh, this, 'scrim');
    const w = Math.min(560, vw - 24);
    const rowH = 44;
    const n = this.pages?.length ?? 0;
    const listH = Math.min(vh - 200, Math.max(rowH, n * rowH));
    const h = 64 + listH + 16;
    const x = Math.round((vw - w) / 2);
    const y = Math.round(Math.max(12, vh * 0.15));
    panel(r, th, x, y, w, h);
    ui.hit(x, y, w, h, this, 'panel');
    icon(r, 'trash', x + 20, y + 20, th.textMuted);
    r.text('Papierkorb', x + 46, y + 33, fonts.h4, th.text);
    iconButton(r, th, 'close', x + w - 40, y + 14, ui.isHover(this, 'close'));
    ui.hit(x + w - 40, y + 14, 28, 28, this, 'close', 'pointer');
    r.fillRect(x, y + 56, w, 1, th.line);
    const ly = y + 64;
    ui.pushClip(x, ly, w, listH);
    if (!this.pages) label(r, 'Lädt …', x + 20, ly + 26, th.textFaint);
    else if (!n) r.text('Der Papierkorb ist leer.', x + 20, ly + 26, fonts.ui, th.textFaint);
    else {
      const max = Math.max(0, n * rowH - listH);
      this.scroll = Math.max(0, Math.min(max, this.scroll));
      for (let i = 0; i < n; i++) {
        const p = this.pages[i];
        const ry = ly + i * rowH - this.scroll;
        if (ry + rowH < ly || ry > ly + listH) continue;
        const bw = 32;
        const title = (p.icon ? p.icon + ' ' : '') + (p.title || 'Ohne Titel');
        r.text(fit(r, title, fonts.ui, w - 40 - bw * 2 - 120), x + 20, ry + 20, fonts.ui, th.text);
        label(r, new Date(p.updated).toLocaleDateString('de-DE'), x + 20, ry + 36, th.textFaint);
        const b1 = x + w - 16 - bw * 2 - 4;
        iconButton(r, th, 'restore', b1, ry + 6, ui.isHover(this, 'r' + p.id), false, bw);
        iconButton(r, th, 'trash', b1 + bw + 4, ry + 6, ui.isHover(this, 'p' + p.id), false, bw);
        ui.hit(b1, ry + 6, bw, bw, this, 'r' + p.id, 'pointer');
        ui.hit(b1 + bw + 4, ry + 6, bw, bw, this, 'p' + p.id, 'pointer');
        if (i < n - 1) r.fillRect(x + 16, ry + rowH - 1, w - 32, 1, th.line);
      }
    }
    ui.popClip();
  }

  ev(e: UIEvent, a: unknown): boolean {
    if (e.type === 'wheel') { this.scroll += e.dy; invalidate(); return true; }
    if (e.type !== 'click') return true;
    if (a === 'scrim' || a === 'close') { this.close(); return true; }
    if (typeof a === 'string' && a.length > 1 && (a[0] === 'r' || a[0] === 'p') && a !== 'panel') {
      const id = a.slice(1);
      if (a[0] === 'r') {
        void this.app.store.restore(id).then(() => { this.app.toast('Wiederhergestellt'); void this.load(); });
      } else {
        void this.app.store.purge(id).then((ok) => { if (ok) { this.app.toast('Endgültig gelöscht'); void this.load(); } });
      }
    }
    return true;
  }
}
