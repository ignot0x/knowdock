//! Authentifizierung: Benutzer, Sessions (Cookie), API-Tokens (Bearer), Rate-Limits, CSRF.
//!
//! Endpunkte stehen in `handlers` (Setup/Login/Registrierung/Konto/2FA), `admin`
//! (Benutzerverwaltung, Einladungen, Reset-Links) und `tokens` (API-Tokens).

pub mod admin;
pub mod handlers;
pub mod password;
pub mod tokens;
pub mod totp;

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, FromRequestParts, Request, State};
use axum::http::request::Parts;
use axum::http::{Extensions, HeaderMap, HeaderValue, Method, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde_json::{Value, json};

use crate::AppState;
use crate::crypto;
use crate::db::now_ms;
use crate::error::{ApiError, ApiResult};

pub const COOKIE: &str = "kd_session";
pub const SESSION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
pub const TICKET_MS: i64 = 5 * 60 * 1000;
pub const INVITE_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub const RESET_MS: i64 = 24 * 60 * 60 * 1000;
pub const MAX_NAME: usize = 100;
pub const MAX_EMAIL: usize = 254;

/// So oft darf ein Login-Ticket falsch geraten werden, bevor es verfällt.
const TICKET_MAX_ATTEMPTS: i64 = 5;

// ---------------------------------------------------------------------------
// Benutzer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct UserRow {
    pub id: String,
    pub email: String,
    pub name: String,
    pub pw_hash: String,
    pub is_admin: bool,
    pub totp_secret: Option<String>,
    pub totp_enabled: bool,
    pub totp_last_step: Option<i64>,
    pub created: i64,
}

const USER_COLS: &str = "id, email, name, pw_hash, is_admin, totp_secret, totp_enabled, totp_last_step, created";
const USER_COLS_U: &str =
    "u.id, u.email, u.name, u.pw_hash, u.is_admin, u.totp_secret, u.totp_enabled, u.totp_last_step, u.created";

fn user_from_row(r: &Row) -> rusqlite::Result<UserRow> {
    Ok(UserRow {
        id: r.get(0)?,
        email: r.get(1)?,
        name: r.get(2)?,
        pw_hash: r.get(3)?,
        is_admin: r.get(4)?,
        totp_secret: r.get(5)?,
        totp_enabled: r.get(6)?,
        totp_last_step: r.get(7)?,
        created: r.get(8)?,
    })
}

pub fn load_user(conn: &Connection, id: &str) -> rusqlite::Result<Option<UserRow>> {
    conn.prepare_cached(&format!("SELECT {USER_COLS} FROM users WHERE id = ?1"))?
        .query_row([id], user_from_row)
        .optional()
}

pub fn load_user_by_email(conn: &Connection, email: &str) -> rusqlite::Result<Option<UserRow>> {
    conn.prepare_cached(&format!("SELECT {USER_COLS} FROM users WHERE email = ?1"))?
        .query_row([email], user_from_row)
        .optional()
}

pub fn count_users(conn: &Connection) -> rusqlite::Result<i64> {
    conn.prepare_cached("SELECT COUNT(*) FROM users")?.query_row([], |r| r.get(0))
}

/// E-Mail: getrimmt + kleingeschrieben (Vertrag).
pub fn normalize_email(e: &str) -> String {
    e.trim().to_lowercase()
}

pub fn valid_email(e: &str) -> bool {
    let e = e.trim();
    if e.is_empty() || e.len() > MAX_EMAIL || e.contains(char::is_whitespace) {
        return false;
    }
    let mut parts = e.split('@');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(local), Some(domain), None) => {
            !local.is_empty()
                && !domain.is_empty()
                && !domain.starts_with('.')
                && !domain.ends_with('.')
                && !domain.contains("..")
        }
        _ => false,
    }
}

/// Name: getrimmt, 1..=100 Zeichen, keine Steuerzeichen.
pub fn clean_name(name: &str) -> ApiResult<String> {
    let n = name.trim();
    let len = n.chars().count();
    if n.is_empty() || len > MAX_NAME || n.chars().any(char::is_control) {
        return Err(ApiError::bad_request("invalid_name", "Name muss 1–100 Zeichen lang sein"));
    }
    Ok(n.to_owned())
}

// ---------------------------------------------------------------------------
// Authentifizierter Benutzer (Request-Extension)
// ---------------------------------------------------------------------------

