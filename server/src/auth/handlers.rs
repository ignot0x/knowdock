//! Endpunkte: Ersteinrichtung, Registrierung, Login (inkl. 2FA), Konto, Passwort, TOTP, Reset.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{Extensions, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{
    AuthUser, RESET_MS, TICKET_MS, UserRow, clean_name, clear_session_cookie, client_ip, count_users, hash_password,
    load_user, load_user_by_email, new_session, normalize_email, optional_user, password, session_token, totp,
    valid_email, verify_password, with_session_cookie,
};
use crate::AppState;
use crate::crypto;
use crate::db::now_ms;
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::seed;

fn invalid_code() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "invalid_code", "Code ist falsch")
}

/// Prüft TOTP-Code oder Backup-Code und verbraucht ihn (kein Wiederverwenden desselben Codes).
pub fn consume_second_factor(c: &Connection, key: &[u8; 32], user: &UserRow, code: &str) -> ApiResult<bool> {
    let code = code.trim();
    let looks_like_totp = code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit());
    if !looks_like_totp {
        let n = c.execute(
            "DELETE FROM totp_backup_codes WHERE user_id = ?1 AND code_hash = ?2",
            params![user.id, totp::backup_hash(code)],
        )?;
        if n > 0 {
            return Ok(true);
        }
    }
    if let Some(blob) = &user.totp_secret {
        let secret = totp::decrypt(key, blob)?;
        if let Some(step) = totp::verify(&secret, code, now_ms(), user.totp_last_step) {
            c.execute("UPDATE users SET totp_last_step = ?2 WHERE id = ?1", params![user.id, step])?;
            return Ok(true);
        }
    }
    Ok(false)
}

// ---------------------------------------------------------------------------
// Ersteinrichtung & Registrierung
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct SetupReq {
    email: String,
    name: String,
    password: String,
}

pub async fn setup(
    State(st): State<AppState>,
    headers: HeaderMap,
    ext: Extensions,
    ApiJson(req): ApiJson<SetupReq>,
) -> ApiResult<Response> {
    let ip = client_ip(&st, &headers, &ext);
    let email = normalize_email(&req.email);
    if !st.limiter.check_ip(ip) || !st.limiter.check_key(&email) {
        return Err(ApiError::too_many_requests());
    }
    if !valid_email(&email) {
        return Err(ApiError::bad_request("invalid_email", "Ungültige E-Mail-Adresse"));
    }
    let name = clean_name(&req.name)?;
    password::check_policy(&req.password)?;
    let pw_hash = hash_password(req.password).await?;
    let old = session_token(&headers).map(str::to_owned);
    let (user, token) = st
        .db
        .write(move |c| {
            if count_users(c)? > 0 {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "setup_done",
                    "Die Einrichtung wurde bereits durchgeführt",
                ));
            }
            let id = uuid::Uuid::now_v7().to_string();
            c.execute(
                "INSERT INTO users (id, email, name, pw_hash, is_admin, created) VALUES (?1, ?2, ?3, ?4, 1, ?5)",
                params![id, email, name, pw_hash, now_ms()],
            )?;
            seed::adopt_and_seed(c, &id)?;
            let token = new_session(c, &id, old.as_deref())?;
            Ok((load_user(c, &id)?.ok_or_else(ApiError::not_found)?, token))
        })
        .await?;
    st.limiter.reset_key(&user.email);
    let res = (StatusCode::CREATED, Json(user.to_json())).into_response();
    Ok(with_session_cookie(&st, res, &token))
}

#[derive(Deserialize)]
pub struct RegisterReq {
    token: String,
    email: String,
    name: String,
    password: String,
}

fn invalid_invite() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "invalid_invite", "Einladung ist ungültig oder wurde bereits eingelöst")
}

