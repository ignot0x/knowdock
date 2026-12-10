/**
 * GFM-Tabellen: Zerlegen einer Zeile in Zellen (mit Quelltext-Bereichen), Modell, ausgerichtete Serialisierung.
 */

export type Align = 'left' | 'center' | 'right' | null;

export interface TableModel {
  header: string[];
  align: Align[];
  rows: string[][];
}

export interface CellRange {
  /** Inhalt (getrimmt, Escapes unverändert) */
  text: string;
  /** Quelltext-Bereich des getrimmten Inhalts [start, end) */
  start: number;
  end: number;
  /** Bereich der ganzen Zelle zwischen den Pipes [from, to) */
  from: number;
  to: number;
}

/** Zerlegt eine Tabellenzeile in Zellen. `\|` bleibt Teil der Zelle. */
export function splitRow(line: string): CellRange[] {
  const out: CellRange[] = [];
  let i = 0;
  const n = line.length;
  while (i < n && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i++;
  let lead = false;
  if (line.charCodeAt(i) === 124) { lead = true; i++; }
  let cellFrom = lead ? i : 0;
  let inCode = 0;
  const bounds: number[] = [];
  for (let k = i; k < n; k++) {
    const c = line.charCodeAt(k);
    if (c === 92) { k++; continue; }
    if (c === 96) {
      let r = 0;
      while (line.charCodeAt(k + r) === 96) r++;
      if (!inCode) inCode = r;
      else if (inCode === r) inCode = 0;
      k += r - 1;
      continue;
    }
    if (c === 124 && !inCode) bounds.push(k);
  }
  // letzte Pipe am Zeilenende (nach Trimmen) schließt nur ab
  let end = n;
  while (end > 0 && (line.charCodeAt(end - 1) === 32 || line.charCodeAt(end - 1) === 9)) end--;
  const trailing = bounds.length > 0 && bounds[bounds.length - 1] === end - 1;
  const cuts = trailing ? bounds.slice(0, -1) : bounds;
  const lastTo = trailing ? end - 1 : n;
  for (let b = 0; b <= cuts.length; b++) {
    const from = cellFrom;
    const to = b < cuts.length ? cuts[b] : lastTo;
    let s = from;
    let e = to;
    while (s < e && (line.charCodeAt(s) === 32 || line.charCodeAt(s) === 9)) s++;
    while (e > s && (line.charCodeAt(e - 1) === 32 || line.charCodeAt(e - 1) === 9)) e--;
    if (s === e) {
      // leere Zelle: Caret nach erstem Leerzeichen
      s = e = Math.min(from + (to > from ? 1 : 0), to);
    }
    out.push({ text: line.slice(s, e), start: s, end: e, from, to });
    cellFrom = to + 1;
  }
  return out;
}

function parseAlign(cell: string): Align {
  const t = cell.trim();
  const l = t.startsWith(':');
  const r = t.endsWith(':');
  if (l && r) return 'center';
  if (r) return 'right';
  if (l) return 'left';
  return null;
}

export function parseTable(lines: string[]): TableModel {
  const header = splitRow(lines[0] ?? '').map((c) => c.text);
  const cols = Math.max(1, header.length);
  const delim = splitRow(lines[1] ?? '');
  const align: Align[] = [];
  for (let c = 0; c < cols; c++) align.push(c < delim.length ? parseAlign(delim[c].text) : null);
  const rows: string[][] = [];
  for (let i = 2; i < lines.length; i++) {
    const cells = splitRow(lines[i]).map((c) => c.text);
    const row: string[] = [];
    for (let c = 0; c < cols; c++) row.push(cells[c] ?? '');
    rows.push(row);
  }
  while (header.length < cols) header.push('');
  return { header, align, rows };
}

/** Anzeigebreite in Zeichen (Code-Points) */
function width(s: string): number {
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xdc00 && c <= 0xdfff) continue; // Low-Surrogate
    w++;
  }
  return w;
}

function pad(s: string, w: number, a: Align): string {
  const d = w - width(s);
  if (d <= 0) return s;
  if (a === 'right') return ' '.repeat(d) + s;
  if (a === 'center') {
    const l = d >> 1;
    return ' '.repeat(l) + s + ' '.repeat(d - l);
  }
  return s + ' '.repeat(d);
}

/** Serialisiert als ausgerichtete GFM-Tabelle. */
export function serializeTable(t: TableModel): string[] {
  const cols = t.header.length;
  const w: number[] = [];
  for (let c = 0; c < cols; c++) {
    let m = Math.max(3, width(t.header[c]));
    for (const r of t.rows) m = Math.max(m, width(r[c] ?? ''));
    w.push(m);
  }
  const line = (cells: string[]) => {
    let s = '|';
    for (let c = 0; c < cols; c++) s += ' ' + pad(cells[c] ?? '', w[c], t.align[c]) + ' |';
    return s;
  };
  const out = [line(t.header)];
  let d = '|';
  for (let c = 0; c < cols; c++) {
    const a = t.align[c];
    const inner = '-'.repeat(Math.max(1, w[c] - (a === 'center' ? 2 : a ? 1 : 0)));
    d += ' ' + (a === 'center' || a === 'left' ? ':' : '') + inner + (a === 'center' || a === 'right' ? ':' : '') + ' |';
  }
  out.push(d);
  for (const r of t.rows) out.push(line(r));
  return out;
}

/** Escaped Pipes für Zelleninhalt */
export function escapeCell(s: string): string {
  return s.replace(/\n/g, ' ').replace(/(^|[^\\])\|/g, '$1\\|');
}

export function emptyTable(cols = 3, rows = 2): TableModel {
  const header: string[] = [];
  const align: Align[] = [];
  for (let c = 0; c < cols; c++) { header.push('Spalte ' + (c + 1)); align.push(null); }
  const rs: string[][] = [];
  for (let r = 0; r < rows; r++) rs.push(new Array(cols).fill(''));
  return { header, align, rows: rs };
}

export function insertRow(t: TableModel, at: number): void {
  t.rows.splice(at, 0, new Array(t.header.length).fill(''));
}

export function deleteRow(t: TableModel, at: number): void {
  if (at >= 0 && at < t.rows.length) t.rows.splice(at, 1);
}

export function insertCol(t: TableModel, at: number): void {
  t.header.splice(at, 0, '');
  t.align.splice(at, 0, null);
  for (const r of t.rows) r.splice(at, 0, '');
}

export function deleteCol(t: TableModel, at: number): void {
  if (t.header.length <= 1) return;
  t.header.splice(at, 1);
  t.align.splice(at, 1);
  for (const r of t.rows) r.splice(at, 1);
}
