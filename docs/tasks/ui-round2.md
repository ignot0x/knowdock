# Auftrag: Agent `ui` (Editor, Runde 2)

Kontext: Lies `CLAUDE.md`, `docs/tasks/app.md` (ursprünglicher Auftrag, bereits umgesetzt) und verschaffe dir einen Überblick über `web/src/ui/editor/view.ts`, `web/src/ui/editor/layout.ts`, `web/src/core/md/*`, `web/src/ui/app.ts`. Du bearbeitest `web/src/core/**`, `web/src/ui/**` (außer `web/src/ui/code/**` und `web/src/ui/graph/**`, dort arbeitet ein anderer Agent), `web/src/main.ts`. Keine git-Commits, keine npm-Pakete.

Ein Vorgänger hat diese Runde begonnen und wurde unterbrochen: `web/src/core/md/html.ts`, `web/src/core/__tests__/html.test.ts` (neu) und Änderungen in `web/src/ui/editor/view.ts` (`git diff`). Prüfe sie, vervollständige sie oder korrigiere sie.

Aufgaben:
1. HTML-Paste → Markdown (`core/md/html.ts`, mit DOMParser im Browser; reine Logik testbar halten): Überschriften, Absätze, Listen (verschachtelt), Checkboxen, Links, fett/kursiv/durchgestrichen, Inline-Code, `<pre>` → Codeblock, Tabellen → GFM, Bilder → `![]()`, Zitate. Unnötiges (Styles, Scripts, Spans) verwerfen. Beim Paste: `text/html` bevorzugen, sonst `text/plain`; Bild-Dateien in der Zwischenablage → Upload (bestehende Upload-Funktion nutzen).
2. Copy/Cut liefern `text/plain` (Markdown) und `text/html` (einfaches gerendertes HTML).
3. Touch-Selektion: zwei eckige Griffe (Quadrat + Stiel) an Selektionsanfang/-ende, ziehbar; Long-Press auf Text wählt das Wort und zeigt eine eckige Mini-Toolbar (Kopieren, Ausschneiden, Einfügen, Fett, Link).
4. Caret-Bug: Klick hinter das Ende einer umbrochenen Zeile setzt den Caret vor das Leerzeichen am Umbruch statt dahinter – beheben (Caret soll ans visuelle Zeilenende hinter das Leerzeichen, ohne in die nächste Zeile zu springen).
5. Syntax-Highlighting in Codeblöcken: Agent `hl` baut parallel `web/src/ui/code/highlight.ts` mit `highlightLine(lang, line, state) -> { tokens: Uint32Array /* (start<<8)|kindIndex */, endState }`, `TOK_KINDS` und `tokColors(theme)`. Mach diesen Punkt ZULETZT; existiert die Datei dann noch nicht, warte nicht, sondern berichte. Tokens pro Block cachen (nur bei Änderung neu), Zeichnen pro Token-Lauf.

Performance-Regeln aus CLAUDE.md beachten. Fertig, wenn `cd web && npm run typecheck && npm test && npm run build` grün ist. Antworte am Ende mit einer kurzen Zusammenfassung (erledigt / offen).
