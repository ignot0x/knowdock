//! API-Tokens (`Authorization: Bearer kd_<base62>`): Scope `read` oder `write`.
//! In der DB liegt nur der SHA-256-Hash; der Klartext wird ein einziges Mal angezeigt.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use rusqlite::params;
use serde::Deserialize;
use serde_json::{Value, json};

use super::AuthUser;
use crate::AppState;
use crate::crypto;
use crate::db::now_ms;
use crate::error::{ApiError, ApiJson, ApiResult};

const MAX_TOKEN_NAME: usize = 100;

#[derive(Deserialize)]
pub struct CreateReq {
    name: String,
    scope: String,
}

pub async fn list(State(st): State<AppState>, auth: AuthUser) -> ApiResult<Json<Value>> {
    let uid = auth.id.clone();
    let tokens = st
        .db
        .read(move |c| {
            let mut stmt = c.prepare_cached(
                "SELECT id, name, scope, created, last_used FROM api_tokens WHERE user_id = ?1 ORDER BY created DESC, id",
            )?;
            let rows = stmt.query_map([&uid], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "scope": r.get::<_, String>(2)?,
                    "created": r.get::<_, i64>(3)?,
                    "lastUsed": r.get::<_, Option<i64>>(4)?,
                }))
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .await?;
    Ok(Json(json!({ "tokens": tokens })))
}

pub async fn create(
    State(st): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<CreateReq>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let name = req.name.trim().to_owned();
    if name.is_empty() || name.chars().count() > MAX_TOKEN_NAME || name.chars().any(char::is_control) {
        return Err(ApiError::bad_request("invalid_name", "Name muss 1–100 Zeichen lang sein"));
    }
    let scope = match req.scope.as_str() {
        "read" | "write" => req.scope,
        _ => return Err(ApiError::bad_request("invalid_scope", "Scope muss 'read' oder 'write' sein")),
    };
    let raw = crypto::random_bytes(32).map_err(ApiError::internal)?;
    let token = format!("kd_{}", crypto::base62(&raw));
    let id = uuid::Uuid::now_v7().to_string();
    let (tid, hash, uid, n, s) =
        (id.clone(), crypto::sha256_hex(token.as_bytes()), auth.id.clone(), name.clone(), scope.clone());
    st.db
        .write(move |c| {
            c.execute(
                "INSERT INTO api_tokens (id, user_id, name, scope, token_hash, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![tid, uid, n, s, hash, now_ms()],
            )?;
            Ok(())
        })
        .await?;
    Ok((StatusCode::CREATED, Json(json!({ "id": id, "name": name, "scope": scope, "token": token }))))
}

pub async fn revoke(State(st): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> ApiResult<StatusCode> {
    let n = st
        .db
        .write(move |c| Ok(c.execute("DELETE FROM api_tokens WHERE id = ?1 AND user_id = ?2", params![id, auth.id])?))
        .await?;
    if n == 0 {
        return Err(ApiError::not_found());
    }
    Ok(StatusCode::NO_CONTENT)
}
