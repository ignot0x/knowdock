# knowdock REST API (Vertrag zwischen server/ und web/)

Basis: `/api`, JSON (UTF-8). Zeiten: Unix-Millisekunden (`i64`). IDs: UUID v7 als String.
Server lauscht auf `KNOWDOCK_ADDR` (Default `0.0.0.0:8080`), Daten in `KNOWDOCK_DATA` (Default `/data`, lokal `./data`).
Fehlerformat: `{ "error": "code", "message": "text" }` mit passendem HTTP-Status.

## Auth (Single-User)
Passwort aus env `KNOWDOCK_PASSWORD`. Ist es nicht gesetzt, ist Auth deaktiviert (`/api/me` liefert dann `{"auth":false}`) und es wird beim Start eine Warnung geloggt.
Session: Cookie `kd_session` (HttpOnly, SameSite=Strict, Path=/, Secure wenn `KNOWDOCK_SECURE_COOKIE=1`), 30 Tage gültig, serverseitig in SQLite.
Alle `/api/*` außer `/api/health`, `/api/login`, `/api/me` liefern ohne gültige Session `401 {"error":"unauthorized"}`.
Sessions sind an einen Fingerprint des aktuellen Passworts gebunden: Nach einer Änderung von `KNOWDOCK_PASSWORD` (und Neustart) sind alle bestehenden Sessions ungültig.
Login-Rate-Limit pro Client-IP (TCP-Gegenstelle). Mit `KNOWDOCK_TRUST_PROXY=1` (Default aus) wird stattdessen die letzte IP aus `X-Forwarded-For` verwendet – nur aktivieren, wenn knowdock ausschließlich über einen eigenen Reverse-Proxy erreichbar ist, der den Header setzt.

| Methode | Pfad | Body | Antwort |
|---|---|---|---|
| GET | `/api/health` | – | `{"ok":true}` |
| GET | `/api/me` | – | `{"auth":bool,"loggedIn":bool}` |
| POST | `/api/login` | `{"password":"…"}` | 204 + Set-Cookie, 401 falsches PW, 429 bei >10 Versuchen/Minute/IP |
| POST | `/api/logout` | – | 204 |

## Datentypen
```ts
PageMeta = { id: string, parentId: string|null, title: string, icon: string|null,
             sortKey: string, rev: number, updated: number, hasChildren: boolean }
Page     = PageMeta & { content: string, created: number }   // content = Markdown
```
`sortKey`: Fractional-Index-String (lexikografisch sortiert, Base62 `0-9A-Za-z`). Geschwister werden nach `sortKey` sortiert.
`title` ist eigenständig (nicht aus dem Markdown abgeleitet). Leerer Titel => UI zeigt „Ohne Titel“.

## Seiten
| Methode | Pfad | Body | Antwort |
|---|---|---|---|
| GET | `/api/tree` | – | `{ pages: PageMeta[] }` alle nicht gelöschten Seiten (flach; Client baut Baum) |
| POST | `/api/pages` | `{ parentId?: string|null, title?: string, content?: string, afterId?: string|null, icon?: string }` | `201 Page`. Ohne `afterId` ans Ende der Geschwister. |
| GET | `/api/pages/:id` | – | `Page` / 404 |
| PUT | `/api/pages/:id` | `{ rev: number, title?: string, content?: string, icon?: string|null }` | `Page` (rev+1). Ist `rev` ≠ aktueller rev → `409 { error:"conflict", page: Page }` |
| POST | `/api/pages/:id/move` | `{ parentId: string|null, beforeId?: string|null, afterId?: string|null }` | `PageMeta`. Server berechnet `sortKey` zwischen den Nachbarn. Zyklus (in eigenen Nachfahren) → 400 |
| DELETE | `/api/pages/:id` | – | 204. Soft-Delete inkl. aller Nachfahren (Papierkorb) |
| GET | `/api/trash` | – | `{ pages: PageMeta[] }` |
| POST | `/api/pages/:id/restore` | – | `PageMeta` (stellt Seite + mit ihr gelöschte Nachfahren wieder her; ist Parent gelöscht → Root) |
| DELETE | `/api/pages/:id/purge` | – | 204 endgültig löschen (nur aus Papierkorb) |

## Links, Suche, Graph
Wikilinks: `[[Titel]]` oder `[[Titel|Anzeigetext]]` im Content. Auflösung: exakter Titel (case-insensitive), erste Seite nach `updated` desc. Links werden bei jedem PUT/POST neu indiziert; nicht auflösbare Links werden als `dst_title` gespeichert und aufgelöst, sobald eine passende Seite entsteht/umbenannt wird.

| Methode | Pfad | Antwort |
|---|---|---|
| GET | `/api/search?q=…&limit=20` | `{ results: [{ id, title, snippet }] }` — FTS5 über Titel+Content, Präfixsuche, `snippet` mit `\u0001`…`\u0002` um Treffer |
| GET | `/api/pages/:id/backlinks` | `{ pages: [{ id, title, snippet }] }` |
| GET | `/api/graph` | `{ nodes: [{ id, title, parentId }], edges: [{ src, dst, kind: "link"|"child" }] }` |

## Assets (Bilder)
| Methode | Pfad | Body | Antwort |
|---|---|---|---|
| POST | `/api/assets` | `multipart/form-data` Feld `file` (max 20 MB, nur `image/*`) | `201 { id, url: "/api/assets/<id>", mime }` |
| GET | `/api/assets/:id` | – | Bytes, `Cache-Control: public, max-age=31536000, immutable` |

Markdown-Referenz: `![alt](/api/assets/<id>)`.

## Export
`GET /api/export` → `application/zip`: Ordnerstruktur nach Baum. Seite ohne Kinder: `Titel.md`; Seite mit Kindern: `Titel.md` + Ordner `Titel/` mit den Kindern. Dateinamen bereinigt, Duplikate mit ` (2)`. Assets unter `_assets/`.

## Live-Updates
`GET /api/events` → `text/event-stream`. Events (`data:` JSON):
```ts
{ type: "page", page: PageMeta }       // erstellt/geändert/verschoben
{ type: "deleted", ids: string[] }
{ type: "restored", ids: string[] }
```
Jeder Schreib-Request darf Header `X-Client-Id` senden; der Server liefert ihn als Feld `origin` im Event mit, damit der Client eigene Echos ignorieren kann. Heartbeat-Kommentar alle 25 s.

## Statische Dateien
Alles außerhalb `/api` wird aus dem eingebetteten `web/dist` ausgeliefert (rust-embed). Unbekannte Pfade ohne Dateiendung → `index.html` (SPA). Dateien unter `/assets/` (Vite-Hash) mit `immutable`-Cache, `index.html`, `sw.js`, `manifest.webmanifest` mit `no-cache`. Liefert `.br`/`.gz`-Varianten je nach `Accept-Encoding`, falls im Build vorhanden.
