//! Seiten: Baum, CRUD, Verschieben, Papierkorb.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

use crate::AppState;
use crate::db::now_ms;
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::events::origin;
use crate::fractional::key_between;
use crate::model::{
    Page, PageMeta, index_links, load_meta, load_page, meta_cols, meta_from_row, page_state, resolve_title, subtree_ids,
};
use crate::wikilink::norm;

const MAX_TITLE: usize = 1000;
const MAX_ICON: usize = 64;

fn double_option<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(d).map(Some)
}

fn check_title(t: &str) -> ApiResult<()> {
    if t.len() > MAX_TITLE {
        return Err(ApiError::bad_request("invalid_title", "Titel zu lang"));
    }
    Ok(())
}

fn check_icon(i: &Option<String>) -> ApiResult<()> {
    if i.as_ref().is_some_and(|i| i.len() > MAX_ICON) {
        return Err(ApiError::bad_request("invalid_icon", "Icon zu lang"));
    }
    Ok(())
}

fn key_err(e: crate::fractional::KeyError) -> ApiError {
    tracing::error!(error = %e, "sortKey-Berechnung fehlgeschlagen");
    ApiError::internal("sortKey konnte nicht berechnet werden")
}

fn is_alive(conn: &Connection, id: &str) -> rusqlite::Result<bool> {
    conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM pages WHERE id = ?1 AND deleted_at IS NULL)")?
        .query_row([id], |r| r.get(0))
}

/// sortKey eines lebenden Geschwisters unter `parent` (sonst 400).
fn sibling_key(conn: &Connection, parent: Option<&str>, sibling: &str, field: &str) -> ApiResult<String> {
    conn.prepare_cached("SELECT sort_key FROM pages WHERE id = ?1 AND parent_id IS ?2 AND deleted_at IS NULL")?
        .query_row(params![sibling, parent], |r| r.get(0))
        .optional()?
        .ok_or_else(|| ApiError::bad_request("invalid_sibling", format!("{field} ist kein Geschwister unter parentId")))
}

fn next_key_after(conn: &Connection, parent: Option<&str>, key: &str, exclude: &str) -> ApiResult<Option<String>> {
    Ok(conn
        .prepare_cached(
            "SELECT sort_key FROM pages WHERE parent_id IS ?1 AND deleted_at IS NULL AND sort_key > ?2 AND id != ?3 \
             ORDER BY sort_key LIMIT 1",
        )?
        .query_row(params![parent, key, exclude], |r| r.get(0))
        .optional()?)
}

fn prev_key_before(conn: &Connection, parent: Option<&str>, key: &str, exclude: &str) -> ApiResult<Option<String>> {
    Ok(conn
        .prepare_cached(
            "SELECT sort_key FROM pages WHERE parent_id IS ?1 AND deleted_at IS NULL AND sort_key < ?2 AND id != ?3 \
             ORDER BY sort_key DESC LIMIT 1",
        )?
        .query_row(params![parent, key, exclude], |r| r.get(0))
        .optional()?)
}

fn last_key(conn: &Connection, parent: Option<&str>, exclude: &str) -> ApiResult<Option<String>> {
    Ok(conn
        .prepare_cached(
            "SELECT sort_key FROM pages WHERE parent_id IS ?1 AND deleted_at IS NULL AND id != ?2 \
             ORDER BY sort_key DESC LIMIT 1",
        )?
        .query_row(params![parent, exclude], |r| r.get(0))
        .optional()?)
}

/// Berechnet den sortKey für eine Position unter `parent`.
/// `after` = Seite, hinter der eingefügt wird; `before` = Seite, vor der eingefügt wird.
fn position_key(
    conn: &Connection,
    parent: Option<&str>,
    after: Option<&str>,
    before: Option<&str>,
    exclude: &str,
) -> ApiResult<String> {
    let (a, b) = match (after, before) {
        (Some(after), Some(before)) => {
            let a = sibling_key(conn, parent, after, "afterId")?;
            let b = sibling_key(conn, parent, before, "beforeId")?;
            if a >= b {
                return Err(ApiError::bad_request("invalid_sibling", "afterId muss vor beforeId liegen"));
            }
            (Some(a), Some(b))
        }
        (Some(after), None) => {
            let a = sibling_key(conn, parent, after, "afterId")?;
            let b = next_key_after(conn, parent, &a, exclude)?;
            (Some(a), b)
        }
        (None, Some(before)) => {
            let b = sibling_key(conn, parent, before, "beforeId")?;
            let a = prev_key_before(conn, parent, &b, exclude)?;
            (a, Some(b))
        }
        (None, None) => (last_key(conn, parent, exclude)?, None),
    };
    key_between(a.as_deref(), b.as_deref()).map_err(key_err)
}

