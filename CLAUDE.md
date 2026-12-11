# knowdock

Self-hostable Markdown notes app (Notion/Obsidian-style). The entire UI is rendered in ONE `<canvas>` via WebGL2 (Canvas2D fallback). Backend Rust (axum + SQLite). Delivered as a single Docker image.

## Contracts (do not change on your own – report change requests to the coordinator)
- `docs/API.md` – REST API between server/ and web/
- `web/src/contracts.ts` – renderer interface (gfx ↔ core/ui) + API types
- `web/src/ui/theme.ts` – design tokens (may be extended by agent `app`)

## Responsibilities (parallel agents – only edit your own paths!)
| Agent | Paths |
|---|---|
| `backend` | `server/**` |
| `gfx` | `web/src/gfx/**`, `web/bench.html` |
| `app` | `web/src/core/**`, `web/src/ui/**`, `web/src/main.ts`, `web/public/**`, `web/index.html` |
| Coordinator | everything else (Dockerfile, compose, contracts, package.json, vite.config.ts) |

New npm packages only via the coordinator (no UI frameworks; keep the bundle small). No `git commit`s by agents – the coordinator commits.

## Design rules
- 0px border radius everywhere, 1px hairlines, 4px grid, hard offset shadow instead of blur.
- Performance first: render only when needed (dirty flag), no allocations in the frame hot path, virtualization.

## Commands
- Web: `cd web && npm run dev` (port 5173, proxy /api → 8080), `npm test`, `npm run typecheck`, `npm run build`
- Server: `cd server && cargo run` (port 8080, data in ./data), `cargo test`
- Docker: `docker compose up --build`
