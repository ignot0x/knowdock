//! 2FA: TOTP (RFC 6238, SHA1, 6 digits, 30 s, ±1 window), backup codes and
//! encryption of the secret (ChaCha20-Poly1305 with the server key).

use std::path::Path;

use chacha20poly1305::{ChaCha20Poly1305, Key, KeyInit, Nonce, aead::Aead};
use hmac::{Hmac, Mac};
use sha1::Sha1;

use crate::crypto;
use crate::error::{ApiError, ApiResult};

type HmacSha1 = Hmac<Sha1>;

pub const STEP_MS: i64 = 30_000;
pub const DIGITS: u32 = 6;
pub const SECRET_BYTES: usize = 20;
pub const BACKUP_CODES: usize = 10;
const NONCE_BYTES: usize = 12;
const BACKUP_ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/// New TOTP secret (160 bits).
pub fn generate_secret() -> ApiResult<Vec<u8>> {
    crypto::random_bytes(SECRET_BYTES).map_err(ApiError::internal)
}

/// `otpauth://` URL for authenticator apps.
pub fn otpauth_url(email: &str, secret_b32: &str) -> String {
    format!(
        "otpauth://totp/knowdock:{}?secret={}&issuer=knowdock&algorithm=SHA1&digits={}&period={}",
        percent_encode(email),
        secret_b32,
        DIGITS,
        STEP_MS / 1000
    )
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// TOTP code for a time step (RFC 6238 / HOTP with SHA1).
pub fn code_at(secret: &[u8], step: u64) -> String {
    let mut mac = <HmacSha1 as Mac>::new_from_slice(secret).expect("HMAC accepts any key length");
    mac.update(&step.to_be_bytes());
    let hash = mac.finalize().into_bytes();
    let off = (hash[hash.len() - 1] & 0x0f) as usize;
    let bin = u32::from_be_bytes([hash[off], hash[off + 1], hash[off + 2], hash[off + 3]]) & 0x7fff_ffff;
    format!("{:0width$}", bin % 10u32.pow(DIGITS), width = DIGITS as usize)
}

/// Checks a code against the windows `step-1 … step+1`. Returns the matching step.
/// A step that has already been used (`last_step`) is rejected.
pub fn verify(secret: &[u8], code: &str, now_ms: i64, last_step: Option<i64>) -> Option<i64> {
    let code = code.trim();
    if code.len() != DIGITS as usize || !code.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let step = now_ms.div_euclid(STEP_MS);
    for s in [step - 1, step, step + 1] {
        if last_step.is_some_and(|l| s <= l) {
            continue;
        }
        if crypto::ct_eq(code.as_bytes(), code_at(secret, s as u64).as_bytes()) {
            return Some(s);
        }
    }
    None
}

/// Backup codes: plaintext (shown once) + SHA-256 hashes (stored).
pub fn generate_backup_codes() -> ApiResult<(Vec<String>, Vec<String>)> {
    let raw = crypto::random_bytes(BACKUP_CODES * 10).map_err(ApiError::internal)?;
    let mut plain = Vec::with_capacity(BACKUP_CODES);
    for chunk in raw.chunks(10) {
        let mut s = String::with_capacity(11);
        for (i, &b) in chunk.iter().enumerate() {
            if i == 5 {
                s.push('-');
            }
            s.push(BACKUP_ALPHABET[(b % 32) as usize] as char);
        }
        plain.push(s);
    }
    let hashes = plain.iter().map(|c| backup_hash(c)).collect();
    Ok((plain, hashes))
}

/// Normalizes a backup code (uppercase, without separators).
pub fn normalize_backup_code(code: &str) -> String {
    code.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

pub fn backup_hash(code: &str) -> String {
    crypto::sha256_hex(normalize_backup_code(code).as_bytes())
}

// ---------------------------------------------------------------------------
// Encryption of the secret
// ---------------------------------------------------------------------------

pub fn encrypt(key: &[u8; 32], plain: &[u8]) -> ApiResult<String> {
    let nonce = crypto::random_bytes(NONCE_BYTES).map_err(ApiError::internal)?;
    let ct = ChaCha20Poly1305::new(Key::from_slice(key))
        .encrypt(Nonce::from_slice(&nonce), plain)
        .map_err(|_| ApiError::internal("TOTP secret could not be encrypted"))?;
    let mut blob = nonce;
    blob.extend_from_slice(&ct);
    Ok(crypto::hex(&blob))
}

pub fn decrypt(key: &[u8; 32], blob: &str) -> ApiResult<Vec<u8>> {
    let raw = crypto::unhex(blob).ok_or_else(|| ApiError::internal("TOTP secret corrupted"))?;
    if raw.len() <= NONCE_BYTES {
        return Err(ApiError::internal("TOTP secret corrupted"));
    }
    let (nonce, ct) = raw.split_at(NONCE_BYTES);
    ChaCha20Poly1305::new(Key::from_slice(key))
        .decrypt(Nonce::from_slice(nonce), ct)
        .map_err(|_| ApiError::internal("TOTP secret could not be decrypted (key changed?)"))
}

/// Server key: from `KNOWDOCK_SECRET` (SHA-256) or from `<data>/secret.key` (32 bytes, 0600).
pub fn load_or_create_key(data_dir: &Path, env_secret: Option<&str>) -> Result<[u8; 32], String> {
    if let Some(s) = env_secret.filter(|s| !s.is_empty()) {
        return Ok(crypto::sha256(s.as_bytes()));
    }
    let path = data_dir.join("secret.key");
    match std::fs::read(&path) {
        Ok(bytes) => {
            let key: [u8; 32] = bytes
                .try_into()
                .map_err(|_| format!("{} has an invalid length (32 bytes expected)", path.display()))?;
            Ok(key)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let key = crypto::random_bytes(32)?;
            write_key_file(&path, &key)?;
            tracing::info!(path = %path.display(), "server key created (back it up for 2FA)");
            Ok(key.try_into().expect("32 bytes"))
        }
        Err(e) => Err(format!("{} not readable: {e}", path.display())),
    }
}

#[cfg(unix)]
fn write_key_file(path: &Path, key: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(|e| format!("{} cannot be created: {e}", path.display()))?;
    f.write_all(key).map_err(|e| format!("{} not writable: {e}", path.display()))?;
    f.sync_all().map_err(|e| format!("{} not writable: {e}", path.display()))
}

#[cfg(not(unix))]
fn write_key_file(path: &Path, key: &[u8]) -> Result<(), String> {
    std::fs::write(path, key).map_err(|e| format!("{} not writable: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc6238_vectors() {
        // RFC 6238 test vectors (SHA1, secret = "12345678901234567890")
        let secret = b"12345678901234567890";
        // 59 s → step 1 → 287082; 1111111109 → 081804; 1234567890 → 005924
        assert_eq!(code_at(secret, 1), "287082");
        assert_eq!(code_at(secret, 1111111109 / 30), "081804");
        assert_eq!(code_at(secret, 1234567890 / 30), "005924");
    }

    #[test]
    fn verify_window_and_reuse() {
        let secret = b"12345678901234567890";
        let now = 1_000_000i64;
        let step = now / STEP_MS;
        let code = code_at(secret, step as u64);
        assert_eq!(verify(&secret[..], &code, now, None), Some(step));
        // same code in the next window (still within ±1) – but the step is already used
        assert_eq!(verify(&secret[..], &code, now + STEP_MS, Some(step)), None);
        assert_eq!(verify(&secret[..], "000000", now, None), None);
        assert_eq!(verify(&secret[..], "abc", now, None), None);
        assert_eq!(verify(&secret[..], "1234567", now, None), None);
        // code from the neighboring window is accepted
        let prev = code_at(secret, (step - 1) as u64);
        assert_eq!(verify(&secret[..], &prev, now, None), Some(step - 1));
    }

    #[test]
    fn secret_roundtrip() {
        let key = [7u8; 32];
        let secret = generate_secret().unwrap();
        let blob = encrypt(&key, &secret).unwrap();
        assert_ne!(blob, crypto::hex(&secret));
        assert_eq!(decrypt(&key, &blob).unwrap(), secret);
        assert!(decrypt(&[8u8; 32], &blob).is_err());
        assert!(decrypt(&key, "zz").is_err());
        assert!(decrypt(&key, "00").is_err());
    }

    #[test]
    fn backup_codes_format() {
        let (plain, hashes) = generate_backup_codes().unwrap();
        assert_eq!(plain.len(), BACKUP_CODES);
        assert_eq!(hashes.len(), BACKUP_CODES);
        for (p, h) in plain.iter().zip(&hashes) {
            assert_eq!(p.len(), 11);
            assert_eq!(p.as_bytes()[5], b'-');
            assert_eq!(h, &backup_hash(p));
            // lowercase and missing separators yield the same hash
            assert_eq!(h, &backup_hash(&p.to_lowercase().replace('-', "")));
        }
    }

    #[test]
    fn key_from_env_and_file() {
        let dir = tempfile::tempdir().unwrap();
        let k1 = load_or_create_key(dir.path(), Some("secret")).unwrap();
        assert_eq!(k1, crypto::sha256(b"secret"));
        let k2 = load_or_create_key(dir.path(), None).unwrap();
        let k3 = load_or_create_key(dir.path(), None).unwrap();
        assert_eq!(k2, k3, "key must be stable");
        assert_ne!(k2, [0u8; 32]);
        std::fs::write(dir.path().join("secret.key"), b"too short").unwrap();
        assert!(load_or_create_key(dir.path(), None).is_err());
    }

    #[test]
    fn otpauth_url_encoding() {
        let url = otpauth_url("a b@example.com", "JBSWY3DPEHPK3PXP");
        assert_eq!(
            url,
            "otpauth://totp/knowdock:a%20b%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=knowdock&algorithm=SHA1&digits=6&period=30"
        );
    }
}
