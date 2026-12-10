# knowdock REST API (Vertrag zwischen server/ und web/)

Basis: `/api`, JSON (UTF-8). Zeiten: Unix-Millisekunden (`i64`). IDs: UUID v7 als String.
Server lauscht auf `KNOWDOCK_ADDR` (Default `0.0.0.0:8080`), Daten in `KNOWDOCK_DATA` (Default `/data`, lokal `./data`).
Fehlerformat: `{ "error": "code", "message": "text" }` mit passendem HTTP-Status.

## Auth (Mehrbenutzer, E-Mail + Passwort, optional 2FA) — v2
`KNOWDOCK_PASSWORD` entfällt (wird ignoriert, Warnung im Log). Es gibt immer Auth.
**Ersteinrichtung:** Existiert kein Benutzer, liefert `/api/me` `{ setup: true }`; `POST /api/setup` legt den ersten Benutzer als Admin an. Bereits vorhandene Seiten (aus v1) gehören danach diesem Admin. `/api/setup` liefert 409, sobald ein Benutzer existiert.
**Registrierung** nur per Einladung (Admin erzeugt Einladungslink, 7 Tage gültig, einmalig).
**Passwörter:** Argon2id (m=19 MiB, t=2, p=1), min. 10 Zeichen, max. 256, gegen eingebaute Liste häufiger Passwörter geprüft (`400 weak_password`). E-Mails werden getrimmt + kleingeschrieben gespeichert.
**Sessions:** Cookie `kd_session` (HttpOnly, SameSite=Strict, Path=/, Secure wenn `KNOWDOCK_SECURE_COOKIE=1`), 256-bit Zufall, in DB nur als SHA-256 gespeichert, 30 Tage gleitend. Bei Login neue Session-ID. Passwortänderung beendet alle anderen Sessions des Benutzers.
**CSRF:** Alle nicht-GET-Requests mit Cookie-Auth müssen `Content-Type: application/json` oder `multipart/form-data` haben UND Header `X-Requested-With: knowdock` senden, sonst 403.
**Rate-Limit:** Login/2FA/Setup/Register: 10 Versuche/Minute pro IP und 10/15 Minuten pro E-Mail → 429. Fehlermeldungen verraten nicht, ob eine E-Mail existiert (Dummy-Hash bei unbekannter E-Mail). `KNOWDOCK_TRUST_PROXY=1` wie bisher.
**2FA (TOTP, RFC 6238, SHA1, 6 Stellen, 30 s, ±1 Fenster, kein Wiederverwenden desselben Codes):** Secret verschlüsselt (AES-256-GCM / ChaCha20-Poly1305) mit Server-Schlüssel aus `KNOWDOCK_SECRET` bzw. automatisch erzeugter Datei `<data>/secret.key` (0600). 10 Backup-Codes (einmalig, gehasht).
**API-Tokens:** `Authorization: Bearer kd_<base62>` gilt für `/api/*` (außer Konto-/Admin-/Token-Endpunkte → 403) und `/mcp`. Scope `read` erlaubt nur GET bzw. lesende MCP-Tools (sonst 403 `insufficient_scope`). Token nur als SHA-256 gespeichert, Klartext nur einmal bei Erzeugung. Bearer-Requests brauchen kein CSRF-Header.

