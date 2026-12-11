/**
 * Markdown input rules (autoformat while typing) – like Notion.
 *
 * Most block rules (`# `, `- `, `1. `, `> `, `---`) are already handled by the block parser, because
 * syntax is never visible in the editor: as soon as the character + space is typed, the line is
 * parsed as heading/list/quote/divider and the syntax hidden. Only the rules that actually rewrite
 * the source are here (checkbox, code block, divider at the end of the document).
 *
 * Inline rules (`**bold**`, `*italic*`, `` `code` ``, `~~strikethrough~~`, `==highlight==`) work
 * automatically: the inline parser recognizes the pair as soon as the closing delimiter is typed.
 */
export interface AutoResult {
  /** lines that replace the current line */
  lines: string[];
  /** caret: line relative to the start of the replacement */
  caretLine: number;
  caretCol: number;
  kind: 'task' | 'code' | 'hr';
}

/**
 * Checks after inserting `typed` whether a block input rule applies.
 * @param line current line (after the insertion)
 * @param col  caret column (after the insertion)
 * @param isLastLine is the caret in the last line of the document?
 */
export function blockAutoformat(line: string, col: number, typed: string, isLastLine: boolean): AutoResult | null {
  if (typed === ' ') {
    const head = line.slice(0, col);
    // [] / [ ] → checkbox (Markdown only knows `- [ ] `)
    if (head === '[] ' || head === '[ ] ') {
      return { lines: ['- [ ] ' + line.slice(col)], caretLine: 0, caretCol: 6, kind: 'task' };
    }
    return null;
  }
  if (typed === '`' && col === 3 && line === '```') {
    // closed code block with an empty line – otherwise the rest of the document would become code
    return { lines: ['```', '', '```'], caretLine: 1, caretCol: 0, kind: 'code' };
  }
  if (typed === '-' && col === 3 && line === '---' && isLastLine) {
    // divider at the end of the document: add a line below so the caret can continue
    return { lines: ['---', ''], caretLine: 1, caretCol: 0, kind: 'hr' };
  }
  return null;
}
