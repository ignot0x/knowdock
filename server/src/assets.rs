//! Bild-Assets: Upload (multipart) und Auslieferung. Dateien liegen unter `<data>/assets/<id>`.

use axum::Json;
use axum::body::Body;
use axum::extract::multipart::MultipartError;
use axum::extract::{Multipart, Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::Response;
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;

use crate::AppState;
use crate::acl::{ACCESSIBLE, SHARED_CTE};
use crate::auth::AuthUser;
use crate::db::now_ms;
use crate::error::{ApiError, ApiResult};

pub const MAX_ASSET_BYTES: usize = 20 * 1024 * 1024;

fn mp_err(e: MultipartError) -> ApiError {
    let status = e.status();
    let code = if status == StatusCode::PAYLOAD_TOO_LARGE { "too_large" } else { "bad_request" };
    ApiError::new(status, code, e.body_text())
}

fn too_large() -> ApiError {
    ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Datei größer als 20 MB")
}

fn valid_mime(m: &str) -> bool {
    m.len() <= 100
        && m.starts_with("image/")
        && m.len() > 6
        && m.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'.' | b'+' | b'-'))
}

/// Dateiendung für einen Bild-MIME-Typ (Export).
pub fn mime_ext(mime: &str) -> &str {
    match mime {
        "image/jpeg" | "image/jpg" | "image/pjpeg" => "jpg",
        "image/svg+xml" => "svg",
        "image/x-icon" | "image/vnd.microsoft.icon" => "ico",
        "image/tiff" => "tif",
        m => {
            let sub = m.strip_prefix("image/").unwrap_or("bin");
            let sub = sub.split(['+', ';']).next().unwrap_or("bin");
            if sub.is_empty() || sub.len() > 10 || !sub.bytes().all(|b| b.is_ascii_alphanumeric()) {
                "bin"
            } else {
                sub
            }
        }
    }
}

pub async fn upload(
    State(st): State<AppState>,
    auth: AuthUser,
    mut mp: Multipart,
) -> ApiResult<(StatusCode, Json<Value>)> {
    while let Some(mut field) = mp.next_field().await.map_err(mp_err)? {
        if field.name() != Some("file") {
            continue;
        }
        let mime = field.content_type().unwrap_or("").trim().to_ascii_lowercase();
        if !valid_mime(&mime) {
            return Err(ApiError::new(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "unsupported_media_type",
                "Nur Bilder (image/*) erlaubt",
            ));
        }
        let id = uuid::Uuid::now_v7().to_string();
        let path = st.assets_dir.join(&id);
        let tmp = st.assets_dir.join(format!("{id}.part"));
        let mut file = tokio::fs::File::create(&tmp).await?;
        let mut size = 0usize;
        let res: ApiResult<()> = async {
            while let Some(chunk) = field.chunk().await.map_err(mp_err)? {
                size += chunk.len();
                if size > MAX_ASSET_BYTES {
                    return Err(too_large());
                }
                file.write_all(&chunk).await?;
            }
            file.flush().await?;
            file.sync_data().await?;
            Ok(())
        }
        .await;
        drop(file);
        if let Err(e) = res {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(e);
        }
        if size == 0 {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(ApiError::bad_request("empty_file", "Leere Datei"));
        }
        tokio::fs::rename(&tmp, &path).await?;
        let (id2, mime2, owner) = (id.clone(), mime.clone(), auth.id.clone());
        st.db
            .write(move |c| {
                c.execute(
                    "INSERT INTO assets (id, mime, size, created, owner_id) VALUES (?1, ?2, ?3, ?4, ?5)",
                    rusqlite::params![id2, mime2, size as i64, now_ms(), owner],
                )?;
                Ok(())
            })
            .await?;
        let url = format!("/api/assets/{id}");
        return Ok((StatusCode::CREATED, Json(json!({ "id": id, "url": url, "mime": mime }))));
    }
    Err(ApiError::bad_request("missing_file", "Feld 'file' fehlt"))
}

