# Task: Agent `ui` (editor, round 2)

Context: Read `CLAUDE.md`, `docs/tasks/app.md` (original task, already implemented) and get an overview of `web/src/ui/editor/view.ts`, `web/src/ui/editor/layout.ts`, `web/src/core/md/*`, `web/src/ui/app.ts`. You edit `web/src/core/**`, `web/src/ui/**` (except `web/src/ui/code/**` and `web/src/ui/graph/**`, another agent works there), `web/src/main.ts`. No git commits, no npm packages.

A predecessor started this round and was interrupted: `web/src/core/md/html.ts`, `web/src/core/__tests__/html.test.ts` (new) and changes in `web/src/ui/editor/view.ts` (`git diff`). Review, complete or correct them.

Tasks:
1. HTML paste → Markdown (`core/md/html.ts`, with DOMParser in the browser; keep pure logic testable): headings, paragraphs, lists (nested), checkboxes, links, bold/italic/strikethrough, inline code, `<pre>` → code block, tables → GFM, images → `![]()`, quotes. Discard unnecessary things (styles, scripts, spans). On paste: prefer `text/html`, otherwise `text/plain`; image files in the clipboard → upload (use the existing upload function).
2. Copy/cut provide `text/plain` (Markdown) and `text/html` (simple rendered HTML).
3. Touch selection: two angular handles (square + stem) at the selection start/end, draggable; long-press on text selects the word and shows an angular mini toolbar (copy, cut, paste, bold, link).
4. Caret bug: clicking behind the end of a wrapped line puts the caret before the space at the break instead of behind it – fix (the caret should go to the visual end of the line behind the space, without jumping to the next line).
5. Syntax highlighting in code blocks: agent `hl` builds `web/src/ui/code/highlight.ts` in parallel with `highlightLine(lang, line, state) -> { tokens: Uint32Array /* (start<<8)|kindIndex */, endState }`, `TOK_KINDS` and `tokColors(theme)`. Do this point LAST; if the file does not exist by then, do not wait, just report. Cache tokens per block (only recompute on change), draw per token run.

Follow the performance rules from CLAUDE.md. Done when `cd web && npm run typecheck && npm test && npm run build` is green. At the end reply with a short summary (done / open).
