/**
 * In-Memory-Mock der API (aktivierbar mit `?mock`). Persistiert in localStorage, damit Reloads den
 * Zustand behalten. Verhält sich wie der Server laut docs/API.md (rev/409, Soft-Delete, SSE-Echo).
 */
import type { GraphData, Page, PageMeta, SearchResult, ServerEvent } from '../contracts';
import { ApiError, ConflictError, makeClientId, type Api, type ConnState, type CreateBody, type Me, type MoveBody, type UpdateBody } from './api';

interface MPage extends Page {
  deleted: number; // 0 = aktiv, sonst Lösch-Zeitpunkt (Batch-Kennung)
}

const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
function key(n: number): string {
  let s = '';
  for (let i = 0; i < 6; i++) { s = B62[n % 62] + s; n = Math.floor(n / 62); }
  return s;
}

const WIKI = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;

function uuid(): string {
  try { return crypto.randomUUID(); } catch { return Math.random().toString(16).slice(2) + Date.now().toString(16); }
}

export class MockApi implements Api {
  readonly clientId = makeClientId();
  private pages = new Map<string, MPage>();
  private listeners = new Set<(e: ServerEvent) => void>();
  private latency = 60;

  constructor(private storageKey = 'kd-mock') {
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) for (const p of JSON.parse(raw) as MPage[]) this.pages.set(p.id, p);
    } catch { /* leer */ }
    if (!this.pages.size) this.seed();
  }

  private persist() {
    try { localStorage.setItem(this.storageKey, JSON.stringify([...this.pages.values()])); } catch { /* Quota */ }
  }

  private wait<T>(v: T): Promise<T> {
    return new Promise((r) => setTimeout(() => r(structuredClone(v)), this.latency * (0.5 + Math.random())));
  }

  private meta(p: MPage): PageMeta {
    const hasChildren = [...this.pages.values()].some((c) => c.parentId === p.id && !c.deleted);
    return { id: p.id, parentId: p.parentId, title: p.title, icon: p.icon, sortKey: p.sortKey, rev: p.rev, updated: p.updated, hasChildren };
  }

  private full(p: MPage): Page {
    return { ...this.meta(p), content: p.content, created: p.created };
  }

  private emit(e: ServerEvent) {
    setTimeout(() => { for (const l of this.listeners) l(e); }, 20);
  }

  private siblings(parentId: string | null): MPage[] {
    return [...this.pages.values()].filter((p) => p.parentId === parentId && !p.deleted).sort((a, b) => (a.sortKey < b.sortKey ? -1 : 1));
  }

  private renumber(parentId: string | null, order: MPage[]) {
    order.forEach((p, i) => {
      const k = key((i + 1) * 1000);
      if (p.sortKey !== k) {
        p.sortKey = k;
        if (p.parentId === parentId) this.emit({ type: 'page', page: this.meta(p) });
      }
    });
  }

  private get(id: string): MPage {
    const p = this.pages.get(id);
    if (!p || p.deleted) throw new ApiError(404, 'not_found', 'Seite nicht gefunden');
    return p;
  }

  private add(parentId: string | null, title: string, content: string, icon: string | null = null, afterId: string | null = null): MPage {
    const now = Date.now();
    const sibs = this.siblings(parentId);
    const p: MPage = { id: uuid(), parentId, title, icon, content, sortKey: '', rev: 1, updated: now, created: now, hasChildren: false, deleted: 0 };
    this.pages.set(p.id, p);
    const idx = afterId ? sibs.findIndex((s) => s.id === afterId) + 1 : sibs.length;
    sibs.splice(idx <= 0 ? sibs.length : idx, 0, p);
    p.sortKey = key(1);
    this.renumber(parentId, sibs);
    return p;
  }

  async me(): Promise<Me> { return this.wait({ auth: false, loggedIn: true }); }
  async login(_pw: string) { await this.wait(null); }
  async logout() { await this.wait(null); }
  async tree() { return this.wait([...this.pages.values()].filter((p) => !p.deleted).map((p) => this.meta(p))); }
  async getPage(id: string) { return this.wait(this.full(this.get(id))); }

  async createPage(body: CreateBody) {
    const p = this.add(body.parentId ?? null, body.title ?? '', body.content ?? '', body.icon ?? null, body.afterId ?? null);
    this.persist();
    this.emit({ type: 'page', page: this.meta(p), origin: this.clientId });
    if (p.parentId) this.emit({ type: 'page', page: this.meta(this.get(p.parentId)), origin: this.clientId });
    return this.wait(this.full(p));
  }

  async updatePage(id: string, body: UpdateBody) {
    const p = this.get(id);
    await new Promise((r) => setTimeout(r, this.latency));
    if (body.rev !== p.rev) throw new ConflictError(structuredClone(this.full(p)));
    if (body.title !== undefined) p.title = body.title;
    if (body.content !== undefined) p.content = body.content;
    if (body.icon !== undefined) p.icon = body.icon;
    p.rev++;
    p.updated = Date.now();
    this.persist();
    this.emit({ type: 'page', page: this.meta(p), origin: this.clientId });
    return structuredClone(this.full(p));
  }

  async movePage(id: string, body: MoveBody) {
    const p = this.get(id);
    for (let a: string | null = body.parentId; a; a = this.pages.get(a)?.parentId ?? null) {
      if (a === id) throw new ApiError(400, 'cycle', 'Seite kann nicht in eigene Unterseite verschoben werden');
    }
    const oldParent = p.parentId;
    p.parentId = body.parentId;
    const sibs = this.siblings(body.parentId).filter((s) => s.id !== id);
    let idx = sibs.length;
    if (body.beforeId) idx = Math.max(0, sibs.findIndex((s) => s.id === body.beforeId));
    else if (body.afterId) idx = sibs.findIndex((s) => s.id === body.afterId) + 1;
    sibs.splice(idx, 0, p);
    p.sortKey = '';
    this.renumber(body.parentId, sibs);
    p.updated = Date.now();
    this.persist();
    this.emit({ type: 'page', page: this.meta(p), origin: this.clientId });
    for (const pid of [oldParent, body.parentId]) if (pid && this.pages.has(pid)) this.emit({ type: 'page', page: this.meta(this.pages.get(pid)!), origin: this.clientId });
    return this.wait(this.meta(p));
  }

  async deletePage(id: string) {
    const p = this.get(id);
    const stamp = Date.now();
    const ids: string[] = [];
    const rec = (x: MPage) => {
      x.deleted = stamp;
      ids.push(x.id);
      for (const c of this.pages.values()) if (c.parentId === x.id && !c.deleted) rec(c);
    };
    rec(p);
    this.persist();
    this.emit({ type: 'deleted', ids, origin: this.clientId });
    await this.wait(null);
  }

  async trash() {
    // nur Wurzeln der Lösch-Batches
    const del = [...this.pages.values()].filter((p) => p.deleted);
    return this.wait(del.filter((p) => !p.parentId || this.pages.get(p.parentId)?.deleted !== p.deleted).map((p) => this.meta(p)));
  }

  async restore(id: string) {
    const p = this.pages.get(id);
    if (!p || !p.deleted) throw new ApiError(404, 'not_found', 'Nicht im Papierkorb');
    const stamp = p.deleted;
    const ids: string[] = [];
    const rec = (x: MPage) => {
      x.deleted = 0;
      ids.push(x.id);
      for (const c of this.pages.values()) if (c.parentId === x.id && c.deleted === stamp) rec(c);
    };
    rec(p);
    if (p.parentId && this.pages.get(p.parentId)?.deleted) p.parentId = null;
    this.persist();
    this.emit({ type: 'restored', ids, origin: this.clientId });
    return this.wait(this.meta(p));
  }

  async purge(id: string) {
    const rec = (x: string) => {
      for (const c of [...this.pages.values()]) if (c.parentId === x && c.deleted) rec(c.id);
      this.pages.delete(x);
    };
    rec(id);
    this.persist();
    await this.wait(null);
  }

  async search(q: string, limit = 20): Promise<SearchResult[]> {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const out: SearchResult[] = [];
    if (!terms.length) return this.wait(out);
    for (const p of this.pages.values()) {
      if (p.deleted) continue;
      const hay = (p.title + '\n' + p.content).toLowerCase();
      if (!terms.every((t) => hay.includes(t))) continue;
      const i = hay.indexOf(terms[0]);
      const src = p.title + '\n' + p.content;
      const a = Math.max(0, i - 40);
      let snip = src.slice(a, i) + '\u0001' + src.slice(i, i + terms[0].length) + '\u0002' + src.slice(i + terms[0].length, i + 80);
      snip = (a > 0 ? '…' : '') + snip.replace(/\n/g, ' ');
      out.push({ id: p.id, title: p.title, snippet: snip });
      if (out.length >= limit) break;
    }
    return this.wait(out);
  }

  async backlinks(id: string): Promise<SearchResult[]> {
    const target = this.get(id).title.toLowerCase();
    const out: SearchResult[] = [];
    for (const p of this.pages.values()) {
      if (p.deleted || p.id === id) continue;
      for (const m of p.content.matchAll(WIKI)) {
        if (m[1].trim().toLowerCase() === target) {
          const i = m.index!;
          const snip = p.content.slice(Math.max(0, i - 40), i) + '\u0001' + m[0] + '\u0002' + p.content.slice(i + m[0].length, i + m[0].length + 40);
          out.push({ id: p.id, title: p.title, snippet: snip.replace(/\n/g, ' ') });
          break;
        }
      }
    }
    return this.wait(out);
  }

  async graph(): Promise<GraphData> {
    const live = [...this.pages.values()].filter((p) => !p.deleted);
    const byTitle = new Map<string, string>();
    for (const p of live) if (!byTitle.has(p.title.toLowerCase())) byTitle.set(p.title.toLowerCase(), p.id);
    const g: GraphData = { nodes: live.map((p) => ({ id: p.id, title: p.title, parentId: p.parentId })), edges: [] };
    for (const p of live) {
      if (p.parentId) g.edges.push({ src: p.parentId, dst: p.id, kind: 'child' });
      for (const m of p.content.matchAll(WIKI)) {
        const t = byTitle.get(m[1].trim().toLowerCase());
        if (t && t !== p.id) g.edges.push({ src: p.id, dst: t, kind: 'link' });
      }
    }
    return this.wait(g);
  }

  async uploadAsset(file: Blob, _name: string) {
    const url = await new Promise<string>((res) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result));
      fr.readAsDataURL(file);
    });
    return this.wait({ id: uuid(), url, mime: file.type });
  }

  async exportAll() {
    const md = [...this.pages.values()].filter((p) => !p.deleted).map((p) => `# ${p.title}\n\n${p.content}`).join('\n\n---\n\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
    a.download = 'knowdock-mock-export.md';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  events(onEvent: (e: ServerEvent) => void, onState: (s: ConnState) => void): () => void {
    this.listeners.add(onEvent);
    setTimeout(() => onState('open'), 50);
    return () => this.listeners.delete(onEvent);
  }

  /** simuliert eine fremde Änderung (für Konflikt-Tests): `window.kdMock.remoteEdit(id)` */
  remoteEdit(id: string, append = '\n\nÄnderung von einem anderen Gerät.') {
    const p = this.get(id);
    p.content += append;
    p.rev++;
    p.updated = Date.now();
    this.persist();
    this.emit({ type: 'page', page: this.meta(p), origin: 'other' });
  }

  private seed() {
    const welcome = this.add(null, 'Willkommen', WELCOME, '👋');
    this.add(welcome.id, 'Markdown-Spickzettel', CHEATSHEET, null);
    this.add(welcome.id, 'Tastenkürzel', SHORTCUTS, '⌨️');
    const proj = this.add(null, 'Projekte', '## Übersicht\n\n- [[Roadmap]]\n- [[Meeting Notes]]\n', '📁');
    this.add(proj.id, 'Roadmap', '# Roadmap\n\n- [x] Editor\n- [x] Tabellen\n- [ ] Plugins\n\nSiehe auch [[Willkommen]].', null);
    this.add(proj.id, 'Meeting Notes', '## 2026-12-01\n\n- Graph-Ansicht besprochen → [[Roadmap]]\n- Export als ZIP\n', null);
    const lines: string[] = ['# Performance-Test', '', '5000 Zeilen gemischter Inhalt zum Testen von Scrollen und Tippen.', ''];
    for (let i = 0; lines.length < 5000; i++) {
      const k = i % 10;
      if (k === 0) lines.push(`## Abschnitt ${i / 10 + 1}`);
      else if (k < 4) lines.push(`Zeile ${i}: Lorem ipsum dolor sit amet, **consectetur** adipiscing elit, sed do *eiusmod* tempor incididunt ut labore et dolore magna aliqua. Verweis auf [[Willkommen]] und \`code ${i}\`.`);
      else if (k < 7) lines.push(`- Listenpunkt ${i} mit ~~altem~~ neuem Text`);
      else if (k === 7) lines.push(`- [${i % 20 === 7 ? 'x' : ' '}] Aufgabe ${i}`);
      else lines.push('');
    }
    this.add(null, 'Performance-Test', lines.join('\n'), '⚡');
    this.persist();
  }
}

const WELCOME = `knowdock ist eine schnelle, selbst-gehostete Notiz-App. Die ganze Oberfläche wird in **einem Canvas** gezeichnet.

## Erste Schritte

- Tippe \`/\` für Blöcke (Überschrift, Liste, Tabelle, Bild …)
- \`Strg+K\` öffnet die Befehlspalette, \`Strg+F\` sucht in der Seite
- \`[[\` verlinkt eine andere Seite, z.B. [[Markdown-Spickzettel]]
- [ ] Probiere eine Checkbox aus (Klick oder \`Strg+Enter\`)
- [x] Erledigt

> [!note] Live-Preview
> Markdown-Syntax wird nur in der Zeile mit dem Cursor angezeigt.

| Funktion | Kürzel | Status |
| -------- | ------ | ------ |
| Fett     | Strg+B | ✓      |
| Kursiv   | Strg+I | ✓      |
| Code     | Strg+E | ✓      |

\`\`\`ts
const hello = (name: string) => \`Hallo \${name}\`;
\`\`\`

---

Mehr unter [[Tastenkürzel]].`;

const CHEATSHEET = `# Überschrift 1
## Überschrift 2
### Überschrift 3
#### Überschrift 4

**fett**, *kursiv*, ~~durchgestrichen~~, \`inline code\`, [Link](https://example.com), [[Willkommen|Wikilink mit Alias]]

1. Nummeriert
2. Liste
	- verschachtelt
		- tiefer

> Ein Zitat
> über zwei Zeilen

> [!warning] Achtung
> Callouts gibt es in mehreren Typen: note, tip, warning, danger.
`;

const SHORTCUTS = `| Kürzel | Aktion |
| --- | --- |
| Strg+K / Strg+P | Befehlspalette |
| Strg+F | Suchen |
| Strg+B / I / E | Fett / Kursiv / Code |
| Strg+K (mit Auswahl) | Link |
| Strg+Enter | Checkbox umschalten |
| Tab / Shift+Tab | Einrücken / Ausrücken |
| Strg+Z / Strg+Shift+Z | Rückgängig / Wiederholen |
| Strg+S | Sofort speichern |
| Strg+\\\\ | Sidebar ein/aus |
| F2 | Debug-Overlay |`;