pub async fn register(
    State(st): State<AppState>,
    headers: HeaderMap,
    ext: Extensions,
    ApiJson(req): ApiJson<RegisterReq>,
) -> ApiResult<Response> {
    let ip = client_ip(&st, &headers, &ext);
    let email = normalize_email(&req.email);
    if !st.limiter.check_ip(ip) || !st.limiter.check_key(&email) {
        return Err(ApiError::too_many_requests());
    }
    if !valid_email(&email) {
        return Err(ApiError::bad_request("invalid_email", "Ungültige E-Mail-Adresse"));
    }
    let name = clean_name(&req.name)?;
    password::check_policy(&req.password)?;
    let pw_hash = hash_password(req.password).await?;
    let old = session_token(&headers).map(str::to_owned);
    let (user, token) = st
        .db
        .write(move |c| {
            let now = now_ms();
            let invite: Option<(Option<String>, i64)> = c
                .prepare_cached("SELECT email, expires FROM invites WHERE token = ?1")?
                .query_row([&req.token], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            let Some((invite_email, expires)) = invite else { return Err(invalid_invite()) };
            if expires <= now {
                c.execute("DELETE FROM invites WHERE token = ?1", [&req.token])?;
                return Err(invalid_invite());
            }
            if let Some(wanted) = invite_email
                && wanted != email
            {
                return Err(ApiError::bad_request(
                    "email_mismatch",
                    "Diese Einladung gilt für eine andere E-Mail-Adresse",
                ));
            }
            if load_user_by_email(c, &email)?.is_some() {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "email_taken",
                    "Diese E-Mail-Adresse ist bereits vergeben",
                ));
            }
            let id = uuid::Uuid::now_v7().to_string();
            c.execute(
                "INSERT INTO users (id, email, name, pw_hash, is_admin, created) VALUES (?1, ?2, ?3, ?4, 0, ?5)",
                params![id, email, name, pw_hash, now],
            )?;
            c.execute("DELETE FROM invites WHERE token = ?1", [&req.token])?;
            let token = new_session(c, &id, old.as_deref())?;
            Ok((load_user(c, &id)?.ok_or_else(ApiError::not_found)?, token))
        })
        .await?;
    st.limiter.reset_key(&user.email);
    let res = (StatusCode::CREATED, Json(user.to_json())).into_response();
    Ok(with_session_cookie(&st, res, &token))
}

pub async fn invite_info(State(st): State<AppState>, Path(token): Path<String>) -> ApiResult<Json<Value>> {
    let row = st
        .db
        .read(move |c| {
            Ok(c.prepare_cached("SELECT email, expires FROM invites WHERE token = ?1")?
                .query_row([&token], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?)))
                .optional()?)
        })
        .await?;
    match row {
        Some((email, expires)) if expires > now_ms() => Ok(Json(json!({ "email": email, "valid": true }))),
        _ => Err(ApiError::not_found()),
    }
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct LoginReq {
    email: String,
    password: String,
}

pub async fn login(
    State(st): State<AppState>,
    headers: HeaderMap,
    ext: Extensions,
    ApiJson(req): ApiJson<LoginReq>,
) -> ApiResult<Response> {
    let ip = client_ip(&st, &headers, &ext);
    let email = normalize_email(&req.email);
    if !st.limiter.check_ip(ip) || !st.limiter.check_key(&email) {
        return Err(ApiError::too_many_requests());
    }
    // Überlange Eingaben gar nicht erst verarbeiten (Antwort wie bei falschem Passwort).
    if email.len() > super::MAX_EMAIL || req.password.len() > password::MAX_LEN {
        return Err(ApiError::invalid_credentials());
    }
    let user = {
        let mail = email.clone();
        st.db.read(move |c| Ok(load_user_by_email(c, &mail)?)).await?
    };
    // Unbekannte E-Mail: gegen den Dummy-Hash prüfen (gleiche Laufzeit, verrät nichts).
    let hash = user.as_ref().map(|u| u.pw_hash.clone()).unwrap_or_else(|| st.dummy_hash.to_string());
    let ok = verify_password(req.password, hash).await;
    let Some(user) = user.filter(|_| ok) else {
        tracing::warn!(%ip, "fehlgeschlagener login");
        return Err(ApiError::invalid_credentials());
    };
    st.limiter.reset_key(&email);

    if user.totp_enabled {
        let ticket = crypto::random_token(32).map_err(ApiError::internal)?;
        let (uid, th) = (user.id.clone(), crypto::sha256_hex(ticket.as_bytes()));
        st.db
            .write(move |c| {
                let now = now_ms();
                c.execute("DELETE FROM login_tickets WHERE expires <= ?1", [now])?;
                c.execute(
                    "INSERT INTO login_tickets (ticket_hash, user_id, expires, attempts) VALUES (?1, ?2, ?3, 0)",
                    params![th, uid, now + TICKET_MS],
                )?;
                Ok(())
            })
            .await?;
        return Ok(Json(json!({ "totpRequired": true, "ticket": ticket })).into_response());
    }

    let old = session_token(&headers).map(str::to_owned);
    let uid = user.id.clone();
    let token = st.db.write(move |c| new_session(c, &uid, old.as_deref())).await?;
    let res = Json(json!({ "user": user.to_json() })).into_response();
    Ok(with_session_cookie(&st, res, &token))
}