/// Darf `user_id` das Asset lesen? Owner immer, sonst jeder, der eine Seite lesen darf,
/// die das Asset referenziert.
pub fn readable(conn: &rusqlite::Connection, user_id: &str, asset_id: &str) -> ApiResult<bool> {
    let owner: Option<String> = conn
        .query_row("SELECT owner_id FROM assets WHERE id = ?1", [asset_id], |r| r.get(0))
        .optional()?
        .ok_or_else(ApiError::not_found)?;
    if owner.as_deref() == Some(user_id) {
        return Ok(true);
    }
    let sql = format!(
        "{SHARED_CTE}SELECT 1 FROM pages p WHERE p.deleted_at IS NULL AND instr(p.content, ?2) > 0 \
         AND {ACCESSIBLE} LIMIT 1"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    Ok(stmt.query_row(rusqlite::params![user_id, asset_id], |_| Ok(())).optional()?.is_some())
}

pub async fn get(State(st): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> ApiResult<Response> {
    let id = uuid::Uuid::parse_str(&id).map_err(|_| ApiError::not_found())?.hyphenated().to_string();
    let (id2, uid) = (id.clone(), auth.id.clone());
    let mime: String = st
        .db
        .read(move |c| {
            let mime: String =
                c.query_row("SELECT mime FROM assets WHERE id = ?1", [&id2], |r| r.get(0)).optional()?.ok_or_else(ApiError::not_found)?;
            if !readable(c, &uid, &id2)? {
                return Err(ApiError::not_found());
            }
            Ok(mime)
        })
        .await?;
    let bytes = match tokio::fs::read(st.assets_dir.join(&id)).await {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(ApiError::not_found()),
        Err(e) => return Err(e.into()),
    };
    let mut res = Response::new(Body::from(bytes));
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&mime).unwrap_or(HeaderValue::from_static("application/octet-stream")),
    );
    // Zugriff hängt vom Benutzer ab → nur der Browser des Benutzers darf die Antwort cachen.
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=31536000, immutable"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    // SVGs dürfen beim direkten Öffnen kein Script ausführen.
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'; sandbox"),
    );
    Ok(res)
}

/// Mindestalter, ab dem unreferenzierte Uploads gelöscht werden (könnten gerade eingefügt werden).
pub const ORPHAN_MIN_AGE_MS: i64 = 24 * 60 * 60 * 1000;

/// Löscht Assets (DB + Datei), die in keinem Seiteninhalt (inkl. Papierkorb) vorkommen und
/// älter als `min_age_ms` sind. Entfernt außerdem verwaiste Dateien ohne DB-Eintrag
/// (z.B. abgebrochene Uploads) gleichen Mindestalters. Liefert die Anzahl gelöschter Assets.
pub async fn cleanup(st: &AppState, min_age_ms: i64) -> ApiResult<usize> {
    let cutoff = now_ms() - min_age_ms;
    let (orphans, known) = st
        .db
        .write(move |c| {
            let orphans: Vec<String> = {
                let mut stmt = c.prepare(
                    "SELECT a.id FROM assets a WHERE a.created <= ?1 \
                     AND NOT EXISTS (SELECT 1 FROM pages p WHERE instr(p.content, a.id) > 0)",
                )?;
                let rows = stmt.query_map([cutoff], |r| r.get::<_, String>(0))?;
                rows.collect::<rusqlite::Result<_>>()?
            };
            for id in &orphans {
                c.execute("DELETE FROM assets WHERE id = ?1", [id])?;
            }
            let known: std::collections::HashSet<String> = {
                let mut stmt = c.prepare("SELECT id FROM assets")?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect::<rusqlite::Result<_>>()?
            };
            Ok((orphans, known))
        })
        .await?;
    for id in &orphans {
        match tokio::fs::remove_file(st.assets_dir.join(id)).await {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => tracing::warn!(%id, error = %e, "asset-datei nicht löschbar"),
        }
    }
    // Dateien ohne DB-Eintrag
    let mut dir = tokio::fs::read_dir(&*st.assets_dir).await?;
    while let Some(entry) = dir.next_entry().await? {
        let name = entry.file_name().to_string_lossy().into_owned();
        if known.contains(&name) {
            continue;
        }
        let Ok(meta) = entry.metadata().await else { continue };
        if !meta.is_file() {
            continue;
        }
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(i64::MAX);
        if modified <= cutoff
            && let Err(e) = tokio::fs::remove_file(entry.path()).await
        {
            tracing::warn!(file = %name, error = %e, "verwaiste datei nicht löschbar");
        }
    }
    if !orphans.is_empty() {
        tracing::info!(count = orphans.len(), "unreferenzierte assets gelöscht");
    }
    Ok(orphans.len())
}
