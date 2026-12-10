import { describe, expect, it } from 'vitest';
import type { ServerEvent } from '../../contracts';
import { ApiError, ConflictError } from '../api';
import { MockApi } from '../mock';

let seq = 0;

/** Mock ohne Latenz und ohne localStorage (läuft in Node rein im Speicher) */
function mk(): MockApi {
  const m = new MockApi('kd-mock-test-' + seq++, { reset: true });
  (m as unknown as { latency: number }).latency = 0;
  return m;
}

const ANNA = { email: 'Anna@Example.com', name: 'Anna', password: 'anna-passwort-1' };
const BOB = { email: 'bob@example.com', name: 'Bob', password: 'bob-passwort-1' };

async function withBob<T>(m: MockApi, fn: () => Promise<T>): Promise<T> {
  await m.logout();
  await m.login({ email: BOB.email, password: BOB.password });
  return fn();
}

async function withAnna<T>(m: MockApi, fn: () => Promise<T>): Promise<T> {
  await m.logout();
  await m.login({ email: ANNA.email, password: ANNA.password });
  return fn();
}

describe('Mock: Konto', () => {
  it('Ersteinrichtung legt den ersten Benutzer als Admin an', async () => {
    const m = mk();
    expect(await m.me()).toEqual({ setup: true, user: null });
    const u = await m.setup(ANNA);
    expect(u.isAdmin).toBe(true);
    expect(u.email).toBe('anna@example.com');
    expect(u.totpEnabled).toBe(false);
    const me = await m.me();
    expect(me.setup).toBe(false);
    expect(me.user?.id).toBe(u.id);
    const tree = await m.tree();
    expect(tree.pages.length).toBeGreaterThan(3);
    expect(tree.sharedRoots).toEqual([]);
    await expect(m.setup({ email: 'b@x.de', name: 'B', password: 'noch-ein-passwort' })).rejects.toMatchObject({ status: 409 });
  });

  it('Einladung ist einmalig, die E-Mail muss passen', async () => {
    const m = mk();
    await m.setup(ANNA);
    const inv = await m.adminCreateInvite(BOB.email);
    expect(inv.url).toBe('/invite/' + inv.token);
    expect((await m.invite(inv.token)).email).toBe(BOB.email);
    await expect(m.register({ token: inv.token, email: 'fremd@example.com', name: 'F', password: 'fremdes-passwort' })).rejects.toMatchObject({ status: 400 });
    const bob = await m.register({ token: inv.token, email: 'BOB@example.com', name: BOB.name, password: BOB.password });
    expect(bob.isAdmin).toBe(false);
    expect((await m.me()).user?.id).toBe(bob.id);
    await expect(m.invite(inv.token)).rejects.toMatchObject({ status: 404 });
    await expect(m.invite('gibtsnicht')).rejects.toMatchObject({ status: 404 });
    expect(await withAnna(m, () => m.adminInvites())).toEqual([]);
  });

  it('Login verrät nicht, ob eine E-Mail existiert', async () => {
    const m = mk();
    await m.setup(ANNA);
    await m.logout();
    expect((await m.me()).user).toBeNull();
    const a = await m.login({ email: ANNA.email, password: 'falsch-falsch' }).catch((e: unknown) => e);
    const b = await m.login({ email: 'gibtsnicht@example.com', password: 'falsch-falsch' }).catch((e: unknown) => e);
    expect(a).toBeInstanceOf(ApiError);
    expect(b).toBeInstanceOf(ApiError);
    expect((a as ApiError).code).toBe('invalid_credentials');
    expect((b as ApiError).code).toBe('invalid_credentials');
    const ok = await m.login({ email: 'ANNA@example.com', password: ANNA.password });
    expect(ok.user?.name).toBe('Anna');
  });

  it('schwache Passwörter werden abgelehnt', async () => {
    const m = mk();
    await expect(m.setup({ email: 'a@b.de', name: 'A', password: 'passwort123' })).rejects.toMatchObject({ code: 'weak_password' });
    await expect(m.setup({ email: 'a@b.de', name: 'A', password: 'kurz' })).rejects.toMatchObject({ code: 'weak_password' });
  });

  it('Passwort ändern und Konto umbenennen', async () => {
    const m = mk();
    const u = await m.setup(ANNA);
    await expect(m.changePassword({ current: 'falsch', next: 'neues-passwort-1' })).rejects.toMatchObject({ status: 401 });
    await m.changePassword({ current: ANNA.password, next: 'neues-passwort-1' });
    const renamed = await m.updateAccount({ name: 'Anna B.' });
    expect(renamed.name).toBe('Anna B.');
    await m.logout();
    expect((await m.login({ email: u.email, password: 'neues-passwort-1' })).user?.name).toBe('Anna B.');
  });

  it('ohne Anmeldung: 401', async () => {
    const m = mk();
    await m.setup(ANNA);
    await m.logout();
    await expect(m.tree()).rejects.toMatchObject({ status: 401 });
    await expect(m.tokens()).rejects.toMatchObject({ status: 401 });
  });
});

