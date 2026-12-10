/** Strg/Cmd+K-Palette: Fuzzy über Seitentitel, Volltextsuche (/api/search) mit Snippets, Befehle. */
import type { PageMeta, Renderer, SearchResult } from '../contracts';
import { fuzzy, fuzzyFilter } from '../core/fuzzy';
import { invalidate } from '../core/scheduler';
import type { Store } from '../core/store';
import { baseline, fit, icon, label, panel, snippet, type IconName } from './draw';
import type { Input, Key } from './input';
import { TextField } from './textfield';
import { fonts, fontsX, layout, withAlpha, type Theme } from './theme';
import type { Handler, UI, UIEvent } from './ui';

export interface Command {
  id: string;
  label: string;
  icon: IconName;
  hint?: string;
  keys?: string;
  run: () => void;
}

interface Item {
  kind: 'header' | 'page' | 'search' | 'cmd';
  label: string;
  sub?: string;
  icon?: IconName;
  glyph?: string | null;
  hint?: string;
  matches?: number[];
  run?: () => void;
}

export class Palette implements Handler {
  field: TextField;
  onClose: (() => void) | null = null;
  private items: Item[] = [];
  private sel = 0;
  private scroll = 0;
  private searchTimer = 0;
  private searchSeq = 0;
  private results: SearchResult[] = [];
  private resultsFor = '';
  private rowH = 36;
  private listH = 0;

  constructor(
    private r: Renderer,
    input: Input,
    private store: Store,
    private commands: () => Command[],
    private openPage: (id: string) => void,
  ) {
    this.field = new TextField(r, input, {
      font: fontsX.uiLarge,
      placeholder: 'Seite suchen oder Befehl eingeben …',
      onChange: () => this.update(),
      onSubmit: () => this.choose(this.sel),
      onCancel: () => this.close(),
      onKey: (k) => this.onKey(k),
    });
  }

  open(): void {
    this.field.set('');
    this.results = [];
    this.resultsFor = '';
    this.update();
    this.field.focus(true);
  }

  close(): void {
    clearTimeout(this.searchTimer);
    const c = this.onClose;
    this.onClose = null;
    c?.();
    invalidate();
  }

  private onKey(k: Key): boolean {
    if (k.key === 'ArrowDown') { this.move(1); return true; }
    if (k.key === 'ArrowUp') { this.move(-1); return true; }
    if (k.key === 'PageDown') { this.move(5); return true; }
    if (k.key === 'PageUp') { this.move(-5); return true; }
    if (k.key === 'Escape') { this.close(); return true; }
    return false;
  }

  private move(d: number): void {
    const n = this.items.length;
    if (!n) return;
    let i = this.sel;
    const step = d > 0 ? 1 : -1;
    for (let k = 0; k < Math.abs(d); k++) {
      let j = i + step;
      while (j >= 0 && j < n && this.items[j].kind === 'header') j += step;
      if (j < 0 || j >= n) break;
      i = j;
    }
    this.sel = i;
    const vis = Math.max(1, Math.floor(this.listH / this.rowH));
    if (this.sel < this.scroll) this.scroll = this.sel;
    if (this.sel >= this.scroll + vis) this.scroll = this.sel - vis + 1;
    invalidate();
  }

  private choose(i: number): void {
    const it = this.items[i];
    if (!it || !it.run) return;
    this.close();
    it.run();
  }

  private pageItem(m: PageMeta, matches?: number[]): Item {
    const path = this.store.ancestors(m.id).map((a) => a.title || 'Ohne Titel').join(' / ');
    return { kind: 'page', label: m.title || 'Ohne Titel', sub: path, glyph: m.icon, icon: 'page', matches, run: () => this.openPage(m.id) };
  }

