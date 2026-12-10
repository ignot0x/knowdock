import { describe, expect, it } from 'vitest';
import { MAX_LEN, MIN_LEN, passwordError, passwordStrength } from '../password';

describe('Passwort-Stärke', () => {
  it('zu kurze Passwörter erhalten 0 und einen Hinweis', () => {
    const s = passwordStrength('Ab1!');
    expect(s.score).toBe(0);
    expect(s.label).toBe('zu kurz');
    expect(s.hint).toContain(`${MIN_LEN - 4} Zeichen`);
    expect(passwordStrength('').score).toBe(0);
  });
  it('häufige Passwörter sind schwach', () => {
    expect(passwordStrength('passwort123').score).toBe(1);
    expect(passwordStrength('Passwort123').score).toBe(1);
    expect(passwordStrength('1234567890').score).toBe(1);
  });
  it('lange, vielfältige Passwörter sind stark', () => {
    const s = passwordStrength('Tr0ub4dor&3-korrekt!');
    expect(s.score).toBe(4);
    expect(s.label).toBe('stark');
    expect(s.hint).toBe('');
  });
  it('Wiederholungen und reine Ziffern werden abgewertet', () => {
    expect(passwordStrength('aaaaaaaaaa').score).toBe(1);
    expect(passwordStrength('1111111111').score).toBe(1);
    expect(passwordStrength('0123456789').score).toBe(1);
  });
  it('längere Passwörter sind nie schwächer', () => {
    const base = 'Xy7#';
    let prev = 0;
    for (let n = MIN_LEN; n <= 24; n += 2) {
      const s = passwordStrength(base.repeat(Math.ceil(n / base.length)).slice(0, n));
      expect(s.score).toBeGreaterThanOrEqual(prev);
      prev = s.score;
    }
  });
  it('zu lange Passwörter erhalten 0', () => {
    expect(passwordStrength('a'.repeat(MAX_LEN + 1)).score).toBe(0);
  });
});

describe('passwordError', () => {
  it('prüft Mindestlänge, Höchstlänge und Wiederholung', () => {
    expect(passwordError('kurz')).toContain(`${MIN_LEN}`);
    expect(passwordError('a'.repeat(MAX_LEN + 1))).toContain(`${MAX_LEN}`);
    expect(passwordError('GutesPasswort1!', 'GutesPasswort1?')).toContain('stimmen nicht überein');
    expect(passwordError('GutesPasswort1!', 'GutesPasswort1!')).toBeNull();
    expect(passwordError('GutesPasswort1!')).toBeNull();
  });
});
