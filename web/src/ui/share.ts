/**
 * Teilen-Dialog: Seite (inkl. aller Unterseiten) mit anderen Benutzern teilen – E-Mail + Rolle,
 * Liste der Freigaben mit Rollenwechsel und Entfernen.
 */
import type { Renderer, Share } from '../contracts';
import { apiErrorText, type Api, type ShareRole } from '../core/api';
import { invalidate } from '../core/scheduler';
import { fit, iconButton, panel, textButton, textButtonWidth } from './draw';
import type { Input } from './input';
import { ScrollView } from './scroll';
import { TextField } from './textfield';
import { fonts, fontsX, withAlpha, type Theme } from './theme';
import type { Handler, UI, UIEvent } from './ui';
import { Ctx, mkBtn, type Act, type Btn } from './widgets';

export interface ShareHost {
  r: Renderer;
  ui: UI;
  input: Input;
  api: Api;
  toast(msg: string, kind?: 'info' | 'error'): void;
  /** Freigaben haben sich geändert */
  changed(): void;
}

interface Item {
  s: Share;
  read: Act;
  edit: Act;
  del: Act;
  toggle: Btn;
}

const ROW_H = 48;
const ROLE_LABEL: Record<ShareRole, string> = { read: 'Lesen', edit: 'Bearbeiten' };

export class ShareView implements Handler {
  onClose: (() => void) | null = null;
  private ctx = new Ctx(this);
  private scroll = new ScrollView();
  private field: TextField;
  private role: ShareRole = 'read';
  private items: Item[] | null = null;
  private note: { text: string; err: boolean } | null = null;
  private busy = false;
  private bAdd: Btn;
  private bDone: Btn;
  private aRole: Act[];

  constructor(private host: ShareHost, private pageId: string, private pageTitle: string) {
    this.field = new TextField(host.r, host.input, {
      font: fonts.ui,
      placeholder: 'E-Mail des Benutzers',
      onSubmit: () => void this.add(),
    });
    this.bAdd = mkBtn('Hinzufügen', () => void this.add(), true);
    this.bDone = mkBtn('Fertig', () => this.close());
    this.aRole = [
      { run: () => { this.role = 'read'; invalidate(); } },
      { run: () => { this.role = 'edit'; invalidate(); } },
    ];
  }

  open(): void {
    this.field.focus(true);
    void this.reload();
  }

  close(): void {
    const c = this.onClose;
    this.onClose = null;
    this.host.input.blur();
    c?.();
    invalidate();
  }

  private fail(text: string): void {
    this.note = { text, err: true };
    invalidate();
  }

  private async reload(): Promise<void> {
    try {
      const list = await this.host.api.shares(this.pageId);
      this.items = list.map((s) => ({
        s,
        read: { run: () => void this.setRole(s.userId, 'read') },
        edit: { run: () => void this.setRole(s.userId, 'edit') },
        del: { run: () => void this.remove(s.userId) },
        toggle: mkBtn(ROLE_LABEL[s.role], () => void this.setRole(s.userId, s.role === 'read' ? 'edit' : 'read')),
      }));
    } catch (e) {
      this.note = { text: apiErrorText(e), err: true };
    }
    invalidate();
  }

  private async run(fn: () => Promise<void>, ok?: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    invalidate();
    try {
      await fn();
      this.note = ok ? { text: ok, err: false } : null;
    } catch (e) {
      this.note = { text: apiErrorText(e), err: true };
    } finally {
      this.busy = false;
      invalidate();
    }
  }

  private async add(): Promise<void> {
    const email = this.field.value.trim();
    if (!email) { this.fail('Bitte eine E-Mail-Adresse eingeben.'); return; }
    await this.run(async () => {
      await this.host.api.setShare(this.pageId, { email, role: this.role });
      this.field.set('');
      await this.reload();
      this.host.changed();
    });
  }

  private async setRole(userId: string, role: ShareRole): Promise<void> {
    const it = this.items?.find((x) => x.s.userId === userId);
    if (!it || it.s.role === role) return;
    await this.run(async () => {
      await this.host.api.setShare(this.pageId, { email: it.s.email, role });
      await this.reload();
      this.host.changed();
    });
  }

  private async remove(userId: string): Promise<void> {
    await this.run(async () => {
      await this.host.api.removeShare(this.pageId, userId);
      await this.reload();
      this.host.changed();
    }, 'Freigabe entfernt.');
  }

