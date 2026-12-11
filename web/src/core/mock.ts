/**
 * In-memory mock of the API (enabled with `?mock`). Persists to localStorage so reloads keep the
 * state. Behaves like the server per docs/API.md (multi-user, shares, 2FA,
 * rev/409, soft delete, SSE echo).
 *
 *   ?mock             empty → initial setup (then login/setup as on the real server)
 *   ?mock=demo        Anna (admin) + Bob with one share; logged in as Bob (`&as=anna` → Anna)
 *   ?mock&reset       discard the saved state
 */
import type { ApiToken, GraphData, Me, Page, PageMeta, SearchResult, ServerEvent, Share, SharedRoot, User } from '../contracts';
import {
  ApiError, ConflictError, makeClientId,
  type Api, type ConnState, type CreateBody, type Invite, type InviteInfo, type LoginResult, type MoveBody, type NewToken,
  type PageRole, type Scope, type ShareRole, type TotpSetup, type TreeData, type UpdateBody,
} from './api';

interface MPage extends Page {
  deleted: number; // 0 = active, else deletion time (batch id)
}

interface MUser {
  id: string;
  email: string;
  name: string;
  pw: string;
  isAdmin: boolean;
  totpEnabled: boolean;
  totpSecret: string | null;
  /** last used TOTP time step (no reuse) */
  totpUsed: number;
  backup: string[];
  created: number;
}

interface MShare {
  pageId: string;
  userId: string;
  role: ShareRole;
}

interface MToken extends ApiToken {
  userId: string;
  token: string;
}

interface MReset {
  token: string;
  userId: string;
  expires: number;
}

interface MState {
  v: 2;
  users: MUser[];
  session: string | null;
  pages: MPage[];
  shares: MShare[];
  invites: Invite[];
  resets: MReset[];
  tokens: MToken[];
}

const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function key(n: number): string {
  let s = '';
  for (let i = 0; i < 6; i++) { s = B62[n % 62] + s; n = Math.floor(n / 62); }
  return s;
}

const WIKI = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;

function uuid(): string {
  try { return crypto.randomUUID(); } catch { return Math.random().toString(16).slice(2) + Date.now().toString(16); }
}

function rand(n: number): string {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  let s = '';
  for (const b of a) s += B62[b % 62];
  return s;
}

function randBytes(n: number): Uint8Array {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return a;
}

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let val = 0;
  let s = '';
  for (const b of bytes) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) { s += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) s += B32[(val << (5 - bits)) & 31];
  return s;
}

function unbase32(s: string): Uint8Array {
  const out: number[] = [];
  let bits = 0;
  let val = 0;
  for (const ch of s.toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    val = (val << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Uint8Array.from(out);
}

/** RFC 6238: HMAC-SHA1, 6 digits, 30 s */
async function totpCode(secret: string, step: number): Promise<string> {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, BigInt(step));
  const k = await crypto.subtle.importKey('raw', unbase32(secret) as BufferSource, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, buf));
  const o = sig[19] & 15;
  const n = ((sig[o] & 127) << 24) | (sig[o + 1] << 16) | (sig[o + 2] << 8) | sig[o + 3];
  return String(n % 1e6).padStart(6, '0');
}

const norm = (email: string) => email.trim().toLowerCase();
const strip = (code: string) => code.replace(/[-\s]/g, '').toLowerCase();

/** common passwords the server also rejects (a small list is enough for the mock) */
const COMMON = new Set([
  'passwort123', 'passwort1234', 'passwort12345', 'password123', 'password1234', 'password12345', 'qwertyuiop', 'qwerty12345',
  '1234567890', '123456789012', '1234567890123', 'admin12345', 'adminadmin', 'administrator', 'knowdock123', 'knowdock1234',
  'iloveyou123', 'letmein1234', 'welcome123', 'test123456', 'abc1234567', 'passwort!1', 'passwort!123', 'sonnenschein',
  'fussball123', 'schatz1234', 'qwertzuiop', 'qwertz12345', 'asdfghjkl1', 'passwort2024', 'passwort2025', 'passwort2026',
]);

export interface MockOpts {
  /** create demo data (Anna + Bob) if no users exist yet */
  demo?: boolean;
  /** demo: log in as this user ('anna' | 'bob') */
  as?: string;
  /** discard the saved state */
  reset?: boolean;
}

export class MockApi implements Api {
  readonly clientId = makeClientId();
  private st: MState;
  private listeners = new Set<(e: ServerEvent) => void>();
  private latency = 60;
  private tickets = new Map<string, { uid: string; expires: number; tries: number }>();
  private pendingSecret: { uid: string; secret: string } | null = null;