/// `User` laut Vertrag.
pub fn user_json(id: &str, email: &str, name: &str, is_admin: bool, totp_enabled: bool, created: i64) -> Value {
    json!({
        "id": id,
        "email": email,
        "name": name,
        "isAdmin": is_admin,
        "totpEnabled": totp_enabled,
        "created": created,
    })
}

impl UserRow {
    pub fn to_json(&self) -> Value {
        user_json(&self.id, &self.email, &self.name, self.is_admin, self.totp_enabled, self.created)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// Cookie-Session (voller Zugriff)
    Session,
    /// API-Token, nur lesend
    Read,
    /// API-Token, lesend + schreibend
    Write,
}

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub id: String,
    pub email: String,
    pub name: String,
    pub is_admin: bool,
    pub totp_enabled: bool,
    pub created: i64,
    pub scope: Scope,
}

impl AuthUser {
    fn from_row(u: UserRow, scope: Scope) -> Self {
        Self {
            id: u.id,
            email: u.email,
            name: u.name,
            is_admin: u.is_admin,
            totp_enabled: u.totp_enabled,
            created: u.created,
            scope,
        }
    }

    pub fn to_json(&self) -> Value {
        user_json(&self.id, &self.email, &self.name, self.is_admin, self.totp_enabled, self.created)
    }

    pub fn is_session(&self) -> bool {
        self.scope == Scope::Session
    }

    pub fn require_admin(&self) -> ApiResult<()> {
        if self.is_admin { Ok(()) } else { Err(ApiError::forbidden("forbidden", "Nur für Administratoren")) }
    }
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _state: &AppState) -> Result<Self, Self::Rejection> {
        parts
            .extensions
            .get::<AuthUser>()
            .cloned()
            .ok_or_else(|| ApiError::internal("Authentifizierung fehlt (Middleware nicht eingebunden)"))
    }
}

// ---------------------------------------------------------------------------
// Rate-Limit
// ---------------------------------------------------------------------------

const IP_WINDOW: Duration = Duration::from_secs(60);
const IP_MAX: u32 = 10;
const KEY_WINDOW: Duration = Duration::from_secs(15 * 60);
const KEY_MAX: u32 = 10;

#[derive(Default)]
pub struct RateLimiter {
    ip: Mutex<HashMap<IpAddr, (Instant, u32)>>,
    key: Mutex<HashMap<String, (Instant, u32)>>,
}

fn bump<K: Eq + std::hash::Hash + Clone>(
    map: &Mutex<HashMap<K, (Instant, u32)>>,
    key: K,
    window: Duration,
    max: u32,
) -> bool {
    let now = Instant::now();
    let mut m = map.lock().unwrap_or_else(|p| p.into_inner());
    if m.len() > 10_000 {
        m.retain(|_, (t, _)| now.duration_since(*t) < window);
    }
    let e = m.entry(key).or_insert((now, 0));
    if now.duration_since(e.0) >= window {
        *e = (now, 0);
    }
    if e.1 >= max {
        return false;
    }
    e.1 += 1;
    true
}

impl RateLimiter {
    /// Max. 10 Versuche pro Minute und IP.
    pub fn check_ip(&self, ip: IpAddr) -> bool {
        bump(&self.ip, ip, IP_WINDOW, IP_MAX)
    }

    /// Max. 10 Versuche pro 15 Minuten und E-Mail (bzw. Benutzer-ID beim 2FA-Schritt).
    /// Der Schlüssel wird gehasht gespeichert – sonst könnte eine 4-MB-E-Mail den Speicher fluten.
    pub fn check_key(&self, key: &str) -> bool {
        bump(&self.key, key_hash(key), KEY_WINDOW, KEY_MAX)
    }

    /// Nach erfolgreicher Anmeldung: Zähler für diese E-Mail zurücksetzen.
    pub fn reset_key(&self, key: &str) {
        self.key.lock().unwrap_or_else(|p| p.into_inner()).remove(&key_hash(key));
    }

    pub fn clear(&self) {
        self.ip.lock().unwrap_or_else(|p| p.into_inner()).clear();
        self.key.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }
}

fn key_hash(key: &str) -> String {
    crypto::sha256_hex(key.as_bytes())
}

