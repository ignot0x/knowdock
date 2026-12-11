import { describe, expect, it } from 'vitest';
import type { ServerEvent } from '../../contracts';
import { ApiError, ConflictError } from '../api';
import { MockApi } from '../mock';

let seq = 0;

/** mock without latency and without localStorage (runs purely in memory in Node) */
function mk(): MockApi {
  const m = new MockApi('kd-mock-test-' + seq++, { reset: true });
  (m as unknown as { latency: number }).latency = 0;
  return m;
}

const ANNA = { email: 'Anna@Example.com', name: 'Anna', password: 'anna-password-1' };
const BOB = { email: 'bob@example.com', name: 'Bob', password: 'bob-password-1' };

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

describe('Mock: account', () => {
  it('initial setup creates the first user as admin', async () => {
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
    await expect(m.setup({ email: 'b@x.de', name: 'B', password: 'another-password' })).rejects.toMatchObject({ status: 409 });
  });

  it('invite is single-use, the email must match', async () => {
    const m = mk();
    await m.setup(ANNA);
    const inv = await m.adminCreateInvite(BOB.email);
    expect(inv.url).toBe('/invite/' + inv.token);
    expect((await m.invite(inv.token)).email).toBe(BOB.email);
    await expect(m.register({ token: inv.token, email: 'stranger@example.com', name: 'F', password: 'stranger-password' })).rejects.toMatchObject({ status: 400 });
    const bob = await m.register({ token: inv.token, email: 'BOB@example.com', name: BOB.name, password: BOB.password });
    expect(bob.isAdmin).toBe(false);
    expect((await m.me()).user?.id).toBe(bob.id);
    await expect(m.invite(inv.token)).rejects.toMatchObject({ status: 404 });
    await expect(m.invite('doesnotexist')).rejects.toMatchObject({ status: 404 });
    expect(await withAnna(m, () => m.adminInvites())).toEqual([]);
  });

  it('login does not reveal whether an email exists', async () => {
    const m = mk();
    await m.setup(ANNA);
    await m.logout();
    expect((await m.me()).user).toBeNull();
    const a = await m.login({ email: ANNA.email, password: 'wrong-wrong' }).catch((e: unknown) => e);
    const b = await m.login({ email: 'doesnotexist@example.com', password: 'wrong-wrong' }).catch((e: unknown) => e);
    expect(a).toBeInstanceOf(ApiError);
    expect(b).toBeInstanceOf(ApiError);
    expect((a as ApiError).code).toBe('invalid_credentials');
    expect((b as ApiError).code).toBe('invalid_credentials');
    const ok = await m.login({ email: 'ANNA@example.com', password: ANNA.password });
    expect(ok.user?.name).toBe('Anna');
  });

  it('weak passwords are rejected', async () => {
    const m = mk();
    await expect(m.setup({ email: 'a@b.de', name: 'A', password: 'password123' })).rejects.toMatchObject({ code: 'weak_password' });
    await expect(m.setup({ email: 'a@b.de', name: 'A', password: 'short' })).rejects.toMatchObject({ code: 'weak_password' });
  });

  it('change password and rename account', async () => {
    const m = mk();
    const u = await m.setup(ANNA);
    await expect(m.changePassword({ current: 'wrong', next: 'new-password-1' })).rejects.toMatchObject({ status: 401 });
    await m.changePassword({ current: ANNA.password, next: 'new-password-1' });
    const renamed = await m.updateAccount({ name: 'Anna B.' });
    expect(renamed.name).toBe('Anna B.');
    await m.logout();
    expect((await m.login({ email: u.email, password: 'new-password-1' })).user?.name).toBe('Anna B.');
  });

  it('without login: 401', async () => {
    const m = mk();
    await m.setup(ANNA);
    await m.logout();
    await expect(m.tree()).rejects.toMatchObject({ status: 401 });
    await expect(m.tokens()).rejects.toMatchObject({ status: 401 });
  });
});

describe('Mock: 2FA', () => {
  it('set up TOTP, log in with code and backup code, disable', async () => {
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

    // backup code is single-use
    await m.logout();
    const r2 = await m.login({ email: u.email, password: ANNA.password });
    await expect(m.loginTotp({ ticket: r2.ticket!, code })).rejects.toMatchObject({ status: 401 });
    const r3 = await m.login({ email: u.email, password: ANNA.password });
    expect((await m.loginTotp({ ticket: r3.ticket!, code: en.backupCodes[2] })).user.id).toBe(u.id);

    await expect(m.totpDisable({ password: 'wrong', code: en.backupCodes[1] })).rejects.toMatchObject({ status: 401 });
    await m.totpDisable({ password: ANNA.password, code: en.backupCodes[1] });
    expect((await m.me()).user?.totpEnabled).toBe(false);
  });
});

