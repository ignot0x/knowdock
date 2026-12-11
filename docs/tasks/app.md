# Task: Agent `app`

You are one of three parallel agents (coordinator + `backend` + `gfx`). First read `CLAUDE.md`, `docs/API.md`, `web/src/contracts.ts` (contract – do not change, send requests to the coordinator) and `web/src/ui/theme.ts` (you may extend it). You edit ONLY `web/src/core/**`, `web/src/ui/**`, `web/src/main.ts`, `web/public/**`, `web/index.html`. No git commits, no new npm packages, no UI framework.

The ENTIRE app UI is drawn into a canvas via the `Renderer` interface (agent `gfx` builds `web/src/gfx` in parallel; until it provides `createRenderer` from `web/src/gfx/index.ts`, you can temporarily use a small local Canvas2D implementation in `web/src/ui/devRenderer.ts` – remove it later). The only DOM exceptions: login form (plain HTML/CSS, angular, same colors), a hidden `<textarea>` for keyboard/IME/clipboard/mobile keyboard, a hidden ARIA live region, `<input type=file>` for image upload.

To implement (in this order, keep it runnable at all times):
1. **Core**: `main.ts` (login check via `/api/me`, then app), frame scheduler (render only when dirty, rAF), resize/DPR, immediate-mode UI layer (hit regions, hover, focus, cursor style on the canvas), scroll container with wheel + touch inertia + scrollbar (angular), animation interpolation.
2. **Store/sync** (`core/`): API client (with `X-Client-Id`), page tree from `/api/tree`, page cache in IndexedDB, debounced autosave 300 ms with `rev`, 409 → conflict dialog (mine/server version), SSE `/api/events` with reconnect, offline queue.
3. **Markdown editor**: incremental block parser (heading 1-4, paragraph, nested bullet/numbered lists, checkbox `- [ ]`, quote, callout `> [!note]`, code block with language, HR, image, GFM table) + inline (bold, italic, strikethrough, code, link, wikilink `[[…]]`). Live preview like Obsidian: formatted, syntax visible only dimmed in the cursor line/block. Cursor, selection (mouse, Shift+arrows, double/triple click, Ctrl+A, touch), caret blinking (render only then!), grouped undo/redo, shortcuts (Ctrl+B/I/E/K, Ctrl+Enter toggles checkbox, Tab/Shift+Tab indentation, Enter continues lists), copy/cut/paste (Markdown + text/plain), checkbox by click, links by Ctrl+click, wikilink click opens the page, `[[` opens page autocomplete. Virtualization: layout/draw only visible blocks, cache the layout per block and recompute only affected blocks on change. Own search Ctrl+F.
4. **Tables**: grid display, click & edit cell, Tab/Shift+Tab/Enter, hover buttons "+ Row"/"+ Column", context menu (delete row/column, alignment), auto column widths; serialization as an aligned GFM table. Slash command `/table`.
5. **Shell UI**: sidebar with page tree (subpages, expand/collapse, hover "+" and "⋯" menu: subpage, rename, icon, delete), drag & drop (before/after/into, with line indicator), width resize, trash. Topbar with breadcrumbs, page title editable as a large title above the content. Slash menu `/`. Cmd/Ctrl+K palette (fuzzy over titles + `/api/search` with snippet highlights + commands: New page, Toggle theme, Graph, Export, Log out). Backlinks below the content. Graph view (force layout in a web worker, zoom/pan, click opens the page). Upload images via paste/drop/slash. Dark/light (persisted in localStorage, default = system). Save/offline status indicator (angular badge). Toasts.
6. **Responsive/mobile**: < 768 px sidebar as overlay drawer (swipe from the edge), larger touch targets, long-press = context menu, keyboard toolbar (bold, list, checkbox, table, indent) above the mobile keyboard (visualViewport).
7. **PWA**: `public/manifest.webmanifest`, icons (SVG, angular, accent color), `public/sw.js` (cache app shell, `/api` network-first without cache except GET pages optionally), registration in main.ts.
8. **Debug overlay** F2: FrameStats from the renderer.

Design: angular (0 radius), hairlines, hard offset shadows, tokens from theme.ts, monospace uppercase labels for metadata. Looks precise and modern, not "Bootstrap".
Performance: no allocations in the frame hot path where avoidable, a 5000-line document must be typeable smoothly (< 8 ms/frame).
Tests (vitest) for pure logic: parser, table roundtrip, undo grouping, fuzzy match, list continuation.

For local testing: `cd web && npm run dev`; the coordinator runs the server on :8080 as soon as `backend` delivers it (until then you can develop against a small in-memory mock in `core/`, activatable with `?mock`).

Done when `npm run typecheck`, `npm test` and `npm run build` are green. At the end report briefly: structure, completed/open items, deviations.