| Methode | Pfad | Body | Antwort |
|---|---|---|---|
| GET | `/api/health` | – | `{"ok":true}` |
| GET | `/api/me` | – | `{ setup: bool, user: User \| null }` (nie 401) |
| POST | `/api/setup` | `{ email, name, password }` | `201 User` + Session-Cookie |
| GET | `/api/invites/:token` | – | `{ email: string\|null, valid: true }` / 404 |
| POST | `/api/register` | `{ token, email, name, password }` | `201 User` + Cookie. Ist im Invite eine E-Mail fest, muss sie passen. 409 `email_taken` |
| POST | `/api/login` | `{ email, password }` | `200 { user: User }` + Cookie, oder `200 { totpRequired: true, ticket }` (ticket 5 min gültig), 401 `invalid_credentials`, 429 |
| POST | `/api/login/totp` | `{ ticket, code }` (6-stelliger Code oder Backup-Code) | `200 { user }` + Cookie / 401 |
| POST | `/api/logout` | – | 204 |
| PATCH | `/api/account` | `{ name }` | `User` |
| POST | `/api/account/password` | `{ current, next }` | 204 |
| POST | `/api/account/totp/setup` | `{ password }` | `{ secret, otpauthUrl }` (noch nicht aktiv) |
| POST | `/api/account/totp/enable` | `{ code }` | `{ backupCodes: string[] }` |
| POST | `/api/account/totp/disable` | `{ password, code }` | 204 |
| GET | `/api/tokens` | – | `{ tokens: [{ id, name, scope, created, lastUsed }] }` |
| POST | `/api/tokens` | `{ name, scope: "read"\|"write" }` | `201 { id, name, scope, token }` |
| DELETE | `/api/tokens/:id` | – | 204 |
| GET | `/api/admin/users` | – | `{ users: User[] }` (nur Admin) |
| POST | `/api/admin/invites` | `{ email?: string }` | `201 { token, url: "/invite/<token>", expires }` |
| GET | `/api/admin/invites` | – | `{ invites: [{ token, email, expires }] }` |
| DELETE | `/api/admin/invites/:token` | – | 204 |
| POST | `/api/admin/users/:id/reset` | – | `{ url: "/reset/<token>" }` einmaliger Link (24 h) zum Neusetzen des Passworts, deaktiviert 2FA und beendet Sessions |
| POST | `/api/reset` | `{ token, password }` | 204 |
| DELETE | `/api/admin/users/:id` | – | 204, löscht Benutzer + seine Seiten (nicht sich selbst) |

```ts
User = { id: string, email: string, name: string, isAdmin: boolean, totpEnabled: boolean, created: number }
```

## Datentypen
```ts
PageMeta = { id: string, parentId: string|null, title: string, icon: string|null,
             sortKey: string, rev: number, updated: number, hasChildren: boolean,
             ownerId: string, role: "owner"|"edit"|"read", shared: boolean, updatedBy: string|null }
Page     = PageMeta & { content: string, created: number }   // content = Markdown
```
`sortKey`: Fractional-Index-String (lexikografisch sortiert, Base62 `0-9A-Za-z`). Geschwister werden nach `sortKey` sortiert.
`title` ist eigenständig (nicht aus dem Markdown abgeleitet). Leerer Titel => UI zeigt „Ohne Titel“.
`role`: effektive Rolle des aktuellen Benutzers. `shared`: Seite (oder ein Vorfahr) ist mit jemandem geteilt (nur für Owner relevant, für Icon). `updatedBy`: Name des letzten Bearbeiters.

## Bereiche & Teilen
Jeder Benutzer hat einen eigenen Seitenbaum (`pages.owner_id`). Ein Owner kann eine Seite **inkl. aller (auch künftigen) Unterseiten** mit einem anderen Benutzer teilen: Rolle `read` oder `edit`.
Effektive Rolle für eine Seite = `owner`, wenn eigene Seite, sonst die höchste Freigabe auf der Seite selbst oder einem Vorfahren; keine → 404 (nicht 403, um Existenz nicht zu verraten).
`edit` darf: Inhalt/Titel/Icon ändern, Unterseiten innerhalb des geteilten Teilbaums anlegen (Owner = Owner des Teilbaums), innerhalb des Teilbaums verschieben, Unterseiten (nicht die Freigabe-Wurzel) in den Papierkorb legen, Bilder hochladen. `read` darf nur lesen. Teilen/Freigaben ändern darf nur der Owner.
`GET /api/tree` liefert eigene Seiten + alle für mich freigegebenen Teilbäume. Die Wurzel eines fremden Teilbaums hat für mich `parentId: null` und steht in `sharedRoots`.
Suche, Backlinks, Graph, Wikilink-Auflösung, SSE-Events: nur über Seiten, auf die der Benutzer Zugriff hat. Papierkorb, Export: nur eigene Seiten.