  constructor(private storageKey = 'kd-mock', opts: MockOpts = {}) {
    if (opts.reset) {
      try { localStorage.removeItem(storageKey); } catch { /* */ }
    }
    this.st = this.load();
    if (opts.demo && !this.st.users.length) this.seedDemo(opts.as);
  }

  // ---------------------------------------------------------------- State

  private load(): MState {
    const empty: MState = { v: 2, users: [], session: null, pages: [], shares: [], invites: [], resets: [], tokens: [] };
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return empty;
      const data = JSON.parse(raw);
      if (Array.isArray(data)) {
        // v1 state (pages only): belongs to the first admin after setup
        return { ...empty, pages: (data as MPage[]).map((p) => ({ ...p, ownerId: '', updatedBy: null })) };
      }
      return { ...empty, ...(data as Partial<MState>) };
    } catch {
      return empty;
    }
  }

  private persist(): void {
    try { localStorage.setItem(this.storageKey, JSON.stringify(this.st)); } catch { /* Quota */ }
  }

  private wait<T>(v: T): Promise<T> {
    return new Promise((r) => setTimeout(() => r(structuredClone(v)), this.latency * (0.5 + Math.random())));
  }

  private user(id: string | null | undefined): MUser | undefined {
    return id ? this.st.users.find((u) => u.id === id) : undefined;
  }

  private pub(u: MUser): User {
    return { id: u.id, email: u.email, name: u.name, isAdmin: u.isAdmin, totpEnabled: u.totpEnabled, created: u.created };
  }

  /** logged-in user or 401 */
  private uid(): string {
    const u = this.user(this.st.session);
    if (!u) throw new ApiError(401, 'unauthorized', 'Not logged in');
    return u.id;
  }

  private admin(): MUser {
    const u = this.user(this.uid());
    if (!u?.isAdmin) throw new ApiError(403, 'forbidden', 'Administrators only');
    return u;
  }

  private addUser(email: string, name: string, pw: string, isAdmin: boolean): MUser {
    const u: MUser = { id: uuid(), email, name, pw, isAdmin, totpEnabled: false, totpSecret: null, totpUsed: -1, backup: [], created: Date.now() };
    this.st.users.push(u);
    return u;
  }

  private checkPw(pw: string): void {
    if (pw.length < 10 || pw.length > 256 || COMMON.has(pw.toLowerCase())) {
      throw new ApiError(400, 'weak_password', 'Password is too weak');
    }
  }

  // ---------------------------------------------------------------- Access

  private page(id: string | null | undefined): MPage | undefined {
    const p = id ? this.st.pages.find((x) => x.id === id) : undefined;
    return p && !p.deleted ? p : undefined;
  }

  /** effective role: owner, else the highest share on the page itself or an ancestor */
  private roleOf(p: MPage, uid: string): PageRole | null {
    if (p.ownerId === uid) return 'owner';
    let best: ShareRole | null = null;
    for (let q: MPage | undefined = p; q; q = this.page(q.parentId)) {
      const s = this.st.shares.find((x) => x.pageId === q.id && x.userId === uid);
      if (s && (best === null || s.role === 'edit')) best = s.role;
      if (best === 'edit') break;
    }
    return best;
  }

  /** page (or an ancestor) is shared with someone */
  private isShared(p: MPage): boolean {
    for (let q: MPage | undefined = p; q; q = this.page(q.parentId)) {
      if (this.st.shares.some((x) => x.pageId === q.id)) return true;
    }
    return false;
  }

  private rootOf(p: MPage): string {
    let q = p;
    const seen = new Set<string>();
    while (q.parentId && !seen.has(q.parentId)) {
      seen.add(q.parentId);
      const par = this.page(q.parentId);
      if (!par) break;
      q = par;
    }
    return q.id;
  }

  private get(id: string): MPage {
    const p = this.page(id);
    if (!p) throw new ApiError(404, 'not_found', 'Page not found');
    return p;
  }

  private need(p: MPage, uid: string, write: boolean): PageRole {
    const r = this.roleOf(p, uid);
    if (!r) throw new ApiError(404, 'not_found', 'Page not found');
    if (write && r === 'read') throw new ApiError(403, 'forbidden', 'Read-only');
    return r;
  }

  private visible(uid: string): MPage[] {
    return this.st.pages.filter((p) => !p.deleted && this.roleOf(p, uid) !== null);
  }

  private meta(p: MPage, uid: string): PageMeta {
    const role = this.roleOf(p, uid) ?? 'read';
    let parentId = p.parentId;
    if (parentId) {
      const par = this.page(parentId);
      if (!par || this.roleOf(par, uid) === null) parentId = null;
    }
    const hasChildren = this.st.pages.some((c) => !c.deleted && c.parentId === p.id && this.roleOf(c, uid) !== null);
    return {
      id: p.id, parentId, title: p.title, icon: p.icon, sortKey: p.sortKey, rev: p.rev, updated: p.updated, hasChildren,
      ownerId: p.ownerId, role, shared: role === 'owner' && this.isShared(p), updatedBy: p.updatedBy,
    };
  }

  private full(p: MPage, uid: string): Page {
    return { ...this.meta(p, uid), content: p.content, created: p.created };
  }

  private emit(e: ServerEvent): void {
    setTimeout(() => { for (const l of this.listeners) l(e); }, 20);
  }

  /** page event, if the logged-in user may see the page */
  private emitPage(p: MPage): void {
    const uid = this.st.session;
    if (!uid || p.deleted || this.roleOf(p, uid) === null) return;
    this.emit({ type: 'page', page: this.meta(p, uid), origin: this.clientId });
  }

  // ---------------------------------------------------------------- Tree operations

  private siblings(parentId: string | null, ownerId?: string): MPage[] {
    return this.st.pages
      .filter((p) => p.parentId === parentId && !p.deleted && (ownerId === undefined || p.ownerId === ownerId))
      .sort((a, b) => (a.sortKey < b.sortKey ? -1 : 1));
  }

  private renumber(parentId: string | null, order: MPage[]): void {
    order.forEach((p, i) => {
      const k = key((i + 1) * 1000);
      if (p.sortKey !== k) {
        p.sortKey = k;
        if (p.parentId === parentId) this.emitPage(p);
      }
    });
  }

  private add(parentId: string | null, title: string, content: string, icon: string | null, afterId: string | null, ownerId: string, updatedBy: string | null): MPage {
    const now = Date.now();
    const sibs = this.siblings(parentId);
    const p: MPage = {
      id: uuid(), parentId, title, icon, content, sortKey: '', rev: 1, updated: now, created: now, hasChildren: false,
      ownerId, role: 'owner', shared: false, updatedBy, deleted: 0,
    };
    this.st.pages.push(p);
    const idx = afterId ? sibs.findIndex((s) => s.id === afterId) + 1 : sibs.length;
    sibs.splice(idx <= 0 ? sibs.length : idx, 0, p);
    p.sortKey = key(1);
    this.renumber(parentId, sibs);
    return p;
  }

  // ---------------------------------------------------------------- Account

  async me(): Promise<Me> {
    const u = this.user(this.st.session);
    return this.wait({ setup: this.st.users.length === 0, user: u ? this.pub(u) : null });
  }

  async setup(body: { email: string; name: string; password: string }): Promise<User> {
    if (this.st.users.length) throw new ApiError(409, 'setup_done', 'Setup has already been completed.');
    const email = norm(body.email);
    if (!email) throw new ApiError(400, 'invalid_email', 'Email missing');
    this.checkPw(body.password);
    const u = this.addUser(email, body.name.trim() || email, body.password, true);
    for (const p of this.st.pages) if (!p.ownerId) p.ownerId = u.id;
    if (!this.st.pages.length) this.seedPages(u.id);
    this.st.session = u.id;
    this.persist();
    return this.wait(this.pub(u));
  }

  async invite(token: string): Promise<InviteInfo> {
    const inv = this.st.invites.find((i) => i.token === token);
    if (!inv || inv.expires < Date.now()) throw new ApiError(404, 'not_found', 'Invite is invalid or expired');
    return this.wait({ email: inv.email, valid: true as const });
  }

  async register(body: { token: string; email: string; name: string; password: string }): Promise<User> {
    const inv = this.st.invites.find((i) => i.token === body.token);
    if (!inv || inv.expires < Date.now()) throw new ApiError(404, 'not_found', 'Invite is invalid or expired');
    const email = norm(body.email);
    if (inv.email && inv.email !== email) throw new ApiError(400, 'email_mismatch', 'The email address does not match the invite.');
    if (this.st.users.some((u) => u.email === email)) throw new ApiError(409, 'email_taken', 'This email address is already in use.');
    this.checkPw(body.password);
    const u = this.addUser(email, body.name.trim() || email, body.password, false);
    this.st.invites = this.st.invites.filter((i) => i !== inv);
    this.st.session = u.id;
    this.persist();
    return this.wait(this.pub(u));
  }

  async login(body: { email: string; password: string }): Promise<LoginResult> {
    const u = this.st.users.find((x) => x.email === norm(body.email));
    // same message for unknown email and wrong password
    if (!u || u.pw !== body.password) throw new ApiError(401, 'invalid_credentials', 'Email or password is incorrect.');
    if (u.totpEnabled && u.totpSecret) {
      const ticket = rand(32);
      this.tickets.set(ticket, { uid: u.id, expires: Date.now() + 5 * 60_000, tries: 0 });
      return this.wait({ totpRequired: true, ticket });
    }
    this.st.session = u.id;
    this.persist();
    return this.wait({ user: this.pub(u) });
  }

  async loginTotp(body: { ticket: string; code: string }): Promise<{ user: User }> {
    const t = this.tickets.get(body.ticket);
    const u = this.user(t?.uid);
    if (!t || t.expires < Date.now() || !u) throw new ApiError(401, 'invalid_code', 'The code is incorrect or expired.');
    if (!(await this.verifyTotp(u, body.code))) {
      // ticket stays valid for a few attempts (the server does rate limiting)
      if (++t.tries >= 5) this.tickets.delete(body.ticket);
      throw new ApiError(401, 'invalid_code', 'The code is incorrect or expired.');
    }
    this.tickets.delete(body.ticket);
    this.st.session = u.id;
    this.persist();
    return this.wait({ user: this.pub(u) });
  }

  async logout(): Promise<void> {
    this.st.session = null;
    this.persist();
    await this.wait(null);
  }

  async updateAccount(body: { name: string }): Promise<User> {
    const u = this.user(this.uid())!;
    u.name = body.name.trim();
    this.persist();
    return this.wait(this.pub(u));
  }

  async changePassword(body: { current: string; next: string }): Promise<void> {
    const u = this.user(this.uid())!;
    if (u.pw !== body.current) throw new ApiError(401, 'invalid_credentials', 'The current password is incorrect.');
    this.checkPw(body.next);
    u.pw = body.next;
    this.persist();
    await this.wait(null);
  }

  private async verifyTotp(u: MUser, code: string): Promise<boolean> {
    const c = strip(code);
    const bi = u.backup.findIndex((b) => strip(b) === c);
    if (bi >= 0) {
      u.backup.splice(bi, 1);
      this.persist();
      return true;
    }
    if (!/^\d{6}$/.test(c) || !u.totpSecret) return false;
    const step = Math.floor(Date.now() / 30000);
    for (const d of [-1, 0, 1]) {
      if (u.totpUsed === step + d) continue; // no reuse of the same code
      if ((await totpCode(u.totpSecret, step + d)) === c) {
        u.totpUsed = step + d;
        this.persist();
        return true;
      }
    }
    return false;
  }

  async totpSetup(password: string): Promise<TotpSetup> {
    const u = this.user(this.uid())!;
    if (u.pw !== password) throw new ApiError(401, 'invalid_credentials', 'The password is incorrect.');
    const secret = base32(randBytes(20));
    this.pendingSecret = { uid: u.id, secret };
    const otpauthUrl = `otpauth://totp/knowdock:${encodeURIComponent(u.email)}?secret=${secret}&issuer=knowdock&algorithm=SHA1&digits=6&period=30`;
    return this.wait({ secret, otpauthUrl, currentCode: await totpCode(secret, Math.floor(Date.now() / 30000)) });
  }

  async totpEnable(code: string): Promise<{ backupCodes: string[] }> {
    const u = this.user(this.uid())!;
    const pend = this.pendingSecret;
    if (!pend || pend.uid !== u.id) throw new ApiError(400, 'no_setup', 'Please start the setup first.');
    const c = strip(code);
    const step = Math.floor(Date.now() / 30000);
    let ok = false;
    for (const d of [-1, 0, 1]) if ((await totpCode(pend.secret, step + d)) === c) ok = true;
    if (!ok) throw new ApiError(401, 'invalid_code', 'The code is incorrect or expired.');
    const backupCodes: string[] = [];
    const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
    for (let i = 0; i < 10; i++) {
      const b = randBytes(8);
      let s = '';
      for (const x of b) s += alphabet[x % alphabet.length];
      backupCodes.push(s.slice(0, 4) + '-' + s.slice(4, 8));
    }
    u.totpSecret = pend.secret;
    u.totpEnabled = true;
    u.totpUsed = step;
    u.backup = backupCodes;
    this.pendingSecret = null;
    this.persist();
    return this.wait({ backupCodes });
  }

  async totpDisable(body: { password: string; code: string }): Promise<void> {
    const u = this.user(this.uid())!;
    if (u.pw !== body.password) throw new ApiError(401, 'invalid_credentials', 'The password is incorrect.');
    if (!u.totpEnabled || !(await this.verifyTotp(u, body.code))) throw new ApiError(401, 'invalid_code', 'The code is incorrect or expired.');
    u.totpEnabled = false;
    u.totpSecret = null;
    u.backup = [];
    this.persist();
    await this.wait(null);
  }

  async resetPassword(body: { token: string; password: string }): Promise<void> {
    const r = this.st.resets.find((x) => x.token === body.token);
    const u = this.user(r?.userId);
    if (!r || r.expires < Date.now() || !u) throw new ApiError(404, 'not_found', 'The link is invalid or expired.');
    this.checkPw(body.password);
    u.pw = body.password;
    u.totpEnabled = false;
    u.totpSecret = null;
    u.backup = [];
    this.st.resets = this.st.resets.filter((x) => x !== r);
    if (this.st.session === u.id) this.st.session = null;
    this.persist();
    await this.wait(null);
  }

  // ---------------------------------------------------------------- API tokens

  async tokens(): Promise<ApiToken[]> {
    const uid = this.uid();
    return this.wait(this.st.tokens.filter((t) => t.userId === uid).map(({ id, name, scope, created, lastUsed }) => ({ id, name, scope, created, lastUsed })));
  }

  async createToken(body: { name: string; scope: Scope }): Promise<NewToken> {
    const uid = this.uid();
    const t: MToken = { id: uuid(), userId: uid, name: body.name.trim() || 'Token', scope: body.scope, created: Date.now(), lastUsed: null, token: 'kd_' + rand(40) };
    this.st.tokens.push(t);
    this.persist();
    const { id, name, scope, created, lastUsed, token } = t;
    return this.wait({ id, name, scope, created, lastUsed, token });
  }

  async deleteToken(id: string): Promise<void> {
    const uid = this.uid();
    this.st.tokens = this.st.tokens.filter((t) => !(t.id === id && t.userId === uid));
    this.persist();
    await this.wait(null);
  }

  // ---------------------------------------------------------------- Admin

  async adminUsers(): Promise<User[]> {
    this.admin();
    return this.wait([...this.st.users].sort((a, b) => a.created - b.created).map((u) => this.pub(u)));
  }

  async adminCreateInvite(email?: string): Promise<{ token: string; url: string; expires: number }> {
    this.admin();
    const inv: Invite = { token: rand(24), email: email ? norm(email) : null, expires: Date.now() + 7 * 24 * 3600_000 };
    this.st.invites.push(inv);
    this.persist();
    return this.wait({ token: inv.token, url: '/invite/' + inv.token, expires: inv.expires });
  }

  async adminInvites(): Promise<Invite[]> {
    this.admin();
    return this.wait([...this.st.invites].sort((a, b) => b.expires - a.expires));
  }

  async adminDeleteInvite(token: string): Promise<void> {
    this.admin();
    this.st.invites = this.st.invites.filter((i) => i.token !== token);
    this.persist();
    await this.wait(null);
  }

  async adminReset(id: string): Promise<{ url: string }> {
    this.admin();
    const u = this.user(id);
    if (!u) throw new ApiError(404, 'not_found', 'User not found');
    const r: MReset = { token: rand(24), userId: u.id, expires: Date.now() + 24 * 3600_000 };
    this.st.resets.push(r);
    // disables 2FA and ends sessions
    u.totpEnabled = false;
    u.totpSecret = null;
    u.backup = [];
    if (this.st.session === u.id) this.st.session = null;
    this.persist();
    return this.wait({ url: '/reset/' + r.token });
  }

  async adminDeleteUser(id: string): Promise<void> {
    const me = this.admin();
    if (id === me.id) throw new ApiError(400, 'self_delete', 'Your own account cannot be deleted');
    const u = this.user(id);
    if (!u) throw new ApiError(404, 'not_found', 'User not found');
    const gone = new Set(this.st.pages.filter((p) => p.ownerId === id).map((p) => p.id));
    this.st.pages = this.st.pages.filter((p) => p.ownerId !== id);
    this.st.shares = this.st.shares.filter((s) => s.userId !== id && !gone.has(s.pageId));
    this.st.tokens = this.st.tokens.filter((t) => t.userId !== id);
    this.st.resets = this.st.resets.filter((r) => r.userId !== id);
    this.st.users = this.st.users.filter((x) => x !== u);
    this.persist();
    this.emit({ type: 'deleted', ids: [...gone], origin: this.clientId });
    this.emit({ type: 'access', origin: this.clientId });
    await this.wait(null);
  }

  // ---------------------------------------------------------------- Tree & pages

  async tree(): Promise<TreeData> {
    const uid = this.uid();
    const vis = this.visible(uid);
    const pages = vis.map((p) => this.meta(p, uid));
    const sharedRoots: SharedRoot[] = [];
    for (const m of pages) {
      if (m.role === 'owner' || m.parentId !== null) continue;
      const owner = this.user(m.ownerId);
      sharedRoots.push({ id: m.id, role: m.role as ShareRole, ownerName: owner?.name ?? 'Unknown' });
    }
    return this.wait({ pages, sharedRoots });
  }

  async getPage(id: string): Promise<Page> {
    const uid = this.uid();
    const p = this.get(id);
    this.need(p, uid, false);
    return this.wait(this.full(p, uid));
  }

  async createPage(body: CreateBody): Promise<Page> {
    const uid = this.uid();
    let owner = uid;
    if (body.parentId) {
      const par = this.get(body.parentId);
      this.need(par, uid, true);
      owner = par.ownerId;
    }
    const name = this.user(uid)?.name ?? null;
    const p = this.add(body.parentId ?? null, body.title ?? '', body.content ?? '', body.icon ?? null, body.afterId ?? null, owner, name);
    this.persist();
    this.emitPage(p);
    if (p.parentId) { const par = this.page(p.parentId); if (par) this.emitPage(par); }
    return this.wait(this.full(p, uid));
  }

  async updatePage(id: string, body: UpdateBody): Promise<Page> {
    const uid = this.uid();
    const p = this.get(id);
    this.need(p, uid, true);
    await new Promise((r) => setTimeout(r, this.latency));
    if (body.rev !== p.rev) throw new ConflictError(structuredClone(this.full(p, uid)));
    if (body.title !== undefined) p.title = body.title;
    if (body.content !== undefined) p.content = body.content;
    if (body.icon !== undefined) p.icon = body.icon;
    p.rev++;
    p.updated = Date.now();
    p.updatedBy = this.user(uid)?.name ?? null;
    this.persist();
    this.emitPage(p);
    return structuredClone(this.full(p, uid));
  }

  async movePage(id: string, body: MoveBody): Promise<PageMeta> {
    const uid = this.uid();
    const p = this.get(id);
    const role = this.need(p, uid, true);
    for (let a = body.parentId; a; a = this.page(a)?.parentId ?? null) {
      if (a === id) throw new ApiError(400, 'cycle', 'Page cannot be moved into its own subpage');
    }
    const np = body.parentId ? this.get(body.parentId) : null;
    if (np) this.need(np, uid, true);
    if (role !== 'owner') {
      // other users' pages stay within their shared subtree
      if (!np || this.rootOf(p) !== this.rootOf(np)) throw new ApiError(403, 'forbidden', 'Moving is only allowed within the shared subtree');
    } else if (np && np.ownerId !== uid) {
      throw new ApiError(403, 'forbidden', 'No permission');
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
    this.emitPage(p);
    for (const pid of [oldParent, body.parentId]) {
      const par = this.page(pid);
      if (par) this.emitPage(par);
    }
    return this.wait(this.meta(p, uid));
  }

  async deletePage(id: string): Promise<void> {
    const uid = this.uid();
    const p = this.get(id);
    const role = this.need(p, uid, true);
    // the share root of another user's subtree must not be deleted
    if (role !== 'owner' && this.meta(p, uid).parentId === null) throw new ApiError(403, 'forbidden', 'The shared page cannot be deleted');
    const stamp = Date.now();
    const ids: string[] = [];
    const rec = (x: MPage) => {
      x.deleted = stamp;
      ids.push(x.id);
      for (const c of this.st.pages) if (c.parentId === x.id && !c.deleted) rec(c);
    };
    rec(p);
    this.persist();
    this.emit({ type: 'deleted', ids, origin: this.clientId });
    await this.wait(null);
  }

  async trash(): Promise<PageMeta[]> {
    const uid = this.uid();
    // own pages only, only roots of the deletion batches
    const del = this.st.pages.filter((p) => p.deleted && p.ownerId === uid);
    const roots = del.filter((p) => {
      const par = p.parentId ? this.st.pages.find((x) => x.id === p.parentId) : undefined;
      return !par || par.deleted !== p.deleted;
    });
    return this.wait(roots.map((p) => this.meta(p, uid)));
  }

  async restore(id: string): Promise<PageMeta> {
    const uid = this.uid();
    const p = this.st.pages.find((x) => x.id === id);
    if (!p || !p.deleted || p.ownerId !== uid) throw new ApiError(404, 'not_found', 'Not in trash');
    const stamp = p.deleted;
    const ids: string[] = [];
    const rec = (x: MPage) => {
      x.deleted = 0;
      ids.push(x.id);
      for (const c of this.st.pages) if (c.parentId === x.id && c.deleted === stamp) rec(c);
    };
    rec(p);
    if (p.parentId && this.st.pages.find((x) => x.id === p.parentId)?.deleted) p.parentId = null;
    this.persist();
    this.emit({ type: 'restored', ids, origin: this.clientId });
    return this.wait(this.meta(p, uid));
  }

  async purge(id: string): Promise<void> {
    const uid = this.uid();
    const p = this.st.pages.find((x) => x.id === id);
    if (!p || !p.deleted || p.ownerId !== uid) throw new ApiError(404, 'not_found', 'Not in trash');
    const rec = (x: string) => {
      for (const c of [...this.st.pages]) if (c.parentId === x && c.deleted) rec(c.id);
      this.st.pages = this.st.pages.filter((y) => y.id !== x);
      this.st.shares = this.st.shares.filter((s) => s.pageId !== x);
    };
    rec(id);
    this.persist();
    await this.wait(null);
  }

  // ---------------------------------------------------------------- Sharing

  private shareList(pageId: string): Share[] {
    return this.st.shares
      .filter((s) => s.pageId === pageId)
      .map((s) => {
        const u = this.user(s.userId);
        return { userId: s.userId, email: u?.email ?? '', name: u?.name ?? 'Unknown', role: s.role };
      });
  }

  private ownerOnly(pageId: string): MPage {
    const uid = this.uid();
    const p = this.get(pageId);
    if (this.need(p, uid, false) !== 'owner') throw new ApiError(403, 'forbidden', 'Only the owner can share the page');
    return p;
  }

  async shares(pageId: string): Promise<Share[]> {
    this.ownerOnly(pageId);
    return this.wait(this.shareList(pageId));
  }

  async setShare(pageId: string, body: { email: string; role: ShareRole }): Promise<Share[]> {
    const p = this.ownerOnly(pageId);
    const uid = this.uid();
    const u = this.st.users.find((x) => x.email === norm(body.email));
    if (!u) throw new ApiError(404, 'user_not_found', 'No account with this email address');
    if (u.id === uid) throw new ApiError(400, 'self_share', 'The page cannot be shared with yourself');
    const s = this.st.shares.find((x) => x.pageId === pageId && x.userId === u.id);
    if (s) s.role = body.role;
    else this.st.shares.push({ pageId, userId: u.id, role: body.role });
    this.persist();
    this.emitPage(p);
    this.emit({ type: 'access', origin: this.clientId });
    return this.wait(this.shareList(pageId));
  }

  async removeShare(pageId: string, userId: string): Promise<void> {
    const p = this.ownerOnly(pageId);
    this.st.shares = this.st.shares.filter((s) => !(s.pageId === pageId && s.userId === userId));
    this.persist();
    this.emitPage(p);
    this.emit({ type: 'access', origin: this.clientId });
    await this.wait(null);
  }

  // ---------------------------------------------------------------- Search, graph, assets, export

  async search(q: string, limit = 20): Promise<SearchResult[]> {
    const uid = this.uid();
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const out: SearchResult[] = [];
    if (!terms.length) return this.wait(out);
    for (const p of this.visible(uid)) {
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
    const uid = this.uid();
    const target = this.get(id).title.toLowerCase();
    const out: SearchResult[] = [];
    for (const p of this.visible(uid)) {
      if (p.id === id) continue;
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
    const uid = this.uid();
    const live = this.visible(uid);
    const ids = new Set(live.map((p) => p.id));
    const byTitle = new Map<string, string>();
    for (const p of live) if (!byTitle.has(p.title.toLowerCase())) byTitle.set(p.title.toLowerCase(), p.id);
    const g: GraphData = { nodes: live.map((p) => ({ id: p.id, title: p.title, parentId: p.parentId && ids.has(p.parentId) ? p.parentId : null })), edges: [] };
    for (const p of live) {
      if (p.parentId && ids.has(p.parentId)) g.edges.push({ src: p.parentId, dst: p.id, kind: 'child' });
      for (const m of p.content.matchAll(WIKI)) {
        const t = byTitle.get(m[1].trim().toLowerCase());
        if (t && t !== p.id) g.edges.push({ src: p.id, dst: t, kind: 'link' });
      }
    }
    return this.wait(g);
  }

  async uploadAsset(file: Blob, _name: string): Promise<{ id: string; url: string; mime: string }> {
    const url = await new Promise<string>((res) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result));
      fr.readAsDataURL(file);
    });
    return this.wait({ id: uuid(), url, mime: file.type });
  }

  async exportAll(): Promise<void> {
    const uid = this.uid();
    const md = this.visible(uid).filter((p) => p.ownerId === uid).map((p) => `# ${p.title}\n\n${p.content}`).join('\n\n---\n\n');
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

  /** simulates a remote change (for conflict tests): `window.kdMock.remoteEdit(id)` */
  remoteEdit(id: string, append = '\n\nChange from another device.'): void {
    const p = this.get(id);
    p.content += append;
    p.rev++;
    p.updated = Date.now();
    this.persist();
    this.emit({ type: 'page', page: this.meta(p, this.uid()), origin: 'other' });
  }

  /** logs out the current user and frees the login (for tests) */
  signOut(): void {
    this.st.session = null;
    this.persist();
  }

  // ---------------------------------------------------------------- Seed

  private seedPages(uid: string): void {
    const name = this.user(uid)?.name ?? null;
    const welcome = this.add(null, 'Welcome', WELCOME, '👋', null, uid, name);
    this.add(welcome.id, 'Markdown cheat sheet', CHEATSHEET, null, null, uid, name);
    this.add(welcome.id, 'Keyboard shortcuts', SHORTCUTS, '⌨️', null, uid, name);
    const proj = this.add(null, 'Projects', '## Overview\n\n- [[Roadmap]]\n- [[Meeting Notes]]\n', '📁', null, uid, name);
    this.add(proj.id, 'Roadmap', '# Roadmap\n\n- [x] Editor\n- [x] Tables\n- [ ] Plugins\n\nSee also [[Welcome]].', null, null, uid, name);
    this.add(proj.id, 'Meeting Notes', '## 2026-12-01\n\n- Discussed graph view → [[Roadmap]]\n- Export as ZIP\n', null, null, uid, name);
    const lines: string[] = ['# Performance test', '', '5000 lines of mixed content for testing scrolling and typing.', ''];
    for (let i = 0; lines.length < 5000; i++) {
      const k = i % 10;
      if (k === 0) lines.push(`## Section ${i / 10 + 1}`);
      else if (k < 4) lines.push(`Line ${i}: Lorem ipsum dolor sit amet, **consectetur** adipiscing elit, sed do *eiusmod* tempor incididunt ut labore et dolore magna aliqua. Link to [[Welcome]] and \`code ${i}\`.`);
      else if (k < 7) lines.push(`- List item ${i} with ~~old~~ new text`);
      else if (k === 7) lines.push(`- [${i % 20 === 7 ? 'x' : ' '}] To-do ${i}`);
      else lines.push('');
    }
    this.add(null, 'Performance test', lines.join('\n'), '⚡', null, uid, name);
  }

  private seedDemo(as?: string): void {
    const anna = this.addUser('anna@example.com', 'Anna', 'anna-password-1', true);
    const bob = this.addUser('bob@example.com', 'Bob', 'bob-password-1', false);
    this.seedPages(anna.id);
    const proj = this.st.pages.find((p) => p.title === 'Projects' && p.ownerId === anna.id);
    if (proj) this.st.shares.push({ pageId: proj.id, userId: bob.id, role: 'edit' });
    this.add(null, 'Notes by Bob', '# Notes by Bob\n\nPage owned by Bob. See [[Roadmap]].', '🧪', null, bob.id, bob.name);
    this.st.session = as === 'anna' ? anna.id : bob.id;
    this.persist();
  }
}

