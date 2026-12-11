# knowdock

Self-hostable Markdown notes à la Notion/Obsidian – the entire interface is drawn on the GPU via **WebGL2** into a single canvas. A static Rust binary (axum + SQLite) serves API and frontend; the Docker image is ~11 MB in size.

## Getting started

```bash
docker compose up -d --build
```

→ http://localhost:8080 – on first visit you create your admin account (email + password). You invite further users under *Settings → Admin* via invite link.

Data is stored in `./data` (SQLite DB + uploaded images). The container runs as UID 65532 – on Linux you may need `sudo chown -R 65532:65532 data`.

| Variable | Default | Meaning |
|---|---|---|
| `KNOWDOCK_SECRET` | auto | Key for encrypting the 2FA secrets; if unset, `data/secret.key` is generated (back it up!) |
| `KNOWDOCK_SECURE_COOKIE` | `0` | Set to `1` behind HTTPS |
| `KNOWDOCK_TRUST_PROXY` | `0` | `1` = client IP from `X-Forwarded-For` (login rate limit) |
| `KNOWDOCK_ADDR` | `0.0.0.0:8080` | Listen address |
| `KNOWDOCK_DATA` | `/data` | Data folder |

Backup: back up `./data`, or in the app via Ctrl+P → "Export" download a ZIP with all pages as `.md` files (folder structure = page tree).

## Features
- Pages with arbitrarily deeply nested subpages, drag & drop in the tree, trash
- WYSIWYG editor based on Markdown (formatting toolbar on selection, Markdown shortcuts while typing), headings, lists, checklists, quotes, callouts `> [!note]`, code, images
- Edit tables directly in the grid (Tab/Enter, rows/columns via hover button, alignment), stored as GFM table
- `[[Wikilinks]]` with autocomplete, backlinks, graph view
- Ctrl+P / Ctrl+K command palette with full-text search (SQLite FTS5), `/` slash menu, Ctrl+F
- Images via paste/drop, autosave, conflict detection, live sync between tabs/devices (SSE)
- Offline-capable (PWA + IndexedDB), installable, dark/light, mobile with drawer and keyboard toolbar
- F2: debug overlay (FPS, frame time, draw calls)

## Accounts & security
- Every user has their own area. Pages (incl. subpages) can be shared with other users – *Read* or *Edit*.
- Passwords with Argon2id, rate limits, CSRF protection, optional 2FA via authenticator app with backup codes.
- Run behind an HTTPS reverse proxy and set `KNOWDOCK_SECURE_COOKIE=1`.

## MCP – knowdock for AI agents
knowdock speaks the Model Context Protocol at `/mcp`. Create a token under *Settings → API tokens* (*Read* or *Read + Write*), then e.g. in Claude Code:

```bash
claude mcp add --transport http knowdock https://notes.example.com/mcp --header "Authorization: Bearer kd_…"
```

Tools: `search_pages`, `list_pages`, `get_page`, `get_backlinks` and with write permission `create_page`, `update_page`, `move_page`, `delete_page`.

## Development

```bash
cd server && cargo run          # API on :8080, data in server/data
cd web && npm install && npm run dev   # http://localhost:5173 (proxy /api → 8080)
```

Tests: `cd server && cargo test` · `cd web && npm test && npm run typecheck`
Renderer benchmark: http://localhost:5173/bench.html · force Canvas2D fallback: `?canvas2d` · without server: `?mock`

### Structure
- `server/` – Rust: `pages.rs` (CRUD/move with fractional indexing), `search.rs` (FTS5), `wikilink.rs`, `auth.rs`, `assets.rs`, `export.rs`, `events.rs` (SSE), `web.rs` (embedded, pre-compressed frontend)
- `web/src/gfx/` – WebGL2 renderer: instanced quads, glyph atlas with kerning correction, Canvas2D fallback
- `web/src/core/` – Markdown parser (incremental), editor model, undo, store/sync, IndexedDB
- `web/src/ui/` – immediate-mode UI: editor, sidebar, palette, dialogs, graph
- Contracts: `docs/API.md`, `web/src/contracts.ts`

### Known limitations (full canvas)
No browser spell checking, no native browser search (own search with Ctrl+F), screen readers only basic support.