#[derive(Deserialize)]
pub struct TotpLoginReq {
    ticket: String,
    code: String,
}

pub async fn login_totp(
    State(st): State<AppState>,
    headers: HeaderMap,
    ext: Extensions,
    ApiJson(req): ApiJson<TotpLoginReq>,
) -> ApiResult<Response> {
    let ip = client_ip(&st, &headers, &ext);
    if !st.limiter.check_ip(ip) {
        return Err(ApiError::too_many_requests());
    }
    let th = crypto::sha256_hex(req.ticket.as_bytes());
    let ticket = st
        .db
        .read(move |c| {
            Ok(c.prepare_cached("SELECT user_id, expires, attempts FROM login_tickets WHERE ticket_hash = ?1")?
                .query_row([&th], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))
                .optional()?)
        })
        .await?;
    let Some((uid, expires, attempts)) = ticket else { return Err(ApiError::invalid_credentials()) };
    if expires <= now_ms() || attempts >= super::TICKET_MAX_ATTEMPTS {
        return Err(ApiError::invalid_credentials());
    }
    if !st.limiter.check_key(&uid) {
        return Err(ApiError::too_many_requests());
    }

    let old = session_token(&headers).map(str::to_owned);
    let key = st.key;
    let (uid2, th2, code) = (uid.clone(), crypto::sha256_hex(req.ticket.as_bytes()), req.code.clone());
    let result = st
        .db
        .write(move |c| {
            let Some(user) = load_user(c, &uid2)? else {
                c.execute("DELETE FROM login_tickets WHERE ticket_hash = ?1", [&th2])?;
                return Ok(None);
            };
            if !user.totp_enabled {
                c.execute("DELETE FROM login_tickets WHERE ticket_hash = ?1", [&th2])?;
                return Ok(None);
            }
            if consume_second_factor(c, &key, &user, &code)? {
                c.execute("DELETE FROM login_tickets WHERE ticket_hash = ?1", [&th2])?;
                let token = new_session(c, &uid2, old.as_deref())?;
                return Ok(Some((user, token)));
            }
            // Fehlversuch zählen; nach zu vielen Versuchen verfällt das Ticket.
            c.execute("UPDATE login_tickets SET attempts = attempts + 1 WHERE ticket_hash = ?1", [&th2])?;
            Ok(None)
        })
        .await?;
    let Some((user, token)) = result else {
        tracing::warn!(%ip, "fehlgeschlagener 2fa-login");
        return Err(ApiError::invalid_credentials());
    };
    st.limiter.reset_key(&uid);
    let res = Json(json!({ "user": user.to_json() })).into_response();
    Ok(with_session_cookie(&st, res, &token))
}

pub async fn logout(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    if let Some(tok) = session_token(&headers) {
        let tok = tok.to_owned();
        st.db
            .write(move |c| {
                super::delete_session(c, &tok)?;
                Ok(())
            })
            .await?;
    }
    Ok(clear_session_cookie(&st, StatusCode::NO_CONTENT.into_response()))
}

/// `{ setup: bool, user: User | null }` – nie 401.
pub async fn me(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let setup = st.db.read(|c| Ok(count_users(c)? == 0)).await?;
    let user = optional_user(&st, &headers).await;
    Ok(Json(json!({ "setup": setup, "user": user.map(|u| u.to_json()) })))
}

// ---------------------------------------------------------------------------
// Konto
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct NameReq {
    name: String,
}

pub async fn account_update(
    State(st): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<NameReq>,
) -> ApiResult<Json<Value>> {
    let name = clean_name(&req.name)?;
    let user = st
        .db
        .write(move |c| {
            c.execute("UPDATE users SET name = ?2 WHERE id = ?1", params![auth.id, name])?;
            load_user(c, &auth.id)?.ok_or_else(ApiError::not_found)
        })
        .await?;
    Ok(Json(user.to_json()))
}

