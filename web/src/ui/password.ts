/**
 * Passwort-Stärke (heuristisch, nur für die Anzeige – geprüft wird das Passwort vom Server:
 * mindestens 10 Zeichen, höchstens 256, nicht in der Liste häufiger Passwörter).
 */

export const MIN_LEN = 10;
export const MAX_LEN = 256;

export interface Strength {
  /** 0 = zu kurz/zu lang, 1 = schwach, 2 = mittel, 3 = gut, 4 = stark */
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  /** kurzer Hinweis, was fehlt (leer bei „gut“/„stark“) */
  hint: string;
}

/** häufige Passwörter und Muster, die der Server ablehnt bzw. die offensichtlich schwach sind */
const COMMON = new Set([
  'passwort', 'passwort1', 'passwort123', 'passwort1234', 'passwort12345', 'passwort!1', 'passwort2024', 'passwort2025', 'passwort2026',
  'password', 'password1', 'password123', 'password1234', 'password12345', 'qwerty', 'qwertyuiop', 'qwerty123', 'qwerty12345',
  'qwertz', 'qwertzuiop', 'qwertz123', 'qwertz12345', '123456', '1234567', '12345678', '123456789', '1234567890', '123456789012',
  'admin', 'admin123', 'admin1234', 'admin12345', 'adminadmin', 'administrator', 'knowdock', 'knowdock123', 'knowdock1234',
  'iloveyou', 'iloveyou123', 'letmein', 'letmein123', 'letmein1234', 'welcome', 'welcome1', 'welcome123', 'test1234', 'test123456',
  'abc12345', 'abc123456', 'abc1234567', 'asdfghjkl', 'asdfghjkl1', 'sonnenschein', 'fussball', 'fussball123', 'schatz1234',
  'master1234', 'monkey1234', 'dragon1234', 'superman1', 'trustno1', 'baseball1', 'shadow123', 'michael123', 'jennifer1',
]);

const SEQUENCES = ['0123', '1234', '2345', '3456', '4567', '5678', '6789', 'abcd', 'bcde', 'cdef', 'defg', 'efgh', 'fghi', 'ghij', 'hijk', 'ijkl', 'jklm', 'klmn', 'lmnop', 'mnopq', 'nopqr', 'opqrs', 'pqrst', 'qrstu', 'rstuv', 'stuvw', 'tuvwx', 'uvwxy', 'vwxyz'];

const LABELS = ['zu kurz', 'schwach', 'mittel', 'gut', 'stark'] as const;

export function passwordStrength(pw: string): Strength {
  if (pw.length < MIN_LEN) {
    return { score: 0, label: LABELS[0], hint: `Noch ${MIN_LEN - pw.length} Zeichen` };
  }
  if (pw.length > MAX_LEN) return { score: 0, label: 'zu lang', hint: `Höchstens ${MAX_LEN} Zeichen` };

  const lower = pw.toLowerCase();
  if (COMMON.has(lower)) return { score: 1, label: LABELS[1], hint: 'Häufig verwendetes Passwort' };

  let classes = 0;
  if (/[a-zäöüß]/.test(pw)) classes++;
  if (/[A-ZÄÖÜ]/.test(pw)) classes++;
  if (/\d/.test(pw)) classes++;
  if (/[^A-Za-zÄÖÜäöüß0-9\s]/.test(pw)) classes++; // Leerzeichen zählen nicht als Sonderzeichen

  let points = pw.length >= 16 ? 3 : pw.length >= 13 ? 2 : 1;
  points += classes >= 3 ? 2 : classes === 2 ? 1 : 0;

  // Wiederholungen, reine Ziffern/Buchstaben und bekannte Folgen abwerten
  if (/(.)\1{2,}/.test(pw)) points--;
  if (/^\d+$/.test(pw) || /^[a-z]+$/i.test(pw)) points--;
  if (SEQUENCES.some((s) => lower.includes(s))) points--;
  if (COMMON.has(lower.replace(/[^a-z0-9]/g, ''))) points--;

  const score = Math.max(1, Math.min(4, points)) as 1 | 2 | 3 | 4;
  const hint = score === 1 ? 'Länger und mit Groß-/Kleinbuchstaben, Ziffern oder Symbolen mischen'
    : score === 2 ? 'Noch etwas länger oder vielfältiger'
      : '';
  return { score, label: LABELS[score], hint };
}

/** Fehlermeldung für ein neues Passwort (mit Wiederholung) oder null, wenn alles passt. */
export function passwordError(pw: string, repeat?: string): string | null {
  if (pw.length < MIN_LEN) return `Das Passwort muss mindestens ${MIN_LEN} Zeichen lang sein.`;
  if (pw.length > MAX_LEN) return `Das Passwort darf höchstens ${MAX_LEN} Zeichen lang sein.`;
  if (repeat !== undefined && pw !== repeat) return 'Die Passwörter stimmen nicht überein.';
  return null;
}
