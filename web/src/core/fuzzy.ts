/**
 * Fuzzy-Matching (Subsequenz) mit Bonus für Präfix, Wortanfänge und zusammenhängende Treffer.
 * Gibt null zurück, wenn nicht alle Zeichen der Query (in Reihenfolge) vorkommen.
 */

export interface FuzzyMatch {
  score: number;
  /** Indizes der getroffenen Zeichen im Ziel */
  indices: number[];
}

function isBoundary(t: string, i: number): boolean {
  if (i === 0) return true;
  const p = t[i - 1];
  if (p === ' ' || p === '-' || p === '_' || p === '/' || p === '.' || p === '(' || p === '[') return true;
  const c = t[i];
  return p === p.toLowerCase() && c !== c.toLowerCase(); // camelCase
}

export function fuzzy(query: string, target: string): FuzzyMatch | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, indices: [] };
  const tl = target.toLowerCase();

  // exakter Teilstring: hohe Punktzahl
  const sub = tl.indexOf(q);
  if (sub >= 0) {
    const indices: number[] = [];
    for (let i = 0; i < q.length; i++) indices.push(sub + i);
    let score = 1000 + q.length * 10 - sub - (target.length - q.length) * 0.5;
    if (sub === 0) score += 500;
    else if (isBoundary(target, sub)) score += 250;
    return { score, indices };
  }

  // Greedy mit Vorzug für Wortanfänge: erst Rückwärts-Engstellen ermitteln
  const indices: number[] = [];
  let ti = 0;
  let score = 0;
  let prev = -2;
  for (let qi = 0; qi < q.length; qi++) {
    const qc = q[qi];
    if (qc === ' ') continue;
    // bevorzugt nächster Wortanfang mit dem Zeichen, sonst erstes Vorkommen
    let found = -1;
    let firstAny = -1;
    for (let k = ti; k < tl.length; k++) {
      if (tl[k] !== qc) continue;
      if (firstAny < 0) firstAny = k;
      if (k === prev + 1) { found = k; break; }
      if (isBoundary(target, k)) { found = k; break; }
    }
    if (found < 0) found = firstAny;
    if (found < 0) return null;
    if (found === prev + 1) score += 15;
    if (isBoundary(target, found)) score += 10;
    score -= Math.min(10, found - ti);
    indices.push(found);
    prev = found;
    ti = found + 1;
  }
  score -= target.length * 0.1;
  return { score, indices };
}

/** Filtert und sortiert eine Liste nach Fuzzy-Score. */
export function fuzzyFilter<T>(query: string, items: T[], key: (t: T) => string, limit = 50): { item: T; match: FuzzyMatch }[] {
  const out: { item: T; match: FuzzyMatch }[] = [];
  for (const it of items) {
    const m = fuzzy(query, key(it));
    if (m) out.push({ item: it, match: m });
  }
  out.sort((a, b) => b.match.score - a.match.score);
  if (out.length > limit) out.length = limit;
  return out;
}
