import { describe, expect, it } from 'vitest';
import type { PageMeta, ServerEvent, SharedRoot } from '../../contracts';
import type { Api } from '../api';
import { Store } from '../store';

const meta = (id: string, parentId: string | null, role: PageMeta['role'], ownerId = 'anna', shared = false): PageMeta => ({
  id, parentId, title: id, icon: null, sortKey: id, rev: 1, updated: 1, hasChildren: false, ownerId, role, shared, updatedBy: null,
});

/** Minimal-API: liefert den übergebenen Baum und sammelt SSE-Listener */
function fakeApi(pages: PageMeta[], roots: SharedRoot[]): { api: Api; emit: (e: ServerEvent) => void } {
  const listeners: ((e: ServerEvent) => void)[] = [];
  const api = {
    clientId: 'test',
    tree: async () => ({ pages, sharedRoots: roots }),
    events: (onEvent: (e: ServerEvent) => void) => {
      listeners.push(onEvent);
      return () => undefined;
    },
  } as unknown as Api;
  return { api, emit: (e) => listeners.forEach((l) => l(e)) };
}

const PAGES = (): PageMeta[] => [
  meta('a', null, 'owner'),
  meta('b', null, 'owner'),
  meta('a1', 'a', 'owner'),
  meta('s', null, 'edit', 'bob'), // geteilte Wurzel (Bearbeiten)
  meta('s1', 's', 'edit', 'bob'),
  meta('s2', 's1', 'read', 'bob'),
  meta('r', null, 'read', 'bob'), // geteilte Wurzel (nur lesen)
];
const ROOTS: SharedRoot[] = [{ id: 's', role: 'edit', ownerName: 'Bob' }, { id: 'r', role: 'read', ownerName: 'Bob' }];

async function mk(): Promise<{ st: Store; emit: (e: ServerEvent) => void; pages: PageMeta[] }> {
  const pages = PAGES();
  const { api, emit } = fakeApi(pages, ROOTS);
  const st = new Store(api);
  await st.loadTree();
  st.connect();
  return { st, emit, pages };
}

describe('Store: Baum mit geteilten Teilbäumen', () => {
  it('trennt eigene Wurzeln von geteilten Teilbäumen', async () => {
    const { st } = await mk();
    expect(st.children(null).map((p) => p.id)).toEqual(['a', 'b']);
    expect(st.sharedPages().map((p) => p.id)).toEqual(['s', 'r']);
    expect(st.sharedOwner('s')).toBe('Bob');
    expect(st.children('s').map((p) => p.id)).toEqual(['s1']);
    expect(st.rootOf('s2')).toBe('s');
    expect(st.rootOf('a1')).toBe('a');
    expect(st.ancestors('s2').map((p) => p.id)).toEqual(['s', 's1']);
  });

  it('Berechtigungen', async () => {
    const { st } = await mk();
    // bearbeiten
    expect(st.canEdit('a')).toBe(true);
    expect(st.canEdit('s')).toBe(true);
    expect(st.canEdit('s2')).toBe(false);
    expect(st.canEdit('r')).toBe(false);
    expect(st.canEdit('gibtsnicht')).toBe(false);
    // Unterseite anlegen
    expect(st.canCreate(null)).toBe(true);
    expect(st.canCreate('s')).toBe(true);
    expect(st.canCreate('s2')).toBe(false);
    // löschen (Freigabe-Wurzel eines fremden Teilbaums nicht)
    expect(st.canDelete('a')).toBe(true);
    expect(st.canDelete('s1')).toBe(true);
    expect(st.canDelete('s')).toBe(false);
    expect(st.canDelete('s2')).toBe(false);
    // verschieben: eigene Seiten nur in den eigenen Baum, fremde nur innerhalb ihres Teilbaums
    expect(st.canMove('a1', 'b')).toBe(true);
    expect(st.canMove('a1', null)).toBe(true);
    expect(st.canMove('a1', 's')).toBe(false);
    expect(st.canMove('s1', 's')).toBe(true);
    expect(st.canMove('s1', null)).toBe(false);
    expect(st.canMove('s1', 'a')).toBe(false);
    expect(st.canMove('s', null)).toBe(false);
    expect(st.canMove('s2', 's')).toBe(false);
    // teilen darf nur der Besitzer
    expect(st.canShare('a')).toBe(true);
    expect(st.canShare('s')).toBe(false);
  });

  it('nur lesen: lokale Änderungen werden verworfen', async () => {
    const { st } = await mk();
    st.edit('s2', { title: 'geändert' });
    expect(st.pages.get('s2')!.title).toBe('s2');
    expect(st.hasLocalEdits('s2')).toBe(false);
    st.edit('r', { icon: '📌' });
    expect(st.pages.get('r')!.icon).toBeNull();
    expect(st.hasLocalEdits('r')).toBe(false);
  });

  it('Zugriff verweigert: Anlegen, Verschieben, Löschen', async () => {
    const { st } = await mk();
    const errs: string[] = [];
    st.on((e) => { if (e.type === 'error') errs.push(e.message); });
    expect(await st.create('s2')).toBeNull();
    expect(await st.remove('s')).toBe(false);
    expect(await st.remove('s2')).toBe(false);
    expect(errs.length).toBe(3);
  });

  it('access-Event lädt den Baum neu', async () => {
    const { st, emit, pages } = await mk();
    // Freigabe für „r“ entzogen
    pages.splice(pages.findIndex((p) => p.id === 'r'), 1);
    emit({ type: 'access' });
    await new Promise((r) => setTimeout(r, 10));
    expect(st.pages.has('r')).toBe(false);
    expect(st.sharedPages().map((p) => p.id)).toEqual(['s']);
  });

  it('geöffnete Seite ohne Zugriff → current-deleted', async () => {
    const { st, emit, pages } = await mk();
    st.currentId = 'r';
    st.current = { ...st.pages.get('r')!, content: '', created: 0 };
    let deleted = false;
    st.on((e) => { if (e.type === 'current-deleted') deleted = true; });
    pages.splice(pages.findIndex((p) => p.id === 'r'), 1);
    emit({ type: 'access' });
    await new Promise((r) => setTimeout(r, 10));
    expect(deleted).toBe(true);
    expect(st.currentId).toBeNull();
  });
});