describe('Mock: 2FA', () => {
  it('TOTP einrichten, Login mit Code und Backup-Code, deaktivieren', async () => {
    const m = mk();
    const u = await m.setup(ANNA);
    const s = await m.totpSetup(ANNA.password);
    expect(s.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(s.otpauthUrl).toContain('otpauth://totp/knowdock:anna%40example.com?secret=' + s.secret);
    expect(s.currentCode).toMatch(/^\d{6}$/);
    await expect(m.totpEnable('000000')).rejects.toMatchObject({ code: 'invalid_code' });
    const en = await m.totpEnable(s.currentCode!);
    expect(en.backupCodes).toHaveLength(10);
    expect((await m.me()).user?.totpEnabled).toBe(true);

    await m.logout();
    const r = await m.login({ email: u.email, password: ANNA.password });
    expect(r.totpRequired).toBe(true);
    expect(r.user).toBeUndefined();
    await expect(m.loginTotp({ ticket: r.ticket!, code: '000000' })).rejects.toMatchObject({ status: 401 });
    const code = en.backupCodes[0];
    expect((await m.loginTotp({ ticket: r.ticket!, code })).user.id).toBe(u.id);

    // Backup-Code ist einmalig
    await m.logout();
    const r2 = await m.login({ email: u.email, password: ANNA.password });
    await expect(m.loginTotp({ ticket: r2.ticket!, code })).rejects.toMatchObject({ status: 401 });
    const r3 = await m.login({ email: u.email, password: ANNA.password });
    expect((await m.loginTotp({ ticket: r3.ticket!, code: en.backupCodes[2] })).user.id).toBe(u.id);

    await expect(m.totpDisable({ password: 'falsch', code: en.backupCodes[1] })).rejects.toMatchObject({ status: 401 });
    await m.totpDisable({ password: ANNA.password, code: en.backupCodes[1] });
    expect((await m.me()).user?.totpEnabled).toBe(false);
  });
});

describe('Mock: Teilen', () => {
  it('Baum, Rollen, Freigaben und Zugriffsregeln', async () => {
    const m = mk();
    const anna = await m.setup(ANNA);
    const inv = await m.adminCreateInvite();
    const bob = await m.register({ token: inv.token, email: BOB.email, name: BOB.name, password: BOB.password });
    expect((await m.tree()).pages).toEqual([]);

    const events: ServerEvent[] = [];
    m.events((e) => events.push(e), () => undefined);
    const { proj, roadmap, welcome } = await withAnna(m, async () => {
      const pages = (await m.tree()).pages;
      return {
        proj: pages.find((p) => p.title === 'Projekte')!,
        roadmap: pages.find((p) => p.title === 'Roadmap')!,
        welcome: pages.find((p) => p.title === 'Willkommen')!,
      };
    });
    expect(proj.shared).toBe(false);
    expect(await m.shares(proj.id)).toEqual([]);
    const shares = await m.setShare(proj.id, { email: BOB.email, role: 'edit' });
    expect(shares).toEqual([{ userId: bob.id, email: BOB.email, name: 'Bob', role: 'edit' }]);
    await expect(m.setShare(proj.id, { email: 'gibtsnicht@example.com', role: 'read' })).rejects.toMatchObject({ status: 404, code: 'user_not_found' });
    await expect(m.setShare(proj.id, { email: anna.email, role: 'read' })).rejects.toMatchObject({ status: 400 });
    expect((await m.tree()).pages.find((p) => p.id === proj.id)?.shared).toBe(true);
    expect((await m.tree()).pages.find((p) => p.id === roadmap.id)?.shared).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(events.some((e) => e.type === 'access')).toBe(true);

    // Bob sieht den geteilten Teilbaum, sonst nichts
    await withBob(m, async () => {
      const tree = await m.tree();
      expect(tree.sharedRoots).toEqual([{ id: proj.id, role: 'edit', ownerName: 'Anna' }]);
      const bp = tree.pages.find((p) => p.id === proj.id)!;
      expect(bp.role).toBe('edit');
      expect(bp.parentId).toBeNull();
      expect(bp.ownerId).toBe(anna.id);
      const br = tree.pages.find((p) => p.id === roadmap.id)!;
      expect(br.role).toBe('edit');
      expect(br.parentId).toBe(proj.id);
      expect(tree.pages.some((p) => p.id === welcome.id)).toBe(false);
      await expect(m.getPage(welcome.id)).rejects.toMatchObject({ status: 404 });
      expect((await m.search('Willkommen')).some((x) => x.id === welcome.id)).toBe(false);

      // bearbeiten erlaubt, teilen und Wurzel löschen nicht
      const page = await m.getPage(proj.id);
      const upd = await m.updatePage(proj.id, { rev: page.rev, content: '# Geändert von Bob' });
      expect(upd.rev).toBe(page.rev + 1);
      expect(upd.updatedBy).toBe('Bob');
      await expect(m.updatePage(proj.id, { rev: page.rev, content: 'veraltet' })).rejects.toBeInstanceOf(ConflictError);
      await expect(m.shares(proj.id)).rejects.toMatchObject({ status: 403 });
      await expect(m.deletePage(proj.id)).rejects.toMatchObject({ status: 403 });
      await expect(m.movePage(proj.id, { parentId: null })).rejects.toMatchObject({ status: 403 });

      // Unterseite anlegen (Owner bleibt Anna), innerhalb des Teilbaums verschieben
      const sub = await m.createPage({ parentId: proj.id, title: 'Von Bob' });
      expect(sub.ownerId).toBe(anna.id);
      expect(sub.role).toBe('edit');
      await expect(m.movePage(sub.id, { parentId: null })).rejects.toMatchObject({ status: 403 });
      const moved = await m.movePage(sub.id, { parentId: roadmap.id });
      expect(moved.parentId).toBe(roadmap.id);
      expect(await m.deletePage(sub.id)).toBeUndefined();
    });

    // Rolle auf „nur lesen“ ändern
    await withAnna(m, () => m.setShare(proj.id, { email: BOB.email, role: 'read' }));
    await withBob(m, async () => {
      const tree = await m.tree();
      expect(tree.sharedRoots[0].role).toBe('read');
      const p2 = await m.getPage(proj.id);
      await expect(m.updatePage(proj.id, { rev: p2.rev, content: 'x' })).rejects.toMatchObject({ status: 403 });
      await expect(m.createPage({ parentId: proj.id, title: 'Nein' })).rejects.toMatchObject({ status: 403 });
    });

    // Freigabe entfernen → kein Zugriff mehr
    await withAnna(m, () => m.removeShare(proj.id, bob.id));
    await withBob(m, async () => {
      expect((await m.tree()).pages).toEqual([]);
      await expect(m.getPage(proj.id)).rejects.toMatchObject({ status: 404 });
    });
  });

  it('Papierkorb und Wiederherstellen gelten nur für eigene Seiten', async () => {
    const m = mk();
    await m.setup(ANNA);
    const inv = await m.adminCreateInvite();
    await m.register({ token: inv.token, email: BOB.email, name: BOB.name, password: BOB.password });
    const own = await m.createPage({ title: 'Bobs Seite' });
    const annaPage = await withAnna(m, async () => (await m.tree()).pages.find((p) => p.title === 'Willkommen')!);
    await withBob(m, async () => {
      await m.deletePage(own.id);
      const trash = await m.trash();
      expect(trash.map((p) => p.id)).toEqual([own.id]);
      await expect(m.purge(annaPage.id)).rejects.toMatchObject({ status: 404 });
      const back = await m.restore(own.id);
      expect(back.id).toBe(own.id);
      expect(await m.trash()).toEqual([]);
    });
  });
});

describe('Mock: API-Tokens', () => {
  it('erstellen, auflisten, widerrufen', async () => {
    const m = mk();
    await m.setup(ANNA);
    expect(await m.tokens()).toEqual([]);
    const t = await m.createToken({ name: 'Claude', scope: 'read' });
    expect(t.token).toMatch(/^kd_[0-9A-Za-z]{40}$/);
    expect(await m.tokens()).toEqual([{ id: t.id, name: 'Claude', scope: 'read', created: t.created, lastUsed: null }]);
    await m.deleteToken(t.id);
    expect(await m.tokens()).toEqual([]);
  });
});

describe('Mock: Admin', () => {
  it('Reset-Link setzt das Passwort neu und deaktiviert 2FA', async () => {
    const m = mk();
    await m.setup(ANNA);
    const inv = await m.adminCreateInvite();
    const bob = await m.register({ token: inv.token, email: BOB.email, name: BOB.name, password: BOB.password });
    const s = await m.totpSetup(BOB.password);
    await m.totpEnable(s.currentCode!);
    expect((await m.me()).user?.totpEnabled).toBe(true);

    await withAnna(m, async () => {
      const users = await m.adminUsers();
      expect(users.map((u) => u.email)).toEqual(['anna@example.com', 'bob@example.com']);
      const { url } = await m.adminReset(bob.id);
      expect(url).toMatch(/^\/reset\//);
      await m.logout();
      await expect(m.resetPassword({ token: 'gibtsnicht', password: 'ganz-neues-passwort' })).rejects.toMatchObject({ status: 404 });
      await m.resetPassword({ token: url.slice('/reset/'.length), password: 'ganz-neues-passwort' });
      // Sitzung von Bob wurde beendet, 2FA ist aus
      expect((await m.me()).user).toBeNull();
      const r = await m.login({ email: BOB.email, password: 'ganz-neues-passwort' });
      expect(r.user?.totpEnabled).toBe(false);
    });
  });

  it('Benutzer löschen entfernt Seiten und Freigaben, sich selbst nicht', async () => {
    const m = mk();
    const anna = await m.setup(ANNA);
    const inv = await m.adminCreateInvite();
    const bob = await m.register({ token: inv.token, email: BOB.email, name: BOB.name, password: BOB.password });
    const bobPage = await m.createPage({ title: 'Bobs Seite' });
    await withAnna(m, async () => {
      await expect(m.adminDeleteUser(anna.id)).rejects.toMatchObject({ status: 400 });
      const proj = (await m.tree()).pages.find((p) => p.title === 'Projekte')!;
      await m.setShare(proj.id, { email: BOB.email, role: 'read' });
      await m.adminDeleteUser(bob.id);
      expect((await m.adminUsers()).map((u) => u.id)).toEqual([anna.id]);
      expect((await m.tree()).pages.some((p) => p.id === bobPage.id)).toBe(false);
      expect(await m.shares(proj.id)).toEqual([]);
    });
  });

  it('Nicht-Admins haben keinen Zugriff auf Admin-Endpunkte', async () => {
    const m = mk();
    await m.setup(ANNA);
    const inv = await m.adminCreateInvite();
    await m.register({ token: inv.token, email: BOB.email, name: BOB.name, password: BOB.password });
    await expect(m.adminUsers()).rejects.toMatchObject({ status: 403 });
    await expect(m.adminCreateInvite()).rejects.toMatchObject({ status: 403 });
  });
});