| Methode | Pfad | Body | Antwort |
|---|---|---|---|
| GET | `/api/tree` | – | `{ pages: PageMeta[], sharedRoots: [{ id, role, ownerName }] }` |
| GET | `/api/pages/:id/shares` | – | `{ shares: [{ userId, email, name, role }] }` (nur Owner) |
| PUT | `/api/pages/:id/shares` | `{ email, role: "read"\|"edit" }` | `{ shares: [...] }`; unbekannte E-Mail → 404 `user_not_found`; sich selbst → 400 |
| DELETE | `/api/pages/:id/shares/:userId` | – | 204 |

Assets: hochladender Benutzer = Owner; lesbar für jeden Benutzer, der eine Seite lesen darf, die das Asset referenziert (plus Owner).

## MCP-Schnittstelle (für AI-Agents)
`POST /mcp` — Model Context Protocol, Transport „Streamable HTTP“ (JSON-RPC 2.0), zustandslos (keine Session-ID nötig; `GET /mcp` → 405). Auth ausschließlich per `Authorization: Bearer kd_…`. Unterstützt `initialize` (aktuelle Protokollversion aushandeln, `serverInfo: { name: "knowdock" }`, capability `tools`), `notifications/initialized`, `ping`, `tools/list`, `tools/call`. Antworten als `application/json` (kein SSE nötig). Origin-Header, falls vorhanden, muss zum Host passen.
Tools (Ergebnisse als Text-Content in Markdown bzw. kompaktem JSON; Fehler als `isError: true`):
- lesend: `search_pages { query, limit? }`, `list_pages { parentId? }` (Kinder bzw. Wurzeln, mit id/title/hasChildren), `get_page { id? , title? }` (Markdown inkl. Titel, id, Breadcrumb-Pfad), `get_backlinks { id }`
- schreibend (nur Scope `write`, bei `read` nicht in tools/list): `create_page { title, content?, parentId? }`, `update_page { id, title?, content?, mode?: "replace"|"append"|"prepend" }` (ohne rev – Server mergt nicht, letzte Änderung gewinnt, SSE-Event wird gesendet), `move_page { id, parentId, afterId? }`, `delete_page { id }` (Papierkorb)
Jedes Tool mit sauberem `inputSchema` und kurzer, agent-freundlicher `description`.

## Seiten
| Methode | Pfad | Body | Antwort |
|---|---|---|---|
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
| GET | `/api/assets/:id` | – | Bytes, `Cache-Control: private, max-age=31536000, immutable` |

Markdown-Referenz: `![alt](/api/assets/<id>)`.

## Export
`GET /api/export` → `application/zip`: Ordnerstruktur nach Baum. Seite ohne Kinder: `Titel.md`; Seite mit Kindern: `Titel.md` + Ordner `Titel/` mit den Kindern. Dateinamen bereinigt, Duplikate mit ` (2)`. Assets unter `_assets/`.

## Live-Updates
`GET /api/events` → `text/event-stream`. Events (`data:` JSON):
```ts
{ type: "page", page: PageMeta }       // erstellt/geändert/verschoben
{ type: "deleted", ids: string[] }
{ type: "restored", ids: string[] }
{ type: "access" }                     // meine Freigaben haben sich geändert → Baum neu laden
```
Jeder Schreib-Request darf Header `X-Client-Id` senden; der Server liefert ihn als Feld `origin` im Event mit, damit der Client eigene Echos ignorieren kann. Heartbeat-Kommentar alle 25 s.

## Statische Dateien
Alles außerhalb `/api` wird aus dem eingebetteten `web/dist` ausgeliefert (rust-embed). Unbekannte Pfade ohne Dateiendung → `index.html` (SPA). Dateien unter `/assets/` (Vite-Hash) mit `immutable`-Cache, `index.html`, `sw.js`, `manifest.webmanifest` mit `no-cache`. Liefert `.br`/`.gz`-Varianten je nach `Accept-Encoding`, falls im Build vorhanden.
