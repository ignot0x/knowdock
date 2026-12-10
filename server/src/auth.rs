//! Single-User-Auth: Passwort aus env, Session-Cookie, Login-Rate-Limit.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use argon2::Argon2;
use argon2::password_hash::phc::PasswordHash;
use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use axum::Json;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{Extensions, HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use rusqlite::params;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::db::now_ms;
use crate::error::{ApiError, ApiJson, ApiResult};

pub const COOKIE: &str = "kd_session";
const SESSION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const RATE_WINDOW: Duration = Duration::from_secs(60);
const RATE_MAX: u32 = 10;

/// Erzeugt den Argon2-Hash des konfigurierten Passworts (einmal beim Start).
pub fn hash_password(pw: &str) -> Result<String, String> {
    let h: PasswordHash = Argon2::default().hash_password(pw.as_bytes()).map_err(|e| e.to_string())?;
    Ok(h.to_string())
}

fn verify_password(hash: &str, pw: &str) -> bool {
    match PasswordHash::new(hash) {
        Ok(parsed) => Argon2::default().verify_password(pw.as_bytes(), &parsed).is_ok(),
        Err(_) => false,
    }
}

#[derive(Default)]
pub struct RateLimiter {
    map: Mutex<HashMap<IpAddr, (Instant, u32)>>,
}

impl RateLimiter {
    /// `true`, wenn der Versuch erlaubt ist (max. 10 pro Minute und IP).
    pub fn check(&self, ip: IpAddr) -> bool {
        let now = Instant::now();
        let mut m = self.map.lock().unwrap_or_else(|p| p.into_inner());
        if m.len() > 10_000 {
            m.retain(|_, (t, _)| now.duration_since(*t) < RATE_WINDOW);
        }
        let e = m.entry(ip).or_insert((now, 0));
        if now.duration_since(e.0) >= RATE_WINDOW {
            *e = (now, 0);
        }
        if e.1 >= RATE_MAX {
            return false;
        }
        e.1 += 1;
        true
    }
}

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

async fn session_valid(st: &AppState, headers: &HeaderMap) -> ApiResult<bool> {
    let Some(tok) = session_token(headers) else { return Ok(false) };
    let tok = tok.to_owned();
    st.db
        .read(move |c| {
            Ok(c.prepare_cached("SELECT EXISTS(SELECT 1 FROM sessions WHERE token = ?1 AND expires > ?2)")?
                .query_row(params![tok, now_ms()], |r| r.get(0))?)
        })
        .await
}

pub async fn require_auth(State(st): State<AppState>, req: Request, next: Next) -> Response {
    if st.password_hash.is_none() {
        return next.run(req).await;
    }
    match session_valid(&st, req.headers()).await {
        Ok(true) => next.run(req).await,
        Ok(false) => ApiError::unauthorized().into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn me(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    if st.password_hash.is_none() {
        return Ok(Json(json!({ "auth": false, "loggedIn": true })));
    }
    let logged_in = session_valid(&st, &headers).await?;
    Ok(Json(json!({ "auth": true, "loggedIn": logged_in })))
}

fn cookie(st: &AppState, value: &str, max_age: i64) -> HeaderValue {
    let secure = if st.cfg.secure_cookie { "; Secure" } else { "" };
    let s = format!("{COOKIE}={value}; HttpOnly; SameSite=Strict; Path=/; Max-Age={max_age}{secure}");
    HeaderValue::from_str(&s).unwrap_or_else(|_| HeaderValue::from_static(""))
}

#[derive(Deserialize)]
pub struct LoginReq {
    password: String,
}

pub async fn login(
    State(st): State<AppState>,
    ext: Extensions,
    ApiJson(req): ApiJson<LoginReq>,
) -> ApiResult<Response> {
    let Some(hash) = st.password_hash.clone() else {
        return Ok(StatusCode::NO_CONTENT.into_response());
    };
    let ip = ext.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip()).unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    if !st.limiter.check(ip) {
        return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Zu viele Anmeldeversuche"));
    }
    let ok = tokio::task::spawn_blocking(move || verify_password(&hash, &req.password)).await.unwrap_or(false);
    if !ok {
        tracing::warn!(%ip, "fehlgeschlagener login");
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "invalid_password", "Falsches Passwort"));
    }
    let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let tok = token.clone();
    st.db
        .write(move |c| {
            let now = now_ms();
            c.execute("DELETE FROM sessions WHERE expires <= ?1", [now])?;
            c.execute("INSERT INTO sessions (token, expires) VALUES (?1, ?2)", params![tok, now + SESSION_MS])?;
            Ok(())
        })
        .await?;
    let mut res = StatusCode::NO_CONTENT.into_response();
    res.headers_mut().insert(header::SET_COOKIE, cookie(&st, &token, SESSION_MS / 1000));
    Ok(res)
}

pub async fn logout(State(st): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    if let Some(tok) = session_token(&headers) {
        let tok = tok.to_owned();
        st.db
            .write(move |c| {
                c.execute("DELETE FROM sessions WHERE token = ?1", [tok])?;
                Ok(())
            })
            .await?;
    }
    let mut res = StatusCode::NO_CONTENT.into_response();
    res.headers_mut().insert(header::SET_COOKIE, cookie(&st, "", 0));
    Ok(res)
}
