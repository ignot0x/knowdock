/** REST-Client nach docs/API.md (+ gemeinsame Schnittstelle für den In-Memory-Mock). */
import type { ApiToken, GraphData, Me, Page, PageMeta, SearchResult, ServerEvent, Share, SharedRoot, User } from '../contracts';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public body: unknown = null) {
    super(message);
  }
}

/** Netzwerk nicht erreichbar (offline / Server down) */
export class NetworkError extends Error {}

export class ConflictError extends Error {
  constructor(public page: Page) {
    super('conflict');
  }
}

export interface CreateBody {
  parentId?: string | null;
  title?: string;
  content?: string;
  afterId?: string | null;
  icon?: string;
}

export interface UpdateBody {
  rev: number;
  title?: string;
  content?: string;
  icon?: string | null;
}

export interface MoveBody {
  parentId: string | null;
  beforeId?: string | null;
  afterId?: string | null;
}

export type PageRole = 'owner' | 'edit' | 'read';
export type ShareRole = 'edit' | 'read';
export type Scope = 'read' | 'write';

export interface TreeData {
  pages: PageMeta[];
  sharedRoots: SharedRoot[];
}

/** 200 { user } oder 200 { totpRequired: true, ticket } */
export interface LoginResult {
  user?: User;
  totpRequired?: boolean;
  ticket?: string;
}

export interface InviteInfo {
  email: string | null;
  valid: true;
}

export interface TotpSetup {
  secret: string;
  otpauthUrl: string;
  /** nur im Mock: aktuell gültiger Code (zum Testen ohne Authenticator) */
  currentCode?: string;
}

export interface NewToken extends ApiToken {
  /** Klartext-Token – wird nur einmal bei der Erzeugung geliefert */
  token: string;
}

export interface Invite {
  token: string;
  email: string | null;
  expires: number;
}

export type ConnState = 'connecting' | 'open' | 'closed';

export interface Api {
  readonly clientId: string;

  // ---- Konto
  me(): Promise<Me>;
  setup(body: { email: string; name: string; password: string }): Promise<User>;
  invite(token: string): Promise<InviteInfo>;
  register(body: { token: string; email: string; name: string; password: string }): Promise<User>;
  login(body: { email: string; password: string }): Promise<LoginResult>;
  loginTotp(body: { ticket: string; code: string }): Promise<{ user: User }>;
  logout(): Promise<void>;
  updateAccount(body: { name: string }): Promise<User>;
  changePassword(body: { current: string; next: string }): Promise<void>;
  totpSetup(password: string): Promise<TotpSetup>;
  totpEnable(code: string): Promise<{ backupCodes: string[] }>;
  totpDisable(body: { password: string; code: string }): Promise<void>;
  resetPassword(body: { token: string; password: string }): Promise<void>;

  // ---- API-Tokens
  tokens(): Promise<ApiToken[]>;
  createToken(body: { name: string; scope: Scope }): Promise<NewToken>;
  deleteToken(id: string): Promise<void>;

  // ---- Admin
  adminUsers(): Promise<User[]>;
  adminCreateInvite(email?: string): Promise<{ token: string; url: string; expires: number }>;
  adminInvites(): Promise<Invite[]>;
  adminDeleteInvite(token: string): Promise<void>;
  adminReset(id: string): Promise<{ url: string }>;
  adminDeleteUser(id: string): Promise<void>;

  // ---- Baum & Seiten
  tree(): Promise<TreeData>;
  getPage(id: string): Promise<Page>;
  createPage(body: CreateBody): Promise<Page>;
  /** wirft ConflictError bei 409 */
  updatePage(id: string, body: UpdateBody): Promise<Page>;
  movePage(id: string, body: MoveBody): Promise<PageMeta>;
  deletePage(id: string): Promise<void>;
  trash(): Promise<PageMeta[]>;
  restore(id: string): Promise<PageMeta>;
  purge(id: string): Promise<void>;

  // ---- Teilen
  shares(pageId: string): Promise<Share[]>;
  setShare(pageId: string, body: { email: string; role: ShareRole }): Promise<Share[]>;
  removeShare(pageId: string, userId: string): Promise<void>;

  // ---- Suche, Graph, Assets, Export
  search(q: string, limit?: number): Promise<SearchResult[]>;
  backlinks(id: string): Promise<SearchResult[]>;
  graph(): Promise<GraphData>;
  uploadAsset(file: Blob, name: string): Promise<{ id: string; url: string; mime: string }>;
  /** Startet Export-Download */
  exportAll(): Promise<void>;
  /** SSE-Abo mit automatischem Reconnect; gibt Abmelde-Funktion zurück */
  events(onEvent: (e: ServerEvent) => void, onState: (s: ConnState) => void): () => void;
}