/// Client-IP für das Rate-Limit. Mit `KNOWDOCK_TRUST_PROXY=1` die letzte (vom eigenen
/// Proxy angehängte) Adresse aus `X-Forwarded-For`, sonst die TCP-Gegenstelle.
pub fn client_ip(st: &AppState, headers: &HeaderMap, ext: &Extensions) -> IpAddr {
    if st.cfg.trust_proxy
        && let Some(ip) = headers
            .get_all("x-forwarded-for")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .rfind(|s| !s.trim().is_empty())
            .and_then(|s| s.trim().parse::<IpAddr>().ok())
    {
        return ip;
    }
    ext.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip()).unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
}

// ---------------------------------------------------------------------------
// Sessions & Tokens
// ---------------------------------------------------------------------------

/// Liest das Session-Cookie (Wert wird nur als SHA-256 gespeichert).
pub fn session_token(headers: &HeaderMap) -> Option<&str> {
    for v in headers.get_all(header::COOKIE) {
        let Ok(s) = v.to_str() else { continue };
        for part in s.split(';') {
            if let Some((k, v)) = part.trim().split_once('=')
                && k == COOKIE
                && !v.is_empty()
                && v.len() <= 128
            {
                return Some(v);
            }
        }
    }
    None
}

pub fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, token) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    if token.len() <= 3 || token.len() > 128 || !token.starts_with("kd_") {
        return None;
    }
    Some(token)
}

fn token_hash(token: &str) -> String {
    crypto::sha256_hex(token.as_bytes())
}

/// Neue Session anlegen (256-Bit-Zufall). Eine vorhandene Session wird verworfen
/// (keine Session-Fixation).
pub fn new_session(conn: &Connection, user_id: &str, old_token: Option<&str>) -> ApiResult<String> {
    let token = crypto::random_token(32).map_err(ApiError::internal)?;
    let now = now_ms();
    conn.execute("DELETE FROM sessions WHERE expires <= ?1", [now])?;
    if let Some(old) = old_token {
        conn.execute("DELETE FROM sessions WHERE token_hash = ?1", [token_hash(old)])?;
    }
    conn.execute(
        "INSERT INTO sessions (token_hash, user_id, created, expires) VALUES (?1, ?2, ?3, ?4)",
        params![token_hash(&token), user_id, now, now + SESSION_MS],
    )?;
    Ok(token)
}

pub fn delete_session(conn: &Connection, token: &str) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM sessions WHERE token_hash = ?1", [token_hash(token)])?;
    Ok(())
}

async fn resolve_session(st: &AppState, token: &str) -> ApiResult<Option<AuthUser>> {
    let hash = token_hash(token);
    let (h1, h2) = (hash.clone(), hash.clone());
    let row = st
        .db
        .read(move |c| {
            let row = c
                .prepare_cached(&format!(
                    "SELECT {USER_COLS_U}, s.expires FROM sessions s JOIN users u ON u.id = s.user_id \
                     WHERE s.token_hash = ?1"
                ))?
                .query_row([&h1], |r| Ok((user_from_row(r)?, r.get::<_, i64>(9)?)))
                .optional()?;
            Ok(row)
        })
        .await?;
    let Some((user, expires)) = row else { return Ok(None) };
    let now = now_ms();
    if expires <= now {
        return Ok(None);
    }
    // Gleitende Verlängerung, höchstens einmal pro Stunde (sonst würde jeder Request schreiben).
    if expires < now + SESSION_MS - 3_600_000 {
        st.db
            .write(move |c| {
                c.execute("UPDATE sessions SET expires = ?2 WHERE token_hash = ?1", params![h2, now_ms() + SESSION_MS])?;
                Ok(())
            })
            .await?;
    }
    Ok(Some(AuthUser::from_row(user, Scope::Session)))
}

