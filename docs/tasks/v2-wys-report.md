# Abschlussbericht v2: Agent `wys` (WYSIWYG-Editor)

Stand: Auftrag `docs/tasks/v2-wys.md` vollständig umgesetzt.
`cd web && npm run typecheck && npm test && npm run build` ist grün (266 Tests in 15 Dateien, Build ok).

Bearbeitet wurden ausschließlich `web/src/ui/editor/**`, `web/src/core/md/**`, `web/src/core/editor/**` sowie zugehörige Tests. Keine git-Commits, keine npm-Pakete.

---

## Erledigt

### 1. Syntax immer verstecken
- `layoutBlock()` kennt kein `active`/`key` mehr: Block-Präfixe (`#`, `- [ ]`, `>`), Inline-Delimiter (`**`, `` ` ``, `~~`, `==`, `<u>`, `[](…)`, `[[…]]`), Code-Fences, Trennlinie und Bildzeile werden **nie** gezeichnet.
  Nebeneffekt: Das Layout hängt nicht mehr vom Caret ab → keine Neu-Layouts beim Bewegen des Cursors (Cache bleibt gültig).
- Neues Mapping sichtbar ↔ Quelltext pro Text-Box (`core/editor/mapping.ts`): `s2d` (Quellspalte → Anzeige-Index), `d2s` (Anzeige-Index → **kanonische** Quellspalte). Kanonisch ist eine Spalte genau dann, wenn `d2s[s2d[col]] === col`.
- `snapSel()` legt Caret und Selektion nach jeder Änderung und jeder Selektionsänderung auf sichtbare Positionen; Zeilen ohne sichtbaren Text (Fences, Trenner, Bild) werden in Bewegungsrichtung übersprungen (`nearestEditable`).
- Nur noch sichtbare Zeichen bei: Pfeiltasten, Strg+Pfeil (Wort), Home/End, PageUp/PageDown, Klick, Doppelklick (sichtbares Wort), Dreifachklick, Shift-Selektion, Touch-Griffe, Backspace/Delete, Copy.
- Backspace am Anfang des sichtbaren Inhalts wandelt Überschrift/Listenpunkt/Zitat/Callout in einen Absatz um (eingerückte Listenpunkte rücken zuerst aus) – `backspaceAtStart()`.
- Enter in leerem Listenpunkt beendet die Liste (bestehende Logik, weiterhin aktiv).
- Löschen nimmt Delimiter vollständig gelöschter Spans mit (`expandDelete`), sonst blieben `****` oder `[](url)` als sichtbarer Müll stehen.
- Copy liefert gültiges Markdown (`sliceMarkdown`): vollständig enthaltene Spans mit Markup, angeschnittene als reiner Text (kein `b**` mehr); Block-Präfix wird mitkopiert, wenn die Auswahl an der ersten sichtbaren Position beginnt.
- Links: Text in Linkfarbe; Strg/Cmd+Klick bzw. Tap öffnet; Hover zeigt kleines Popover mit URL + „Bearbeiten“ (`ui/editor/linkpopover.ts`). Strg+K mit Auswahl legt den Link an und öffnet direkt das URL-Feld.

### 2. Formatierungsleiste bei Selektion (`ui/editor/toolbar.ts`)
- Eckige schwebende Leiste über der Auswahl (unter ihr, wenn oben kein Platz ist), harter Versatz-Schatten wie im Theme (`panel()`).
- Buttons: Fett, Kursiv, Unterstrichen, Durchgestrichen, Inline-Code, Markieren (Highlight), Link, Dropdown Blocktyp (Text, Überschrift 1–3, Aufzählung, Nummerierung, Checkliste, Zitat, Code).
- Zustand zeigt aktive Formate (alle sichtbaren Zeichen der Auswahl) und den aktuellen Blocktyp.
- Toggle-Logik (`core/editor/format.ts`): alle sichtbaren Zeichen formatiert → entfernen (teilweise überdeckte Spans werden am Auswahlrand aufgeteilt, Delimiter landen nie an einem Leerzeichen); sonst vorhandenes Format in der Auswahl entfernen und die ganze Auswahl umschließen. Mehrzeilige Auswahlen werden zeilenweise von unten nach oben bearbeitet.
- Shortcuts: Strg+B / Strg+I / Strg+U / Strg+Shift+S (durchgestrichen, Strg+Shift+D bleibt als Alias) / Strg+E (Code) / Strg+Shift+H (Highlight) / Strg+K (Link mit Auswahl) / Strg+Alt+1..3 (Überschriften) / Strg+Shift+7/8/9 (Nummerierung/Aufzählung/Checkliste, über `KeyboardEvent.code`, layoutunabhängig).
- Auf Touch-Geräten übernimmt weiterhin die bestehende Mini-Toolbar.

### 3. Markdown-Eingaberegeln wie Notion (`core/editor/autofmt.ts`)
- `# `/`## `/`### ` → Überschrift, `- `/`* ` → Aufzählung, `1. ` → Nummerierung, `> ` → Zitat, `---` → Trenner, ```` ``` ```` → Codeblock, `[] `/`[ ] ` → Checkbox.
- Inline: `**text**`, `*text*`, `` `text` ``, `~~text~~`, `==text==` – die Syntax verschwindet, sobald der schließende Delimiter getippt ist.
- Echte Textumbauten (Checkbox, geschlossener Codeblock, Trenner am Dokumentende) laufen als **eigene Undo-Einheit** → Undo direkt nach dem Autoformat stellt die getippten Zeichen wieder her.

### 4. Neue Inline-Formate
- Parser: `<u>text</u>` (Flag `UNDER`) und `==text==` (Flag `HIGHLIGHT`) in `core/md/inline.ts`.
- Serializer: `<u>` / `<mark>` in `core/md/toHtml.ts`, Gegenrichtung in `core/md/html.ts` (inkl. `text-decoration: underline` / `background-color` und Escape für literales `<u>`).
- Darstellung im Editor: Unterstrich als Haarlinie, Highlight als Akzentfläche; Roundtrip-Tests Markdown → HTML → Markdown.

### 5. Read-only-Modus
- `setReadOnly(boolean)`: kein Caret, keine Eingabe (Tippen, Enter, Backspace/Delete, Paste, Cut, Undo/Redo, Shortcuts, IME), Selektion + Kopieren + Suche erlaubt, Checkboxen nicht klickbar, keine Formatierungsleiste, Link-Popover ohne „Bearbeiten“.

### 6. Breite
- `setContentWidth(px)`: `px > 0` feste Breite, `px <= 0` volle Breite. Ohne Aufruf gilt weiterhin `theme.layout.contentMaxWidth` als Standard.
- Breitenwechsel verwirft nur die Höhenschätzungen, legt die sichtbaren Blöcke neu um und verankert den Ausschnitt am bisherigen oberen Block.

### 7. Smooth-Caret (`ui/editor/smooth.ts`)
- Caret gleitet in ~80 ms ease-out zur neuen Position und blinkt nur im Ruhezustand; Selektionsrechtecke blenden weich ein.
- Beides läuft über den Frame-Scheduler – gerendert wird nur, solange animiert wird; `prefers-reduced-motion` wird respektiert.

### Tests
- `core/__tests__/wysiwyg.test.ts` (neu, 36 Tests): Mapping sichtbar ↔ Quelle, Toggle-Logik (auch teilweise formatierte Auswahl), Autoformat, Backspace-Regeln, neue Inline-Formate inkl. Roundtrip, Links, Löschen/Kopieren.
- `ui/editor/view.test.ts` (neu, 14 Tests): Syntax nie sichtbar, Caret springt nie in versteckte Syntax, Pfeiltasten über sichtbare Zeichen, Backspace-Regeln, Autoformat + Undo, Read-only, `setContentWidth`, **Performance** (5000-Zeilen-Dokument, Tippen + Frame: Ø 0,07 ms, max 0,2 ms mit Stub-Renderer; Grenze 8 ms).
- `ui/editor/layout.test.ts` erweitert (Layout ohne Syntax, Mapping, Hot-`src`).

---

## Offen / bewusst nicht gemacht

- **Kein visueller Browser-Test**: Die Oberfläche konnte hier nur über die Node-Tests (Stub-Renderer, Stub-UI/Input) geprüft werden. Popover-Positionierung, Toolbar-Platzierung und das Gleiten des Carets sind implementiert, aber nicht am echten Canvas abgenommen.
- **Eigene Animations-Helfer**: `ui/editor/smooth.ts` bringt zwei kleine Animatoren (Caret-Tween, Fade) mit, statt `ui/anim.ts` von Agent `shell` zu nutzen – bewusst, um nicht von einer Datei abzuhängen, die parallel entsteht. Kann bei Bedarf vereinheitlicht werden.
- **Trenner/Bild/Fences**: Der Caret kann dort nicht stehen; Backspace/Delete am Zeilenanfang/-ende löschen einen Trenner bzw. ein Bild, Fences bleiben unangetastet (sonst würde ein Codeblock „aufbrechen“).
- **Markdown-Grenze beim Aufteilen von Spans**: Ein Delimiter darf nicht an ein Leerzeichen grenzen. Beim Aufteilen wandert die Grenze deshalb über den Leerraum – der sichtbare Text bleibt identisch, die Formatierung des Leerraums kann sich verschieben.
- **Performance-Messung** gilt für Layout + Zeichenbefehle (CPU) mit Stub-Renderer; GPU-Submit des echten Renderers ist nicht enthalten.

---

## Nötige Änderungen in Dateien anderer Agents

**Agent `shell` (`web/src/ui/app.ts`, `main.ts`, `theme.ts`)**
1. Inhaltsbreite: `editor.setContentWidth(900)` für normal, `editor.setContentWidth(0)` für volle Breite. Der Editor nimmt keine feste Maximalbreite mehr an; ohne Aufruf gilt `theme.layout.contentMaxWidth`. Den Seitenrand (56 px Desktop / 20 px Mobile) rechnet der Editor selbst – `shell` muss ihn nicht nachbilden. Ein direkter Aufruf von `layoutBlock` ist nicht betroffen, aber die Signatur hat sich geändert (siehe unten).
2. Read-only: bei Rolle `read` `editor.setReadOnly(true)` setzen (beim Laden und beim Rollenwechsel), sonst `false`.
3. Shortcuts: Strg+U, Strg+Shift+S, Strg+Shift+H, Strg+Alt+1..3, Strg+Shift+7/8/9 sind neu im Editor belegt. `globalKey` in `app.ts` leitet Strg+K mit Auswahl bereits an den Editor weiter – das passt weiterhin.
4. `core/scheduler.ts`: Der Editor importiert nur noch `sched`, `invalidate`, `Animator` und `reducedMotion`. `easeOut` und `Tween` (nach `ui/anim.ts` verschoben) werden von `web/src/ui/editor/**` nicht mehr verwendet.
5. Kompatibilität: `editor.wrapSel('**' | '*' | '`' | '~~' | '==' | '<u>')`, `setLineKind`, `toggleTaskAtCaret`, `insertTable`, `indentLines`, `undo`, `focus`, `blur`, `posAtScreen`, `insertImages`, `openSearch`, `invalidateLayout` bleiben erhalten – die mobile Toolbar in `app.ts` muss nicht angepasst werden.
6. `theme.ts`: Es werden keine neuen Tokens gebraucht (Highlight = `withAlpha(accent, 0.24)`, Unterstrich als Haarlinie).

**Agent `gfx` / Koordinator (Verträge)**
7. `layoutBlock(L, b, W)` hat den Parameter `key` verloren (Layout ist caret-unabhängig); `BlockLayout.key` existiert nicht mehr. `TBox` hat zusätzlich `disp` (sichtbarer Text), `Hot` zusätzlich `src` (Quelltext-Spalte des sichtbaren Linktexts). Betrifft nur Aufrufer außerhalb von `ui/editor/**` – aktuell gibt es keine.
