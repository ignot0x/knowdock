//! Fractional Indexing (Base62 `0-9A-Za-z`), Port des bekannten Algorithmus
//! (Integer-Teil mit Längen-Kopfzeichen + Fraktion), lexikografisch per Bytevergleich sortierbar.
//!
//! Kopfzeichen `a`..`z` = positive Integer der Länge 2..27, `A`..`Z` = negative.
//! Die Fraktion endet nie auf `0`, damit immer ein Schlüssel davor existiert.

use std::fmt;

const DIGITS: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SMALLEST_INT: &str = "A00000000000000000000000000";

#[derive(Debug, PartialEq, Eq)]
pub struct KeyError(&'static str);

impl fmt::Display for KeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for KeyError {}

fn digit_index(c: u8) -> Result<usize, KeyError> {
    match c {
        b'0'..=b'9' => Ok((c - b'0') as usize),
        b'A'..=b'Z' => Ok((c - b'A') as usize + 10),
        b'a'..=b'z' => Ok((c - b'a') as usize + 36),
        _ => Err(KeyError("ungültige Ziffer")),
    }
}

fn integer_length(head: u8) -> Result<usize, KeyError> {
    match head {
        b'a'..=b'z' => Ok((head - b'a') as usize + 2),
        b'A'..=b'Z' => Ok((b'Z' - head) as usize + 2),
        _ => Err(KeyError("ungültiger Kopf")),
    }
}

fn integer_part(key: &str) -> Result<&str, KeyError> {
    let len = integer_length(*key.as_bytes().first().ok_or(KeyError("leerer Schlüssel"))?)?;
    if len > key.len() {
        return Err(KeyError("Integer-Teil zu kurz"));
    }
    Ok(&key[..len])
}

/// Prüft einen Schlüssel auf Gültigkeit.
pub fn validate(key: &str) -> Result<(), KeyError> {
    if key == SMALLEST_INT {
        return Err(KeyError("kleinster Integer reserviert"));
    }
    if !key.is_ascii() {
        return Err(KeyError("ungültige Ziffer"));
    }
    let int = integer_part(key)?;
    for &c in key.as_bytes() {
        digit_index(c)?;
    }
    if key[int.len()..].ends_with('0') {
        return Err(KeyError("Fraktion endet auf 0"));
    }
    Ok(())
}

/// Mittelwert zweier Fraktionen (`b = None` = +unendlich). Voraussetzung `a < b`.
fn midpoint(a: &str, b: Option<&str>) -> Result<String, KeyError> {
    if let Some(b) = b
        && a >= b
    {
        return Err(KeyError("a >= b"));
    }
    if a.ends_with('0') || b.is_some_and(|b| b.ends_with('0')) {
        return Err(KeyError("Fraktion endet auf 0"));
    }
    let (ab, mut out) = (a.as_bytes(), String::new());
    if let Some(b) = b {
        let bb = b.as_bytes();
        let mut n = 0;
        while n < bb.len() && ab.get(n).copied().unwrap_or(b'0') == bb[n] {
            n += 1;
        }
        if n > 0 {
            out.push_str(&b[..n]);
            let rest_a = if n <= a.len() { &a[n..] } else { "" };
            out.push_str(&midpoint(rest_a, Some(&b[n..]))?);
            return Ok(out);
        }
    }
    let da = match ab.first() {
        Some(&c) => digit_index(c)?,
        None => 0,
    };
    let db = match b {
        Some(b) => digit_index(b.as_bytes()[0])?,
        None => DIGITS.len(),
    };
    if db - da > 1 {
        let mid = (da + db).div_ceil(2);
        out.push(DIGITS[mid] as char);
        Ok(out)
    } else if let Some(b) = b.filter(|b| b.len() > 1) {
        out.push_str(&b[..1]);
        Ok(out)
    } else {
        out.push(DIGITS[da] as char);
        let rest_a = if a.is_empty() { "" } else { &a[1..] };
        out.push_str(&midpoint(rest_a, None)?);
        Ok(out)
    }
}

fn increment_integer(x: &str) -> Option<String> {
    let bytes = x.as_bytes();
    let head = bytes[0];
    let mut digs: Vec<u8> = bytes[1..].to_vec();
    let mut carry = true;
    for d in digs.iter_mut().rev() {
        let i = digit_index(*d).ok()? + 1;
        if i == DIGITS.len() {
            *d = b'0';
        } else {
            *d = DIGITS[i];
            carry = false;
            break;
        }
    }
    if carry {
        if head == b'Z' {
            return Some("a0".into());
        }
        if head == b'z' {
            return None;
        }
        let h = head + 1;
        if h > b'a' {
            digs.push(b'0');
        } else {
            digs.pop();
        }
        let mut s = vec![h];
        s.extend(digs);
        return String::from_utf8(s).ok();
    }
    let mut s = vec![head];
    s.extend(digs);
    String::from_utf8(s).ok()
}

fn decrement_integer(x: &str) -> Option<String> {
    let bytes = x.as_bytes();
    let head = bytes[0];
    let mut digs: Vec<u8> = bytes[1..].to_vec();
    let mut borrow = true;
    for d in digs.iter_mut().rev() {
        let i = digit_index(*d).ok()?;
        if i == 0 {
            *d = b'z';
        } else {
            *d = DIGITS[i - 1];
            borrow = false;
            break;
        }
    }
    if borrow {
        if head == b'a' {
            return Some("Zz".into());
        }
        if head == b'A' {
            return None;
        }
        let h = head - 1;
        if h < b'Z' {
            digs.push(b'z');
        } else {
            digs.pop();
        }
        let mut s = vec![h];
        s.extend(digs);
        return String::from_utf8(s).ok();
    }
    let mut s = vec![head];
    s.extend(digs);
    String::from_utf8(s).ok()
}

/// Erzeugt einen Schlüssel strikt zwischen `a` und `b` (`None` = offenes Ende).
pub fn key_between(a: Option<&str>, b: Option<&str>) -> Result<String, KeyError> {
    if let Some(a) = a {
        validate(a)?;
    }
    if let Some(b) = b {
        validate(b)?;
    }
    if let (Some(a), Some(b)) = (a, b)
        && a >= b
    {
        return Err(KeyError("a >= b"));
    }
    match (a, b) {
        (None, None) => Ok("a0".into()),
        (None, Some(b)) => {
            let ib = integer_part(b)?;
            let fb = &b[ib.len()..];
            if ib == SMALLEST_INT {
                return Ok(format!("{ib}{}", midpoint("", Some(fb))?));
            }
            if ib.len() < b.len() {
                return Ok(ib.to_string());
            }
            decrement_integer(ib).ok_or(KeyError("kann nicht dekrementieren"))
        }
        (Some(a), None) => {
            let ia = integer_part(a)?;
            let fa = &a[ia.len()..];
            match increment_integer(ia) {
                Some(i) => Ok(i),
                None => Ok(format!("{ia}{}", midpoint(fa, None)?)),
            }
        }
        (Some(a), Some(b)) => {
            let ia = integer_part(a)?;
            let fa = &a[ia.len()..];
            let ib = integer_part(b)?;
            let fb = &b[ib.len()..];
            if ia == ib {
                return Ok(format!("{ia}{}", midpoint(fa, Some(fb))?));
            }
            let i = increment_integer(ia).ok_or(KeyError("kann nicht inkrementieren"))?;
            if i.as_str() < b {
                return Ok(i);
            }
            Ok(format!("{ia}{}", midpoint(fa, None)?))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kb(a: Option<&str>, b: Option<&str>) -> String {
        let k = key_between(a, b).unwrap();
        validate(&k).unwrap();
        if let Some(a) = a {
            assert!(a < k.as_str(), "{a} < {k}");
        }
        if let Some(b) = b {
            assert!(k.as_str() < b, "{k} < {b}");
        }
        k
    }

    #[test]
    fn known_values() {
        assert_eq!(kb(None, None), "a0");
        assert_eq!(kb(None, Some("a0")), "Zz");
        assert_eq!(kb(Some("a0"), None), "a1");
        assert_eq!(kb(Some("a0"), Some("a1")), "a0V");
        assert_eq!(kb(Some("a1"), Some("a2")), "a1V");
        assert_eq!(kb(Some("a0V"), Some("a1")), "a0l");
        assert_eq!(kb(Some("Zz"), Some("a0")), "ZzV");
        assert_eq!(kb(Some("Zz"), Some("a1")), "a0");
        assert_eq!(kb(None, Some("Y00")), "Xzzz");
        assert_eq!(kb(Some("bzz"), None), "c000");
        assert_eq!(kb(Some("a0"), Some("a0V")), "a0G");
        assert_eq!(kb(Some("a0"), Some("a0G")), "a08");
        assert_eq!(kb(Some("b125"), Some("b129")), "b127");
        assert_eq!(kb(Some("a0"), Some("a1V")), "a1");
        assert_eq!(kb(Some("Zz"), Some("a01")), "a0");
        assert_eq!(kb(None, Some("a0V")), "a0");
        assert_eq!(kb(None, Some("b999")), "b99");
        assert_eq!(kb(None, Some("b99")), "b98");
        assert_eq!(kb(Some("zzzzzzzzzzzzzzzzzzzzzzzzzzy"), None), "zzzzzzzzzzzzzzzzzzzzzzzzzzz");
        assert_eq!(kb(Some("zzzzzzzzzzzzzzzzzzzzzzzzzzz"), None), "zzzzzzzzzzzzzzzzzzzzzzzzzzzV");
    }

    #[test]
    fn invalid() {
        assert!(key_between(Some("a0"), Some("a0")).is_err());
        assert!(key_between(Some("a1"), Some("a0")).is_err());
        assert!(key_between(Some("a00"), None).is_err());
        assert!(key_between(Some("a"), None).is_err());
        assert!(key_between(Some("0"), None).is_err());
        assert!(key_between(Some("a0!"), None).is_err());
        assert!(key_between(Some(SMALLEST_INT), None).is_err());
    }

    #[test]
    fn many_appends_and_prepends_stay_short_and_sorted() {
        let mut keys = vec![kb(None, None)];
        for _ in 0..1000 {
            let last = keys.last().unwrap().clone();
            keys.push(kb(Some(&last), None));
        }
        for _ in 0..1000 {
            let first = keys[0].clone();
            keys.insert(0, kb(None, Some(&first)));
        }
        assert!(keys.windows(2).all(|w| w[0] < w[1]));
        assert!(keys.iter().all(|k| k.len() <= 4));
    }

    #[test]
    fn repeated_bisection() {
        let (mut a, b) = ("a0".to_string(), "a1".to_string());
        for _ in 0..200 {
            a = kb(Some(&a), Some(&b));
        }
        let (a2, mut b2) = ("a0".to_string(), "a1".to_string());
        for _ in 0..200 {
            b2 = kb(Some(&a2), Some(&b2));
        }
    }

    #[test]
    fn random_inserts_stay_sorted() {
        // deterministischer Pseudo-Zufall (LCG)
        let mut seed: u64 = 42;
        let mut next = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as usize
        };
        let mut keys: Vec<String> = Vec::new();
        for _ in 0..2000 {
            let pos = if keys.is_empty() { 0 } else { next() % (keys.len() + 1) };
            let a = if pos == 0 { None } else { Some(keys[pos - 1].as_str()) };
            let b = keys.get(pos).map(|s| s.as_str());
            let k = kb(a, b);
            keys.insert(pos, k);
        }
        assert!(keys.windows(2).all(|w| w[0] < w[1]));
    }
}
