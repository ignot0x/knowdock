/**
 * Store/sync: page tree (own pages + shared subtrees), open page, debounced autosave
 * with rev, conflicts (409), SSE live updates, offline queue (IndexedDB) and page cache.
 */
import type { Page, PageMeta, ServerEvent, SharedRoot } from '../contracts';
import { ApiError, ConflictError, NetworkError, type Api, type ConnState, type PageRole } from './api';
import { idb, type QueuedSave } from './idb';

export type SaveState = 'saved' | 'pending' | 'saving' | 'offline' | 'conflict' | 'error';

export type StoreEvent =
  | { type: 'tree' }
  /** load the page (anew) into the editor; remote = update from outside */
  | { type: 'page'; page: Page; remote: boolean }
  | { type: 'status' }
  | { type: 'conflict' }
  | { type: 'error'; message: string }
  | { type: 'current-deleted' };

interface Pending {
  title?: string;
  icon?: string | null;
  content?: string;
  /** provides the current content only when sending (avoids join() per keystroke) */
  contentFn?: () => string;
}

export interface Conflict {
  id: string;
  local: Pending;
  server: Page;
}

const SAVE_DELAY = 300;

function cmpKey(a: PageMeta, b: PageMeta): number {
  return a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : 1;
}

export class Store {
  pages = new Map<string, PageMeta>();
  /** roots of the subtrees shared with me (foreign pages) */
  sharedRoots: SharedRoot[] = [];
  treeVersion = 0;
  treeLoaded = false;
  currentId: string | null = null;
  current: Page | null = null;
  expanded: Set<string>;
  conn: ConnState = 'connecting';
  saveState: SaveState = 'saved';
  conflict: Conflict | null = null;
  lastError = '';

  private kids = new Map<string | null, PageMeta[]>();
  private kidsVersion = -1;
  private sharedIds = new Set<string>();
  private pending = new Map<string, Pending>();
  private inflight = new Set<string>();
  private timer = 0;
  private retryTimer = 0;
  private offline = false;
  private listeners = new Set<(e: StoreEvent) => void>();
  private unsub: (() => void) | null = null;