async fn resolve_bearer(st: &AppState, token: &str) -> ApiResult<Option<AuthUser>> {
    let hash = token_hash(token);
    let (h1, h2) = (hash.clone(), hash.clone());
    let row = st
        .db
        .read(move |c| {
            let row = c
                .prepare_cached(&format!(
                    "SELECT {USER_COLS_U}, t.scope, t.last_used FROM api_tokens t JOIN users u ON u.id = t.user_id \
                     WHERE t.token_hash = ?1"
                ))?
                .query_row([&h1], |r| {
                    Ok((user_from_row(r)?, r.get::<_, String>(9)?, r.get::<_, Option<i64>>(10)?))
                })
                .optional()?;
            Ok(row)
        })
        .await?;
    let Some((user, scope, last_used)) = row else { return Ok(None) };
    // lastUsed höchstens einmal pro Minute aktualisieren.
    let now = now_ms();
    if last_used.is_none_or(|t| now - t >= 60_000) {
        st.db
            .write(move |c| {
                c.execute("UPDATE api_tokens SET last_used = ?2 WHERE token_hash = ?1", params![h2, now_ms()])?;
                Ok(())
            })
            .await?;
    }
    let scope = if scope == "write" { Scope::Write } else { Scope::Read };
    Ok(Some(AuthUser::from_row(user, scope)))
}

/// Für `/api/me`: Benutzer aus Cookie oder Bearer (ohne Fehler bei ungültigen Daten).
pub async fn optional_user(st: &AppState, headers: &HeaderMap) -> Option<AuthUser> {
    if let Some(tok) = bearer_token(headers) {
        return resolve_bearer(st, tok).await.ok().flatten();
    }
    let tok = session_token(headers)?;
    resolve_session(st, tok).await.ok().flatten()
}

/// Nur API-Token (für `/mcp`): Cookie-Auth wird nicht akzeptiert.
pub async fn bearer_user(st: &AppState, headers: &HeaderMap) -> ApiResult<AuthUser> {
    let Some(tok) = bearer_token(headers) else { return Err(ApiError::unauthorized()) };
    resolve_bearer(st, tok).await?.ok_or_else(ApiError::unauthorized)
}

/// Zugangsdaten einer bestehenden Verbindung – für die periodische Neuprüfung langlebiger
/// Streams (SSE), damit nach Logout/Passwortwechsel/Token-Widerruf keine Events mehr fließen.
#[derive(Debug, Clone)]
pub enum Credentials {
    Session(String),
    Bearer(String),
}

impl Credentials {
    pub fn from_headers(headers: &HeaderMap) -> Option<Self> {
        if let Some(t) = bearer_token(headers) {
            return Some(Credentials::Bearer(t.to_owned()));
        }
        session_token(headers).map(|t| Credentials::Session(t.to_owned()))
    }
}

/// Sind die Zugangsdaten noch gültig und gehören zu `user_id`?
pub async fn credentials_still_valid(st: &AppState, creds: &Credentials, user_id: &str) -> bool {
    let user = match creds {
        Credentials::Session(t) => resolve_session(st, t).await.ok().flatten(),
        Credentials::Bearer(t) => resolve_bearer(st, t).await.ok().flatten(),
    };
    user.is_some_and(|u| u.id == user_id)
}

// ---------------------------------------------------------------------------
// CSRF
// ---------------------------------------------------------------------------

/// Cookie-Requests müssen `X-Requested-With: knowdock` senden; sobald ein `Content-Type`
/// vorhanden ist (oder ein Body), muss er `application/json` oder `multipart/form-data` sein.
/// Bodylose Requests (z. B. `DELETE`) kommen ohne Content-Type aus.
fn check_csrf(headers: &HeaderMap) -> ApiResult<()> {
    let xrw = headers.get("x-requested-with").and_then(|v| v.to_str().ok()).map(str::trim);
    if !xrw.is_some_and(|v| v.eq_ignore_ascii_case("knowdock")) {
        return Err(ApiError::forbidden("csrf", "Header X-Requested-With: knowdock fehlt"));
    }
    let has_body = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
        .is_some_and(|n| n > 0)
        || headers.contains_key(header::TRANSFER_ENCODING);
    let ct = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok());
    if has_body || ct.is_some() {
        let ct = ct.unwrap_or("").split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if ct != "application/json" && ct != "multipart/form-data" {
            return Err(ApiError::forbidden(
                "csrf",
                "Content-Type muss application/json oder multipart/form-data sein",
            ));
        }
    }
    Ok(())
}

