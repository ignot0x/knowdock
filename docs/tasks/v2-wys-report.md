# Final report v2: Agent `wys` (WYSIWYG editor)

> Note: historical report. The software and these documents have since been translated from German to English.

Status: task `docs/tasks/v2-wys.md` fully implemented.
`cd web && npm run typecheck && npm test && npm run build` is green (266 tests in 15 files, build ok).

Edited were exclusively `web/src/ui/editor/**`, `web/src/core/md/**`, `web/src/core/editor/**` and the associated tests. No git commits, no npm packages.

---

## Done

### 1. Always hide syntax
- `layoutBlock()` no longer knows `active`/`key`: block prefixes (`#`, `- [ ]`, `>`), inline delimiters (`**`, `` ` ``, `~~`, `==`, `<u>`, `[](…)`, `[[…]]`), code fences, divider and image line are **never** drawn.
  Side effect: the layout no longer depends on the caret → no re-layouts when moving the cursor (cache stays valid).
- New mapping visible ↔ source per text box (`core/editor/mapping.ts`): `s2d` (source column → display index), `d2s` (display index → **canonical** source column). A column is canonical exactly if `d2s[s2d[col]] === col`.
- `snapSel()` snaps caret and selection to visible positions after every change and every selection change; lines without visible text (fences, divider, image) are skipped in the direction of movement (`nearestEditable`).
- Only visible characters anymore for: arrow keys, Ctrl+arrow (word), Home/End, PageUp/PageDown, click, double click (visible word), triple click, Shift selection, touch handles, Backspace/Delete, copy.
- Backspace at the start of the visible content converts heading/list item/quote/callout into a paragraph (indented list items outdent first) – `backspaceAtStart()`.
- Enter in an empty list item ends the list (existing logic, still active).
- Delete takes along the delimiters of fully deleted spans (`expandDelete`), otherwise `****` or `[](url)` would remain as visible garbage.
- Copy returns valid Markdown (`sliceMarkdown`): fully contained spans with markup, partially covered ones as plain text (no more `b**`); the block prefix is copied along if the selection starts at the first visible position.
- Links: text in link color; Ctrl/Cmd+click or tap opens; hover shows a small popover with URL + "Edit" (`ui/editor/linkpopover.ts`). Ctrl+K with a selection creates the link and opens the URL field directly.

### 2. Formatting toolbar on selection (`ui/editor/toolbar.ts`)
- Angular floating bar above the selection (below it if there is no room above), hard offset shadow as in the theme (`panel()`).
- Buttons: bold, italic, underline, strikethrough, inline code, highlight, link, block type dropdown (text, heading 1–3, bulleted list, numbered list, checklist, quote, code).
- State shows active formats (all visible characters of the selection) and the current block type.
- Toggle logic (`core/editor/format.ts`): all visible characters formatted → remove (partially covered spans are split at the selection edge, delimiters never end up at a space); otherwise remove an existing format within the selection and wrap the whole selection. Multi-line selections are processed line by line from bottom to top.
- Shortcuts: Ctrl+B / Ctrl+I / Ctrl+U / Ctrl+Shift+S (strikethrough, Ctrl+Shift+D stays as an alias) / Ctrl+E (code) / Ctrl+Shift+H (highlight) / Ctrl+K (link with selection) / Ctrl+Alt+1..3 (headings) / Ctrl+Shift+7/8/9 (numbered list/bulleted list/checklist, via `KeyboardEvent.code`, layout-independent).
- On touch devices the existing mini toolbar still takes over.

### 3. Markdown input rules like Notion (`core/editor/autofmt.ts`)
- `# `/`## `/`### ` → heading, `- `/`* ` → bulleted list, `1. ` → numbered list, `> ` → quote, `---` → divider, ```` ``` ```` → code block, `[] `/`[ ] ` → checkbox.
- Inline: `**text**`, `*text*`, `` `text` ``, `~~text~~`, `==text==` – the syntax disappears as soon as the closing delimiter is typed.
- Real text rewrites (checkbox, closed code block, divider at the end of the document) run as their **own undo unit** → undo right after the autoformat restores the typed characters.

### 4. New inline formats
- Parser: `<u>text</u>` (flag `UNDER`) and `==text==` (flag `HIGHLIGHT`) in `core/md/inline.ts`.
- Serializer: `<u>` / `<mark>` in `core/md/toHtml.ts`, the reverse direction in `core/md/html.ts` (incl. `text-decoration: underline` / `background-color` and escaping for a literal `<u>`).
- Display in the editor: underline as hairline, highlight as accent surface; roundtrip tests Markdown → HTML → Markdown.

### 5. Read-only mode
- `setReadOnly(boolean)`: no caret, no input (typing, Enter, Backspace/Delete, paste, cut, undo/redo, shortcuts, IME), selection + copy + search allowed, checkboxes not clickable, no formatting toolbar, link popover without "Edit".

### 6. Width
- `setContentWidth(px)`: `px > 0` fixed width, `px <= 0` full width. Without a call, `theme.layout.contentMaxWidth` still applies as default.
- A width change only discards the height estimates, re-wraps the visible blocks and anchors the viewport at the previous top block.

### 7. Smooth caret (`ui/editor/smooth.ts`)
- The caret glides in ~80 ms ease-out to the new position and blinks only at rest; selection rectangles fade in softly.
- Both run via the frame scheduler – rendering only happens while animating; `prefers-reduced-motion` is respected.

### Tests
- `core/__tests__/wysiwyg.test.ts` (new, 36 tests): mapping visible ↔ source, toggle logic (also partially formatted selection), autoformat, Backspace rules, new inline formats incl. roundtrip, links, delete/copy.
- `ui/editor/view.test.ts` (new, 14 tests): syntax never visible, caret never jumps into hidden syntax, arrow keys over visible characters, Backspace rules, autoformat + undo, read-only, `setContentWidth`, **performance** (5000-line document, typing + frame: avg 0.07 ms, max 0.2 ms with stub renderer; limit 8 ms).
- `ui/editor/layout.test.ts` extended (layout without syntax, mapping, hot `src`).

---

## Open / deliberately not done

- **No visual browser test**: the UI could only be checked here via the Node tests (stub renderer, stub UI/input). Popover positioning, toolbar placement and the gliding caret are implemented, but not accepted on the real canvas.
- **Own animation helpers**: `ui/editor/smooth.ts` brings two small animators (caret tween, fade) instead of using `ui/anim.ts` from agent `shell` – deliberately, to avoid depending on a file that is being created in parallel. Can be unified if needed.
- **Divider/image/fences**: the caret cannot stand there; Backspace/Delete at the start/end of a line delete a divider or an image, fences remain untouched (otherwise a code block would "break open").
- **Markdown boundary when splitting spans**: a delimiter must not border a space. When splitting, the boundary therefore moves across the whitespace – the visible text stays identical, the formatting of the whitespace can shift.
- **Performance measurement** applies to layout + draw commands (CPU) with stub renderer; GPU submit of the real renderer is not included.

---

## Necessary changes in files of other agents

**Agent `shell` (`web/src/ui/app.ts`, `main.ts`, `theme.ts`)**
1. Content width: `editor.setContentWidth(900)` for normal, `editor.setContentWidth(0)` for full width. The editor no longer assumes a fixed maximum width; without a call `theme.layout.contentMaxWidth` applies. The page margin (56 px desktop / 20 px mobile) is computed by the editor itself – `shell` does not have to reproduce it. A direct call of `layoutBlock` is not affected, but the signature has changed (see below).
2. Read-only: for role `read` set `editor.setReadOnly(true)` (on load and on role change), otherwise `false`.
3. Shortcuts: Ctrl+U, Ctrl+Shift+S, Ctrl+Shift+H, Ctrl+Alt+1..3, Ctrl+Shift+7/8/9 are newly assigned in the editor. `globalKey` in `app.ts` already forwards Ctrl+K with a selection to the editor – that still fits.
4. `core/scheduler.ts`: the editor only imports `sched`, `invalidate`, `Animator` and `reducedMotion`. `easeOut` and `Tween` (moved to `ui/anim.ts`) are no longer used by `web/src/ui/editor/**`.
5. Compatibility: `editor.wrapSel('**' | '*' | '`' | '~~' | '==' | '<u>')`, `setLineKind`, `toggleTaskAtCaret`, `insertTable`, `indentLines`, `undo`, `focus`, `blur`, `posAtScreen`, `insertImages`, `openSearch`, `invalidateLayout` are kept – the mobile toolbar in `app.ts` does not have to be adjusted.
6. `theme.ts`: no new tokens are needed (highlight = `withAlpha(accent, 0.24)`, underline as hairline).

**Agent `gfx` / coordinator (contracts)**
7. `layoutBlock(L, b, W)` lost the parameter `key` (layout is caret-independent); `BlockLayout.key` no longer exists. `TBox` additionally has `disp` (visible text), `Hot` additionally `src` (source column of the visible link text). Only affects callers outside `ui/editor/**` – currently there are none.
