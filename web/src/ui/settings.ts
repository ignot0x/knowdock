/**
 * Settings (canvas overlay): account, security (2FA with QR code and backup codes), API tokens
 * (incl. MCP quick guide), admin (users, invites, reset links) and appearance.
 */
import type { ApiToken, Renderer, User } from '../contracts';
import { apiErrorText, type Api, type Invite, type Scope } from '../core/api';
import { invalidate } from '../core/scheduler';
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
import { ZOOM_STEPS } from './zoom';

export interface SettingsHost {
  r: Renderer;
  ui: UI;
  input: Input;
  api: Api;
  user(): User;
  setUser(u: User): void;
  toast(msg: string, kind?: 'info' | 'error'): void;
  /** null = system setting */
  themePref(): 'dark' | 'light' | null;
  setTheme(pref: 'dark' | 'light' | null): void;
  fullWidth(): boolean;
  setFullWidth(on: boolean): void;
  /** Interface zoom factor (one of ZOOM_STEPS) */
  uiZoom(): number;
  setUiZoom(z: number): void;
  logout(): void;
  confirm(o: { title: string; message: string; confirm: string; danger?: boolean; onConfirm: () => void }): void;
}

type Section = 'account' | 'security' | 'tokens' | 'admin' | 'appearance';

const SECTIONS: { id: Section; label: string; icon: IconName }[] = [
  { id: 'account', label: 'Account', icon: 'user' },
  { id: 'security', label: 'Security', icon: 'lock' },
  { id: 'tokens', label: 'API tokens', icon: 'key' },
  { id: 'admin', label: 'Admin', icon: 'shield' },
  { id: 'appearance', label: 'Appearance', icon: 'theme' },
];

const date = (t: number): string => new Date(t).toLocaleDateString('en-US');

export class SettingsView implements Handler {
  onClose: (() => void) | null = null;
  private section: Section = 'account';
  private scroll = new ScrollView();
  private note: { text: string; err: boolean } | null = null;
  private busy = false;
  private ctx = new Ctx(this);

  // fields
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

  // data
  private scope: Scope = 'read';
  private tokens: { t: ApiToken; del: Btn }[] | null = null;
  private newToken: string | null = null;
  private users: { u: User; self: boolean; reset: Btn; del: Btn }[] | null = null;
  private invites: { i: Invite; copy: Btn; del: Btn }[] | null = null;
  private link: { title: string; url: string } | null = null;
  private totp: { secret: string; hint?: string; qr: QrCode | null } | null = null;
  private backup: string[] | null = null;

  // actions (stable objects for hover/pressed)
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
  private aZoom: Act[];

  constructor(private host: SettingsHost) {
    const { r, input } = host;
    const mk = (placeholder: string, mask = false, onSubmit?: () => void, maxLength?: number): TextField =>
      new TextField(r, input, { font: fonts.ui, placeholder, mask, maxLength, onSubmit });
    this.fName = mk('Name', false, () => void this.saveName(), 200);
    this.fPwCur = mk('Current password', true, () => void this.changePassword());
    this.fPwNew = mk('New password', true, () => void this.changePassword());
    this.fPwNew2 = mk('Repeat password', true, () => void this.changePassword());
    this.fTotpPw = mk('Password', true, () => void this.startTotp());
    this.fTotpCode = mk('6-digit code', false, () => void this.enableTotp(), 6);
    this.fDisPw = mk('Password', true, () => void this.disableTotp());
    this.fDisCode = mk('Code or backup code', false, () => void this.disableTotp());
    this.fTokenName = mk('e.g. Claude Desktop', false, () => void this.createToken(), 100);
    this.fInviteEmail = mk('empty = anyone with the link', false, () => void this.createInvite());

    this.bName = mkBtn('Save', () => void this.saveName(), true);
    this.bLogout = mkBtn('Log out', () => this.host.logout(), false, true);
    this.bPw = mkBtn('Change password', () => void this.changePassword(), true);
    this.bTotpStart = mkBtn('Set up 2FA', () => void this.startTotp(), true);
    this.bTotpEnable = mkBtn('Enable', () => void this.enableTotp(), true);
    this.bTotpCancel = mkBtn('Cancel', () => { this.totp = null; this.note = null; invalidate(); });
    this.bTotpDisable = mkBtn('Disable 2FA', () => void this.disableTotp(), false, true);
    this.bBackupCopy = mkBtn('Copy', () => void this.copy(this.backupText()));
    this.bBackupDl = mkBtn('Download', () => downloadText('knowdock-backup-codes.txt', this.backupText()));
    this.bBackupDone = mkBtn('Done', () => { this.backup = null; invalidate(); }, true);
    this.bTokenCreate = mkBtn('Create token', () => void this.createToken(), true);
    this.bTokenCopy = mkBtn('Copy', () => void this.copy(this.newToken ?? ''));
    this.bMcpCopy = mkBtn('Copy command', () => void this.copy(this.mcpCmd()));
    this.bInviteCreate = mkBtn('Create invite', () => void this.createInvite(), true);
    this.bLinkCopy = mkBtn('Copy link', () => void this.copy(this.link?.url ?? ''));
    this.bLinkClose = mkBtn('Close', () => { this.link = null; invalidate(); });

    this.aScope = [{ run: () => { this.scope = 'read'; invalidate(); } }, { run: () => { this.scope = 'write'; invalidate(); } }];
    this.aTheme = [
      { run: () => this.host.setTheme(null) },
      { run: () => this.host.setTheme('dark') },
      { run: () => this.host.setTheme('light') },
    ];
    this.aWidth = [{ run: () => this.host.setFullWidth(false) }, { run: () => this.host.setFullWidth(true) }];
    this.aZoom = ZOOM_STEPS.map((z) => ({ run: () => this.host.setUiZoom(z) }));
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

  /** Load data (errors end up as a notice, no busy state) */
  private async fetch(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.note = { text: apiErrorText(e), err: true };
    }
    invalidate();
  }