const WELCOME = `knowdock is a fast, self-hosted notes app. The whole interface is drawn in **one canvas**.

## Getting started

- Type \`/\` for blocks (heading, list, table, image …)
- \`Ctrl+K\` opens the command palette, \`Ctrl+F\` finds in the page
- \`[[\` links another page, e.g. [[Markdown cheat sheet]]
- [ ] Try a checkbox (click or \`Ctrl+Enter\`)
- [x] Done

> [!note] Live preview
> Markdown syntax is only shown on the line with the cursor.

| Feature | Shortcut | Status |
| ------- | -------- | ------ |
| Bold    | Ctrl+B   | ✓      |
| Italic  | Ctrl+I   | ✓      |
| Code    | Ctrl+E   | ✓      |

\`\`\`ts
const hello = (name: string) => \`Hello \${name}\`;
\`\`\`

---

More in [[Keyboard shortcuts]].`;

const CHEATSHEET = `# Heading 1
## Heading 2
### Heading 3
#### Heading 4

**bold**, *italic*, ~~strikethrough~~, \`inline code\`, [Link](https://example.com), [[Welcome|Wikilink with alias]]

1. Numbered
2. List
	- nested
		- deeper

> A quote
> over two lines

> [!warning] Caution
> Callouts come in four types: note, tip, warning, danger.
`;

const SHORTCUTS = `| Shortcut | Action |
| --- | --- |
| Ctrl+K / Ctrl+P | Command palette |
| Ctrl+F | Search |
| Ctrl+B / I / E | Bold / Italic / Code |
| Ctrl+K (with selection) | Link |
| Ctrl+Enter | Toggle checkbox |
| Tab / Shift+Tab | Indent / Outdent |
| Ctrl+Z / Ctrl+Shift+Z | Undo / Redo |
| Ctrl+S | Save now |
| Ctrl+Shift+F | Toggle content width |
| Ctrl+\\\\ | Toggle sidebar |
| F2 | Debug overlay |`;