fn meta_or_404(conn: &Connection, id: &str) -> ApiResult<PageMeta> {
    load_meta(conn, id)?.ok_or_else(ApiError::not_found)
}

fn page_json(p: &Page) -> Value {
    serde_json::to_value(p).unwrap_or(Value::Null)
}

// ---------------------------------------------------------------------------

pub async fn tree(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let pages = st
        .db
        .read(|c| {
            let mut stmt = c.prepare_cached(concat!(
                "SELECT ",
                meta_cols!(),
                " FROM pages p WHERE p.deleted_at IS NULL ORDER BY p.parent_id, p.sort_key"
            ))?;
            let rows = stmt.query_map([], meta_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .await?;
    Ok(Json(json!({ "pages": pages })))
}

pub async fn trash(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let pages = st
        .db
        .read(|c| {
            let mut stmt = c.prepare_cached(concat!(
                "SELECT ",
                meta_cols!(),
                " FROM pages p WHERE p.deleted_at IS NOT NULL AND p.deleted_root = p.id ORDER BY p.deleted_at DESC"
            ))?;
            let rows = stmt.query_map([], meta_from_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .await?;
    Ok(Json(json!({ "pages": pages })))
}

pub async fn get(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Page>> {
    let page = st.db.read(move |c| load_page(c, &id)?.ok_or_else(ApiError::not_found)).await?;
    Ok(Json(page))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateReq {
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    after_id: Option<String>,
    #[serde(default)]
    icon: Option<String>,
}

/// Legt eine Seite an (Position hinter `after` bzw. am Ende), indiziert Links. Liefert die neue ID.
pub fn insert_page(
    c: &Connection,
    parent: Option<&str>,
    after: Option<&str>,
    title: &str,
    content: &str,
    icon: Option<&str>,
) -> ApiResult<String> {
    let id = uuid::Uuid::now_v7().to_string();
    let key = position_key(c, parent, after, None, &id)?;
    let now = now_ms();
    let title_norm = norm(title);
    c.prepare_cached(
        "INSERT INTO pages (id, parent_id, title, title_norm, icon, content, sort_key, rev, created, updated) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?8)",
    )?
    .execute(params![id, parent, title, title_norm, icon, content, key, now])?;
    index_links(c, &id, content)?;
    resolve_title(c, &title_norm)?;
    Ok(id)
}

pub async fn create(
    State(st): State<AppState>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<CreateReq>,
) -> ApiResult<(StatusCode, Json<Page>)> {
    let title = req.title.unwrap_or_default();
    check_title(&title)?;
    check_icon(&req.icon)?;
    let (page, parent) = st
        .db
        .write(move |c| {
            let parent = req.parent_id;
            if let Some(p) = &parent
                && !is_alive(c, p)?
            {
                return Err(ApiError::bad_request("invalid_parent", "parentId existiert nicht"));
            }
            let content = req.content.unwrap_or_default();
            let id = insert_page(c, parent.as_deref(), req.after_id.as_deref(), &title, &content, req.icon.as_deref())?;
            let page = load_page(c, &id)?.ok_or_else(ApiError::not_found)?;
            let parent_meta = match &parent {
                Some(p) => load_meta(c, p)?,
                None => None,
            };
            Ok((page, parent_meta))
        })
        .await?;
    let o = origin(&headers);
    st.events.page(&page.meta, o.as_deref());
    if let Some(p) = parent {
        st.events.page(&p, o.as_deref());
    }
    Ok((StatusCode::CREATED, Json(page)))
}

#[derive(Deserialize)]
pub struct UpdateReq {
    rev: i64,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    icon: Option<Option<String>>,
}

pub async fn update(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<UpdateReq>,
) -> ApiResult<Json<Page>> {
    if let Some(t) = &req.title {
        check_title(t)?;
    }
    if let Some(i) = &req.icon {
        check_icon(i)?;
    }
    let page = st
        .db
        .write(move |c| {
            let cur = load_page(c, &id)?.ok_or_else(ApiError::not_found)?;
            if cur.meta.rev != req.rev {
                return Err(ApiError::new(StatusCode::CONFLICT, "conflict", "Seite wurde zwischenzeitlich geändert")
                    .with("page", page_json(&cur)));
            }
            let old_norm = norm(&cur.meta.title);
            let title = req.title.unwrap_or(cur.meta.title);
            let new_norm = norm(&title);
            let icon = req.icon.unwrap_or(cur.meta.icon);
            let content_changed = req.content.as_ref().is_some_and(|n| *n != cur.content);
            let content = req.content.unwrap_or(cur.content);
            c.prepare_cached(
                "UPDATE pages SET title = ?2, title_norm = ?3, icon = ?4, content = ?5, rev = rev + 1, updated = ?6 \
                 WHERE id = ?1",
            )?
            .execute(params![id, title, new_norm, icon, content, now_ms()])?;
            if content_changed {
                index_links(c, &id, &content)?;
            }
            if old_norm != new_norm {
                resolve_title(c, &old_norm)?;
            }
            resolve_title(c, &new_norm)?;
            load_page(c, &id)?.ok_or_else(ApiError::not_found)
        })
        .await?;
    st.events.page(&page.meta, origin(&headers).as_deref());
    Ok(Json(page))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveReq {
    parent_id: Option<String>,
    #[serde(default)]
    before_id: Option<String>,
    #[serde(default)]
    after_id: Option<String>,
}

pub async fn move_page(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<MoveReq>,
) -> ApiResult<Json<PageMeta>> {
    let metas = st
        .db
        .write(move |c| {
            let state = page_state(c, &id)?.filter(|s| !s.deleted).ok_or_else(ApiError::not_found)?;
            let parent = req.parent_id;
            if let Some(p) = &parent {
                if !is_alive(c, p)? {
                    return Err(ApiError::bad_request("invalid_parent", "parentId existiert nicht"));
                }
                let cycle: bool = c
                    .prepare_cached(
                        "WITH RECURSIVE anc(id) AS (SELECT ?1 UNION SELECT p.parent_id FROM pages p JOIN anc ON p.id = anc.id \
                         WHERE p.parent_id IS NOT NULL) SELECT EXISTS(SELECT 1 FROM anc WHERE id = ?2)",
                    )?
                    .query_row(params![p, id], |r| r.get(0))?;
                if cycle {
                    return Err(ApiError::bad_request("cycle", "Seite kann nicht in sich selbst verschoben werden"));
                }
            }
            if req.after_id.as_deref() == Some(id.as_str()) || req.before_id.as_deref() == Some(id.as_str()) {
                return Err(ApiError::bad_request("invalid_sibling", "Seite kann nicht ihr eigener Nachbar sein"));
            }
            let key = position_key(c, parent.as_deref(), req.after_id.as_deref(), req.before_id.as_deref(), &id)?;
            c.prepare_cached("UPDATE pages SET parent_id = ?2, sort_key = ?3 WHERE id = ?1")?
                .execute(params![id, parent, key])?;
            let mut metas = vec![meta_or_404(c, &id)?];
            for p in [&state.parent_id, &parent].into_iter().flatten() {
                if metas.iter().all(|m| &m.id != p)
                    && let Some(m) = load_meta(c, p)?
                {
                    metas.push(m);
                }
            }
            Ok(metas)
        })
        .await?;
    let o = origin(&headers);
    for m in &metas {
        st.events.page(m, o.as_deref());
    }
    Ok(Json(metas.into_iter().next().ok_or_else(ApiError::not_found)?))
}

pub async fn delete(State(st): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> ApiResult<StatusCode> {
    let (ids, parent) = st
        .db
        .write(move |c| {
            let state = page_state(c, &id)?.filter(|s| !s.deleted).ok_or_else(ApiError::not_found)?;
            let ids = subtree_ids(c, &id, true)?;
            let now = now_ms();
            let mut titles = Vec::with_capacity(ids.len());
            {
                let mut upd = c.prepare_cached(
                    "UPDATE pages SET deleted_at = ?2, deleted_root = ?3 WHERE id = ?1 RETURNING title_norm",
                )?;
                for pid in &ids {
                    titles.push(upd.query_row(params![pid, now, id], |r| r.get::<_, String>(0))?);
                }
            }
            titles.sort();
            titles.dedup();
            for t in &titles {
                resolve_title(c, t)?;
            }
            let parent = match &state.parent_id {
                Some(p) => load_meta(c, p)?,
                None => None,
            };
            Ok((ids, parent))
        })
        .await?;
    let o = origin(&headers);
    st.events.deleted(&ids, o.as_deref());
    if let Some(p) = parent {
        st.events.page(&p, o.as_deref());
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn restore(
    State(st): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<PageMeta>> {
    let (ids, metas) = st
        .db
        .write(move |c| {
            let state = page_state(c, &id)?.filter(|s| s.deleted).ok_or_else(ApiError::not_found)?;
            let batch = state.deleted_root.clone().unwrap_or_else(|| id.clone());
            // Seite + Nachfahren, die im selben Vorgang gelöscht wurden
            let ids: Vec<String> = {
                let mut stmt = c.prepare_cached(
                    "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT p.id FROM pages p JOIN d ON p.parent_id = d.id \
                     WHERE p.deleted_root = ?2) SELECT id FROM d",
                )?;
                let rows = stmt.query_map(params![id, batch], |r| r.get::<_, String>(0))?;
                rows.collect::<rusqlite::Result<_>>()?
            };
            // Ziel-Parent: bleibt, wenn lebendig, sonst Root
            let parent = match &state.parent_id {
                Some(p) if is_alive(c, p)? => Some(p.clone()),
                _ => None,
            };
            let dup: bool = c
                .prepare_cached(
                    "SELECT EXISTS(SELECT 1 FROM pages WHERE parent_id IS ?1 AND sort_key = ?2 AND deleted_at IS NULL)",
                )?
                .query_row(params![parent, state.sort_key], |r| r.get(0))?;
            let key = if parent != state.parent_id || dup {
                position_key(c, parent.as_deref(), None, None, &id)?
            } else {
                state.sort_key.clone()
            };
            c.prepare_cached("UPDATE pages SET parent_id = ?2, sort_key = ?3 WHERE id = ?1")?
                .execute(params![id, parent, key])?;
            let mut titles = Vec::with_capacity(ids.len());
            {
                let mut upd = c.prepare_cached(
                    "UPDATE pages SET deleted_at = NULL, deleted_root = NULL WHERE id = ?1 RETURNING title_norm",
                )?;
                for pid in &ids {
                    titles.push(upd.query_row([pid], |r| r.get::<_, String>(0))?);
                }
            }
            titles.sort();
            titles.dedup();
            for t in &titles {
                resolve_title(c, t)?;
            }
            let mut metas = Vec::with_capacity(ids.len() + 1);
            for pid in &ids {
                metas.push(meta_or_404(c, pid)?);
            }
            if let Some(p) = &parent {
                metas.push(meta_or_404(c, p)?);
            }
            Ok((ids, metas))
        })
        .await?;
    let o = origin(&headers);
    for m in &metas {
        st.events.page(m, o.as_deref());
    }
    st.events.restored(&ids, o.as_deref());
    Ok(Json(metas.into_iter().next().ok_or_else(ApiError::not_found)?))
}

pub async fn purge(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    st.db
        .write(move |c| {
            let state = page_state(c, &id)?.ok_or_else(ApiError::not_found)?;
            if !state.deleted {
                return Err(ApiError::bad_request(
                    "not_in_trash",
                    "Nur Seiten im Papierkorb können endgültig gelöscht werden",
                ));
            }
            let ids = subtree_ids(c, &id, false)?;
            let mut titles = vec![state.title_norm];
            {
                let mut del_links = c.prepare_cached("DELETE FROM links WHERE src = ?1")?;
                let mut del_page = c.prepare_cached("DELETE FROM pages WHERE id = ?1 RETURNING title_norm")?;
                for pid in &ids {
                    del_links.execute([pid])?;
                    if let Some(t) = del_page.query_row([pid], |r| r.get::<_, String>(0)).optional()? {
                        titles.push(t);
                    }
                }
            }
            titles.sort();
            titles.dedup();
            for t in &titles {
                resolve_title(c, t)?;
            }
            Ok(())
        })
        .await?;
    if let Err(e) = crate::assets::cleanup(&st, crate::assets::ORPHAN_MIN_AGE_MS).await {
        tracing::warn!(error = %e.message, "asset-aufräumen nach purge fehlgeschlagen");
    }
    Ok(StatusCode::NO_CONTENT)
}