  /** Run an action (with busy state and feedback) */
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
    this.host.toast(ok ? 'Copied to clipboard' : 'Copy failed', ok ? 'info' : 'error');
  }

  // ---------------------------------------------------------------- Account

  private async saveName(): Promise<void> {
    const name = this.fName.value.trim();
    if (!name) { this.fail('Please enter a name.'); return; }
    await this.run(async () => {
      const u = await this.host.api.updateAccount({ name });
      this.host.setUser(u);
      this.fName.set(u.name);
    }, 'Name saved.');
  }

  private async changePassword(): Promise<void> {
    if (!this.fPwCur.value) { this.fail('Please enter the current password.'); return; }
    const pe = passwordError(this.fPwNew.value, this.fPwNew2.value);
    if (pe) { this.fail(pe); return; }
    await this.run(async () => {
      await this.host.api.changePassword({ current: this.fPwCur.value, next: this.fPwNew.value });
      this.fPwCur.set('');
      this.fPwNew.set('');
      this.fPwNew2.set('');
    }, 'Password changed. Other sessions have been logged out.');
  }

  // ---------------------------------------------------------------- Security

  private async startTotp(): Promise<void> {
    const pw = this.fTotpPw.value;
    if (!pw) { this.fail('Please enter your password.'); return; }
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
    if (code.length !== 6) { this.fail('Please enter the 6-digit code from the app.'); return; }
    await this.run(async () => {
      const res = await this.host.api.totpEnable(code);
      this.backup = res.backupCodes;
      this.totp = null;
      this.fTotpCode.set('');
      this.host.setUser({ ...this.host.user(), totpEnabled: true });
    });
  }

  private async disableTotp(): Promise<void> {
    if (!this.fDisPw.value || !this.fDisCode.value.trim()) { this.fail('Please enter password and code.'); return; }
    await this.run(async () => {
      await this.host.api.totpDisable({ password: this.fDisPw.value, code: this.fDisCode.value.trim() });
      this.host.setUser({ ...this.host.user(), totpEnabled: false });
      this.fDisPw.set('');
      this.fDisCode.set('');
    }, 'Two-factor authentication disabled.');
  }

  private backupText(): string {
    return 'knowdock – backup codes\n\n' + (this.backup ?? []).join('\n') + '\n\nEach code can only be used once.\n';
  }

  // ---------------------------------------------------------------- API tokens

  private async reloadTokens(): Promise<void> {
    await this.fetch(async () => {
      const list = await this.host.api.tokens();
      this.tokens = list.map((t) => ({ t, del: mkBtn('Revoke', () => void this.revokeToken(t.id), false, true) }));
    });
  }

  private async createToken(): Promise<void> {
    const name = this.fTokenName.value.trim();
    if (!name) { this.fail('Please give the token a name.'); return; }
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
    }, 'Token revoked.');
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
        reset: mkBtn('Reset link', () => void this.resetUser(u.id)),
        del: mkBtn('Delete', () => this.confirmDelete(u), false, true),
      }));
      this.invites = invites.map((i) => ({
        i,
        copy: mkBtn('Copy', () => void this.copy(location.origin + '/invite/' + i.token)),
        del: mkBtn('Revoke', () => void this.deleteInvite(i.token), false, true),
      }));
    });
  }

  private async createInvite(): Promise<void> {
    const email = this.fInviteEmail.value.trim();
    await this.run(async () => {
      const inv = await this.host.api.adminCreateInvite(email || undefined);
      this.link = { title: 'Invite link (valid for 7 days)', url: location.origin + inv.url };
      this.fInviteEmail.set('');
      await this.reloadAdmin();
    });
  }

  private async deleteInvite(token: string): Promise<void> {
    await this.run(async () => {
      await this.host.api.adminDeleteInvite(token);
      await this.reloadAdmin();
    }, 'Invite revoked.');
  }

  private async resetUser(id: string): Promise<void> {
    await this.run(async () => {
      const res = await this.host.api.adminReset(id);
      this.link = { title: 'Reset link (valid for 24 hours)', url: location.origin + res.url };
    });
  }

  private confirmDelete(u: User): void {
    this.host.confirm({
      title: 'Delete user',
      message: `“${u.name}” (${u.email}) will be deleted together with all of their pages. This cannot be undone.`,
      confirm: 'Delete',
      danger: true,
      onConfirm: () => void this.run(async () => {
        await this.host.api.adminDeleteUser(u.id);
        await this.reloadAdmin();
      }, 'User deleted.'),
    });
  }

  // ---------------------------------------------------------------- Drawing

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
    r.text('Settings', x + 20, y + 29, fonts.h4, th.text);
    iconButton(r, th, 'close', x + w - 40, y + 10, ui.isHover(this, 'close'));
    ui.hit(x + w - 40, y + 10, 28, 28, this, 'close', 'pointer');
    r.fillRect(x, y + 48, w, 1, th.line);

    // navigation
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
      // tabs (wrapping)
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

    // content
    const pad = compact ? 16 : 24;
    const sec = SECTIONS.find((s) => s.id === this.section) ?? SECTIONS[0];
    r.text(sec.label, cx + pad, cy + 30, fontsX.uiLarge, th.text);
    if (this.busy) {
      const t = 'Please wait…';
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
    c.head('Profile');
    c.field('Name', this.fName);
    c.kv('Email', u.email);
    c.kv('Role', u.isAdmin ? 'Administrator' : 'Member');
    c.kv('Account created', date(u.created));
    c.gap(4);
    c.buttons(this.bName);
    c.gap(12);
    c.head('Change password');
    c.field('Current password', this.fPwCur);
    c.field('New password', this.fPwNew);
    c.meter(this.fPwNew.value);
    c.field('Repeat new password', this.fPwNew2);
    c.buttons(this.bPw);
    c.gap(12);
    c.head('Session');
    c.buttons(this.bLogout);
  }

  private drawSecurity(c: Ctx): void {
    const u = this.host.user();
    c.head('Two-factor authentication');
    if (this.backup) {
      c.text('Keep these backup codes somewhere safe. Each code can only be used once – they replace the code from the authenticator app if you no longer have access to it.');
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
      c.text('Scan the QR code with an authenticator app (e.g. 1Password, Authy, Google Authenticator) or type in the secret.');
      const qr = this.totp.qr;
      if (qr) c.qr(qr, Math.max(2, Math.min(5, Math.floor(208 / (qr.size + 8)))));
      c.head('Secret for manual entry');
      c.code(this.totp.secret.replace(/(.{4})(?=.)/g, '$1 '));
      if (this.totp.hint) c.text('Test code (mock only): ' + this.totp.hint, c.th.textFaint);
      c.field('Code from the app', this.fTotpCode);
      c.buttons(this.bTotpEnable, this.bTotpCancel);
      return;
    }
    if (u.totpEnabled) {
      c.text('Two-factor authentication is enabled. When logging in, you will also be asked for a code from your authenticator app.');
      c.gap(8);
      c.head('Disable 2FA');
      c.field('Password', this.fDisPw);
      c.field('Code or backup code', this.fDisCode);
      c.buttons(this.bTotpDisable);
    } else {
      c.text('Protect your account with a second factor: when logging in, you will also be asked for a 6-digit code from an authenticator app (TOTP).');
      c.field('Password to confirm', this.fTotpPw);
      c.buttons(this.bTotpStart);
    }
  }

  private drawTokens(c: Ctx): void {
    c.head('New token');
    c.field('Name', this.fTokenName);
    c.seg(['Read', 'Write'], this.scope === 'read' ? 0 : 1, this.aScope);
    c.text(this.scope === 'read' ? 'Read-only access: fetch and search pages, read-only MCP tools.' : 'Read and write access: create, edit, move and delete pages.');
    c.buttons(this.bTokenCreate);
    if (this.newToken) {
      c.gap(8);
      c.head('Token – shown only once');
      c.code(this.newToken);
      c.buttons(this.bTokenCopy);
    }
    c.gap(12);
    c.head('Existing tokens');
    if (!this.tokens) c.text('Loading…', c.th.textFaint);
    else if (!this.tokens.length) c.text('No tokens yet.', c.th.textFaint);
    else {
      for (const it of this.tokens) {
        const used = it.t.lastUsed ? `last used ${date(it.t.lastUsed)}` : 'never used';
        c.row(it.t.name, `${it.t.scope === 'read' ? 'Read' : 'Write'} · created ${date(it.t.created)} · ${used}`, [it.del]);
      }
    }
    c.gap(12);
    c.head('MCP quick guide');
    c.text('How to connect an AI agent (e.g. Claude) to knowdock via the Model Context Protocol:');
    c.code(this.mcpCmd());
    c.buttons(this.bMcpCopy);
  }

  private drawAdmin(c: Ctx): void {
    c.head('Users');
    if (!this.users) c.text('Loading…', c.th.textFaint);
    else {
      for (const it of this.users) {
        const badges = [it.u.isAdmin ? 'Admin' : '', it.u.totpEnabled ? '2FA' : ''].filter(Boolean).join(' · ');
        const sub = `${it.u.email} · ${badges ? badges + ' · ' : ''}since ${date(it.u.created)}`;
        c.row(it.u.name + (it.self ? ' (you)' : ''), sub, it.self ? [] : [it.reset, it.del]);
      }
    }
    if (this.link) {
      c.gap(8);
      c.head(this.link.title);
      c.code(this.link.url);
      c.buttons(this.bLinkCopy, this.bLinkClose);
    }
    c.gap(12);
    c.head('Invites');
    c.text('Registration is by invite only. The link is valid for 7 days and can be used once.');
    c.field('Email (optional)', this.fInviteEmail);
    c.buttons(this.bInviteCreate);
    if (this.invites && this.invites.length) {
      c.gap(4);
      for (const it of this.invites) c.row(it.i.email || 'Open invite', `valid until ${date(it.i.expires)}`, [it.copy, it.del]);
    } else if (this.invites) c.text('No open invites.', c.th.textFaint);
  }

  private drawAppearance(c: Ctx): void {
    const tp = this.host.themePref();
    c.head('Theme');
    c.seg(['System', 'Dark', 'Light'], tp === 'dark' ? 1 : tp === 'light' ? 2 : 0, this.aTheme);
    c.gap(8);
    c.head('Content width');
    c.seg(['Normal', 'Full'], this.host.fullWidth() ? 1 : 0, this.aWidth);
    c.text('Normal: 900 px text width. Full: text spans the whole window width. Shortcut: Ctrl+Shift+F.');
    c.gap(8);
    c.head('Interface size');
    c.seg(ZOOM_STEPS.map((z) => `${Math.round(z * 100)} %`), Math.max(0, ZOOM_STEPS.indexOf(this.host.uiZoom() as (typeof ZOOM_STEPS)[number])), this.aZoom);
    c.text('Scales the whole interface, like browser zoom. Saved on this device.');
  }

  ev(e: UIEvent, arg: unknown): boolean {
    if (e.type === 'wheel') return false; // ScrollView
    if (e.type === 'move') return false; // hand the touch gesture to the scroll container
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
