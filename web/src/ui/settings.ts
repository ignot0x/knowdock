/**
 * Einstellungen (Canvas-Overlay): Konto, Sicherheit (2FA mit QR-Code und Backup-Codes), API-Tokens
 * (inkl. MCP-Kurzanleitung), Admin (Benutzer, Einladungen, Reset-Links) und Darstellung.
 */
import type { ApiToken, Renderer, User } from '../contracts';
import { apiErrorText, type Api, type Invite, type Scope } from '../core/api';
import { invalidate } from '../core/scheduler';
import { motionPref, setMotionPref, type MotionPref } from './anim';
import { copyText, downloadText } from './clipboard';
import { baseline, icon, iconButton, label, labelWidth, panel, type IconName } from './draw';
import type { Input } from './input';
import { passwordError } from './password';
import { encodeQr, type QrCode } from './qr';
import { ScrollView } from './scroll';
import { TextField } from './textfield';
import { fonts, fontsX, withAlpha, type Theme } from './theme';
import type { Handler, UI, UIEvent } from './ui';
import { Ctx, mkBtn, type Act, type Btn } from './widgets';

export interface SettingsHost {
  r: Renderer;
  ui: UI;
  input: Input;
  api: Api;
  user(): User;
  setUser(u: User): void;
  toast(msg: string, kind?: 'info' | 'error'): void;
  /** null = Systemeinstellung */
  themePref(): 'dark' | 'light' | null;
  setTheme(pref: 'dark' | 'light' | null): void;
  fullWidth(): boolean;
  setFullWidth(on: boolean): void;
  logout(): void;
  confirm(o: { title: string; message: string; confirm: string; danger?: boolean; onConfirm: () => void }): void;
}

type Section = 'account' | 'security' | 'tokens' | 'admin' | 'appearance';

const SECTIONS: { id: Section; label: string; icon: IconName }[] = [
  { id: 'account', label: 'Konto', icon: 'user' },
  { id: 'security', label: 'Sicherheit', icon: 'lock' },
  { id: 'tokens', label: 'API-Tokens', icon: 'key' },
  { id: 'admin', label: 'Admin', icon: 'shield' },
  { id: 'appearance', label: 'Darstellung', icon: 'theme' },
];

const date = (t: number): string => new Date(t).toLocaleDateString('de-DE');

export class SettingsView implements Handler {
  onClose: (() => void) | null = null;
  private section: Section = 'account';
  private scroll = new ScrollView();
  private note: { text: string; err: boolean } | null = null;
  private busy = false;
  private ctx = new Ctx(this);

  // Felder
  private fName: TextField;
  private fPwCur: TextField;
  private fPwNew: TextField;
  private fPwNew2: TextField;
  private fTotpPw: TextField;
  private fTotpCode: TextField;
  private fDisPw: TextField;
  private fDisCode: TextField;
  private fTokenName: TextField;
  private fInviteEmail: TextField;

  // Daten
  private scope: Scope = 'read';
  private tokens: { t: ApiToken; del: Btn }[] | null = null;
  private newToken: string | null = null;
  private users: { u: User; self: boolean; reset: Btn; del: Btn }[] | null = null;
  private invites: { i: Invite; copy: Btn; del: Btn }[] | null = null;
  private link: { title: string; url: string } | null = null;
  private totp: { secret: string; hint?: string; qr: QrCode | null } | null = null;
  private backup: string[] | null = null;

  // Aktionen (stabile Objekte für Hover/Pressed)
  private bName: Btn;
  private bLogout: Btn;
  private bPw: Btn;
  private bTotpStart: Btn;
  private bTotpEnable: Btn;
  private bTotpCancel: Btn;
  private bTotpDisable: Btn;
  private bBackupCopy: Btn;
  private bBackupDl: Btn;
  private bBackupDone: Btn;
  private bTokenCreate: Btn;
  private bTokenCopy: Btn;
  private bMcpCopy: Btn;
  private bInviteCreate: Btn;
  private bLinkCopy: Btn;
  private bLinkClose: Btn;
  private aScope: Act[];
  private aTheme: Act[];
  private aWidth: Act[];
  private aMotion: Act[];

