//! Passwords: Argon2id (m=19 MiB, t=2, p=1), length limits and a list of common passwords.

use std::collections::HashSet;
use std::sync::OnceLock;

use argon2::password_hash::phc::PasswordHash;
use argon2::{Algorithm, Argon2, Params, PasswordHasher, PasswordVerifier, Version};

use crate::error::{ApiError, ApiResult};

pub const MIN_LEN: usize = 10;
pub const MAX_LEN: usize = 256;

/// Top 1000 most common passwords plus common long variants (embedded).
const COMMON: &str = include_str!("../common_passwords.txt");

fn common() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| COMMON.lines().map(str::trim).filter(|l| !l.is_empty()).collect())
}

/// Is the password on the list – or the base word before appended digits/special characters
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
    // Contract: Argon2id, m = 19 MiB, t = 2, p = 1
    let params = Params::new(19 * 1024, 2, 1, None).expect("constant Argon2 parameters");
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
}

/// Generates a PHC string (`$argon2id$v=19$m=19456,t=2,p=1$…`).
pub fn hash(pw: &str) -> ApiResult<String> {
    argon()
        .hash_password(pw.as_bytes())
        .map(|h| h.to_string())
        .map_err(|e| ApiError::internal(format!("Password hash: {e}")))
}

/// Checks a password against a PHC string (parameters come from the hash).
pub fn verify(pw: &str, hash: &str) -> bool {
    match PasswordHash::new(hash) {
        Ok(h) => argon().verify_password(pw.as_bytes(), &h).is_ok(),
        Err(_) => false,
    }
}

/// Hash of a random password: checked when the email is unknown,
/// so that the response time allows no conclusions about existing accounts.
pub fn dummy_hash() -> String {
    static DUMMY: OnceLock<String> = OnceLock::new();
    DUMMY
        .get_or_init(|| {
            let pw = crate::crypto::random_token(32).unwrap_or_else(|_| "knowdock-dummy".into());
            hash(&pw).expect("Argon2 must be available")
        })
        .clone()
}

/// Minimum length, maximum length and list of common passwords.
pub fn check_policy(pw: &str) -> ApiResult<()> {
    if pw.trim().is_empty() {
        return Err(ApiError::bad_request("weak_password", "Password must not be empty"));
    }
    if pw.chars().count() < MIN_LEN {
        return Err(ApiError::bad_request(
            "weak_password",
            format!("Password must be at least {MIN_LEN} characters long"),
        ));
    }
    if pw.len() > MAX_LEN {
        return Err(ApiError::bad_request("weak_password", "Password is too long (max. 256 characters)"));
    }
    if is_common(pw) {
        return Err(ApiError::bad_request("weak_password", "This password is too common"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_verify_roundtrip() {
        let h = hash("correct-horse-battery").unwrap();
        assert!(h.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"), "{h}");
        assert!(verify("correct-horse-battery", &h));
        assert!(!verify("wrong-horse-battery", &h));
        assert!(!verify("correct-horse-battery", "broken"));
    }

    #[test]
    fn policy() {
        assert!(check_policy("correct-horse-battery").is_ok());
        assert_eq!(check_policy("short").unwrap_err().code, "weak_password");
        assert_eq!(check_policy("passwort123").unwrap_err().code, "weak_password");
        assert_eq!(check_policy("1234567890").unwrap_err().code, "weak_password");
        assert_eq!(check_policy("   ").unwrap_err().code, "weak_password");
        assert_eq!(check_policy(&"x".repeat(257)).unwrap_err().code, "weak_password");
        // Case does not matter, appended digits count
        assert!(is_common("Password1"));
        assert!(is_common("PASSWORD"));
        assert!(is_common("passwort2024!"));
        assert!(!is_common("correct-horse-battery"));
        assert!(common().len() >= 900);
    }
}
