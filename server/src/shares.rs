//! Freigaben: eine Seite inkl. aller (auch künftigen) Unterseiten mit einem anderen
//! Benutzer teilen. Teilen darf nur der Owner.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::acl;
use crate::auth::{AuthUser, normalize_email};
use crate::db::now_ms;
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::events::origin;

#[derive(Deserialize)]
pub struct ShareReq {
    pub email: String,
    pub role: String,
}

fn list_shares(c: &Connection, page_id: &str) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = c.prepare_cached(
        "SELECT s.user_id, u.email, u.name, s.role FROM shares s JOIN users u ON u.id = s.user_id \
         WHERE s.page_id = ?1 ORDER BY u.name, u.id",
    )?;
    let rows = stmt.query_map([page_id], |r| {
        Ok(json!({
            "userId": r.get::<_, String>(0)?,
            "email": r.get::<_, String>(1)?,
            "name": r.get::<_, String>(2)?,
            "role": r.get::<_, String>(3)?,
        }))
    })?;
    rows.collect()
}

fn owner_page(c: &Connection, auth: &AuthUser, page_id: &str) -> ApiResult<()> {
    acl::require_owner(c, &auth.id, page_id)?;
    Ok(())
}

pub async fn list(State(st): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let shares = st
        .db
        .read(move |c| {
            owner_page(c, &auth, &id)?;
            Ok(list_shares(c, &id)?)
        })
        .await?;
    Ok(Json(json!({ "shares": shares })))
}

pub async fn put(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<ShareReq>,
) -> ApiResult<Json<Value>> {
    let role = acl::Role::parse_share(req.role.trim())
        .filter(|r| *r != acl::Role::Owner)
        .ok_or_else(|| ApiError::bad_request("invalid_role", "Rolle muss 'read' oder 'edit' sein"))?;
    let email = normalize_email(&req.email);
    let (shares, target) = st
        .db
        .write(move |c| {
            owner_page(c, &auth, &id)?;
            let target: Option<String> = c
                .prepare_cached("SELECT id FROM users WHERE email = ?1")?
                .query_row([&email], |r| r.get(0))
                .optional()?;
            let Some(target) = target else {
                return Err(ApiError::new(StatusCode::NOT_FOUND, "user_not_found", "Benutzer nicht gefunden"));
            };
            if target == auth.id {
                return Err(ApiError::bad_request("self_share", "Eine Seite kann nicht mit dir selbst geteilt werden"));
            }
            c.execute(
                "INSERT INTO shares (page_id, user_id, role, created) VALUES (?1, ?2, ?3, ?4) \
                 ON CONFLICT (page_id, user_id) DO UPDATE SET role = excluded.role",
                params![id, target, role.as_str(), now_ms()],
            )?;
            Ok((list_shares(c, &id)?, target))
        })
        .await?;
    st.events.access(&[target], origin(&headers).as_deref());
    Ok(Json(json!({ "shares": shares })))
}

pub async fn remove(
    State(st): State<AppState>,
    auth: AuthUser,
    Path((id, user_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> ApiResult<StatusCode> {
    let target = user_id.clone();
    let removed = st
        .db
        .write(move |c| {
            owner_page(c, &auth, &id)?;
            let n = c.execute("DELETE FROM shares WHERE page_id = ?1 AND user_id = ?2", params![id, target])?;
            Ok(n)
        })
        .await?;
    if removed == 0 {
        return Err(ApiError::not_found());
    }
    st.events.access(&[user_id], origin(&headers).as_deref());
    Ok(StatusCode::NO_CONTENT)
}