  private update(): void {
    const q = this.field.value.trim();
    const items: Item[] = [];
    const pages = [...this.store.pages.values()];
    const cmds = this.commands();
    if (!q) {
      pages.sort((a, b) => b.updated - a.updated);
      items.push({ kind: 'header', label: 'Zuletzt bearbeitet' });
      for (const p of pages.slice(0, 7)) items.push(this.pageItem(p));
      items.push({ kind: 'header', label: 'Befehle' });
      for (const c of cmds) items.push({ kind: 'cmd', label: c.label, icon: c.icon, hint: c.hint, run: c.run });
    } else {
      const pm = fuzzyFilter(q, pages, (p) => p.title || 'Ohne Titel', 8);
      const shown = new Set<string>();
      if (pm.length) {
        items.push({ kind: 'header', label: 'Seiten' });
        for (const { item, match } of pm) { items.push(this.pageItem(item, match.indices)); shown.add(item.id); }
      }
      const cm: { c: Command; score: number; idx: number[] }[] = [];
      for (const c of cmds) {
        const m = fuzzy(q, c.label + ' ' + (c.keys ?? ''));
        if (m && m.score > -20) cm.push({ c, score: m.score, idx: m.indices.filter((i) => i < c.label.length) });
      }
      cm.sort((a, b) => b.score - a.score);
      if (cm.length) {
        items.push({ kind: 'header', label: 'Befehle' });
        for (const { c, idx } of cm.slice(0, 5)) items.push({ kind: 'cmd', label: c.label, icon: c.icon, hint: c.hint, matches: idx, run: c.run });
      }
      if (this.resultsFor === q) {
        const rs = this.results.filter((x) => !shown.has(x.id));
        if (rs.length) {
          items.push({ kind: 'header', label: 'Volltext' });
          for (const x of rs) {
            const m = this.store.pages.get(x.id);
            items.push({ kind: 'search', label: x.title || 'Ohne Titel', sub: x.snippet, glyph: m?.icon, icon: 'search', run: () => this.openPage(x.id) });
          }
        }
      } else {
        clearTimeout(this.searchTimer);
        this.searchTimer = window.setTimeout(() => this.runSearch(q), 140);
      }
      if (!items.length) items.push({ kind: 'header', label: this.resultsFor === q ? 'Keine Treffer' : 'Suche …' });
    }
    this.items = items;
    this.sel = items.findIndex((x) => x.kind !== 'header');
    if (this.sel < 0) this.sel = 0;
    this.scroll = 0;
    invalidate();
  }

  private runSearch(q: string): void {
    const seq = ++this.searchSeq;
    this.store.api.search(q, 20).then((res) => {
      if (seq !== this.searchSeq) return;
      this.results = res;
      this.resultsFor = q;
      if (this.field.value.trim() === q) {
        const prevSel = this.items[this.sel];
        this.update();
        // Auswahl stabil halten
        const k = this.items.findIndex((x) => x.label === prevSel?.label && x.kind === prevSel?.kind);
        if (k >= 0) this.sel = k;
      }
    }).catch(() => {
      if (seq !== this.searchSeq) return;
      this.results = [];
      this.resultsFor = q;
      if (this.field.value.trim() === q) this.update();
    });
  }

