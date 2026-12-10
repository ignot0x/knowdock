# Auftrag: Agent `hl` (Syntax-Highlighting)

Lies `CLAUDE.md` (Projektregeln) und `web/src/ui/theme.ts`. Du bearbeitest NUR die neue Datei `web/src/ui/code/highlight.ts` und Tests unter `web/src/ui/code/__tests__/`. Keine git-Commits, keine npm-Pakete, andere Dateien nicht anfassen (ein anderer Agent arbeitet parallel im Editor).

API:
```ts
export type TokKind = 'plain'|'keyword'|'string'|'number'|'comment'|'type'|'func'|'punct'|'tag'|'attr';
export const TOK_KINDS: TokKind[];   // Index = kindIndex
// Zeilenweise; state 0 = Startzustand. tokens: je Token ein Uint32 = (start << 8) | kindIndex, start = UTF-16-Offset, Token läuft bis zum nächsten start bzw. Zeilenende.
export function highlightLine(lang: string, line: string, state: number): { tokens: Uint32Array; endState: number };
export function tokColors(theme: Theme): Record<TokKind, Color>;
```
- Zustand für mehrzeilige Kommentare (`/* */`, `<!-- -->`, Python `"""`), Template-Strings, Rust raw strings soweit sinnvoll.
- Schnell: handgeschriebener Scanner mit `charCodeAt`, Keyword-Lookup über `Set` pro Sprache; keine RegExp pro Zeichen; nur das Ergebnis-Array allozieren.
- Sprachen + Aliase: js/javascript/jsx/mjs, ts/typescript/tsx, json, rust/rs, python/py, go, bash/sh/shell/zsh, sql, html/xml/svg, css/scss, yaml/yml, toml, md/markdown (minimal: Überschriften, Code, Links), c/h/cpp/c++/hpp, java. Unbekannt → ein `plain`-Token.
- Bezeichner direkt vor `(` → `func`; Großgeschriebene Bezeichner in ts/rust/java/go/c → `type`.
- Farben: dark und light passend zu theme.ts; Akzent sparsam (z.B. nur Keywords), sonst gedämpfte, gut lesbare Töne. Kommentare = textFaint.
- Vitest: pro Sprache 1–3 Zeilen inkl. mehrzeiliger Kommentar-Zustand.

Fertig, wenn `cd web && npm run typecheck && npm test` grün ist. Antworte am Ende mit einer kurzen Zusammenfassung.
