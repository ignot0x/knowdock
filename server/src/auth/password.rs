//! Passwörter: Argon2id (m=19 MiB, t=2, p=1), Längengrenzen und Liste häufiger Passwörter.

use std::collections::HashSet;
use std::sync::OnceLock;

use argon2::password_hash::phc::PasswordHash;
use argon2::{Algorithm, Argon2, Params, PasswordHasher, PasswordVerifier, Version};

use crate::error::{ApiError, ApiResult};

pub const MIN_LEN: usize = 10;
pub const MAX_LEN: usize = 256;

/// Top-1000 der häufigsten Passwörter plus häufige lange Varianten (eingebettet).
const COMMON: &str = include_str!("../common_passwords.txt");

fn common() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| COMMON.lines().map(str::trim).filter(|l| !l.is_empty()).collect())
}

/// Steht das Passwort auf der Liste – oder das Basiswort hinter angehängten Ziffern/Sonderzeichen
/// (`passwort123`, `qwerty2024!`)?
pub fn is_common(pw: &str) -> bool {
    let lower = pw.to_lowercase();
    if common().contains(lower.as_str()) {
        return true;
    }
    let base = lower.trim_end_matches(|c: char| c.is_ascii_digit() || matches!(c, '!' | '?' | '.' | '$' | '#' | '*'));
    base.len() >= 4 && common().contains(base)
}

fn argon() -> Argon2<'static> {
    // Vertrag: Argon2id, m = 19 MiB, t = 2, p = 1
    let params = Params::new(19 * 1024, 2, 1, None).expect("konstante Argon2-Parameter");
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
}

/// Erzeugt einen PHC-String (`$argon2id$v=19$m=19456,t=2,p=1$…`).
pub fn hash(pw: &str) -> ApiResult<String> {
    argon()
        .hash_password(pw.as_bytes())
        .map(|h| h.to_string())
        .map_err(|e| ApiError::internal(format!("Passwort-Hash: {e}")))
}

/// Prüft ein Passwort gegen einen PHC-String (Parameter kommen aus dem Hash).
pub fn verify(pw: &str, hash: &str) -> bool {
    match PasswordHash::new(hash) {
        Ok(h) => argon().verify_password(pw.as_bytes(), &h).is_ok(),
        Err(_) => false,
    }
}

/// Hash eines zufälligen Passworts: wird geprüft, wenn die E-Mail unbekannt ist,
/// damit die Antwortzeit keine Rückschlüsse auf existierende Konten zulässt.
pub fn dummy_hash() -> String {
    static DUMMY: OnceLock<String> = OnceLock::new();
    DUMMY
        .get_or_init(|| {
            let pw = crate::crypto::random_token(32).unwrap_or_else(|_| "knowdock-dummy".into());
            hash(&pw).expect("Argon2 muss verfügbar sein")
        })
        .clone()
}

/// Mindestlänge, Maximallänge und Liste häufiger Passwörter.
pub fn check_policy(pw: &str) -> ApiResult<()> {
    if pw.trim().is_empty() {
        return Err(ApiError::bad_request("weak_password", "Passwort darf nicht leer sein"));
    }
    if pw.chars().count() < MIN_LEN {
        return Err(ApiError::bad_request(
            "weak_password",
            format!("Passwort muss mindestens {MIN_LEN} Zeichen lang sein"),
        ));
    }
    if pw.len() > MAX_LEN {
        return Err(ApiError::bad_request("weak_password", "Passwort ist zu lang (max. 256 Zeichen)"));
    }
    if is_common(pw) {
        return Err(ApiError::bad_request("weak_password", "Dieses Passwort ist zu verbreitet"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_verify_roundtrip() {
        let h = hash("korrektes-pferd-batterie").unwrap();
        assert!(h.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"), "{h}");
        assert!(verify("korrektes-pferd-batterie", &h));
        assert!(!verify("falsches-pferd-batterie", &h));
        assert!(!verify("korrektes-pferd-batterie", "kaputt"));
    }

    #[test]
    fn policy() {
        assert!(check_policy("korrektes-pferd-batterie").is_ok());
        assert_eq!(check_policy("kurz").unwrap_err().code, "weak_password");
        assert_eq!(check_policy("passwort123").unwrap_err().code, "weak_password");
        assert_eq!(check_policy("1234567890").unwrap_err().code, "weak_password");
        assert_eq!(check_policy("   ").unwrap_err().code, "weak_password");
        assert_eq!(check_policy(&"x".repeat(257)).unwrap_err().code, "weak_password");
        // Groß-/Kleinschreibung egal, angehängte Ziffern zählen
        assert!(is_common("Password1"));
        assert!(is_common("PASSWORD"));
        assert!(is_common("passwort2024!"));
        assert!(!is_common("korrektes-pferd-batterie"));
        assert!(common().len() >= 900);
    }
}