  /** `r` ist der (ggf. skalierte) Renderer der Overlay-Animation */
  draw(r: Renderer, ui: UI, th: Theme, vw: number, vh: number): void {
    r.fillRect(0, 0, vw, vh, withAlpha(th.shadow, 0.45));
    ui.hit(0, 0, vw, vh, this, 'scrim');
    const w = Math.min(480, vw - 24);
    const h = Math.min(460, vh - 24);
    const x = Math.round((vw - w) / 2);
    const y = Math.round(Math.max(8, (vh - h) / 2 - 24));
    const pad = 20;
    panel(r, th, x, y, w, h);
    ui.hit(x, y, w, h, this, 'panel');
    r.text('Teilen', x + pad, y + 29, fontsX.uiLarge, th.text);
    iconButton(r, th, 'close', x + w - 40, y + 10, ui.isHover(this, 'close'));
    ui.hit(x + w - 40, y + 10, 28, 28, this, 'close', 'pointer');
    r.text(fit(r, '„' + (this.pageTitle || 'Ohne Titel') + '“', fonts.ui, w - pad * 2), x + pad, y + 50, fonts.ui, th.textMuted);
    r.fillRect(x, y + 62, w, 1, th.line);

    // Formular
    const c = this.ctx;
    c.r = r;
    c.ui = ui;
    c.th = th;
    c.x = x + pad;
    c.w = w - pad * 2;
    c.y = y + 74;
    c.busy = this.busy;
    c.field('E-Mail', this.field);
    c.seg(['Lesen', 'Bearbeiten'], this.role === 'read' ? 0 : 1, this.aRole);
    c.buttons(this.bAdd);
    if (this.note) c.note(this.note.text, this.note.err);

    // Liste der Freigaben
    const footY = y + h - 52;
    const ly = c.y + 4;
    const lh = Math.max(0, footY - ly);
    const items = this.items;
    const n = items?.length ?? 0;
    this.scroll.contentH = n * ROW_H;
    this.scroll.area(ui, x + 1, ly, w - 2, lh);
    ui.pushClip(x + 1, ly, w - 2, lh);
    if (!items) r.text('Lädt …', x + pad, ly + 24, fonts.ui, th.textFaint);
    else if (!n) r.text('Noch mit niemandem geteilt.', x + pad, ly + 24, fonts.ui, th.textFaint);
    else {
      const wide = w >= 440;
      for (let i = 0; i < n; i++) {
        const it = items[i];
        const ry = ly + i * ROW_H - this.scroll.y;
        if (ry + ROW_H < ly || ry > ly + lh) continue;
        // Rollenwahl + Entfernen (rechts)
        const bw = wide ? 0 : textButtonWidth(r, it.toggle.label) + 8;
        const tx = x + w - pad - 28 - 8 - bw;
        const tw = tx - (x + pad) - 12;
        r.text(fit(r, it.s.name || it.s.email, fonts.ui, tw), x + pad, ry + 20, fonts.ui, th.text);
        r.text(fit(r, it.s.email, fonts.uiSmall, tw), x + pad, ry + 36, fonts.uiSmall, th.textFaint);
        if (wide) {
          c.y = ry + 10;
          c.w = w - pad * 2 - 36;
          c.seg(['Lesen', 'Bearbeiten'], it.s.role === 'read' ? 0 : 1, [it.read, it.edit], true, true);
          c.w = w - pad * 2;
        } else {
          textButton(r, th, it.toggle.label, tx, ry + 10, bw - 8, 28, ui.isHover(this, it.toggle.act), false, false, ui.isActive(this, it.toggle.act));
          ui.hit(tx, ry + 10, bw - 8, 28, this, it.toggle.act, 'pointer');
        }
        iconButton(r, th, 'close', x + w - pad - 28, ry + 10, ui.isHover(this, it.del));
        ui.hit(x + w - pad - 28, ry + 10, 28, 28, this, it.del, 'pointer');
        if (i < n - 1) r.fillRect(x + pad, ry + ROW_H - 1, w - pad * 2, 1, th.line);
      }
    }
    ui.popClip();
    this.scroll.bar(r, ui, th, x + w - 1, ly, lh);

    // Fuß
    r.fillRect(x, footY, w, 1, th.line);
    r.text('Gilt auch für alle Unterseiten.', x + pad, footY + 30, fonts.uiSmall, th.textFaint);
    const dw = textButtonWidth(r, this.bDone.label);
    textButton(r, th, this.bDone.label, x + w - pad - dw, footY + 10, dw, 32, ui.isHover(this, this.bDone.act), true, false, ui.isActive(this, this.bDone.act));
    ui.hit(x + w - pad - dw, footY + 10, dw, 32, this, this.bDone.act, 'pointer');
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type === 'wheel' || e.type === 'move') return false;
    if (e.type !== 'click') return true;
    if (arg === 'scrim' || arg === 'close') {
      this.close();
      return true;
    }
    if (arg && typeof arg === 'object' && 'run' in (arg as object)) (arg as Act).run();
    return true;
  }
}
