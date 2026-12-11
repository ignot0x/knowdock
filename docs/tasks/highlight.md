# Task: Agent `hl` (syntax highlighting)

Read `CLAUDE.md` (project rules) and `web/src/ui/theme.ts`. You edit ONLY the new file `web/src/ui/code/highlight.ts` and tests under `web/src/ui/code/__tests__/`. No git commits, no npm packages, do not touch other files (another agent works on the editor in parallel).

API:
```ts
export type TokKind = 'plain'|'keyword'|'string'|'number'|'comment'|'type'|'func'|'punct'|'tag'|'attr';
export const TOK_KINDS: TokKind[];   // index = kindIndex
// Line by line; state 0 = initial state. tokens: one Uint32 per token = (start << 8) | kindIndex, start = UTF-16 offset, a token runs until the next start or the end of the line.
export function highlightLine(lang: string, line: string, state: number): { tokens: Uint32Array; endState: number };
export function tokColors(theme: Theme): Record<TokKind, Color>;
```
- State for multi-line comments (`/* */`, `<!-- -->`, Python `"""`), template strings, Rust raw strings where sensible.
- Fast: hand-written scanner with `charCodeAt`, keyword lookup via `Set` per language; no regexp per character; allocate only the result array.
- Languages + aliases: js/javascript/jsx/mjs, ts/typescript/tsx, json, rust/rs, python/py, go, bash/sh/shell/zsh, sql, html/xml/svg, css/scss, yaml/yml, toml, md/markdown (minimal: headings, code, links), c/h/cpp/c++/hpp, java. Unknown → one `plain` token.
- Identifier directly before `(` → `func`; capitalized identifiers in ts/rust/java/go/c → `type`.
- Colors: dark and light matching theme.ts; use the accent sparingly (e.g. only keywords), otherwise muted, easily readable tones. Comments = textFaint.
- Vitest: 1–3 lines per language including multi-line comment state.

Done when `cd web && npm run typecheck && npm test` is green. At the end reply with a short summary.
