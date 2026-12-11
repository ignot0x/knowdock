//! knowdock – self-hostable Markdown notes server (see `docs/API.md`).

pub mod acl;
pub mod assets;
pub mod auth;
pub mod crypto;
pub mod db;
pub mod error;
pub mod events;
pub mod export;
pub mod fractional;
pub mod healthcheck;
pub mod mcp;
pub mod model;
pub mod pages;
pub mod search;
pub mod seed;
pub mod shares;
pub mod web;
pub mod wikilink;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::DefaultBodyLimit;
use axum::middleware::from_fn_with_state;
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde_json::{Value, json};
use tower_http::compression::predicate::{NotForContentType, Predicate};
use tower_http::compression::{CompressionLayer, DefaultPredicate};

use crate::db::Db;
use crate::error::ApiError;
use crate::events::Events;

/// Upper limit for JSON bodies (page contents, MCP requests).
const JSON_BODY_LIMIT: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct Config {
    pub addr: String,
    pub data_dir: PathBuf,
    /// `KNOWDOCK_SECRET`: key for TOTP encryption (otherwise `<data>/secret.key`).
    pub secret: Option<String>,
    pub secure_cookie: bool,
    /// `KNOWDOCK_TRUST_PROXY=1`: rate limit by the last IP from `X-Forwarded-For`.
    pub trust_proxy: bool,
}

impl Config {
    pub fn from_env() -> Self {
        let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        let data_dir = env("KNOWDOCK_DATA").map(PathBuf::from).unwrap_or_else(|| {
            if Path::new("/data").is_dir() { PathBuf::from("/data") } else { PathBuf::from("./data") }
        });
        Self {
            addr: env("KNOWDOCK_ADDR").unwrap_or_else(|| "0.0.0.0:8080".into()),
            data_dir,
            secret: env("KNOWDOCK_SECRET"),
            secure_cookie: env("KNOWDOCK_SECURE_COOKIE").is_some_and(|v| flag(&v)),
            trust_proxy: env("KNOWDOCK_TRUST_PROXY").is_some_and(|v| flag(&v)),
        }
    }
}

fn flag(v: &str) -> bool {
    v == "1" || v.eq_ignore_ascii_case("true")
}

/// `KNOWDOCK_PASSWORD` no longer exists since v2 (ignored).
pub fn legacy_password_set() -> bool {
    std::env::var("KNOWDOCK_PASSWORD").is_ok_and(|v| !v.is_empty())
}

#[derive(Clone)]
pub struct AppState {
    pub db: Db,
    pub cfg: Arc<Config>,
    /// Server key for encrypting the TOTP secrets.
    pub key: [u8; 32],
    /// Argon2 hash checked against for an unknown email (constant time).
    pub dummy_hash: Arc<str>,
    pub events: Events,
    pub limiter: Arc<auth::RateLimiter>,
    pub assets_dir: Arc<PathBuf>,
}

impl AppState {
    /// Creates the data directory, opens/migrates the DB and loads the server key.
    pub fn init(cfg: Config) -> Result<Self, String> {
        let assets_dir = cfg.data_dir.join("assets");
        std::fs::create_dir_all(&assets_dir)
            .map_err(|e| {
                let mut msg = format!("Cannot create data directory {}: {e}", cfg.data_dir.display());
                if e.kind() == std::io::ErrorKind::PermissionDenied {
                    msg.push_str(
                        " – the folder must be writable by the container user (UID 65532). \
                         For a host folder mounted as /data run: sudo chown -R 65532:65532 <folder>",
                    );
                }
                msg
            })?;
        let db = Db::open(&cfg.data_dir.join("knowdock.db")).map_err(|e| format!("Database: {e}"))?;
        let key = auth::totp::load_or_create_key(&cfg.data_dir, cfg.secret.as_deref())?;
        Ok(Self {
            db,
            cfg: Arc::new(cfg),
            key,
            dummy_hash: Arc::from(auth::password::dummy_hash()),
            events: Events::default(),
            limiter: Arc::new(auth::RateLimiter::default()),
            assets_dir: Arc::new(assets_dir),
        })
    }
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true }))
}

async fn api_not_found() -> ApiError {
    ApiError::not_found()
}

