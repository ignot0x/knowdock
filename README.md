<div align="center">

# ▪ knowdock

**Self-hostable Markdown notes – rendered entirely on the GPU.**

Notion/Obsidian-style notes app whose whole interface is drawn into a single `<canvas>` via WebGL2.<br>
One static Rust binary, one ~11 MB Docker image, zero UI frameworks.

![Rust](https://img.shields.io/badge/Rust-axum%20%2B%20SQLite-000000?style=flat-square&logo=rust)
![TypeScript](https://img.shields.io/badge/TypeScript-WebGL2-3178c6?style=flat-square&logo=typescript&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-~11%20MB-2496ed?style=flat-square&logo=docker&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-ready-c6ff3d?style=flat-square)

<br>

![knowdock editor (dark theme)](docs/screenshots/editor-dark.png)

</div>

---

## ⚡ Quick start

```bash
docker compose up -d --build
```

Open **http://localhost:8080**. On first visit you create the admin account (email + password). You invite more users under *Settings → Admin* with an invite link.

> [!TIP]
> Data (SQLite DB, uploaded images, `secret.key`) lives in the Docker volume `knowdock-data`, which Docker creates with the right owner automatically.
> Prefer a folder on the host? The container runs as UID 65532, so create the folder **before** the first start and change the volume in `docker-compose.yml` to `./data:/data`:
> ```bash
> mkdir data && sudo chown 65532:65532 data
> ```

## ✨ Features

| | |
|---|---|
| 📝 **WYSIWYG Markdown** | Formatting toolbar on selection, Markdown shortcuts while typing, headings, lists, checklists, quotes, callouts `> [!note]`, code with syntax highlighting |
| 🗂️ **Page tree** | Arbitrarily deep subpages, drag & drop, trash |
| 📊 **Tables** | Edit right in the grid (Tab/Enter, add rows/columns from a hover button, alignment), stored as GFM tables |
| 🖼️ **Images** | Paste or drop to upload, click to enlarge, align left/center/right: `![alt\|center\|400](url)` |
| 🔗 **Wikilinks** | `[[Wikilinks]]` with autocomplete, backlinks, graph view |
| 🔍 **Search** | Ctrl+P / Ctrl+K command palette with full-text search (SQLite FTS5), `/` slash menu, Ctrl+F in the page |
| 🔄 **Sync** | Autosave, conflict detection, live sync between tabs and devices (SSE) |
| 📴 **Offline** | PWA + IndexedDB, installable, mobile layout with drawer and keyboard toolbar |
| 🎨 **Appearance** | Dark/light theme, normal or full content width, interface size 90–125 % |
| 🤖 **MCP** | Built-in Model Context Protocol server for AI agents |
| 🧪 **F2** | Debug overlay (FPS, frame time, draw calls) |

<details>
<summary><b>☀️ Light theme</b></summary>
<br>

![knowdock editor (light theme)](docs/screenshots/editor-light.png)

</details>

## 🔐 Accounts & security

- Every user has their own space. Pages (including subpages) can be shared with other users as *Read* or *Edit*.
- Passwords hashed with Argon2id, rate limits, CSRF protection, optional 2FA via authenticator app with backup codes.
- Run it behind an HTTPS reverse proxy and set `KNOWDOCK_SECURE_COOKIE=1`.

## ⚙️ Configuration

| Variable | Default | Meaning |
|---|---|---|
| `KNOWDOCK_SECRET` | auto | Key for encrypting the 2FA secrets; if unset, `data/secret.key` is generated (back it up!) |
| `KNOWDOCK_SECURE_COOKIE` | `0` | Set to `1` behind HTTPS |
| `KNOWDOCK_TRUST_PROXY` | `0` | `1` = client IP from `X-Forwarded-For` (login rate limit) |
| `KNOWDOCK_ADDR` | `0.0.0.0:8080` | Listen address |
| `KNOWDOCK_DATA` | `/data` | Data folder |

**Backup:** Copy the data folder while the container is stopped (SQLite runs in WAL mode, a copy taken while it runs can be inconsistent):

```bash
docker compose stop
docker compose cp knowdock:/data ./backup-$(date +%F)
docker compose start
```

Include `secret.key` (unless you set `KNOWDOCK_SECRET`), otherwise 2FA stops working after a restore. In the app, Ctrl+P → "Export" also downloads a ZIP with every page as a `.md` file (folder structure = page tree), but without accounts and shares.

## 🤖 MCP – knowdock for AI agents

knowdock speaks the Model Context Protocol at `/mcp`. Create a token under *Settings → API tokens* (*Read* or *Read + Write*), then, for example, in Claude Code:

```bash
claude mcp add --transport http knowdock https://notes.example.com/mcp --header "Authorization: Bearer kd_…"
```

| Permission | Tools |
|---|---|
| Read | `search_pages`, `list_pages`, `get_page`, `get_backlinks` |
| Read + Write | additionally `create_page`, `update_page`, `move_page`, `delete_page` |

## 🛠️ Development

```bash
cd server && cargo run                  # API on :8080, data in server/data
cd web && npm install && npm run dev    # http://localhost:5173 (proxy /api → 8080)
```

- **Tests:** `cd server && cargo test` · `cd web && npm test && npm run typecheck`
- **Renderer benchmark:** http://localhost:5173/bench.html
- **Force the Canvas2D fallback:** `?canvas2d` · **without a server:** `?mock`

### Architecture

```
server/        Rust (axum + SQLite)
  pages.rs       CRUD / move with fractional indexing
  search.rs      FTS5 full-text search
  wikilink.rs    link graph & backlinks
  auth.rs        accounts, Argon2id, 2FA
  assets.rs      image uploads
  export.rs      ZIP export
  events.rs      SSE live sync
  web.rs         embedded, pre-compressed frontend
web/src/
  gfx/           WebGL2 renderer: instanced quads, glyph atlas with kerning correction, Canvas2D fallback
  core/          incremental Markdown parser, editor model, undo, store/sync, IndexedDB
  ui/            immediate-mode UI: editor, sidebar, palette, dialogs, graph
```

Contracts between the parts: `docs/API.md` and `web/src/contracts.ts`.

### Known limitations (full canvas)

Because everything is drawn on the canvas, there is no browser spell checking and no native browser search (knowdock has its own search with Ctrl+F). Screen reader support is basic.