describe('Mock: sharing', () => {
  it('tree, roles, shares and access rules', async () => {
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
        proj: pages.find((p) => p.title === 'Projects')!,
        roadmap: pages.find((p) => p.title === 'Roadmap')!,
        welcome: pages.find((p) => p.title === 'Welcome')!,
      };
    });
    expect(proj.shared).toBe(false);
    expect(await m.shares(proj.id)).toEqual([]);
    const shares = await m.setShare(proj.id, { email: BOB.email, role: 'edit' });
    expect(shares).toEqual([{ userId: bob.id, email: BOB.email, name: 'Bob', role: 'edit' }]);
    await expect(m.setShare(proj.id, { email: 'doesnotexist@example.com', role: 'read' })).rejects.toMatchObject({ status: 404, code: 'user_not_found' });
    await expect(m.setShare(proj.id, { email: anna.email, role: 'read' })).rejects.toMatchObject({ status: 400 });
    expect((await m.tree()).pages.find((p) => p.id === proj.id)?.shared).toBe(true);
    expect((await m.tree()).pages.find((p) => p.id === roadmap.id)?.shared).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(events.some((e) => e.type === 'access')).toBe(true);

    // Bob sees the shared subtree, nothing else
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
      expect((await m.search('Welcome')).some((x) => x.id === welcome.id)).toBe(false);

      // editing allowed, sharing and deleting the root not
      const page = await m.getPage(proj.id);
      const upd = await m.updatePage(proj.id, { rev: page.rev, content: '# Edited by Bob' });
      expect(upd.rev).toBe(page.rev + 1);
      expect(upd.updatedBy).toBe('Bob');
      await expect(m.updatePage(proj.id, { rev: page.rev, content: 'stale' })).rejects.toBeInstanceOf(ConflictError);
      await expect(m.shares(proj.id)).rejects.toMatchObject({ status: 403 });
      await expect(m.deletePage(proj.id)).rejects.toMatchObject({ status: 403 });
      await expect(m.movePage(proj.id, { parentId: null })).rejects.toMatchObject({ status: 403 });

      // create a subpage (owner stays Anna), move within the subtree
      const sub = await m.createPage({ parentId: proj.id, title: 'From Bob' });
      expect(sub.ownerId).toBe(anna.id);
      expect(sub.role).toBe('edit');
      await expect(m.movePage(sub.id, { parentId: null })).rejects.toMatchObject({ status: 403 });
      const moved = await m.movePage(sub.id, { parentId: roadmap.id });
      expect(moved.parentId).toBe(roadmap.id);
      expect(await m.deletePage(sub.id)).toBeUndefined();
    });

    // change role to "read-only"
    await withAnna(m, () => m.setShare(proj.id, { email: BOB.email, role: 'read' }));
    await withBob(m, async () => {
      const tree = await m.tree();
      expect(tree.sharedRoots[0].role).toBe('read');
      const p2 = await m.getPage(proj.id);
      await expect(m.updatePage(proj.id, { rev: p2.rev, content: 'x' })).rejects.toMatchObject({ status: 403 });
      await expect(m.createPage({ parentId: proj.id, title: 'No' })).rejects.toMatchObject({ status: 403 });
    });

    // remove share → no more access
    await withAnna(m, () => m.removeShare(proj.id, bob.id));
    await withBob(m, async () => {
      expect((await m.tree()).pages).toEqual([]);
      await expect(m.getPage(proj.id)).rejects.toMatchObject({ status: 404 });
    });
  });

  it('trash and restore apply only to own pages', async () => {
    const m = mk();
    await m.setup(ANNA);
    const inv = await m.adminCreateInvite();
    await m.register({ token: inv.token, email: BOB.email, name: BOB.name, password: BOB.password });
    const own = await m.createPage({ title: "Bob's page" });
    const annaPage = await withAnna(m, async () => (await m.tree()).pages.find((p) => p.title === 'Welcome')!);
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

describe('Mock: API tokens', () => {
  it('create, list, revoke', async () => {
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
  it('reset link sets a new password and disables 2FA', async () => {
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
      await expect(m.resetPassword({ token: 'doesnotexist', password: 'brand-new-password' })).rejects.toMatchObject({ status: 404 });
      await m.resetPassword({ token: url.slice('/reset/'.length), password: 'brand-new-password' });
      // Bob's session was ended, 2FA is off
      expect((await m.me()).user).toBeNull();
      const r = await m.login({ email: BOB.email, password: 'brand-new-password' });
      expect(r.user?.totpEnabled).toBe(false);
    });
  });

  it('deleting a user removes pages and shares, not oneself', async () => {
    const m = mk();
    const anna = await m.setup(ANNA);
    const inv = await m.adminCreateInvite();
    const bob = await m.register({ token: inv.token, email: BOB.email, name: BOB.name, password: BOB.password });
    const bobPage = await m.createPage({ title: "Bob's page" });
    await withAnna(m, async () => {
      await expect(m.adminDeleteUser(anna.id)).rejects.toMatchObject({ status: 400 });
      const proj = (await m.tree()).pages.find((p) => p.title === 'Projects')!;
      await m.setShare(proj.id, { email: BOB.email, role: 'read' });
      await m.adminDeleteUser(bob.id);
      expect((await m.adminUsers()).map((u) => u.id)).toEqual([anna.id]);
      expect((await m.tree()).pages.some((p) => p.id === bobPage.id)).toBe(false);
      expect(await m.shares(proj.id)).toEqual([]);
    });
  });

  it('non-admins have no access to admin endpoints', async () => {
    const m = mk();
    await m.setup(ANNA);
    const inv = await m.adminCreateInvite();
    await m.register({ token: inv.token, email: BOB.email, name: BOB.name, password: BOB.password });
    await expect(m.adminUsers()).rejects.toMatchObject({ status: 403 });
    await expect(m.adminCreateInvite()).rejects.toMatchObject({ status: 403 });
  });
});
