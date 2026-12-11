import { describe, expect, it } from 'vitest';
import { MAX_LEN, MIN_LEN, passwordError, passwordStrength } from '../password';

describe('Password strength', () => {
  it('too short passwords get 0 and a hint', () => {
    const s = passwordStrength('Ab1!');
    expect(s.score).toBe(0);
    expect(s.label).toBe('too short');
    expect(s.hint).toContain(`${MIN_LEN - 4} more characters`);
    expect(passwordStrength('').score).toBe(0);
  });
  it('common passwords are weak', () => {
    expect(passwordStrength('passwort123').score).toBe(1);
    expect(passwordStrength('Passwort123').score).toBe(1);
    expect(passwordStrength('1234567890').score).toBe(1);
  });
  it('long, varied passwords are strong', () => {
    const s = passwordStrength('Tr0ub4dor&3-correct!');
    expect(s.score).toBe(4);
    expect(s.label).toBe('strong');
    expect(s.hint).toBe('');
  });
  it('repetitions and digits only are penalized', () => {
    expect(passwordStrength('aaaaaaaaaa').score).toBe(1);
    expect(passwordStrength('1111111111').score).toBe(1);
    expect(passwordStrength('0123456789').score).toBe(1);
  });
  it('longer passwords are never weaker', () => {
    const base = 'Xy7#';
    let prev = 0;
    for (let n = MIN_LEN; n <= 24; n += 2) {
      const s = passwordStrength(base.repeat(Math.ceil(n / base.length)).slice(0, n));
      expect(s.score).toBeGreaterThanOrEqual(prev);
      prev = s.score;
    }
  });
  it('too long passwords get 0', () => {
    expect(passwordStrength('a'.repeat(MAX_LEN + 1)).score).toBe(0);
  });
});

describe('passwordError', () => {
  it('checks minimum length, maximum length and repeat', () => {
    expect(passwordError('short')).toContain(`${MIN_LEN}`);
    expect(passwordError('a'.repeat(MAX_LEN + 1))).toContain(`${MAX_LEN}`);
    expect(passwordError('GoodPassword1!', 'GoodPassword1?')).toContain('do not match');
    expect(passwordError('GoodPassword1!', 'GoodPassword1!')).toBeNull();
    expect(passwordError('GoodPassword1!')).toBeNull();
  });
});