  /** `r` nur angeben, wenn über einen Proxy-Renderer gezeichnet wird (Overlay-Animation). */
  draw(ui: UI, th: Theme, vw: number, vh: number, mobile: boolean, r: Renderer = this.r): void {
    r.fillRect(0, 0, vw, vh, withAlpha(th.shadow, 0.35));
    ui.hit(0, 0, vw, vh, this, 'scrim');
    const w = Math.min(640, vw - (mobile ? 16 : 32));
    const x = Math.round((vw - w) / 2);
    const y = mobile ? 8 : Math.round(Math.max(16, vh * 0.12));
    this.rowH = mobile ? layout.touchRowHeight + 4 : 36;
    const rh = this.rowH;
    const fieldH = 52;
    const maxList = Math.max(rh * 3, Math.min(vh - y - fieldH - 48, rh * 12));
    let contentH = 0;
    for (const it of this.items) contentH += it.kind === 'header' ? 28 : it.kind === 'search' ? rh + 16 : rh;
    const listH = Math.min(maxList, contentH + 8);
    this.listH = listH;
    const h = fieldH + listH + 28;
    panel(r, th, x, y, w, h);
    ui.hit(x, y, w, h, this, 'panel');
    icon(r, 'search', x + 16, y + (fieldH - 16) / 2, th.textMuted);
    this.field.draw(ui, th, x + 44, y + (fieldH - 22) / 2, w - 60, th.text, th.textFaint, r);
    r.fillRect(x, y + fieldH, w, 1, th.line);

    // Liste
    const ly = y + fieldH + 4;
    ui.pushClip(x, ly, w, listH);
    let yy = ly;
    // Scrolloffset in px aus Item-Index
    for (let i = 0; i < this.scroll && i < this.items.length; i++) {
      const it = this.items[i];
      yy -= it.kind === 'header' ? 28 : it.kind === 'search' ? rh + 16 : rh;
    }
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      const ih = it.kind === 'header' ? 28 : it.kind === 'search' ? rh + 16 : rh;
      if (yy > ly + listH) break;
      if (yy + ih < ly) { yy += ih; continue; }
      if (it.kind === 'header') {
        label(r, it.label, x + 16, yy + 19, th.textFaint);
        yy += ih;
        continue;
      }
      const selected = i === this.sel;
      const hov = ui.isHover(this, i);
      if (selected || hov) {
        r.fillRect(x + 1, yy, w - 2, ih, selected ? th.bgSelected : th.bgHover);
        if (selected) r.fillRect(x + 1, yy, 2, ih, th.accent);
      }
      if (it.glyph) r.text(it.glyph, x + 16, baseline(r, fonts.ui, yy, rh), fonts.ui, th.text);
      else if (it.icon) icon(r, it.icon, x + 16, yy + (rh - 16) / 2, selected ? th.text : th.textMuted);
      const tx = x + 46;
      const hintW = it.hint ? r.measure(it.hint, fonts.uiLabel) + 24 : 0;
      const subW = it.kind === 'page' && it.sub ? Math.min(220, r.measure(it.sub, fonts.uiSmall) + 16) : 0;
      const maxT = x + w - tx - 16 - hintW - subW;
      const t = fit(r, it.label, fonts.ui, maxT);
      const by = baseline(r, fonts.ui, yy, rh);
      if (it.matches && t === it.label) {
        const cp = r.caretPositions(t, fonts.ui);
        for (const m of it.matches) if (m < t.length) r.fillRect(tx + cp[m], by + 3, cp[m + 1] - cp[m], 2, th.accent);
      }
      r.text(t, tx, by, fonts.ui, th.text);
      if (it.kind === 'page' && it.sub) {
        const s = fit(r, it.sub, fonts.uiSmall, subW - 16);
        r.text(s, x + w - 16 - hintW - r.measure(s, fonts.uiSmall), by, fonts.uiSmall, th.textFaint);
      }
      if (it.hint) label(r, it.hint, x + w - hintW, by, th.textFaint);
      if (it.kind === 'search' && it.sub) snippet(r, th, it.sub, tx, yy + rh + 4, w - 46 - 16, fonts.uiSmall, th.textMuted);
      ui.hit(x, yy, w, ih, this, i, 'pointer');
      yy += ih;
    }
    ui.popClip();
    // Fußzeile
    const fy = y + h - 24;
    r.fillRect(x, fy, w, 1, th.line);
    label(r, '↑↓ wählen · ↵ öffnen · esc schließen', x + 16, fy + 16, th.textFaint);
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type === 'wheel') {
      const max = Math.max(0, this.items.length - Math.floor(this.listH / this.rowH));
      this.scroll = Math.max(0, Math.min(max, this.scroll + (e.dy > 0 ? 2 : -2)));
      invalidate();
      return true;
    }
    if (e.type !== 'click') return true;
    if (arg === 'scrim') { this.close(); return true; }
    if (typeof arg === 'number') this.choose(arg);
    return true;
  }
}