#[derive(Deserialize)]
pub struct PasswordReq {
    current: String,
    next: String,
}

pub async fn account_password(
    State(st): State<AppState>,
    auth: AuthUser,
    headers: HeaderMap,
    ApiJson(req): ApiJson<PasswordReq>,
) -> ApiResult<StatusCode> {
    let uid = auth.id.clone();
    let user = st.db.read(move |c| Ok(load_user(c, &uid)?)).await?.ok_or_else(ApiError::not_found)?;
    if !verify_password(req.current, user.pw_hash).await {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "invalid_credentials",
            "Das aktuelle Passwort ist falsch",
        ));
    }
    password::check_policy(&req.next)?;
    let hash = hash_password(req.next).await?;
    let keep = session_token(&headers).map(|t| crypto::sha256_hex(t.as_bytes()));
    st.db
        .write(move |c| {
            c.execute("UPDATE users SET pw_hash = ?2 WHERE id = ?1", params![auth.id, hash])?;
            // Alle anderen Sessions des Benutzers beenden.
            match &keep {
                Some(k) => {
                    c.execute("DELETE FROM sessions WHERE user_id = ?1 AND token_hash != ?2", params![auth.id, k])?;
                }
                None => {
                    c.execute("DELETE FROM sessions WHERE user_id = ?1", [&auth.id])?;
                }
            }
            Ok(())
        })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct PwReq {
    password: String,
}

pub async fn totp_setup(
    State(st): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<PwReq>,
) -> ApiResult<Json<Value>> {
    let uid = auth.id.clone();
    let user = st.db.read(move |c| Ok(load_user(c, &uid)?)).await?.ok_or_else(ApiError::not_found)?;
    if !verify_password(req.password, user.pw_hash).await {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "invalid_credentials", "Passwort ist falsch"));
    }
    if user.totp_enabled {
        return Err(ApiError::new(StatusCode::CONFLICT, "totp_already_enabled", "2FA ist bereits aktiviert"));
    }
    let secret = totp::generate_secret()?;
    let blob = totp::encrypt(&st.key, &secret)?;
    st.db
        .write(move |c| {
            c.execute(
                "UPDATE users SET totp_secret = ?2, totp_enabled = 0, totp_last_step = NULL WHERE id = ?1",
                params![auth.id, blob],
            )?;
            Ok(())
        })
        .await?;
    let b32 = crypto::base32(&secret);
    Ok(Json(json!({ "secret": b32, "otpauthUrl": totp::otpauth_url(&auth.email, &b32) })))
}

#[derive(Deserialize)]
pub struct CodeReq {
    code: String,
}

pub async fn totp_enable(
    State(st): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<CodeReq>,
) -> ApiResult<Json<Value>> {
    let (plain, hashes) = totp::generate_backup_codes()?;
    let key = st.key;
    let uid = auth.id.clone();
    st.db
        .write(move |c| {
            let user = load_user(c, &uid)?.ok_or_else(ApiError::not_found)?;
            if user.totp_enabled {
                return Err(ApiError::new(StatusCode::CONFLICT, "totp_already_enabled", "2FA ist bereits aktiviert"));
            }
            let Some(blob) = &user.totp_secret else {
                return Err(ApiError::bad_request("totp_not_prepared", "Bitte zuerst 2FA einrichten"));
            };
            let secret = totp::decrypt(&key, blob)?;
            let Some(step) = totp::verify(&secret, &req.code, now_ms(), None) else { return Err(invalid_code()) };
            c.execute("UPDATE users SET totp_enabled = 1, totp_last_step = ?2 WHERE id = ?1", params![uid, step])?;
            c.execute("DELETE FROM totp_backup_codes WHERE user_id = ?1", [&uid])?;
            for h in &hashes {
                c.execute("INSERT INTO totp_backup_codes (user_id, code_hash) VALUES (?1, ?2)", params![uid, h])?;
            }
            Ok(())
        })
        .await?;
    Ok(Json(json!({ "backupCodes": plain })))
}

#[derive(Deserialize)]
pub struct DisableReq {
    password: String,
    code: String,
}