export function makeClientId(): string {
  try {
    const k = 'kd-client-id';
    let id = sessionStorage.getItem(k);
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem(k, id);
    }
    return id;
  } catch {
    return Math.random().toString(36).slice(2);
  }
}

/** Fehlertexte für die Oberfläche (deutsch, ohne technische Codes). */
export function apiErrorText(e: unknown): string {
  if (e instanceof NetworkError) return 'Server nicht erreichbar.';
  if (e instanceof ApiError) {
    switch (e.code) {
      case 'invalid_credentials': return 'E-Mail oder Passwort ist falsch.';
      case 'invalid_code': return 'Der Code ist falsch oder abgelaufen.';
      case 'weak_password': return 'Dieses Passwort ist zu schwach. Mindestens 10 Zeichen, keine häufigen Passwörter.';
      case 'email_taken': return 'Diese E-Mail-Adresse wird bereits verwendet.';
      case 'email_mismatch': return 'Die E-Mail-Adresse stimmt nicht mit der Einladung überein.';
      case 'user_not_found': return 'Kein Konto mit dieser E-Mail-Adresse.';
      case 'forbidden':
      case 'insufficient_scope': return 'Dafür fehlt die Berechtigung.';
      case 'not_found': return 'Nicht gefunden.';
      default:
        if (e.status === 429) return 'Zu viele Versuche – bitte kurz warten.';
        if (e.status === 401) return 'Die Sitzung ist abgelaufen. Bitte erneut anmelden.';
        if (e.status === 403) return 'Dafür fehlt die Berechtigung.';
        if (e.status === 404) return 'Nicht gefunden.';
        return e.message || 'Die Anfrage ist fehlgeschlagen.';
    }
  }
  return e instanceof Error ? e.message : String(e);
}

/** Endpunkte, bei denen ein 401 „falsche Eingabe“ bedeutet und keine abgelaufene Sitzung ist. */
const AUTH_PATHS = new Set(['/login', '/login/totp', '/setup', '/register', '/reset', '/account/password', '/account/totp/setup', '/account/totp/disable']);

export class HttpApi implements Api {
  readonly clientId = makeClientId();
  /** wird bei 401 aufgerufen (Sitzung abgelaufen) */
  onUnauthorized: (() => void) | null = null;

  constructor(private base = '/api') {}