  constructor(public api: Api) {
    let exp: string[] = [];
    try { exp = JSON.parse(localStorage.getItem('kd-expanded') || '[]'); } catch { /* */ }
    this.expanded = new Set(exp);
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => { this.offline = false; this.scheduleFlush(0); });
      window.addEventListener('offline', () => { this.offline = true; this.updateState(); });
      window.addEventListener('beforeunload', (e) => {
        if (this.pending.size || this.inflight.size) {
          this.flush();
          e.preventDefault();
        }
      });
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') this.flush(); });
    }
  }

  on(fn: (e: StoreEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(e: StoreEvent): void {
    for (const l of this.listeners) l(e);
  }

  // ---------------------------------------------------------------- Tree

  async loadTree(): Promise<void> {
    const prev = this.currentId;
    const had = prev !== null && this.pages.has(prev);
    try {
      const t = await this.api.tree();
      this.pages.clear();
      for (const p of t.pages) this.pages.set(p.id, p);
      this.setSharedRoots(t.sharedRoots ?? []);
      void idb.putTree({ pages: t.pages, sharedRoots: this.sharedRoots });
      this.offline = false;
    } catch (e) {
      if (!(e instanceof NetworkError)) throw e;
      this.offline = true;
      const cached = await idb.getTree();
      if (cached) {
        for (const p of cached.pages) this.pages.set(p.id, p);
        this.setSharedRoots(cached.sharedRoots ?? []);
      }
    }
    this.treeLoaded = true;
    this.treeChanged();
    this.updateState();
    // page is no longer accessible (e.g. share revoked)
    if (had && prev !== null && !this.pages.has(prev)) {
      this.currentId = null;
      this.current = null;
      this.emit({ type: 'current-deleted' });
    }
  }

  private setSharedRoots(roots: SharedRoot[]): void {
    this.sharedRoots = roots;
    this.sharedIds = new Set(roots.map((r) => r.id));
  }

  private treeChanged(): void {
    this.treeVersion++;
    this.emit({ type: 'tree' });
  }

  private saveTreeSoon = (() => {
    let t = 0;
    return () => {
      clearTimeout(t);
      t = window.setTimeout(() => void idb.putTree({ pages: [...this.pages.values()], sharedRoots: this.sharedRoots }), 1000);
    };
  })();

  applyMeta(m: PageMeta, force = false): void {
    const old = this.pages.get(m.id);
    if (old && !force && old.rev > m.rev) return;
    // do not overwrite local, not yet saved titles/icons
    const p = this.pending.get(m.id);
    const merged = { ...m };
    if (p?.title !== undefined) merged.title = p.title;
    if (p?.icon !== undefined) merged.icon = p.icon;
    this.pages.set(m.id, merged);
    if (this.current && this.current.id === m.id) {
      // do NOT raise the rev of the open page: it refers to the loaded content
      this.current.title = merged.title;
      this.current.icon = merged.icon;
      this.current.parentId = m.parentId;
      this.current.updated = m.updated;
    }
    this.treeChanged();
    this.saveTreeSoon();
  }

  /** Children of a page, sorted by sortKey. children(null) = own roots (without shared subtrees). */
  children(parentId: string | null): PageMeta[] {
    if (this.kidsVersion !== this.treeVersion) {
      this.kids.clear();
      for (const p of this.pages.values()) {
        if (p.parentId === null && this.sharedIds.has(p.id)) continue; // foreign subtrees separately
        const k = p.parentId && this.pages.has(p.parentId) ? p.parentId : null;
        let arr = this.kids.get(k);
        if (!arr) this.kids.set(k, (arr = []));
        arr.push(p);
      }
      for (const arr of this.kids.values()) arr.sort(cmpKey);
      this.kidsVersion = this.treeVersion;
    }
    return this.kids.get(parentId) ?? EMPTY;
  }

  /** Roots of the subtrees shared with me (in the order of the server) */
  sharedPages(): PageMeta[] {
    const out: PageMeta[] = [];
    for (const r of this.sharedRoots) {
      const p = this.pages.get(r.id);
      if (p) out.push(p);
    }
    return out;
  }

  /** Owner of a shared root */
  sharedOwner(id: string): string {
    return this.sharedRoots.find((r) => r.id === id)?.ownerName ?? '';
  }

  /** Topmost page of the subtree the page is in */
  rootOf(id: string): string | null {
    let p = this.pages.get(id);
    if (!p) return null;
    const seen = new Set<string>();
    while (p.parentId && this.pages.has(p.parentId) && !seen.has(p.parentId)) {
      seen.add(p.parentId);
      p = this.pages.get(p.parentId)!;
    }
    return p.id;
  }

  // ---------------------------------------------------------------- Permissions

  role(id: string | null): PageRole | null {
    return id ? this.pages.get(id)?.role ?? null : null;
  }

  /** Change content/title/icon */
  canEdit(id: string | null): boolean {
    const r = this.role(id);
    return r === 'owner' || r === 'edit';
  }

  /** Create subpage (root level always) */
  canCreate(parentId: string | null): boolean {
    return parentId === null || this.canEdit(parentId);
  }

  /** Move to trash (not the share root of a foreign subtree) */
  canDelete(id: string): boolean {
    const p = this.pages.get(id);
    if (!p || p.role === 'read') return false;
    return p.role === 'owner' || !this.sharedIds.has(id);
  }

  /** Move: own pages only into the own tree, foreign ones only within their subtree */
  canMove(id: string, parentId: string | null): boolean {
    const p = this.pages.get(id);
    if (!p || p.role === 'read') return false;
    if (parentId === null) return p.role === 'owner';
    const par = this.pages.get(parentId);
    if (!par || par.role === 'read') return false;
    if (p.role === 'owner') return par.role === 'owner';
    return this.rootOf(id) === this.rootOf(parentId);
  }

  canShare(id: string): boolean {
    return this.pages.get(id)?.role === 'owner';
  }

  hasChildren(id: string): boolean {
    return this.children(id).length > 0;
  }

  /** Ancestors (root first), without the page itself */
  ancestors(id: string): PageMeta[] {
    const out: PageMeta[] = [];
    let p = this.pages.get(id);
    const seen = new Set<string>();
    while (p && p.parentId && !seen.has(p.parentId)) {
      seen.add(p.parentId);
      const parent = this.pages.get(p.parentId);
      if (!parent) break;
      out.unshift(parent);
      p = parent;
    }
    return out;
  }

  isDescendant(id: string, of: string): boolean {
    let p = this.pages.get(id);
    while (p && p.parentId) {
      if (p.parentId === of) return true;
      p = this.pages.get(p.parentId);
    }
    return false;
  }

  findByTitle(title: string): PageMeta | null {
    const t = title.trim().toLowerCase();
    let best: PageMeta | null = null;
    for (const p of this.pages.values()) {
      if (p.title.trim().toLowerCase() === t && (!best || p.updated > best.updated)) best = p;
    }
    return best;
  }

  setExpanded(id: string, on: boolean): void {
    if (on) this.expanded.add(id);
    else this.expanded.delete(id);
    try { localStorage.setItem('kd-expanded', JSON.stringify([...this.expanded])); } catch { /* */ }
    this.treeChanged();
  }

  // ---------------------------------------------------------------- Pages

  async open(id: string): Promise<void> {
    this.flush();
    this.currentId = id;
    const queued = this.pending.has(id);
    const cached = await idb.getPage(id);
    if (this.currentId !== id) return;
    if (cached) {
      this.current = cached;
      this.emit({ type: 'page', page: cached, remote: false });
    }
    try {
      const p = await this.api.getPage(id);
      if (this.currentId !== id) return;
      this.applyMeta(p, true);
      const localEdits = queued || this.pending.has(id) || this.inflight.has(id);
      if (!cached || (!localEdits && (p.rev !== cached.rev || p.content !== cached.content))) {
        this.current = p;
        this.emit({ type: 'page', page: p, remote: !!cached });
      } else if (this.current) {
        this.current.rev = Math.max(this.current.rev, localEdits ? cached.rev : p.rev);
      }
      if (!localEdits) void idb.putPage(p);
    } catch (e) {
      if (e instanceof NetworkError) {
        this.offline = true;
        this.updateState();
        if (!cached) this.emit({ type: 'error', message: 'Offline – page is not in the cache' });
      } else if (e instanceof ApiError && e.status === 404) {
        this.emit({ type: 'error', message: 'Page not found' });
        this.pages.delete(id);
        this.treeChanged();
        if (this.currentId === id) this.emit({ type: 'current-deleted' });
      } else throw e;
    }
  }

  /** Note a local change (debounced autosave). */
  edit(id: string, patch: Pending): void {
    if (!this.canEdit(id)) return; // read-only
    const p = this.pending.get(id) ?? {};
    if (patch.title !== undefined) p.title = patch.title;
    if (patch.icon !== undefined) p.icon = patch.icon;
    if (patch.contentFn) { p.contentFn = patch.contentFn; delete p.content; }
    else if (patch.content !== undefined) { p.content = patch.content; delete p.contentFn; }
    this.pending.set(id, p);
    const meta = this.pages.get(id);
    if (meta && (patch.title !== undefined || patch.icon !== undefined)) {
      this.pages.set(id, { ...meta, title: p.title ?? meta.title, icon: p.icon !== undefined ? p.icon : meta.icon });
      if (this.current?.id === id) {
        if (patch.title !== undefined) this.current.title = patch.title;
        if (patch.icon !== undefined) this.current.icon = patch.icon;
      }
      this.treeChanged();
    }
    this.scheduleFlush(SAVE_DELAY);
    this.updateState();
  }

  private scheduleFlush(ms: number): void {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.flush(), ms);
  }

  /** Sends all noted changes immediately. */
  flush(): void {
    clearTimeout(this.timer);
    for (const [id, p] of [...this.pending]) {
      if (this.inflight.has(id) || (this.conflict && this.conflict.id === id)) continue;
      this.pending.delete(id);
      if (!this.canEdit(id)) continue; // e.g. share changed to "read-only"
      void this.send(id, p);
    }
    this.updateState();
  }

  private materialize(p: Pending): Pending {
    if (p.contentFn) return { title: p.title, icon: p.icon, content: p.contentFn() };
    return p;
  }

  private async send(id: string, p: Pending): Promise<void> {
    const meta = this.pages.get(id);
    const rev = this.current?.id === id ? this.current.rev : meta?.rev ?? 0;
    const snap = this.materialize(p);
    const body: { rev: number; title?: string; content?: string; icon?: string | null } = { rev };
    if (snap.title !== undefined) body.title = snap.title;
    if (snap.content !== undefined) body.content = snap.content;
    if (snap.icon !== undefined) body.icon = snap.icon;
    this.inflight.add(id);
    this.updateState();
    try {
      const page = await this.api.updatePage(id, body);
      this.inflight.delete(id);
      this.offline = false;
      if (this.current?.id === id) {
        this.current.rev = page.rev;
        if (snap.content !== undefined) this.current.content = snap.content;
      }
      this.applyMeta(page);
      // cache with the sent state
      if (snap.content !== undefined || this.current?.id === id) {
        void idb.putPage(this.current?.id === id ? { ...this.current } : page);
      }
      void this.persistQueue();
      if (this.pending.has(id)) this.scheduleFlush(SAVE_DELAY);
    } catch (e) {
      this.inflight.delete(id);
      if (e instanceof ConflictError) {
        const newer = this.pending.get(id);
        const local = newer ? { ...snap, ...this.materialize(newer) } : snap;
        this.pending.delete(id);
        this.conflict = { id, local, server: e.page };
        this.emit({ type: 'conflict' });
      } else if (e instanceof NetworkError) {
        this.offline = true;
        const newer = this.pending.get(id);
        this.pending.set(id, newer ? { ...snap, ...this.materialize(newer) } : snap);
        void this.persistQueue();
        if (this.current?.id === id && snap.content !== undefined) {
          void idb.putPage({ ...this.current, content: this.pending.get(id)!.content ?? snap.content });
        }
        clearTimeout(this.retryTimer);
        this.retryTimer = window.setTimeout(() => this.flush(), 5000);
      } else {
        this.lastError = e instanceof Error ? e.message : String(e);
        this.emit({ type: 'error', message: 'Saving failed: ' + this.lastError });
        this.saveState = 'error';
      }
    }
    this.updateState();
  }

  /** Resolve a conflict: keep the own version (overwrites the server) or take the server version. */
  resolveConflict(keepMine: boolean, mineContentFn?: () => string): void {
    const c = this.conflict;
    if (!c) return;
    this.conflict = null;
    this.applyMeta(c.server, true);
    if (this.current?.id === c.id) this.current.rev = c.server.rev;
    if (keepMine) {
      const p: Pending = { ...c.local };
      if (mineContentFn) { p.contentFn = mineContentFn; delete p.content; }
      const newer = this.pending.get(c.id);
      this.pending.set(c.id, newer ? { ...p, ...newer } : p);
      this.flush();
    } else {
      this.pending.delete(c.id);
      if (this.current?.id === c.id) {
        this.current = { ...c.server };
        this.emit({ type: 'page', page: this.current, remote: true });
      }
      void idb.putPage(c.server);
      void this.persistQueue();
    }
    this.updateState();
  }

  private async persistQueue(): Promise<void> {
    const q: QueuedSave[] = [];
    for (const [id, p] of this.pending) {
      const m = this.materialize(p);
      const meta = this.pages.get(id);
      q.push({ id, rev: this.current?.id === id ? this.current.rev : meta?.rev ?? 0, title: m.title, content: m.content, icon: m.icon });
    }
    await idb.putQueue(q);
  }

  /** Load the offline queue from the last session and send it. */
  async restoreQueue(): Promise<void> {
    const q = await idb.getQueue();
    if (!q || !q.length) return;
    for (const s of q) {
      const meta = this.pages.get(s.id);
      if (meta && !this.canEdit(s.id)) continue;
      if (meta && meta.rev < s.rev) this.pages.set(s.id, { ...meta, rev: s.rev });
      const p: Pending = {};
      if (s.title !== undefined) p.title = s.title;
      if (s.content !== undefined) p.content = s.content;
      if (s.icon !== undefined) p.icon = s.icon;
      if (!this.pending.has(s.id)) this.pending.set(s.id, p);
    }
    this.scheduleFlush(100);
  }

  hasLocalEdits(id: string): boolean {
    return this.pending.has(id) || this.inflight.has(id) || this.conflict?.id === id;
  }

  private updateState(): void {
    let s: SaveState;
    if (this.conflict) s = 'conflict';
    else if (this.offline && (this.pending.size || this.inflight.size)) s = 'offline';
    else if (this.inflight.size) s = 'saving';
    else if (this.pending.size) s = 'pending';
    else if (this.saveState === 'error') s = 'error';
    else if (this.offline || this.conn === 'closed') s = 'offline';
    else s = 'saved';
    if (s !== this.saveState) {
      this.saveState = s;
      this.emit({ type: 'status' });
    }
  }

  clearError(): void {
    if (this.saveState === 'error') {
      this.saveState = 'saved';
      this.updateState();
    }
  }

  // ---------------------------------------------------------------- Structure operations

  private async guard<T>(what: string, fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof NetworkError) {
        this.offline = true;
        this.updateState();
        this.emit({ type: 'error', message: `Offline – ${what} not possible` });
      } else {
        this.emit({ type: 'error', message: `${what} failed: ${e instanceof Error ? e.message : e}` });
      }
      return null;
    }
  }

  async create(parentId: string | null, afterId: string | null = null, title = '', content = ''): Promise<Page | null> {
    if (!this.canCreate(parentId)) {
      this.emit({ type: 'error', message: 'No subpage can be created here (read-only)' });
      return null;
    }
    const p = await this.guard('Create page', () => this.api.createPage({ parentId, afterId, title, content }));
    if (!p) return null;
    this.applyMeta(p, true);
    void idb.putPage(p);
    if (parentId) this.setExpanded(parentId, true);
    return p;
  }

  async move(id: string, parentId: string | null, beforeId: string | null, afterId: string | null): Promise<void> {
    if (parentId === id || (parentId && this.isDescendant(parentId, id))) {
      this.emit({ type: 'error', message: 'Page cannot be moved into its own subpage' });
      return;
    }
    if (!this.canMove(id, parentId)) {
      this.emit({ type: 'error', message: 'The page cannot be moved there' });
      return;
    }
    const m = await this.guard('Move', () => this.api.movePage(id, { parentId, beforeId, afterId }));
    if (m) {
      this.applyMeta(m, true);
      if (parentId) this.setExpanded(parentId, true);
    }
  }

  async remove(id: string): Promise<boolean> {
    if (!this.canDelete(id)) {
      this.emit({ type: 'error', message: 'This page cannot be deleted' });
      return false;
    }
    const ok = await this.guard('Delete', async () => { await this.api.deletePage(id); return true; });
    if (!ok) return false;
    this.dropSubtree(id);
    return true;
  }

  private dropSubtree(id: string): void {
    const ids: string[] = [];
    const rec = (x: string) => { ids.push(x); for (const c of this.children(x)) rec(c.id); };
    rec(id);
    this.removeIds(ids);
  }

  private removeIds(ids: string[]): void {
    let cur = false;
    for (const x of ids) {
      this.pages.delete(x);
      this.pending.delete(x);
      void idb.deletePage(x);
      if (x === this.currentId) cur = true;
    }
    this.treeChanged();
    this.saveTreeSoon();
    if (cur) this.emit({ type: 'current-deleted' });
  }

  trash() { return this.guard('Load trash', () => this.api.trash()); }

  async restore(id: string): Promise<void> {
    const m = await this.guard('Restore', () => this.api.restore(id));
    if (m) await this.loadTree();
  }

  async purge(id: string): Promise<boolean> {
    return !!(await this.guard('Delete permanently', async () => { await this.api.purge(id); return true; }));
  }

  // ---------------------------------------------------------------- Live updates

  connect(): void {
    this.unsub?.();
    let wasClosed = false;
    this.unsub = this.api.events(
      (e) => this.onServerEvent(e),
      (s) => {
        this.conn = s;
        if (s === 'open') {
          this.offline = false;
          if (wasClosed) {
            void this.loadTree();
            this.refreshCurrent();
            this.flush();
          }
          wasClosed = false;
        } else if (s === 'closed') wasClosed = true;
        this.updateState();
        this.emit({ type: 'status' });
      },
    );
  }

  private refreshCurrent(): void {
    const id = this.currentId;
    if (!id || this.hasLocalEdits(id)) return;
    void this.api.getPage(id).then((p) => {
      if (this.currentId !== id || this.hasLocalEdits(id)) return;
      if (!this.current || p.rev !== this.current.rev) {
        this.current = p;
        this.applyMeta(p, true);
        void idb.putPage(p);
        this.emit({ type: 'page', page: p, remote: true });
      }
    }).catch(() => undefined);
  }

  private onServerEvent(e: ServerEvent): void {
    if (e.type === 'page') {
      const own = e.origin === this.api.clientId;
      this.applyMeta(e.page);
      if (!own && e.page.id === this.currentId && this.current && e.page.rev > this.current.rev) this.refreshCurrent();
    } else if (e.type === 'deleted') {
      this.removeIds(e.ids.filter((id) => this.pages.has(id)));
    } else if (e.type === 'restored') {
      void this.loadTree();
    } else if (e.type === 'access') {
      // my shares have changed → reload tree
      void this.loadTree().then(() => this.refreshCurrent()).catch(() => undefined);
    }
  }

  dispose(): void {
    this.unsub?.();
  }
}

const EMPTY: PageMeta[] = [];