  constructor(private host: SettingsHost) {
    const { r, input } = host;
    const mk = (placeholder: string, mask = false, onSubmit?: () => void, maxLength?: number): TextField =>
      new TextField(r, input, { font: fonts.ui, placeholder, mask, maxLength, onSubmit });
    this.fName = mk('Name', false, () => void this.saveName(), 200);
    this.fPwCur = mk('Aktuelles Passwort', true, () => void this.changePassword());
    this.fPwNew = mk('Neues Passwort', true, () => void this.changePassword());
    this.fPwNew2 = mk('Passwort wiederholen', true, () => void this.changePassword());
    this.fTotpPw = mk('Passwort', true, () => void this.startTotp());
    this.fTotpCode = mk('6-stelliger Code', false, () => void this.enableTotp(), 6);
    this.fDisPw = mk('Passwort', true, () => void this.disableTotp());
    this.fDisCode = mk('Code oder Backup-Code', false, () => void this.disableTotp());
    this.fTokenName = mk('z.B. Claude Desktop', false, () => void this.createToken(), 100);
    this.fInviteEmail = mk('leer = jeder mit dem Link', false, () => void this.createInvite());

    this.bName = mkBtn('Speichern', () => void this.saveName(), true);
    this.bLogout = mkBtn('Abmelden', () => this.host.logout(), false, true);
    this.bPw = mkBtn('Passwort ändern', () => void this.changePassword(), true);
    this.bTotpStart = mkBtn('2FA einrichten', () => void this.startTotp(), true);
    this.bTotpEnable = mkBtn('Aktivieren', () => void this.enableTotp(), true);
    this.bTotpCancel = mkBtn('Abbrechen', () => { this.totp = null; this.note = null; invalidate(); });
    this.bTotpDisable = mkBtn('2FA deaktivieren', () => void this.disableTotp(), false, true);
    this.bBackupCopy = mkBtn('Kopieren', () => void this.copy(this.backupText()));
    this.bBackupDl = mkBtn('Herunterladen', () => downloadText('knowdock-backup-codes.txt', this.backupText()));
    this.bBackupDone = mkBtn('Fertig', () => { this.backup = null; invalidate(); }, true);
    this.bTokenCreate = mkBtn('Token erstellen', () => void this.createToken(), true);
    this.bTokenCopy = mkBtn('Kopieren', () => void this.copy(this.newToken ?? ''));
    this.bMcpCopy = mkBtn('Befehl kopieren', () => void this.copy(this.mcpCmd()));
    this.bInviteCreate = mkBtn('Einladung erstellen', () => void this.createInvite(), true);
    this.bLinkCopy = mkBtn('Link kopieren', () => void this.copy(this.link?.url ?? ''));
    this.bLinkClose = mkBtn('Schließen', () => { this.link = null; invalidate(); });

    this.aScope = [{ run: () => { this.scope = 'read'; invalidate(); } }, { run: () => { this.scope = 'write'; invalidate(); } }];
    this.aTheme = [
      { run: () => this.host.setTheme(null) },
      { run: () => this.host.setTheme('dark') },
      { run: () => this.host.setTheme('light') },
    ];
    this.aWidth = [{ run: () => this.host.setFullWidth(false) }, { run: () => this.host.setFullWidth(true) }];
    this.aMotion = [
      { run: () => this.setMotion('system') },
      { run: () => this.setMotion('reduce') },
      { run: () => this.setMotion('full') },
    ];
  }


  open(): void {
    this.fName.set(this.host.user().name);
    this.load(this.section);
  }

  close(): void {
    const c = this.onClose;
    this.onClose = null;
    this.host.input.blur();
    c?.();
    invalidate();
  }

  private setSection(id: Section): void {
    if (id === this.section) return;
    this.section = id;
    this.note = null;
    this.scroll.setY(0);
    this.load(id);
    invalidate();
  }