pub async fn totp_disable(
    State(st): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<DisableReq>,
) -> ApiResult<StatusCode> {
    let uid = auth.id.clone();
    let user = st.db.read(move |c| Ok(load_user(c, &uid)?)).await?.ok_or_else(ApiError::not_found)?;
    if !user.totp_enabled {
        return Err(ApiError::bad_request("totp_not_enabled", "2FA ist nicht aktiviert"));
    }
    if !verify_password(req.password, user.pw_hash).await {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "invalid_credentials", "Passwort ist falsch"));
    }
    let key = st.key;
    let (uid2, uid3, code) = (auth.id.clone(), auth.id.clone(), req.code.clone());
    // Benutzer in der Schreib-Transaktion neu laden: sonst könnten zwei parallele Requests
    // denselben TOTP-Code verwenden (veralteter `totp_last_step`).
    let ok = st
        .db
        .write(move |c| {
            let user = load_user(c, &uid2)?.ok_or_else(ApiError::not_found)?;
            if !user.totp_enabled {
                return Err(ApiError::bad_request("totp_not_enabled", "2FA ist nicht aktiviert"));
            }
            consume_second_factor(c, &key, &user, &code)
        })
        .await?;
    if !ok {
        return Err(invalid_code());
    }
    st.db
        .write(move |c| {
            c.execute(
                "UPDATE users SET totp_secret = NULL, totp_enabled = 0, totp_last_step = NULL WHERE id = ?1",
                [&uid3],
            )?;
            c.execute("DELETE FROM totp_backup_codes WHERE user_id = ?1", [&uid3])?;
            Ok(())
        })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Passwort-Reset
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct ResetReq {
    token: String,
    password: String,
}

pub async fn reset(
    State(st): State<AppState>,
    headers: HeaderMap,
    ext: Extensions,
    ApiJson(req): ApiJson<ResetReq>,
) -> ApiResult<StatusCode> {
    let ip = client_ip(&st, &headers, &ext);
    if !st.limiter.check_ip(ip) {
        return Err(ApiError::too_many_requests());
    }
    password::check_policy(&req.password)?;
    let hash = hash_password(req.password).await?;
    let th = crypto::sha256_hex(req.token.as_bytes());
    st.db
        .write(move |c| {
            let invalid = || ApiError::bad_request("invalid_token", "Link ist ungültig oder abgelaufen");
            let row: Option<(String, i64)> = c
                .prepare_cached("SELECT user_id, expires FROM password_resets WHERE token_hash = ?1")?
                .query_row([&th], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            let Some((uid, expires)) = row else { return Err(invalid()) };
            if expires <= now_ms() {
                c.execute("DELETE FROM password_resets WHERE token_hash = ?1", [&th])?;
                return Err(invalid());
            }
            let n = c.execute(
                "UPDATE users SET pw_hash = ?2, totp_secret = NULL, totp_enabled = 0, totp_last_step = NULL WHERE id = ?1",
                params![uid, hash],
            )?;
            if n == 0 {
                return Err(invalid());
            }
            c.execute("DELETE FROM totp_backup_codes WHERE user_id = ?1", [&uid])?;
            c.execute("DELETE FROM sessions WHERE user_id = ?1", [&uid])?;
            c.execute("DELETE FROM login_tickets WHERE user_id = ?1", [&uid])?;
            // Ein Reset ist die Reaktion auf ein kompromittiertes Konto → auch API-Tokens widerrufen.
            c.execute("DELETE FROM api_tokens WHERE user_id = ?1", [&uid])?;
            c.execute("DELETE FROM password_resets WHERE user_id = ?1", [&uid])?;
            Ok(())
        })
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Hilfsfunktion für `admin`: Reset-Link erzeugen (24 h, einmalig).
pub fn create_reset_token(c: &Connection, user_id: &str) -> ApiResult<String> {
    let token = crypto::random_token(32).map_err(ApiError::internal)?;
    c.execute("DELETE FROM password_resets WHERE user_id = ?1", [user_id])?;
    c.execute(
        "INSERT INTO password_resets (token_hash, user_id, expires) VALUES (?1, ?2, ?3)",
        params![crypto::sha256_hex(token.as_bytes()), user_id, now_ms() + RESET_MS],
    )?;
    Ok(token)
}
