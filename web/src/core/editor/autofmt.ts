/**
 * Markdown-Eingaberegeln (Autoformat beim Tippen) – wie Notion.
 *
 * Die meisten Block-Regeln (`# `, `- `, `1. `, `> `, `---`) erfüllt bereits der Block-Parser, weil die
 * Syntax im Editor nie sichtbar ist: Sobald das Zeichen + Leerzeichen getippt ist, wird die Zeile als
 * Überschrift/Liste/Zitat/Trenner geparst und die Syntax ausgeblendet. Hier stehen nur die Regeln,
 * die den Quelltext tatsächlich umschreiben (Checkbox, Codeblock, Trenner am Dokumentende).
 *
 * Inline-Regeln (`**fett**`, `*kursiv*`, `` `code` ``, `~~durchgestrichen~~`, `==markiert==`) wirken
 * automatisch: Der Inline-Parser erkennt das Paar, sobald der schließende Delimiter getippt ist.
 */
export interface AutoResult {
  /** Zeilen, die die aktuelle Zeile ersetzen */
  lines: string[];
  /** Caret: Zeile relativ zum Ersetzungsanfang */
  caretLine: number;
  caretCol: number;
  kind: 'task' | 'code' | 'hr';
}

/**
 * Prüft nach dem Einfügen von `typed`, ob eine Block-Eingaberegel greift.
 * @param line aktuelle Zeile (nach dem Einfügen)
 * @param col  Caret-Spalte (nach dem Einfügen)
 * @param isLastLine steht der Caret in der letzten Zeile des Dokuments?
 */
export function blockAutoformat(line: string, col: number, typed: string, isLastLine: boolean): AutoResult | null {
  if (typed === ' ') {
    const head = line.slice(0, col);
    // [] / [ ] → Checkbox (Markdown kennt nur `- [ ] `)
    if (head === '[] ' || head === '[ ] ') {
      return { lines: ['- [ ] ' + line.slice(col)], caretLine: 0, caretCol: 6, kind: 'task' };
    }
    return null;
  }
  if (typed === '`' && col === 3 && line === '```') {
    // geschlossener Codeblock mit einer leeren Zeile – sonst würde der Rest des Dokuments zu Code
    return { lines: ['```', '', '```'], caretLine: 1, caretCol: 0, kind: 'code' };
  }
  if (typed === '-' && col === 3 && line === '---' && isLastLine) {
    // Trenner am Dokumentende: Zeile darunter anlegen, damit der Caret weiterlaufen kann
    return { lines: ['---', ''], caretLine: 1, caretCol: 0, kind: 'hr' };
  }
  return null;
}
