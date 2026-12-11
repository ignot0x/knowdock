# gfx – Renderer

Implements `Renderer` from `src/contracts.ts`. Entry point: `createRenderer()` in `index.ts`.

| File | Contents |
|---|---|
| `index.ts` | Load fonts → WebGL2 (with a probe on a throwaway canvas) → otherwise Canvas2D. `forceCanvas2d` / `?canvas2d` force Canvas2D. |
| `fonts.ts` | `FontFace` registration (Inter 400/500/600/700 + 400 italic, JetBrains Mono 400/500/700; latin blocking, latin-ext in the background, each with `unicodeRange`). Custom family names `kd-sans`/`kd-mono`. Numeric font ID. |
| `text.ts` | `TextEngine`: measurement, grapheme layout, carets, wrapping – **shared by both renderers**, hence identical metrics. |
| `wrap.ts` | Pure wrapping algorithm (testable with a fake measure). |
| `atlas.ts` | Glyph atlas (WebGL2). |
| `shelf.ts`, `lru.ts` | Shelf packer, LRU (linked list, allocation-free hits). |
| `webgl2.ts` | Instanced-quad pipeline. |
| `canvas2d.ts` | Fallback with the same snapping rules. |
| `bench.ts` | `/bench.html`: stress test and comparison WebGL2 \| Canvas2D. |

## WebGL2 pipeline
- One shader program and a unit quad via `gl_VertexID` (triangle strip, no vertex buffer). 36 bytes per instance: rect (f32×4), UV (u16×4 in texels), color (u8×4), kind (u8), extra (f32).
- Kinds: rect, glyph (tinted alpha mask), RGBA texture (image/emoji), circle (SDF, AA), line (rotated quad, AA). Axis-aligned lines become snapped rects so hairlines stay sharp.
- All instances of a frame live in one growing `ArrayBuffer` (Float32/Uint32 views). `endFrame` does **one** `bufferSubData` (ring of 3 VBOs) and one `drawArraysInstanced` per batch. Attribute offsets are set per batch because WebGL2 has no baseInstance.
- Batch break only on texture or clip change; untextured quads fit into any batch. Clip via scissor, culling on the CPU against the clip rect.
- Premultiplied alpha (`ONE, ONE_MINUS_SRC_ALPHA`), context `alpha:false, antialias:false`.
- Snapping: rects, borders and baselines are rounded in device pixels.
- Context loss: `preventDefault`, drawing pauses. On `restored`, GL resources are rebuilt, the atlas is discarded, image textures are recreated from the retained `ImageBitmap`s and `onInvalidate` is fired.

## Glyph atlas
- Grapheme clusters (`Intl.Segmenter`) are rasterized one by one via OffscreenCanvas at device resolution (size × DPR) with tight bounds (`actualBoundingBox*`) and distributed by shelf packing onto 2048² pages (max. 4).
- Horizontal subpixel in 1/4 px steps; vertical baseline integer.
- **Text gamma:** Skia adjusts contrast depending on the fill color when rasterizing. Therefore there are two buckets: dark text is rasterized black, light text white, and only the coverage is used. Measured against native Canvas2D: total "ink" 0.99× (dark on light) and 1.07× (light on dark). Native looks slightly sharper because opaque Canvas2D uses LCD subpixel AA.
- **Emoji:** color glyphs are detected by the chroma in the bitmap, stored as premultiplied RGBA and not tinted.
- **Eviction:** LRU at page level (`lastUsed` = frame number). Before a page is cleared, pending batches are drawn, then `gen++`. The glyph caches in the layouts check `gen`.
- In the hot path each layout holds an array `glyphs[i*8 + bucket*4 + frac]`, so no map lookups per glyph.

## Kerning (chosen solution: pair correction)
Drawing happens glyph by glyph, so the position of each grapheme is computed as:

    x[i+1] = x[i] + adv(g[i]) + kern(g[i], g[i+1])
    adv(g)    = measureText(g).width
    kern(a,b) = measureText(a+b) − adv(a) − adv(b)

`adv` and `kern` are cached per font (ASCII in flat Float32Arrays, otherwise Map). A layout thus costs O(n) with almost only cache hits, instead of O(n²) prefix measurements. Residual deviations are scaled linearly to `measureText(str)`, so `measure(str)` and the last caret position match exactly. Verified in the browser: glyph start positions deviate by 0.000px from native shaping output (Inter 14/20 italic, JetBrains Mono).

**Ligatures** are deliberately off: `letterSpacing = 0.001px` in measurement, atlas and Canvas2D. This makes Chrome disable ligatures and `calt` (JetBrains Mono `->` stays `->`), kerning is kept. So carets match characters 1:1, and both renderers draw the same thing.

## Text API
- `caretPositions`: x for every UTF-16 index = start position of the grapheme (kerned). The result is **cached and shared, do not modify**.
- `fontMetrics`: Chrome's `fontBoundingBox*` (rounded to integers); `lineHeight = ascent + descent` (Inter has no line gap).
- `wrap` and `wrapRuns`: lines cover the text without gaps. Trailing whitespace belongs to the line (`end`) but does not count toward `width`. At `\n` the line ends before the `\n`, the next one starts after it. Breaks after whitespace and hyphens (- ‐ – —), NBSP does not break, overlong words are hard-broken at grapheme boundaries. Widths come from the caret positions, so wrapping and rendering are consistent. `wrap` is cached (LRU), `wrapRuns` uses the cached layouts per run.

## Measurements
Chrome 158, 1600×900, DPR 1, Windows, uncapped (`--disable-gpu-vsync --disable-frame-rate-limit`):

| Scene | WebGL2 | Canvas2D |
|---|---|---|
| Stress: ~52k quads (50k glyphs + 10k rects + lines/circles), scroll | **~580 fps**, 1.6 ms CPU/frame, 3 draw calls | ~90 fps, 6.2 ms CPU/frame |

Allocations in the frame path according to the sampling heap profiler: practically 0 B/frame.