/// Invite and reset tokens are in the path and must not end up in the log.
fn redact_path(path: &str) -> String {
    for prefix in ["/api/invites/", "/api/admin/invites/"] {
        if let Some(rest) = path.strip_prefix(prefix)
            && !rest.is_empty()
        {
            return format!("{prefix}<redacted>");
        }
    }
    path.to_owned()
}

pub fn router(state: AppState) -> Router {
    let data = Router::new()
        .route("/tree", get(pages::tree))
        .route("/pages", post(pages::create))
        .route("/pages/{id}", get(pages::get).put(pages::update).delete(pages::delete))
        .route("/pages/{id}/move", post(pages::move_page))
        .route("/pages/{id}/restore", post(pages::restore))
        .route("/pages/{id}/purge", delete(pages::purge))
        .route("/pages/{id}/backlinks", get(search::backlinks))
        .route("/pages/{id}/shares", get(shares::list).put(shares::put))
        .route("/pages/{id}/shares/{userId}", delete(shares::remove))
        .route("/trash", get(pages::trash))
        .route("/search", get(search::search))
        .route("/graph", get(search::graph))
        .route("/assets", post(assets::upload).layer(DefaultBodyLimit::max(assets::MAX_ASSET_BYTES + 256 * 1024)))
        .route("/assets/{id}", get(assets::get))
        .route("/export", get(export::export))
        .route("/events", get(events::sse))
        .route_layer(from_fn_with_state(state.clone(), auth::require_auth));

    let account = Router::new()
        .route("/logout", post(auth::handlers::logout))
        .route("/account", patch(auth::handlers::account_update))
        .route("/account/password", post(auth::handlers::account_password))
        .route("/account/totp/setup", post(auth::handlers::totp_setup))
        .route("/account/totp/enable", post(auth::handlers::totp_enable))
        .route("/account/totp/disable", post(auth::handlers::totp_disable))
        .route("/tokens", get(auth::tokens::list).post(auth::tokens::create))
        .route("/tokens/{id}", delete(auth::tokens::revoke))
        .route("/admin/users", get(auth::admin::users))
        .route("/admin/users/{id}/reset", post(auth::admin::reset_link))
        .route("/admin/users/{id}", delete(auth::admin::delete_user))
        .route("/admin/invites", get(auth::admin::invites).post(auth::admin::create_invite))
        .route("/admin/invites/{token}", delete(auth::admin::delete_invite))
        .route_layer(from_fn_with_state(state.clone(), auth::require_session));

    let compression = CompressionLayer::new()
        .compress_when(DefaultPredicate::new().and(NotForContentType::const_new("application/zip")));

    let api = Router::new()
        .route("/health", get(health))
        .route("/me", get(auth::handlers::me))
        .route("/setup", post(auth::handlers::setup))
        .route("/login", post(auth::handlers::login))
        .route("/login/totp", post(auth::handlers::login_totp))
        .route("/invites/{token}", get(auth::handlers::invite_info))
        .route("/register", post(auth::handlers::register))
        .route("/reset", post(auth::handlers::reset))
        .merge(data)
        .merge(account)
        .fallback(api_not_found)
        .layer(DefaultBodyLimit::max(JSON_BODY_LIMIT))
        .layer(compression);

    let trace = tower_http::trace::TraceLayer::new_for_http()
        .make_span_with(|req: &axum::http::Request<axum::body::Body>| {
            tracing::debug_span!("request", method = %req.method(), path = %redact_path(req.uri().path()))
        });

    Router::new()
        .nest("/api", api)
        .route(
            "/mcp",
            post(mcp::handle)
                .get(mcp::method_not_allowed)
                .delete(mcp::method_not_allowed)
                .layer(DefaultBodyLimit::max(JSON_BODY_LIMIT)),
        )
        .fallback(web::serve)
        .layer(trace)
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_tokens_in_paths() {
        assert_eq!(redact_path("/api/invites/abc123"), "/api/invites/<redacted>");
        assert_eq!(redact_path("/api/admin/invites/abc123"), "/api/admin/invites/<redacted>");
        assert_eq!(redact_path("/api/pages/abc"), "/api/pages/abc");
        assert_eq!(redact_path("/api/invites/"), "/api/invites/");
    }
}
