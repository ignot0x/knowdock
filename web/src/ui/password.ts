/**
 * Password strength (heuristic, display only – the server validates the password:
 * at least 10 characters, at most 256, not in the list of common passwords).
 */

export const MIN_LEN = 10;
export const MAX_LEN = 256;

export interface Strength {
  /** 0 = too short/too long, 1 = weak, 2 = fair, 3 = good, 4 = strong */
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  /** short hint about what is missing (empty for “good”/“strong”) */
  hint: string;
}

/** common passwords and patterns that the server rejects or that are obviously weak */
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

const LABELS = ['too short', 'weak', 'fair', 'good', 'strong'] as const;

export function passwordStrength(pw: string): Strength {
  if (pw.length < MIN_LEN) {
    return { score: 0, label: LABELS[0], hint: `${MIN_LEN - pw.length} more characters` };
  }
  if (pw.length > MAX_LEN) return { score: 0, label: 'too long', hint: `At most ${MAX_LEN} characters` };

  const lower = pw.toLowerCase();
  if (COMMON.has(lower)) return { score: 1, label: LABELS[1], hint: 'Commonly used password' };

  let classes = 0;
  if (/[a-zäöüß]/.test(pw)) classes++;
  if (/[A-ZÄÖÜ]/.test(pw)) classes++;
  if (/\d/.test(pw)) classes++;
  if (/[^A-Za-zÄÖÜäöüß0-9\s]/.test(pw)) classes++; // spaces do not count as special characters

  let points = pw.length >= 16 ? 3 : pw.length >= 13 ? 2 : 1;
  points += classes >= 3 ? 2 : classes === 2 ? 1 : 0;

  // penalize repetitions, digits/letters only and well-known sequences
  if (/(.)\1{2,}/.test(pw)) points--;
  if (/^\d+$/.test(pw) || /^[a-z]+$/i.test(pw)) points--;
  if (SEQUENCES.some((s) => lower.includes(s))) points--;
  if (COMMON.has(lower.replace(/[^a-z0-9]/g, ''))) points--;

  const score = Math.max(1, Math.min(4, points)) as 1 | 2 | 3 | 4;
  const hint = score === 1 ? 'Make it longer and mix upper/lower case, digits or symbols'
    : score === 2 ? 'A bit longer or more varied'
      : '';
  return { score, label: LABELS[score], hint };
}

/** Error message for a new password (with repeat) or null if everything is fine. */
export function passwordError(pw: string, repeat?: string): string | null {
  if (pw.length < MIN_LEN) return `The password must be at least ${MIN_LEN} characters long.`;
  if (pw.length > MAX_LEN) return `The password must be at most ${MAX_LEN} characters long.`;
  if (repeat !== undefined && pw !== repeat) return 'The passwords do not match.';
  return null;
}
