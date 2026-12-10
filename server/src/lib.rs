//! knowdock – selbst-hostbarer Markdown-Notizen-Server (siehe `docs/API.md`).

pub mod assets;
pub mod auth;
pub mod db;
pub mod error;
pub mod events;
pub mod export;
pub mod fractional;
pub mod healthcheck;
pub mod model;
pub mod pages;
pub mod search;
pub mod seed;
pub mod web;
pub mod wikilink;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::DefaultBodyLimit;
use axum::middleware::from_fn_with_state;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde_json::{Value, json};
use tower_http::compression::predicate::{NotForContentType, Predicate};
use tower_http::compression::{CompressionLayer, DefaultPredicate};

use crate::db::Db;
use crate::error::ApiError;
use crate::events::Events;

#[derive(Debug, Clone)]
pub struct Config {
    pub addr: String,
    pub data_dir: PathBuf,
    pub password: Option<String>,
    pub secure_cookie: bool,
    /// `KNOWDOCK_TRUST_PROXY=1`: Rate-Limit nach letzter IP aus `X-Forwarded-For`.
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
            password: env("KNOWDOCK_PASSWORD"),
            secure_cookie: env("KNOWDOCK_SECURE_COOKIE").is_some_and(|v| flag(&v)),
            trust_proxy: env("KNOWDOCK_TRUST_PROXY").is_some_and(|v| flag(&v)),
        }
    }
}

fn flag(v: &str) -> bool {
    v == "1" || v.eq_ignore_ascii_case("true")
}

/// Aktive Passwort-Konfiguration.
pub struct AuthCfg {
    /// Installations-Salt für den Fingerprint
    pub salt: String,
    /// Fingerprint des aktuellen Passworts (Hex)
    pub fp: String,
}

#[derive(Clone)]
pub struct AppState {
    pub db: Db,
    pub cfg: Arc<Config>,
    /// `None` = Auth deaktiviert.
    pub auth: Option<Arc<AuthCfg>>,
    pub events: Events,
    pub limiter: Arc<auth::RateLimiter>,
    pub assets_dir: Arc<PathBuf>,
}

impl AppState {
    /// Legt Datenordner an, öffnet/migriert die DB, berechnet den Passwort-Fingerprint, legt ggf. Seed-Inhalte an.
    pub fn init(cfg: Config) -> Result<Self, String> {
        let assets_dir = cfg.data_dir.join("assets");
        std::fs::create_dir_all(&assets_dir)
            .map_err(|e| format!("Datenordner {} nicht anlegbar: {e}", cfg.data_dir.display()))?;
        let db = Db::open(&cfg.data_dir.join("knowdock.db")).map_err(|e| format!("Datenbank: {e}"))?;
        let salt = db.blocking_write(auth::install_salt).map_err(|e| format!("Initialisierung: {}", e.message))?;
        let auth = match &cfg.password {
            Some(pw) => Some(Arc::new(AuthCfg { fp: auth::fingerprint(pw, &salt)?, salt })),
            None => None,
        };
        db.blocking_write(seed::seed_if_empty).map_err(|e| format!("Seed: {}", e.message))?;
        Ok(Self {
            db,
            cfg: Arc::new(cfg),
            auth,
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

pub fn router(state: AppState) -> Router {
    let protected = Router::new()
        .route("/tree", get(pages::tree))
        .route("/pages", post(pages::create))
        .route("/pages/{id}", get(pages::get).put(pages::update).delete(pages::delete))
        .route("/pages/{id}/move", post(pages::move_page))
        .route("/pages/{id}/restore", post(pages::restore))
        .route("/pages/{id}/purge", delete(pages::purge))
        .route("/pages/{id}/backlinks", get(search::backlinks))
        .route("/trash", get(pages::trash))
        .route("/search", get(search::search))
        .route("/graph", get(search::graph))
        .route("/assets", post(assets::upload).layer(DefaultBodyLimit::max(assets::MAX_ASSET_BYTES + 256 * 1024)))
        .route("/assets/{id}", get(assets::get))
        .route("/export", get(export::export))
        .route("/events", get(events::sse))
        .route("/logout", post(auth::logout))
        .route_layer(from_fn_with_state(state.clone(), auth::require_auth));

    let compression = CompressionLayer::new()
        .compress_when(DefaultPredicate::new().and(NotForContentType::const_new("application/zip")));

    let api = Router::new()
        .route("/health", get(health))
        .route("/me", get(auth::me))
        .route("/login", post(auth::login))
        .merge(protected)
        .fallback(api_not_found)
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .layer(compression);

    Router::new()
        .nest("/api", api)
        .fallback(web::serve)
        .layer(tower_http::trace::TraceLayer::new_for_http())
        .with_state(state)
}
