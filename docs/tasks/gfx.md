# Task: Agent `gfx`

You are one of three parallel agents (coordinator + `backend` + `app`). First read `CLAUDE.md` and `web/src/contracts.ts` (contract – do NOT change; report change requests to the coordinator). You edit ONLY `web/src/gfx/**` and `web/bench.html`. No git commits, no new npm packages.

Implement the `Renderer` interface in a highly performant way:
- `web/src/gfx/index.ts` exports `createRenderer: CreateRenderer`. First loads the fonts (Inter 400/500/600/700 + italic 400, JetBrains Mono 400/500/700 from `@fontsource/inter` / `@fontsource/jetbrains-mono` – import the woff2 files via `?url` and register them with `FontFace`; only latin + latin-ext subsets, set `unicodeRange`), then WebGL2, otherwise Canvas2D fallback (respect `forceCanvas2d`, also `?canvas2d` in the URL).
- WebGL2: one instanced-quad pipeline for rectangles/glyphs/images (instance data in a growing Float32Array/Uint32Array, one `bufferSubData` per batch), batch break only on texture or clip change. Clip via scissor. Lines as rotated quads, circles via SDF in the fragment shader. Premultiplied alpha. Pixel snapping for rectangles/hairlines (round in device pixels) so that 1px lines are sharp.
- Glyph atlas: glyphs (grapheme clusters!) rasterized via OffscreenCanvas 2D with DPR scaling, shelf packing, multiple 2048² pages, LRU eviction; subpixel positioning in 1/4 px steps horizontally optional. Text gamma such that it looks like native browser text (compare with Canvas2D!). Color emojis must work (RGBA atlas, do not tint emojis).
- Kerning: measuring widths via `measureText` for whole strings is correct, but drawing glyph by glyph loses kerning. Solve it via pair correction: position of each grapheme = measure(prefix) (cached via incremental measurement per string/LRU), or comparably efficient. Document the chosen solution.
- `measure`, `caretPositions`, `wrap`, `wrapRuns`, `fontMetrics` with caches (LRU, Map-based). `wrap` uses `Intl.Segmenter` (word), allows breaking after spaces and hyphens, hard-breaks overly long words, `\n` forces a break. Spaces at the end of a line do not count towards the width.
- Handle context loss (`webglcontextlost/restored`) cleanly, rebuild the atlas and trigger `onInvalidate`.
- Images: `loadImage` via `fetch` + `createImageBitmap`, texture when ready, call `onInvalidate`.
- Canvas2D fallback with identical behavior (same metrics!).
- No allocations per frame in the hot path (pre-allocated buffers, no `new` in fillRect/text).
- `web/bench.html` + `web/src/gfx/bench.ts`: benchmark/demo page (50k glyphs, 10k rectangles, scroll animation, text comparison WebGL vs Canvas2D side by side, FPS display). Must run with `npm run dev` at `/bench.html`.
- Unit tests (vitest) for pure logic: shelf packer, LRU, wrap algorithm (with fake measure).

Important: Agent `app` starts in parallel and programs against the interface. Therefore FIRST (within a short time) deliver a working Canvas2D implementation + `createRenderer` so that `app` has something to test with, and optimize WebGL2 afterwards.

Done when `npm run typecheck` and `npm test` are green and bench.html reaches 120 fps in Chrome. At the end report briefly: architecture, measured values, open items.