async fn authenticate(st: &AppState, headers: &HeaderMap, method: &Method, session_only: bool) -> ApiResult<AuthUser> {
    if let Some(tok) = bearer_token(headers) {
        if session_only {
            return Err(ApiError::forbidden("forbidden", "API-Tokens sind für diesen Endpunkt nicht erlaubt"));
        }
        let user = resolve_bearer(st, tok).await?.ok_or_else(ApiError::unauthorized)?;
        if user.scope == Scope::Read && !matches!(*method, Method::GET | Method::HEAD) {
            return Err(ApiError::forbidden("insufficient_scope", "Token erlaubt nur lesenden Zugriff"));
        }
        return Ok(user);
    }
    let Some(tok) = session_token(headers) else { return Err(ApiError::unauthorized()) };
    if !matches!(*method, Method::GET | Method::HEAD) {
        check_csrf(headers)?;
    }
    resolve_session(st, tok).await?.ok_or_else(ApiError::unauthorized)
}

/// Middleware für alle Daten-Endpunkte: Cookie-Session oder API-Token.
pub async fn require_auth(State(st): State<AppState>, mut req: Request, next: Next) -> Response {
    match authenticate(&st, req.headers(), req.method(), false).await {
        Ok(user) => {
            req.extensions_mut().insert(user);
            next.run(req).await
        }
        Err(e) => e.into_response(),
    }
}

/// Middleware für Konto-, Token- und Admin-Endpunkte: nur Cookie-Session.
pub async fn require_session(State(st): State<AppState>, mut req: Request, next: Next) -> Response {
    match authenticate(&st, req.headers(), req.method(), true).await {
        Ok(user) => {
            req.extensions_mut().insert(user);
            next.run(req).await
        }
        Err(e) => e.into_response(),
    }
}

// ---------------------------------------------------------------------------
// Antwort-Helfer
// ---------------------------------------------------------------------------

fn cookie(st: &AppState, value: &str, max_age: i64) -> HeaderValue {
    let secure = if st.cfg.secure_cookie { "; Secure" } else { "" };
    let s = format!("{COOKIE}={value}; HttpOnly; SameSite=Strict; Path=/; Max-Age={max_age}{secure}");
    HeaderValue::from_str(&s).unwrap_or_else(|_| HeaderValue::from_static(""))
}

pub fn with_session_cookie(st: &AppState, mut res: Response, token: &str) -> Response {
    res.headers_mut().insert(header::SET_COOKIE, cookie(st, token, SESSION_MS / 1000));
    res
}

pub fn clear_session_cookie(st: &AppState, mut res: Response) -> Response {
    res.headers_mut().insert(header::SET_COOKIE, cookie(st, "", 0));
    res
}

/// Passwort prüfen, ohne die async-Runtime zu blockieren.
pub async fn verify_password(pw: String, hash: String) -> bool {
    tokio::task::spawn_blocking(move || password::verify(&pw, &hash)).await.unwrap_or(false)
}

pub async fn hash_password(pw: String) -> ApiResult<String> {
    tokio::task::spawn_blocking(move || password::hash(&pw)).await.map_err(|e| ApiError::internal(format!("Task-Fehler: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn email_normalization() {
        assert_eq!(normalize_email("  Admin@Example.COM "), "admin@example.com");
        assert!(valid_email("a@b"));
        assert!(valid_email("admin@example.com"));
        assert!(!valid_email(""));
        assert!(!valid_email("no-at-sign"));
        assert!(!valid_email("a@b@c"));
        assert!(!valid_email("a b@c"));
        assert!(!valid_email("a@.b"));
        assert!(!valid_email(&format!("{}@b.de", "x".repeat(250))));
    }

    #[test]
    fn name_cleaning() {
        assert_eq!(clean_name("  Joris  ").unwrap(), "Joris");
        assert!(clean_name("").is_err());
        assert!(clean_name("   ").is_err());
        assert!(clean_name(&"x".repeat(101)).is_err());
        assert!(clean_name("a\nb").is_err());
    }

    #[test]
    fn rate_limiter_windows() {
        let l = RateLimiter::default();
        for _ in 0..10 {
            assert!(l.check_ip(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        }
        assert!(!l.check_ip(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert!(l.check_ip(IpAddr::V4(Ipv4Addr::BROADCAST)));
        for _ in 0..10 {
            assert!(l.check_key("a@b.de"));
        }
        assert!(!l.check_key("a@b.de"));
        assert!(l.check_key("c@d.de"));
        l.reset_key("a@b.de");
        assert!(l.check_key("a@b.de"));
        l.clear();
        assert!(l.check_ip(IpAddr::V4(Ipv4Addr::LOCALHOST)));
    }
}
