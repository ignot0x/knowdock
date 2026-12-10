/** REST-Client nach docs/API.md (+ gemeinsame Schnittstelle für den In-Memory-Mock). */
import type { GraphData, Page, PageMeta, SearchResult, ServerEvent } from '../contracts';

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

export interface Me {
  auth: boolean;
  loggedIn: boolean;
}

export type ConnState = 'connecting' | 'open' | 'closed';

export interface Api {
  readonly clientId: string;
  me(): Promise<Me>;
  login(password: string): Promise<void>;
  logout(): Promise<void>;
  tree(): Promise<PageMeta[]>;
  getPage(id: string): Promise<Page>;
  createPage(body: CreateBody): Promise<Page>;
  /** wirft ConflictError bei 409 */
  updatePage(id: string, body: UpdateBody): Promise<Page>;
  movePage(id: string, body: MoveBody): Promise<PageMeta>;
  deletePage(id: string): Promise<void>;
  trash(): Promise<PageMeta[]>;
  restore(id: string): Promise<PageMeta>;
  purge(id: string): Promise<void>;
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

export class HttpApi implements Api {
  readonly clientId = makeClientId();
  /** wird bei 401 aufgerufen (Session abgelaufen) */
  onUnauthorized: (() => void) | null = null;

  constructor(private base = '/api') {}

  private async req(method: string, path: string, body?: unknown, raw = false): Promise<any> {
    const headers: Record<string, string> = {};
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
      if (res.status === 401 && path !== '/login') this.onUnauthorized?.();
      // Gateway-Fehler (Server weg hinter Proxy) als Netzwerkfehler behandeln
      if (res.status === 502 || res.status === 503 || res.status === 504) throw new NetworkError('HTTP ' + res.status);
      throw new ApiError(res.status, data?.error ?? 'http_' + res.status, data?.message ?? res.statusText, data);
    }
    return data;
  }

  me() { return this.req('GET', '/me') as Promise<Me>; }
  async login(password: string) { await this.req('POST', '/login', { password }); }
  async logout() { await this.req('POST', '/logout'); }
  async tree() { return ((await this.req('GET', '/tree')) as { pages: PageMeta[] }).pages; }
  getPage(id: string) { return this.req('GET', '/pages/' + encodeURIComponent(id)) as Promise<Page>; }
  createPage(body: CreateBody) { return this.req('POST', '/pages', body) as Promise<Page>; }
  updatePage(id: string, body: UpdateBody) { return this.req('PUT', '/pages/' + encodeURIComponent(id), body) as Promise<Page>; }
  movePage(id: string, body: MoveBody) { return this.req('POST', '/pages/' + encodeURIComponent(id) + '/move', body) as Promise<PageMeta>; }
  async deletePage(id: string) { await this.req('DELETE', '/pages/' + encodeURIComponent(id)); }
  async trash() { return ((await this.req('GET', '/trash')) as { pages: PageMeta[] }).pages; }
  restore(id: string) { return this.req('POST', '/pages/' + encodeURIComponent(id) + '/restore') as Promise<PageMeta>; }
  async purge(id: string) { await this.req('DELETE', '/pages/' + encodeURIComponent(id) + '/purge'); }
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
