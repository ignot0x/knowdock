# knowdock

Selbst-hostbare Markdown-Notizen-App (Notion/Obsidian-artig). Komplette UI wird in EINEM `<canvas>` per WebGL2 gerendert (Canvas2D-Fallback). Backend Rust (axum + SQLite). Auslieferung als ein Docker-Image.

## Verträge (nicht eigenmächtig ändern – Änderungswunsch an Koordinator melden)
- `docs/API.md` – REST-API zwischen server/ und web/
- `web/src/contracts.ts` – Renderer-Schnittstelle (gfx ↔ core/ui) + API-Typen
- `web/src/ui/theme.ts` – Design-Tokens (darf vom Agent `app` erweitert werden)

## Zuständigkeiten (parallele Agents – nur eigene Pfade bearbeiten!)
| Agent | Pfade |
|---|---|
| `backend` | `server/**` |
| `gfx` | `web/src/gfx/**`, `web/bench.html` |
| `app` | `web/src/core/**`, `web/src/ui/**`, `web/src/main.ts`, `web/public/**`, `web/index.html` |
| Koordinator | alles andere (Dockerfile, compose, Verträge, package.json, vite.config.ts) |

Neue npm-Pakete nur über den Koordinator (keine UI-Frameworks; Bundle klein halten). Keine `git commit`s durch Agents – der Koordinator committet.

## Design-Regeln
- 0px border-radius überall, 1px Hairlines, 4px-Raster, harter Versatz-Schatten statt Blur.
- Performance zuerst: nur bei Bedarf rendern (dirty flag), keine Allokationen im Frame-Hot-Path, Virtualisierung.

## Befehle
- Web: `cd web && npm run dev` (Port 5173, Proxy /api → 8080), `npm test`, `npm run typecheck`, `npm run build`
- Server: `cd server && cargo run` (Port 8080, Daten in ./data), `cargo test`
- Docker: `docker compose up --build`
