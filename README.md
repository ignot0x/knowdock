# knowdock

Selbst-hostbare Markdown-Notizen à la Notion/Obsidian – die komplette Oberfläche wird per **WebGL2 auf der GPU** in einen einzigen Canvas gezeichnet. Ein statisches Rust-Binary (axum + SQLite) liefert API und Frontend aus; das Docker-Image ist ~11 MB groß.

## Starten

```bash
docker compose up -d --build
```

→ http://localhost:8080 – beim ersten Aufruf legst du dein Admin-Konto (E-Mail + Passwort) an. Weitere Benutzer lädst du unter *Einstellungen → Admin* per Einladungslink ein.

Daten liegen in `./data` (SQLite-DB + hochgeladene Bilder). Der Container läuft als UID 65532 – auf Linux ggf. `sudo chown -R 65532:65532 data`.

| Variable | Default | Bedeutung |
|---|---|---|
| `KNOWDOCK_SECRET` | auto | Schlüssel zum Verschlüsseln der 2FA-Secrets; ohne Angabe wird `data/secret.key` erzeugt (mit sichern!) |
| `KNOWDOCK_SECURE_COOKIE` | `0` | Hinter HTTPS auf `1` setzen |
| `KNOWDOCK_TRUST_PROXY` | `0` | `1` = Client-IP aus `X-Forwarded-For` (Login-Rate-Limit) |
| `KNOWDOCK_ADDR` | `0.0.0.0:8080` | Listen-Adresse |
| `KNOWDOCK_DATA` | `/data` | Datenordner |

Backup: `./data` sichern, oder in der App per Strg+P → „Export“ ein ZIP mit allen Seiten als `.md`-Dateien (Ordnerstruktur = Seitenbaum) laden.

## Funktionen
- Seiten mit beliebig tief verschachtelten Unterseiten, Drag&Drop im Baum, Papierkorb
- WYSIWYG-Editor auf Markdown-Basis (Formatierungsleiste bei Auswahl, Markdown-Kürzel beim Tippen), Überschriften, Listen, Checklisten, Zitate, Callouts `> [!note]`, Code, Bilder
- Tabellen direkt im Grid bearbeiten (Tab/Enter, Zeilen/Spalten per Hover-Button, Ausrichtung), gespeichert als GFM-Tabelle
- `[[Wikilinks]]` mit Autovervollständigung, Backlinks, Graph-Ansicht
- Strg+P / Strg+K Befehlspalette mit Volltextsuche (SQLite FTS5), `/`-Slash-Menü, Strg+F
- Bilder per Paste/Drop, Autosave, Konflikterkennung, Live-Sync zwischen Tabs/Geräten (SSE)
- Offline-fähig (PWA + IndexedDB), installierbar, Dark/Light, mobil mit Drawer und Tastatur-Toolbar
- F2: Debug-Overlay (FPS, Frame-Zeit, Draw-Calls)

## Konten & Sicherheit
- Jeder Benutzer hat einen eigenen Bereich. Seiten (inkl. Unterseiten) lassen sich mit anderen Benutzern teilen – *Lesen* oder *Bearbeiten*.
- Passwörter mit Argon2id, Rate-Limits, CSRF-Schutz, optional 2FA per Authenticator-App mit Backup-Codes.
- Hinter einem HTTPS-Reverse-Proxy betreiben und `KNOWDOCK_SECURE_COOKIE=1` setzen.

## MCP – knowdock für AI-Agents
knowdock spricht das Model Context Protocol unter `/mcp`. Unter *Einstellungen → API-Tokens* ein Token erzeugen (*Lesen* oder *Lesen + Schreiben*), dann z.B. in Claude Code:

```bash
claude mcp add --transport http knowdock https://notes.example.com/mcp --header "Authorization: Bearer kd_…"
```

Tools: `search_pages`, `list_pages`, `get_page`, `get_backlinks` und mit Schreibrecht `create_page`, `update_page`, `move_page`, `delete_page`.

## Entwicklung

```bash
cd server && cargo run          # API auf :8080, Daten in server/data
cd web && npm install && npm run dev   # http://localhost:5173 (Proxy /api → 8080)
```

Tests: `cd server && cargo test` · `cd web && npm test && npm run typecheck`
Renderer-Benchmark: http://localhost:5173/bench.html · Canvas2D-Fallback erzwingen: `?canvas2d` · ohne Server: `?mock`

### Aufbau
- `server/` – Rust: `pages.rs` (CRUD/Move mit Fractional Indexing), `search.rs` (FTS5), `wikilink.rs`, `auth.rs`, `assets.rs`, `export.rs`, `events.rs` (SSE), `web.rs` (eingebettetes, vorkomprimiertes Frontend)
- `web/src/gfx/` – WebGL2-Renderer: instanzierte Quads, Glyph-Atlas mit Kerning-Korrektur, Canvas2D-Fallback
- `web/src/core/` – Markdown-Parser (inkrementell), Editor-Modell, Undo, Store/Sync, IndexedDB
- `web/src/ui/` – Immediate-Mode-UI: Editor, Sidebar, Palette, Dialoge, Graph
- Verträge: `docs/API.md`, `web/src/contracts.ts`

### Bekannte Einschränkungen (Voll-Canvas)
Keine Browser-Rechtschreibprüfung, keine native Browser-Suche (eigene Suche mit Strg+F), Screenreader nur Basisunterstützung.