  private load(sec: Section): void {
    if (sec === 'tokens' && !this.tokens) void this.reloadTokens();
    else if (sec === 'admin' && !this.users) void this.reloadAdmin();
  }

  private fail(text: string): void {
    this.note = { text, err: true };
    invalidate();
  }

  /** Daten laden (Fehler landen als Hinweis, kein Busy-Zustand) */
  private async fetch(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.note = { text: apiErrorText(e), err: true };
    }
    invalidate();
  }

  /** Aktion ausführen (mit Busy-Zustand und Rückmeldung) */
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

  private async copy(s: string): Promise<void> {
    const ok = await copyText(s);
    this.host.toast(ok ? 'In die Zwischenablage kopiert' : 'Kopieren fehlgeschlagen', ok ? 'info' : 'error');
  }

  // ---------------------------------------------------------------- Konto

  private async saveName(): Promise<void> {
    const name = this.fName.value.trim();
    if (!name) { this.fail('Bitte gib einen Namen ein.'); return; }
    await this.run(async () => {
      const u = await this.host.api.updateAccount({ name });
      this.host.setUser(u);
      this.fName.set(u.name);
    }, 'Name gespeichert.');
  }

  private async changePassword(): Promise<void> {
    if (!this.fPwCur.value) { this.fail('Bitte gib das aktuelle Passwort ein.'); return; }
    const pe = passwordError(this.fPwNew.value, this.fPwNew2.value);
    if (pe) { this.fail(pe); return; }
    await this.run(async () => {
      await this.host.api.changePassword({ current: this.fPwCur.value, next: this.fPwNew.value });
      this.fPwCur.set('');
      this.fPwNew.set('');
      this.fPwNew2.set('');
    }, 'Passwort geändert. Andere Sitzungen wurden abgemeldet.');
  }

  // ---------------------------------------------------------------- Sicherheit

  private async startTotp(): Promise<void> {
    const pw = this.fTotpPw.value;
    if (!pw) { this.fail('Bitte gib dein Passwort ein.'); return; }
    await this.run(async () => {
      const res = await this.host.api.totpSetup(pw);
      let qr: QrCode | null = null;
      try { qr = encodeQr(res.otpauthUrl); } catch { qr = null; }
      this.totp = { secret: res.secret, hint: res.currentCode, qr };
      this.fTotpPw.set('');
      this.fTotpCode.set('');
    });
  }

  private async enableTotp(): Promise<void> {
    const code = this.fTotpCode.value.replace(/\s/g, '');
    if (code.length !== 6) { this.fail('Bitte gib den 6-stelligen Code aus der App ein.'); return; }
    await this.run(async () => {
      const res = await this.host.api.totpEnable(code);
      this.backup = res.backupCodes;
      this.totp = null;
      this.fTotpCode.set('');
      this.host.setUser({ ...this.host.user(), totpEnabled: true });
    });
  }

  private async disableTotp(): Promise<void> {
    if (!this.fDisPw.value || !this.fDisCode.value.trim()) { this.fail('Bitte Passwort und Code eingeben.'); return; }
    await this.run(async () => {
      await this.host.api.totpDisable({ password: this.fDisPw.value, code: this.fDisCode.value.trim() });
      this.host.setUser({ ...this.host.user(), totpEnabled: false });
      this.fDisPw.set('');
      this.fDisCode.set('');
    }, 'Zwei-Faktor-Authentifizierung deaktiviert.');
  }

  private backupText(): string {
    return 'knowdock – Backup-Codes\n\n' + (this.backup ?? []).join('\n') + '\n\nJeder Code kann nur einmal verwendet werden.\n';
  }

  // ---------------------------------------------------------------- API-Tokens

  private async reloadTokens(): Promise<void> {
    await this.fetch(async () => {
      const list = await this.host.api.tokens();
      this.tokens = list.map((t) => ({ t, del: mkBtn('Widerrufen', () => void this.revokeToken(t.id), false, true) }));
    });
  }

  private async createToken(): Promise<void> {
    const name = this.fTokenName.value.trim();
    if (!name) { this.fail('Bitte gib dem Token einen Namen.'); return; }
    await this.run(async () => {
      const t = await this.host.api.createToken({ name, scope: this.scope });
      this.newToken = t.token;
      this.fTokenName.set('');
      await this.reloadTokens();
    });
  }

  private async revokeToken(id: string): Promise<void> {
    await this.run(async () => {
      await this.host.api.deleteToken(id);
      await this.reloadTokens();
    }, 'Token widerrufen.');
  }

  private mcpCmd(): string {
    return `claude mcp add --transport http knowdock ${location.origin}/mcp --header "Authorization: Bearer ${this.newToken ?? '<token>'}"`;
  }

  // ---------------------------------------------------------------- Admin

  private async reloadAdmin(): Promise<void> {
    await this.fetch(async () => {
      const [users, invites] = await Promise.all([this.host.api.adminUsers(), this.host.api.adminInvites()]);
      const me = this.host.user().id;
      this.users = users.map((u) => ({
        u,
        self: u.id === me,
        reset: mkBtn('Reset-Link', () => void this.resetUser(u.id)),
        del: mkBtn('Löschen', () => this.confirmDelete(u), false, true),
      }));
      this.invites = invites.map((i) => ({
        i,
        copy: mkBtn('Kopieren', () => void this.copy(location.origin + '/invite/' + i.token)),
        del: mkBtn('Widerrufen', () => void this.deleteInvite(i.token), false, true),
      }));
    });
  }

  private async createInvite(): Promise<void> {
    const email = this.fInviteEmail.value.trim();
    await this.run(async () => {
      const inv = await this.host.api.adminCreateInvite(email || undefined);
      this.link = { title: 'Einladungslink (7 Tage gültig)', url: location.origin + inv.url };
      this.fInviteEmail.set('');
      await this.reloadAdmin();
    });
  }

  private async deleteInvite(token: string): Promise<void> {
    await this.run(async () => {
      await this.host.api.adminDeleteInvite(token);
      await this.reloadAdmin();
    }, 'Einladung widerrufen.');
  }

  private async resetUser(id: string): Promise<void> {
    await this.run(async () => {
      const res = await this.host.api.adminReset(id);
      this.link = { title: 'Reset-Link (24 Stunden gültig)', url: location.origin + res.url };
    });
  }

  private confirmDelete(u: User): void {
    this.host.confirm({
      title: 'Benutzer löschen',
      message: `„${u.name}“ (${u.email}) wird mit allen seinen Seiten gelöscht. Das lässt sich nicht rückgängig machen.`,
      confirm: 'Löschen',
      danger: true,
      onConfirm: () => void this.run(async () => {
        await this.host.api.adminDeleteUser(u.id);
        await this.reloadAdmin();
      }, 'Benutzer gelöscht.'),
    });
  }

  // ---------------------------------------------------------------- Darstellung

  private setMotion(p: MotionPref): void {
    setMotionPref(p);
    invalidate();
  }

  // ---------------------------------------------------------------- Zeichnen

  /** `r` ist der (ggf. skalierte) Renderer der Overlay-Animation */
  draw(r: Renderer, ui: UI, th: Theme, vw: number, vh: number): void {
    r.fillRect(0, 0, vw, vh, withAlpha(th.shadow, 0.45));
    ui.hit(0, 0, vw, vh, this, 'scrim');
    const compact = vw < 640;
    const w = Math.min(860, vw - (compact ? 16 : 32));
    const h = Math.min(600, vh - (compact ? 24 : 48));
    const x = Math.round((vw - w) / 2);
    const y = Math.round(Math.max(8, (vh - h) / 2 - 16));
    panel(r, th, x, y, w, h);
    ui.hit(x, y, w, h, this, 'panel');
    r.text('Einstellungen', x + 20, y + 29, fonts.h4, th.text);
    iconButton(r, th, 'close', x + w - 40, y + 10, ui.isHover(this, 'close'));
    ui.hit(x + w - 40, y + 10, 28, 28, this, 'close', 'pointer');
    r.fillRect(x, y + 48, w, 1, th.line);

    // Navigation
    const secs = this.host.user().isAdmin ? SECTIONS : SECTIONS.filter((s) => s.id !== 'admin');
    let cx = x;
    let cy = y + 49;
    let cw = w;
    let ch = h - 49;
    if (!compact) {
      const navW = 184;
      for (let i = 0; i < secs.length; i++) {
        const sy = y + 60 + i * 36;
        const on = secs[i].id === this.section;
        const hov = ui.isHover(this, secs[i].id);
        if (on || hov) r.fillRect(x, sy, navW, 36, on ? th.bgSelected : th.bgHover);
        if (on) r.fillRect(x, sy, 2, 36, th.accent);
        icon(r, secs[i].icon, x + 20, sy + 10, on ? th.text : th.textMuted);
        r.text(secs[i].label, x + 46, baseline(r, fonts.ui, sy, 36), fonts.ui, on ? th.text : th.textMuted);
        ui.hit(x, sy, navW, 36, this, secs[i].id, 'pointer');
      }
      r.fillRect(x + navW, y + 49, 1, h - 49, th.line);
      cx = x + navW + 1;
      cw = w - navW - 1;
    } else {
      // Tabs (umbruchend)
      let tx = x + 12;
      let ty = y + 56;
      for (const s of secs) {
        const tw = Math.ceil(r.measure(s.label, fonts.ui)) + 24;
        if (tx + tw > x + w - 12) {
          tx = x + 12;
          ty += 36;
        }
        const on = s.id === this.section;
        const hov = ui.isHover(this, s.id);
        r.fillRect(tx, ty, tw, 32, on ? th.bgSelected : hov ? th.bgHover : th.bgElevated);
        if (on) r.fillRect(tx, ty + 30, tw, 2, th.accent);
        r.strokeRect(tx, ty, tw, 32, on ? th.lineStrong : th.line, 1);
        r.text(s.label, tx + 12, baseline(r, fonts.ui, ty, 32), fonts.ui, on ? th.text : th.textMuted);
        ui.hit(tx, ty, tw, 32, this, s.id, 'pointer');
        tx += tw + 6;
      }
      const navH = ty + 40 - (y + 49);
      r.fillRect(x, y + 49 + navH, w, 1, th.line);
      cy = y + 50 + navH;
      ch = h - 50 - navH;
    }

    // Inhalt
    const pad = compact ? 16 : 24;
    const sec = SECTIONS.find((s) => s.id === this.section) ?? SECTIONS[0];
    r.text(sec.label, cx + pad, cy + 30, fontsX.uiLarge, th.text);
    if (this.busy) {
      const t = 'Bitte warten …';
      label(r, t, cx + cw - pad - labelWidth(r, t), cy + 30, th.textFaint);
    }
    const iy = cy + 44;
    const ih = Math.max(0, ch - 44 - 8);
    this.scroll.area(ui, cx, iy, cw, ih);
    ui.pushClip(cx, iy, cw, ih);
    const c = this.ctx;
    c.r = r;
    c.ui = ui;
    c.th = th;
    c.x = cx + pad;
    c.w = cw - pad * 2;
    c.y = iy + 6 - this.scroll.y;
    c.busy = this.busy;
    if (this.note) c.note(this.note.text, this.note.err);
    switch (this.section) {
      case 'account': this.drawAccount(c); break;
      case 'security': this.drawSecurity(c); break;
      case 'tokens': this.drawTokens(c); break;
      case 'admin': this.drawAdmin(c); break;
      case 'appearance': this.drawAppearance(c); break;
    }
    this.scroll.contentH = c.y - (iy - this.scroll.y) + 28;
    ui.popClip();
    this.scroll.bar(r, ui, th, cx + cw, iy, ih);
  }

  private drawAccount(c: Ctx): void {
    const u = this.host.user();
    c.head('Profil');
    c.field('Name', this.fName);
    c.kv('E-Mail', u.email);
    c.kv('Rolle', u.isAdmin ? 'Administrator' : 'Mitglied');
    c.kv('Konto erstellt', date(u.created));
    c.gap(4);
    c.buttons(this.bName);
    c.gap(12);
    c.head('Passwort ändern');
    c.field('Aktuelles Passwort', this.fPwCur);
    c.field('Neues Passwort', this.fPwNew);
    c.meter(this.fPwNew.value);
    c.field('Neues Passwort wiederholen', this.fPwNew2);
    c.buttons(this.bPw);
    c.gap(12);
    c.head('Sitzung');
    c.buttons(this.bLogout);
  }

  private drawSecurity(c: Ctx): void {
    const u = this.host.user();
    c.head('Zwei-Faktor-Authentifizierung');
    if (this.backup) {
      c.text('Bewahre diese Backup-Codes sicher auf. Jeder Code kann nur einmal verwendet werden – sie ersetzen den Code aus der Authenticator-App, wenn du keinen Zugriff mehr darauf hast.');
      const codes = this.backup;
      const cols = c.w >= 360 ? 2 : 1;
      const rowsN = Math.ceil(codes.length / cols);
      const cw = Math.floor((c.w - (cols - 1) * 12) / cols);
      for (let i = 0; i < codes.length; i++) {
        const col = Math.floor(i / rowsN);
        const row = i % rowsN;
        const x = c.x + col * (cw + 12);
        const y = c.y + row * 24;
        c.r.fillRect(x, y, cw, 22, c.th.bg);
        c.r.strokeRect(x, y, cw, 22, c.th.line, 1);
        c.r.text(codes[i], x + 10, baseline(c.r, fontsX.codeSmall, y, 22), fontsX.codeSmall, c.th.text);
      }
      c.y += rowsN * 24 + 12;
      c.buttons(this.bBackupCopy, this.bBackupDl, this.bBackupDone);
      return;
    }
    if (this.totp) {
      c.text('Scanne den QR-Code mit einer Authenticator-App (z.B. 1Password, Authy, Google Authenticator) oder tippe das Secret ab.');
      const qr = this.totp.qr;
      if (qr) c.qr(qr, Math.max(2, Math.min(5, Math.floor(208 / (qr.size + 8)))));
      c.head('Secret zum Abtippen');
      c.code(this.totp.secret.replace(/(.{4})(?=.)/g, '$1 '));
      if (this.totp.hint) c.text('Test-Code (nur im Mock): ' + this.totp.hint, c.th.textFaint);
      c.field('Code aus der App', this.fTotpCode);
      c.buttons(this.bTotpEnable, this.bTotpCancel);
      return;
    }
    if (u.totpEnabled) {
      c.text('Zwei-Faktor-Authentifizierung ist aktiv. Beim Anmelden wird zusätzlich ein Code aus deiner Authenticator-App abgefragt.');
      c.gap(8);
      c.head('2FA deaktivieren');
      c.field('Passwort', this.fDisPw);
      c.field('Code oder Backup-Code', this.fDisCode);
      c.buttons(this.bTotpDisable);
    } else {
      c.text('Schütze dein Konto mit einem zweiten Faktor: Beim Anmelden wird zusätzlich ein 6-stelliger Code aus einer Authenticator-App abgefragt (TOTP).');
      c.field('Passwort zur Bestätigung', this.fTotpPw);
      c.buttons(this.bTotpStart);
    }
  }

  private drawTokens(c: Ctx): void {
    c.head('Neuer Token');
    c.field('Name', this.fTokenName);
    c.seg(['Lesen', 'Schreiben'], this.scope === 'read' ? 0 : 1, this.aScope);
    c.text(this.scope === 'read' ? 'Nur lesender Zugriff: Seiten abrufen und suchen, lesende MCP-Tools.' : 'Lese- und Schreibzugriff: Seiten anlegen, ändern, verschieben und löschen.');
    c.buttons(this.bTokenCreate);
    if (this.newToken) {
      c.gap(8);
      c.head('Token – wird nur einmal angezeigt');
      c.code(this.newToken);
      c.buttons(this.bTokenCopy);
    }
    c.gap(12);
    c.head('Vorhandene Tokens');
    if (!this.tokens) c.text('Lädt …', c.th.textFaint);
    else if (!this.tokens.length) c.text('Noch keine Tokens.', c.th.textFaint);
    else {
      for (const it of this.tokens) {
        const used = it.t.lastUsed ? `zuletzt benutzt ${date(it.t.lastUsed)}` : 'noch nie benutzt';
        c.row(it.t.name, `${it.t.scope === 'read' ? 'Lesen' : 'Schreiben'} · erstellt ${date(it.t.created)} · ${used}`, [it.del]);
      }
    }
    c.gap(12);
    c.head('MCP-Schnellanleitung');
    c.text('So verbindest du einen AI-Agenten (z.B. Claude) über das Model Context Protocol mit knowdock:');
    c.code(this.mcpCmd());
    c.buttons(this.bMcpCopy);
  }

  private drawAdmin(c: Ctx): void {
    c.head('Benutzer');
    if (!this.users) c.text('Lädt …', c.th.textFaint);
    else {
      for (const it of this.users) {
        const badges = [it.u.isAdmin ? 'Admin' : '', it.u.totpEnabled ? '2FA' : ''].filter(Boolean).join(' · ');
        const sub = `${it.u.email} · ${badges ? badges + ' · ' : ''}seit ${date(it.u.created)}`;
        c.row(it.u.name + (it.self ? ' (du)' : ''), sub, it.self ? [] : [it.reset, it.del]);
      }
    }
    if (this.link) {
      c.gap(8);
      c.head(this.link.title);
      c.code(this.link.url);
      c.buttons(this.bLinkCopy, this.bLinkClose);
    }
    c.gap(12);
    c.head('Einladungen');
    c.text('Registrierung ist nur per Einladung möglich. Der Link ist 7 Tage gültig und einmalig einlösbar.');
    c.field('E-Mail (optional)', this.fInviteEmail);
    c.buttons(this.bInviteCreate);
    if (this.invites && this.invites.length) {
      c.gap(4);
      for (const it of this.invites) c.row(it.i.email || 'Offene Einladung', `gültig bis ${date(it.i.expires)}`, [it.copy, it.del]);
    } else if (this.invites) c.text('Keine offenen Einladungen.', c.th.textFaint);
  }

  private drawAppearance(c: Ctx): void {
    const tp = this.host.themePref();
    c.head('Design');
    c.seg(['System', 'Dunkel', 'Hell'], tp === 'dark' ? 1 : tp === 'light' ? 2 : 0, this.aTheme);
    c.gap(8);
    c.head('Inhaltsbreite');
    c.seg(['Normal', 'Voll'], this.host.fullWidth() ? 1 : 0, this.aWidth);
    c.text('Normal: 900 px Textbreite. Voll: Text über die ganze Fensterbreite. Shortcut: Strg+Shift+F.');
    c.gap(8);
    c.head('Bewegung');
    const mp = motionPref();
    c.seg(['System', 'Reduziert', 'Vollständig'], mp === 'reduce' ? 1 : mp === 'full' ? 2 : 0, this.aMotion);
    c.text('Reduziert schaltet Animationen und weiches Scrollen ab. „System“ folgt der Einstellung „Bewegung reduzieren“ des Betriebssystems.');
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type === 'wheel') return false; // ScrollView
    if (e.type === 'move') return false; // Touch-Geste an den Scroll-Container übergeben
    if (e.type !== 'click') return true;
    if (arg === 'scrim' || arg === 'close') {
      this.close();
      return true;
    }
    if (typeof arg === 'string') {
      this.setSection(arg as Section);
      return true;
    }
    if (arg && typeof arg === 'object' && 'run' in (arg as object)) (arg as Act).run();
    return true;
  }
}