  private async req(method: string, path: string, body?: unknown, raw = false): Promise<any> {
    const headers: Record<string, string> = { 'X-Requested-With': 'knowdock' };
    let payload: BodyInit | undefined;
    if (method !== 'GET') headers['X-Client-Id'] = this.clientId;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await fetch(this.base + path, { method, headers, body: payload, credentials: 'same-origin' });
    } catch (e) {
      throw new NetworkError(String(e));
    }
    if (res.status === 204) return null;
    if (raw && res.ok) return res;
    let data: any = null;
    const text = await res.text();
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (!res.ok) {
      if (res.status === 409 && data && data.page) throw new ConflictError(data.page as Page);
      if (res.status === 401 && !AUTH_PATHS.has(path)) this.onUnauthorized?.();
      // Gateway-Fehler (Server weg hinter Proxy) als Netzwerkfehler behandeln
      if (res.status === 502 || res.status === 503 || res.status === 504) throw new NetworkError('HTTP ' + res.status);
      throw new ApiError(res.status, data?.error ?? 'http_' + res.status, data?.message ?? res.statusText, data);
    }
    return data;
  }

  // ---- Konto
  me() { return this.req('GET', '/me') as Promise<Me>; }
  setup(body: { email: string; name: string; password: string }) { return this.req('POST', '/setup', body) as Promise<User>; }
  invite(token: string) { return this.req('GET', '/invites/' + encodeURIComponent(token)) as Promise<InviteInfo>; }
  register(body: { token: string; email: string; name: string; password: string }) { return this.req('POST', '/register', body) as Promise<User>; }
  login(body: { email: string; password: string }) { return this.req('POST', '/login', body) as Promise<LoginResult>; }
  loginTotp(body: { ticket: string; code: string }) { return this.req('POST', '/login/totp', body) as Promise<{ user: User }>; }
  async logout() { await this.req('POST', '/logout'); }
  updateAccount(body: { name: string }) { return this.req('PATCH', '/account', body) as Promise<User>; }
  async changePassword(body: { current: string; next: string }) { await this.req('POST', '/account/password', body); }
  totpSetup(password: string) { return this.req('POST', '/account/totp/setup', { password }) as Promise<TotpSetup>; }
  totpEnable(code: string) { return this.req('POST', '/account/totp/enable', { code }) as Promise<{ backupCodes: string[] }>; }
  async totpDisable(body: { password: string; code: string }) { await this.req('POST', '/account/totp/disable', body); }
  async resetPassword(body: { token: string; password: string }) { await this.req('POST', '/reset', body); }

  // ---- API-Tokens
  async tokens() { return ((await this.req('GET', '/tokens')) as { tokens: ApiToken[] }).tokens; }
  createToken(body: { name: string; scope: Scope }) { return this.req('POST', '/tokens', body) as Promise<NewToken>; }
  async deleteToken(id: string) { await this.req('DELETE', '/tokens/' + encodeURIComponent(id)); }

  // ---- Admin
  async adminUsers() { return ((await this.req('GET', '/admin/users')) as { users: User[] }).users; }
  adminCreateInvite(email?: string) {
    return this.req('POST', '/admin/invites', email ? { email } : {}) as Promise<{ token: string; url: string; expires: number }>;
  }
  async adminInvites() { return ((await this.req('GET', '/admin/invites')) as { invites: Invite[] }).invites; }
  async adminDeleteInvite(token: string) { await this.req('DELETE', '/admin/invites/' + encodeURIComponent(token)); }
  adminReset(id: string) { return this.req('POST', '/admin/users/' + encodeURIComponent(id) + '/reset') as Promise<{ url: string }>; }
  async adminDeleteUser(id: string) { await this.req('DELETE', '/admin/users/' + encodeURIComponent(id)); }

  // ---- Baum & Seiten
  async tree(): Promise<TreeData> {
    const t = (await this.req('GET', '/tree')) as Partial<TreeData>;
    return { pages: t.pages ?? [], sharedRoots: t.sharedRoots ?? [] };
  }
  getPage(id: string) { return this.req('GET', '/pages/' + encodeURIComponent(id)) as Promise<Page>; }
  createPage(body: CreateBody) { return this.req('POST', '/pages', body) as Promise<Page>; }
  updatePage(id: string, body: UpdateBody) { return this.req('PUT', '/pages/' + encodeURIComponent(id), body) as Promise<Page>; }
  movePage(id: string, body: MoveBody) { return this.req('POST', '/pages/' + encodeURIComponent(id) + '/move', body) as Promise<PageMeta>; }
  async deletePage(id: string) { await this.req('DELETE', '/pages/' + encodeURIComponent(id)); }
  async trash() { return ((await this.req('GET', '/trash')) as { pages: PageMeta[] }).pages; }
  restore(id: string) { return this.req('POST', '/pages/' + encodeURIComponent(id) + '/restore') as Promise<PageMeta>; }
  async purge(id: string) { await this.req('DELETE', '/pages/' + encodeURIComponent(id) + '/purge'); }

  // ---- Teilen
  async shares(pageId: string) { return ((await this.req('GET', '/pages/' + encodeURIComponent(pageId) + '/shares')) as { shares: Share[] }).shares; }
  async setShare(pageId: string, body: { email: string; role: ShareRole }) {
    return ((await this.req('PUT', '/pages/' + encodeURIComponent(pageId) + '/shares', body)) as { shares: Share[] }).shares;
  }
  async removeShare(pageId: string, userId: string) { await this.req('DELETE', '/pages/' + encodeURIComponent(pageId) + '/shares/' + encodeURIComponent(userId)); }

  // ---- Suche, Graph, Assets, Export
  async search(q: string, limit = 20) {
    return ((await this.req('GET', '/search?q=' + encodeURIComponent(q) + '&limit=' + limit)) as { results: SearchResult[] }).results;
  }
  async backlinks(id: string) {
    return ((await this.req('GET', '/pages/' + encodeURIComponent(id) + '/backlinks')) as { pages: SearchResult[] }).pages;
  }
  graph() { return this.req('GET', '/graph') as Promise<GraphData>; }
  uploadAsset(file: Blob, name: string) {
    const fd = new FormData();
    fd.append('file', file, name);
    return this.req('POST', '/assets', fd) as Promise<{ id: string; url: string; mime: string }>;
  }
  async exportAll() {
    const a = document.createElement('a');
    a.href = this.base + '/export';
    a.download = 'knowdock-export.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  events(onEvent: (e: ServerEvent) => void, onState: (s: ConnState) => void): () => void {
    let es: EventSource | null = null;
    let stopped = false;
    let delay = 1000;
    let timer = 0;
    const connect = () => {
      if (stopped) return;
      onState('connecting');
      es = new EventSource(this.base + '/events', { withCredentials: true });
      es.onopen = () => {
        delay = 1000;
        onState('open');
      };
      es.onmessage = (m) => {
        try { onEvent(JSON.parse(m.data) as ServerEvent); } catch { /* ignorieren */ }
      };
      es.onerror = () => {
        es?.close();
        es = null;
        onState('closed');
        if (stopped) return;
        timer = window.setTimeout(connect, delay);
        delay = Math.min(30000, delay * 2);
      };
    };
    const online = () => {
      if (!es && !stopped) {
        clearTimeout(timer);
        delay = 1000;
        connect();
      }
    };
    window.addEventListener('online', online);
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      es?.close();
      window.removeEventListener('online', online);
    };
  }
}
