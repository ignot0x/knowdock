# gfx – Renderer

Implementiert `Renderer` aus `src/contracts.ts`. Einstieg: `createRenderer()` in `index.ts`.

| Datei | Inhalt |
|---|---|
| `index.ts` | Fonts laden → WebGL2 (mit Probe auf Wegwerf-Canvas) → sonst Canvas2D. `forceCanvas2d` / `?canvas2d` erzwingen Canvas2D. |
| `fonts.ts` | `FontFace`-Registrierung (Inter 400/500/600/700 + 400 italic, JetBrains Mono 400/500/700; latin blockierend, latin-ext im Hintergrund, jeweils mit `unicodeRange`). Eigene Familiennamen `kd-sans`/`kd-mono`. Numerische Font-ID. |
| `text.ts` | `TextEngine`: Messung, Graphem-Layout, Carets, Umbruch – **von beiden Renderern geteilt**, dadurch identische Metriken. |
| `wrap.ts` | Reiner Umbruch-Algorithmus (testbar mit Fake-Measure). |
| `atlas.ts` | Glyph-Atlas (WebGL2). |
| `shelf.ts`, `lru.ts` | Shelf-Packer, LRU (verkettete Liste, Treffer allokationsfrei). |
| `webgl2.ts` | Instanced-Quad-Pipeline. |
| `canvas2d.ts` | Fallback mit gleichen Snapping-Regeln. |
| `bench.ts` | `/bench.html`: Stress-Test und Vergleich WebGL2 \| Canvas2D. |

## WebGL2-Pipeline
- Ein Shader-Programm und ein Einheits-Quad über `gl_VertexID` (Triangle-Strip, kein Vertex-Buffer). Pro Instanz 36 Byte: Rechteck (f32×4), UV (u16×4 in Texeln), Farbe (u8×4), Art (u8), Extra (f32).
- Arten: Rechteck, Glyphe (Alpha-Maske eingefärbt), RGBA-Textur (Bild/Emoji), Kreis (SDF, AA), Linie (gedrehtes Quad, AA). Achsparallele Linien werden zu gesnappten Rechtecken, damit Hairlines scharf sind.
- Alle Instanzen eines Frames liegen in einem wachsenden `ArrayBuffer` (Float32/Uint32-Views). `endFrame` macht **ein** `bufferSubData` (Ring aus 3 VBOs) und pro Batch ein `drawArraysInstanced`. Die Attribut-Offsets werden pro Batch gesetzt, weil WebGL2 kein baseInstance hat.
- Batch-Bruch nur bei Textur- oder Clip-Wechsel; untexturierte Quads passen in jeden Batch. Clip per Scissor, Culling auf CPU gegen das Clip-Rechteck.
- Premultiplied Alpha (`ONE, ONE_MINUS_SRC_ALPHA`), Kontext `alpha:false, antialias:false`.
- Snapping: Rechtecke, Rahmen und Baselines werden in Device-Pixeln gerundet.
- Kontextverlust: `preventDefault`, Zeichnen pausiert. Bei `restored` werden GL-Ressourcen neu aufgebaut, der Atlas verworfen, Bild-Texturen aus den behaltenen `ImageBitmap`s neu erzeugt und `onInvalidate` ausgelöst.

## Glyph-Atlas
- Graphem-Cluster (`Intl.Segmenter`) werden einzeln per OffscreenCanvas in Device-Auflösung (Größe × DPR) mit engen Bounds (`actualBoundingBox*`) rasterisiert und per Shelf-Packing auf 2048²-Seiten (max. 4) verteilt.
- Subpixel horizontal in 1/4-px-Stufen; Baseline vertikal ganzzahlig.
- **Text-Gamma:** Skia gleicht beim Rasterisieren den Kontrast abhängig von der Füllfarbe aus. Deshalb gibt es zwei Buckets: dunkle Schrift wird schwarz, helle Schrift weiß rasterisiert, genutzt wird nur die Abdeckung. Gemessen gegen natives Canvas2D: Gesamt-„Tinte" 0,99× (dunkel auf hell) bzw. 1,07× (hell auf dunkel). Nativ wirkt minimal schärfer, weil opakes Canvas2D LCD-Subpixel-AA nutzt.
- **Emojis:** Farbglyphen werden an der Chroma in der Bitmap erkannt, als premultiplied RGBA gespeichert und nicht eingefärbt.
- **Eviction:** LRU auf Seitenebene (`lastUsed` = Frame-Nummer). Vor dem Leeren einer Seite werden ausstehende Batches gezeichnet, dann `gen++`. Die Glyph-Caches in den Layouts prüfen `gen`.
- Im Hot Path hält jedes Layout ein Array `glyphs[i*8 + bucket*4 + frac]`, also keine Map-Lookups pro Glyphe.

## Kerning (gewählte Lösung: Paar-Korrektur)
Gezeichnet wird Glyphe für Glyphe, deshalb wird die Position jedes Graphems so berechnet:

    x[i+1] = x[i] + adv(g[i]) + kern(g[i], g[i+1])
    adv(g)    = measureText(g).width
    kern(a,b) = measureText(a+b) − adv(a) − adv(b)

`adv` und `kern` sind pro Font gecacht (ASCII in flachen Float32Arrays, sonst Map). Ein Layout kostet damit O(n) mit fast nur Cache-Hits, statt O(n²) Präfix-Messungen. Rest-Abweichungen werden linear auf `measureText(str)` skaliert, sodass `measure(str)` und die letzte Caret-Position exakt übereinstimmen. Im Browser verifiziert: Die Glyph-Startpositionen weichen um 0,000px von nativer Shaping-Ausgabe ab (Inter 14/20 italic, JetBrains Mono).

**Ligaturen** sind bewusst aus: `letterSpacing = 0.001px` in Messung, Atlas und Canvas2D. Chrome schaltet damit Ligaturen und `calt` ab (JetBrains-Mono `->` bleibt `->`), Kerning bleibt erhalten. So stimmen Carets 1:1 mit den Zeichen überein, und beide Renderer zeichnen dasselbe.

## Text-API
- `caretPositions`: x für jeden UTF-16-Index = Startposition des Graphems (gekernt). Das Ergebnis ist **gecacht und geteilt, nicht verändern**.
- `fontMetrics`: Chromes `fontBoundingBox*` (ganzzahlig gerundet); `lineHeight = ascent + descent` (Inter hat kein Line-Gap).
- `wrap` und `wrapRuns`: Zeilen decken den Text lückenlos ab. Leerraum am Zeilenende gehört zur Zeile (`end`), zählt aber nicht zu `width`. Bei `\n` endet die Zeile vor dem `\n`, die nächste beginnt danach. Umbruch nach Leerraum und Bindestrichen (- ‐ – —), NBSP bricht nicht, überlange Wörter werden an Graphem-Grenzen hart umbrochen. Breiten kommen aus den Caret-Positionen, Umbruch und Rendering sind damit konsistent. `wrap` ist gecacht (LRU), `wrapRuns` nutzt die gecachten Layouts pro Run.

## Messwerte
Chrome 158, 1600×900, DPR 1, Windows, unbegrenzt (`--disable-gpu-vsync --disable-frame-rate-limit`):

| Szene | WebGL2 | Canvas2D |
|---|---|---|
| Stress: ~52k Quads (50k Glyphen + 10k Rechtecke + Linien/Kreise), Scroll | **~580 fps**, 1,6 ms CPU/Frame, 3 Draw-Calls | ~90 fps, 6,2 ms CPU/Frame |

Allokationen im Frame-Pfad laut Sampling-Heap-Profiler: praktisch 0 B/Frame.
