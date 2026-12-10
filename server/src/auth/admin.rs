//! Admin-Endpunkte: Benutzerliste, Einladungen, Reset-Links, Benutzer löschen.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};

use super::handlers::create_reset_token;
use super::{AuthUser, INVITE_MS, normalize_email, valid_email};
use crate::AppState;
use crate::crypto;
use crate::db::now_ms;
use crate::error::{ApiError, ApiJson, ApiResult};

const USER_COLS: &str = "id, email, name, is_admin, totp_enabled, created";

pub async fn users(State(st): State<AppState>, auth: AuthUser) -> ApiResult<Json<Value>> {
    auth.require_admin()?;
    let users = st
        .db
        .read(|c| {
            let mut stmt = c.prepare_cached(&format!("SELECT {USER_COLS} FROM users ORDER BY created, id"))?;
            let rows = stmt.query_map([], |r| {
                Ok(super::user_json(&r.get::<_, String>(0)?, &r.get::<_, String>(1)?, &r.get::<_, String>(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .await?;
    Ok(Json(json!({ "users": users })))
}

#[derive(Deserialize)]
pub struct InviteReq {
    #[serde(default)]
    email: Option<String>,
}

pub async fn create_invite(
    State(st): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<InviteReq>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    auth.require_admin()?;
    let email = match req.email.as_deref().map(str::trim).filter(|e| !e.is_empty()) {
        Some(e) => {
            let e = normalize_email(e);
            if !valid_email(&e) {
                return Err(ApiError::bad_request("invalid_email", "Ungültige E-Mail-Adresse"));
            }
            Some(e)
        }
        None => None,
    };
    let token = crypto::random_token(32).map_err(ApiError::internal)?;
    let (tok, admin, mail) = (token.clone(), auth.id.clone(), email.clone());
    let expires = st
        .db
        .write(move |c| {
            let expires = now_ms() + INVITE_MS;
            c.execute(
                "INSERT INTO invites (token, email, created_by, created, expires) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![tok, mail, admin, now_ms(), expires],
            )?;
            Ok(expires)
        })
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "token": token, "url": format!("/invite/{token}"), "expires": expires })),
    ))
}

pub async fn invites(State(st): State<AppState>, auth: AuthUser) -> ApiResult<Json<Value>> {
    auth.require_admin()?;
    let invites = st
        .db
        .read(|c| {
            let mut stmt =
                c.prepare_cached("SELECT token, email, expires FROM invites WHERE expires > ?1 ORDER BY created DESC")?;
            let rows = stmt.query_map([now_ms()], |r| {
                Ok(json!({
                    "token": r.get::<_, String>(0)?,
                    "email": r.get::<_, Option<String>>(1)?,
                    "expires": r.get::<_, i64>(2)?,
                }))
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .await?;
    Ok(Json(json!({ "invites": invites })))
}

pub async fn delete_invite(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(token): Path<String>,
) -> ApiResult<StatusCode> {
    auth.require_admin()?;
    let n = st.db.write(move |c| Ok(c.execute("DELETE FROM invites WHERE token = ?1", [&token])?)).await?;
    if n == 0 {
        return Err(ApiError::not_found());
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn reset_link(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    auth.require_admin()?;
    let token = st
        .db
        .write(move |c| {
            let exists: bool = c.prepare_cached("SELECT EXISTS(SELECT 1 FROM users WHERE id = ?1)")?.query_row([&id], |r| r.get(0))?;
            if !exists {
                return Err(ApiError::not_found());
            }
            create_reset_token(c, &id)
        })
        .await?;
    Ok(Json(json!({ "url": format!("/reset/{token}") })))
}

/// Löscht einen Benutzer samt seinen Seiten, Freigaben, Tokens und Assets.
/// Liefert die IDs der zu entfernenden Asset-Dateien und die Benutzer, die Freigaben verlieren.
fn delete_user_in(c: &Connection, user_id: &str) -> ApiResult<(Vec<String>, Vec<String>)> {
    let grantees: Vec<String> = {
        let mut stmt = c.prepare_cached(
            "SELECT DISTINCT user_id FROM shares WHERE page_id IN (SELECT id FROM pages WHERE owner_id = ?1)",
        )?;
        let rows = stmt.query_map([user_id], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let titles: Vec<String> = {
        let mut stmt = c.prepare_cached("SELECT DISTINCT title_norm FROM pages WHERE owner_id = ?1")?;
        let rows = stmt.query_map([user_id], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let assets: Vec<String> = {
        let mut stmt = c.prepare_cached("SELECT id FROM assets WHERE owner_id = ?1")?;
        let rows = stmt.query_map([user_id], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    c.execute("DELETE FROM links WHERE src IN (SELECT id FROM pages WHERE owner_id = ?1)", [user_id])?;
    c.execute("DELETE FROM shares WHERE page_id IN (SELECT id FROM pages WHERE owner_id = ?1)", [user_id])?;
    c.execute("DELETE FROM shares WHERE user_id = ?1", [user_id])?;
    c.execute("DELETE FROM pages WHERE owner_id = ?1", [user_id])?;
    c.execute("DELETE FROM assets WHERE owner_id = ?1", [user_id])?;
    c.execute("DELETE FROM sessions WHERE user_id = ?1", [user_id])?;
    c.execute("DELETE FROM login_tickets WHERE user_id = ?1", [user_id])?;
    c.execute("DELETE FROM password_resets WHERE user_id = ?1", [user_id])?;
    c.execute("DELETE FROM totp_backup_codes WHERE user_id = ?1", [user_id])?;
    c.execute("DELETE FROM api_tokens WHERE user_id = ?1", [user_id])?;
    let n = c.execute("DELETE FROM users WHERE id = ?1", [user_id])?;
    if n == 0 {
        return Err(ApiError::not_found());
    }
    for t in &titles {
        crate::model::resolve_title(c, t)?;
    }
    Ok((assets, grantees))
}

pub async fn delete_user(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    auth.require_admin()?;
    if id == auth.id {
        return Err(ApiError::bad_request("self_delete", "Das eigene Konto kann nicht gelöscht werden"));
    }
    let uid = id.clone();
    let (assets, grantees) = st.db.write(move |c| delete_user_in(c, &uid)).await?;
    for a in &assets {
        if let Err(e) = tokio::fs::remove_file(st.assets_dir.join(a)).await
            && e.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(asset = %a, error = %e, "asset-datei nicht löschbar");
        }
    }
    if !grantees.is_empty() {
        st.events.access(&grantees, None);
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_cols_are_stable() {
        // Spaltenreihenfolge ist Teil der Abfrage in `users`.
        assert_eq!(USER_COLS.split(", ").count(), 6);
    }
}
