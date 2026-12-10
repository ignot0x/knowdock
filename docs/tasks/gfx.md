# Auftrag: Agent `gfx`

Du bist einer von drei parallelen Agents (Koordinator + `backend` + `app`). Lies zuerst `CLAUDE.md` und `web/src/contracts.ts` (Vertrag – NICHT ändern; Änderungswünsche dem Koordinator melden). Du bearbeitest NUR `web/src/gfx/**` und `web/bench.html`. Keine git-Commits, keine neuen npm-Pakete.

Implementiere das `Renderer`-Interface hochperformant:
- `web/src/gfx/index.ts` exportiert `createRenderer: CreateRenderer`. Lädt zuerst die Fonts (Inter 400/500/600/700 + italic 400, JetBrains Mono 400/500/700 aus `@fontsource/inter` / `@fontsource/jetbrains-mono` – importiere die woff2-Dateien per `?url` und registriere sie über `FontFace`; nur latin + latin-ext Subsets, `unicodeRange` setzen), dann WebGL2, sonst Canvas2D-Fallback (`forceCanvas2d` respektieren, ebenso `?canvas2d` in der URL).
- WebGL2: ein Instanced-Quad-Pipeline für Rechtecke/Glyphen/Bilder (Instanzdaten in einem wachsenden Float32Array/Uint32Array, ein `bufferSubData` pro Batch), Batch-Bruch nur bei Textur- oder Clip-Wechsel. Clip per Scissor. Linien als gedrehte Quads, Kreise per SDF im Fragment-Shader. Premultiplied Alpha. Pixel-Snapping für Rechtecke/Hairlines (in Device-Pixeln runden), damit 1px-Linien scharf sind.
- Glyph-Atlas: Glyphen (Graphem-Cluster!) per OffscreenCanvas 2D rasterisiert mit DPR-Skalierung, Shelf-Packing, mehrere 2048²-Seiten, LRU-Eviction; Subpixel-Positionierung in 1/4-px-Stufen horizontal optional. Text-Gamma so, dass er wie native Browser-Schrift aussieht (Vergleich mit Canvas2D!). Farbige Emojis müssen funktionieren (RGBA-Atlas, Emojis nicht einfärben).
- Kerning: Breitenmessung per `measureText` für ganze Strings ist korrekt, aber Glyph-für-Glyph-Zeichnen verliert Kerning. Löse das über Paar-Korrektur: Position jedes Graphems = measure(Präfix) (gecacht via inkrementeller Messung pro String/LRU), oder vergleichbar effizient. Dokumentiere die gewählte Lösung.
- `measure`, `caretPositions`, `wrap`, `wrapRuns`, `fontMetrics` mit Caches (LRU, Map-basiert). `wrap` nutzt `Intl.Segmenter` (word), erlaubt Umbruch nach Leerzeichen und Bindestrichen, hartes Umbrechen überlanger Wörter, `\n` erzwingt Umbruch. Leerzeichen am Zeilenende zählen nicht zur Breite.
- Kontextverlust (`webglcontextlost/restored`) sauber behandeln, Atlas neu aufbauen und `onInvalidate` auslösen.
- Bilder: `loadImage` via `fetch` + `createImageBitmap`, Textur bei Ready, `onInvalidate` aufrufen.
- Canvas2D-Fallback mit identischem Verhalten (gleiche Metriken!).
- Keine Allokationen pro Frame im Hot Path (Vorab-Buffer, kein `new` in fillRect/text).
- `web/bench.html` + `web/src/gfx/bench.ts`: Benchmark/Demoseite (50k Glyphen, 10k Rechtecke, Scroll-Animation, Text-Vergleich WebGL vs Canvas2D nebeneinander, FPS-Anzeige). Muss mit `npm run dev` unter `/bench.html` laufen.
- Unit-Tests (vitest) für reine Logik: Shelf-Packer, LRU, Wrap-Algorithmus (mit Fake-Measure).

Wichtig: Der Agent `app` beginnt parallel und programmiert gegen das Interface. Liefere deshalb ZUERST (innerhalb kurzer Zeit) eine funktionierende Canvas2D-Implementierung + `createRenderer`, damit `app` etwas zum Testen hat, und optimiere danach WebGL2.

Fertig, wenn `npm run typecheck` und `npm test` grün sind und bench.html in Chrome 120 fps schafft. Melde am Ende kurz: Architektur, gemessene Werte, offene Punkte.
