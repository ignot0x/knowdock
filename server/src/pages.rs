//! Seiten: Baum, CRUD, Verschieben, Papierkorb – alles über `acl::effective_role` abgesichert.
//!
//! Die `*_in`-Funktionen kapseln die eigentliche Logik (inkl. Zugriffsprüfung) und werden
//! sowohl von den REST-Handlern als auch von den MCP-Tools benutzt.

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

use crate::AppState;
use crate::acl::{self, ACCESSIBLE, Role, SHARED_CTE, Shares};
use crate::auth::AuthUser;
use crate::db::now_ms;
use crate::error::{ApiError, ApiJson, ApiResult};
use crate::events::{Change, origin};
use crate::fractional::key_between;
use crate::model::{
    Page, PageMeta, PageRow, index_links, load_meta_for, load_page_for, meta_cols, meta_from, page_owner,
    page_state, resolve_title, subtree_ids,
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

/// sortKey eines lebenden Geschwisters unter `parent` (sonst 400). Geschwister müssen
/// demselben Baum (`owner`) angehören – sonst könnte eine fremde Wurzel-ID die eigene
/// Sortierung beeinflussen.
fn sibling_key(
    conn: &Connection,
    parent: Option<&str>,
    sibling: &str,
    field: &str,
    owner: &str,
) -> ApiResult<String> {
    conn.prepare_cached(
        "SELECT sort_key FROM pages WHERE id = ?1 AND parent_id IS ?2 AND deleted_at IS NULL AND owner_id = ?3",
    )?
    .query_row(params![sibling, parent, owner], |r| r.get(0))
    .optional()?
    .ok_or_else(|| ApiError::bad_request("invalid_sibling", format!("{field} ist kein Geschwister unter parentId")))
}

fn next_key_after(
    conn: &Connection,
    parent: Option<&str>,
    key: &str,
    exclude: &str,
    owner: &str,
) -> ApiResult<Option<String>> {
    Ok(conn
        .prepare_cached(
            "SELECT sort_key FROM pages WHERE parent_id IS ?1 AND deleted_at IS NULL AND sort_key > ?2 AND id != ?3 \
             AND owner_id = ?4 ORDER BY sort_key LIMIT 1",
        )?
        .query_row(params![parent, key, exclude, owner], |r| r.get(0))
        .optional()?)
}

fn prev_key_before(
    conn: &Connection,
    parent: Option<&str>,
    key: &str,
    exclude: &str,
    owner: &str,
) -> ApiResult<Option<String>> {
    Ok(conn
        .prepare_cached(
            "SELECT sort_key FROM pages WHERE parent_id IS ?1 AND deleted_at IS NULL AND sort_key < ?2 AND id != ?3 \
             AND owner_id = ?4 ORDER BY sort_key DESC LIMIT 1",
        )?
        .query_row(params![parent, key, exclude, owner], |r| r.get(0))
        .optional()?)
}

fn last_key(conn: &Connection, parent: Option<&str>, exclude: &str, owner: &str) -> ApiResult<Option<String>> {
    Ok(conn
        .prepare_cached(
            "SELECT sort_key FROM pages WHERE parent_id IS ?1 AND deleted_at IS NULL AND id != ?2 AND owner_id = ?3 \
             ORDER BY sort_key DESC LIMIT 1",
        )?
        .query_row(params![parent, exclude, owner], |r| r.get(0))
        .optional()?)
}

/// Berechnet den sortKey für eine Position unter `parent` (innerhalb des Baums von `owner`).
/// `after` = Seite, hinter der eingefügt wird; `before` = Seite, vor der eingefügt wird.
fn position_key(
    conn: &Connection,
    parent: Option<&str>,
    after: Option<&str>,
    before: Option<&str>,
    exclude: &str,
    owner: &str,
) -> ApiResult<String> {
    let (a, b) = match (after, before) {
        (Some(after), Some(before)) => {
            let a = sibling_key(conn, parent, after, "afterId", owner)?;
            let b = sibling_key(conn, parent, before, "beforeId", owner)?;
            if a >= b {
                return Err(ApiError::bad_request("invalid_sibling", "afterId muss vor beforeId liegen"));
            }
            (Some(a), Some(b))
        }
        (Some(after), None) => {
            let a = sibling_key(conn, parent, after, "afterId", owner)?;
            let b = next_key_after(conn, parent, &a, exclude, owner)?;
            (Some(a), b)
        }
        (None, Some(before)) => {
            let b = sibling_key(conn, parent, before, "beforeId", owner)?;
            let a = prev_key_before(conn, parent, &b, exclude, owner)?;
            (a, Some(b))
        }
        (None, None) => (last_key(conn, parent, exclude, owner)?, None),
    };
    key_between(a.as_deref(), b.as_deref()).map_err(key_err)
}

fn page_json(p: &Page) -> Value {
    serde_json::to_value(p).unwrap_or(Value::Null)
}

/// Seite (oder ein Vorfahr) ist mit jemandem geteilt?
fn shared_chain(conn: &Connection, page_id: &str) -> rusqlite::Result<bool> {
    conn.prepare_cached(
        "WITH RECURSIVE anc(id, parent_id) AS (SELECT id, parent_id FROM pages WHERE id = ?1 \
         UNION SELECT p.id, p.parent_id FROM pages p JOIN anc a ON p.id = a.parent_id) \
         SELECT EXISTS(SELECT 1 FROM shares s JOIN anc a ON a.id = s.page_id)",
    )?
    .query_row([page_id], |r| r.get(0))
}

// ---------------------------------------------------------------------------
// Baum & Papierkorb
// ---------------------------------------------------------------------------

/// Eigene Seiten + alle für den Benutzer freigegebenen Teilbäume.
/// Die Wurzel eines fremden Teilbaums hat `parentId: null` und steht in `sharedRoots`.
pub fn tree_in(conn: &Connection, user_id: &str) -> ApiResult<(Vec<PageMeta>, Vec<Value>)> {
    let sql = format!(
        "{SHARED_CTE}SELECT {}, o.name FROM pages p \
         LEFT JOIN users u ON u.id = p.updated_by LEFT JOIN users o ON o.id = p.owner_id \
         WHERE p.deleted_at IS NULL AND p.owner_id IS NOT NULL AND {ACCESSIBLE} \
         ORDER BY p.parent_id, p.sort_key",
        meta_cols!()
    );
    let rows: Vec<(PageRow, Option<String>)> = {
        let mut stmt = conn.prepare_cached(&sql)?;
        let mapped = stmt.query_map([user_id], |r| Ok((PageRow::from_row(r)?, r.get::<_, Option<String>>(10)?)))?;
        mapped.collect::<rusqlite::Result<_>>()?
    };
    let shares = Shares::load(conn, user_id)?;
    let parents: HashMap<String, Option<String>> =
        rows.iter().map(|(r, _)| (r.id.clone(), r.parent_id.clone())).collect();
    let visible: HashSet<String> = rows.iter().map(|(r, _)| r.id.clone()).collect();

    let mut pages = Vec::with_capacity(rows.len());
    let mut roots = Vec::new();
    for (row, owner_name) in rows {
        let (role, shared) = shares.eval(user_id, &row.owner_id, &row.id, &parents);
        let Some(role) = role else { continue };
        let parent_visible = row.parent_id.as_ref().is_some_and(|p| visible.contains(p));
        if !parent_visible && role != Role::Owner {
            roots.push(json!({
                "id": row.id,
                "role": role,
                "ownerName": owner_name.unwrap_or_default(),
            }));
        }
        let parent_id = if parent_visible { row.parent_id.clone() } else { None };
        pages.push(row.into_meta(role, shared, parent_id));
    }
    Ok((pages, roots))
}

pub async fn tree(State(st): State<AppState>, auth: AuthUser) -> ApiResult<Json<Value>> {
    let uid = auth.id.clone();
    let (pages, shared_roots) = st.db.read(move |c| tree_in(c, &uid)).await?;
    Ok(Json(json!({ "pages": pages, "sharedRoots": shared_roots })))
}

/// Papierkorb: nur eigene Seiten.
pub fn trash_in(conn: &Connection, user_id: &str) -> ApiResult<Vec<PageMeta>> {
    let sql = format!(
        "SELECT {}{} WHERE p.deleted_at IS NOT NULL AND p.deleted_root = p.id AND p.owner_id = ?1 \
         ORDER BY p.deleted_at DESC",
        meta_cols!(),
        meta_from!()
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map([user_id], PageRow::from_row)?;
    let mut out = Vec::new();
    for row in rows {
        let row = row?;
        let shared = shared_chain(conn, &row.id)?;
        let parent = row.parent_id.clone();
        out.push(row.into_meta(Role::Owner, shared, parent));
    }
    Ok(out)
}

pub async fn trash(State(st): State<AppState>, auth: AuthUser) -> ApiResult<Json<Value>> {
    let uid = auth.id.clone();
    let pages = st.db.read(move |c| trash_in(c, &uid)).await?;
    Ok(Json(json!({ "pages": pages })))
}

// ---------------------------------------------------------------------------
// Lesen & Schreiben
// ---------------------------------------------------------------------------

pub async fn get(State(st): State<AppState>, auth: AuthUser, Path(id): Path<String>) -> ApiResult<Json<Page>> {
    let uid = auth.id.clone();
    let page = st.db.read(move |c| load_page_for(c, &uid, &id, true)?.ok_or_else(ApiError::not_found)).await?;
    Ok(Json(page))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateReq {
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub after_id: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
}

/// Legt eine Seite an (Position hinter `after` bzw. am Ende), indiziert Links. Liefert die neue ID.
#[allow(clippy::too_many_arguments)]
pub fn insert_page(
    c: &Connection,
    parent: Option<&str>,
    after: Option<&str>,
    title: &str,
    content: &str,
    icon: Option<&str>,
    owner: &str,
    updated_by: &str,
) -> ApiResult<String> {
    let id = uuid::Uuid::now_v7().to_string();
    let key = position_key(c, parent, after, None, &id, owner)?;
    let now = now_ms();
    let title_norm = norm(title);
    c.prepare_cached(
        "INSERT INTO pages (id, parent_id, title, title_norm, icon, content, sort_key, rev, created, updated, \
             owner_id, updated_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?8, ?9, ?10)",
    )?
    .execute(params![id, parent, title, title_norm, icon, content, key, now, owner, updated_by])?;
    index_links(c, &id, content, updated_by)?;
    resolve_title(c, &title_norm)?;
    Ok(id)
}

pub fn create_in(c: &Connection, auth: &AuthUser, req: CreateReq) -> ApiResult<(Page, Vec<Change>)> {
    let title = req.title.unwrap_or_default();
    check_title(&title)?;
    check_icon(&req.icon)?;
    let content = req.content.unwrap_or_default();
    // Besitzer: eigene Wurzel oder – innerhalb eines geteilten Teilbaums – der Besitzer des Elternteils.
    let owner = match &req.parent_id {
        Some(p) => {
            acl::require_write(c, &auth.id, p)?;
            if !is_alive(c, p)? {
                return Err(ApiError::bad_request("invalid_parent", "parentId existiert nicht"));
            }
            page_owner(c, p)?.unwrap_or_else(|| auth.id.clone())
        }
        None => auth.id.clone(),
    };
    let id = insert_page(
        c,
        req.parent_id.as_deref(),
        req.after_id.as_deref(),
        &title,
        &content,
        req.icon.as_deref(),
        &owner,
        &auth.id,
    )?;
    let page = load_page_for(c, &auth.id, &id, true)?.ok_or_else(ApiError::not_found)?;
    let mut changes = vec![Change::Page(id)];
    if let Some(p) = &req.parent_id {
        changes.push(Change::Page(p.clone()));
    }
    Ok((page, changes))
}

pub async fn create(
    State(st): State<AppState>,
    auth: AuthUser,
    headers: HeaderMap,
    ApiJson(req): ApiJson<CreateReq>,
) -> ApiResult<(StatusCode, Json<Page>)> {
    let (page, changes) = st.db.write(move |c| create_in(c, &auth, req)).await?;
    st.events.emit(&changes, origin(&headers).as_deref());
    Ok((StatusCode::CREATED, Json(page)))
}

#[derive(Deserialize)]
pub struct UpdateReq {
    pub rev: i64,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub icon: Option<Option<String>>,
}

pub fn update_in(c: &Connection, auth: &AuthUser, id: &str, req: UpdateReq) -> ApiResult<(Page, Vec<Change>)> {
    if let Some(t) = &req.title {
        check_title(t)?;
    }
    if let Some(i) = &req.icon {
        check_icon(i)?;
    }
    acl::require_write(c, &auth.id, id)?;
    let cur = load_page_for(c, &auth.id, id, true)?.ok_or_else(ApiError::not_found)?;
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
        "UPDATE pages SET title = ?2, title_norm = ?3, icon = ?4, content = ?5, rev = rev + 1, updated = ?6, \
         updated_by = ?7 WHERE id = ?1",
    )?
    .execute(params![id, title, new_norm, icon, content, now_ms(), auth.id])?;
    if content_changed {
        index_links(c, id, &content, &auth.id)?;
    }
    if old_norm != new_norm {
        resolve_title(c, &old_norm)?;
    }
    resolve_title(c, &new_norm)?;
    let page = load_page_for(c, &auth.id, id, true)?.ok_or_else(ApiError::not_found)?;
    Ok((page, vec![Change::Page(id.to_owned())]))
}

pub async fn update(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<UpdateReq>,
) -> ApiResult<Json<Page>> {
    let (page, changes) = st.db.write(move |c| update_in(c, &auth, &id, req)).await?;
    st.events.emit(&changes, origin(&headers).as_deref());
    Ok(Json(page))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveReq {
    pub parent_id: Option<String>,
    #[serde(default)]
    pub before_id: Option<String>,
    #[serde(default)]
    pub after_id: Option<String>,
}

pub fn move_in(c: &Connection, auth: &AuthUser, id: &str, req: MoveReq) -> ApiResult<(PageMeta, Vec<Change>)> {
    let role = acl::require_write(c, &auth.id, id)?;
    let state = page_state(c, id)?.filter(|s| !s.deleted).ok_or_else(ApiError::not_found)?;
    let owner = page_owner(c, id)?.unwrap_or_else(|| auth.id.clone());
    let parent = req.parent_id;
    if let Some(p) = &parent {
        acl::require_write(c, &auth.id, p)?;
        if !is_alive(c, p)? {
            return Err(ApiError::bad_request("invalid_parent", "parentId existiert nicht"));
        }
        // Bäume nicht mischen: Ziel und Seite müssen demselben Besitzer gehören.
        if page_owner(c, p)? != Some(owner.clone()) {
            return Err(ApiError::bad_request("invalid_parent", "Ziel liegt in einem anderen Baum"));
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
        // Nicht-Owner: nicht aus dem geteilten Teilbaum heraus/hinein.
        if role != Role::Owner {
            let from = acl::top_share_root(c, &auth.id, id)?;
            let to = acl::top_share_root(c, &auth.id, p)?;
            if from.is_none() || from != to {
                return Err(ApiError::forbidden(
                    "forbidden",
                    "Verschieben ist nur innerhalb des geteilten Teilbaums erlaubt",
                ));
            }
        }
    } else if role != Role::Owner {
        return Err(ApiError::forbidden("forbidden", "Verschieben ist nur innerhalb des geteilten Teilbaums erlaubt"));
    }
    if req.after_id.as_deref() == Some(id) || req.before_id.as_deref() == Some(id) {
        return Err(ApiError::bad_request("invalid_sibling", "Seite kann nicht ihr eigener Nachbar sein"));
    }
    let key = position_key(c, parent.as_deref(), req.after_id.as_deref(), req.before_id.as_deref(), id, &owner)?;
    c.prepare_cached("UPDATE pages SET parent_id = ?2, sort_key = ?3 WHERE id = ?1")?
        .execute(params![id, parent, key])?;
    let mut changes = vec![Change::Page(id.to_owned())];
    for p in [&state.parent_id, &parent].into_iter().flatten() {
        if p != id && !changes.iter().any(|ch| matches!(ch, Change::Page(x) if x == p)) {
            changes.push(Change::Page(p.clone()));
        }
    }
    let meta = load_meta_for(c, &auth.id, id, true)?.ok_or_else(ApiError::not_found)?;
    Ok((meta, changes))
}

pub async fn move_page(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<MoveReq>,
) -> ApiResult<Json<PageMeta>> {
    let (meta, changes) = st.db.write(move |c| move_in(c, &auth, &id, req)).await?;
    st.events.emit(&changes, origin(&headers).as_deref());
    Ok(Json(meta))
}

pub fn delete_in(c: &Connection, auth: &AuthUser, id: &str) -> ApiResult<Vec<Change>> {
    let role = acl::role_or_404(c, &auth.id, id)?;
    let state = page_state(c, id)?.filter(|s| !s.deleted).ok_or_else(ApiError::not_found)?;
    if role != Role::Owner {
        if !role.can_write() {
            return Err(ApiError::forbidden("forbidden", "Keine Berechtigung zum Löschen"));
        }
        // Nicht-Owner dürfen keine Freigabe-Wurzel (und nichts, woran Freigaben hängen) löschen.
        if acl::subtree_has_shares(c, id)? {
            return Err(ApiError::forbidden("forbidden", "Die Freigabe-Wurzel kann nicht gelöscht werden"));
        }
    }
    let ids = subtree_ids(c, id, true)?;
    let now = now_ms();
    let mut titles = Vec::with_capacity(ids.len());
    {
        let mut upd =
            c.prepare_cached("UPDATE pages SET deleted_at = ?2, deleted_root = ?3 WHERE id = ?1 RETURNING title_norm")?;
        for pid in &ids {
            titles.push(upd.query_row(params![pid, now, id], |r| r.get::<_, String>(0))?);
        }
    }
    titles.sort();
    titles.dedup();
    for t in &titles {
        resolve_title(c, t)?;
    }
    let mut changes = vec![Change::Deleted(ids)];
    if let Some(p) = &state.parent_id {
        changes.push(Change::Page(p.clone()));
    }
    Ok(changes)
}

pub async fn delete(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<StatusCode> {
    let changes = st.db.write(move |c| delete_in(c, &auth, &id)).await?;
    st.events.emit(&changes, origin(&headers).as_deref());
    Ok(StatusCode::NO_CONTENT)
}

pub fn restore_in(c: &Connection, auth: &AuthUser, id: &str) -> ApiResult<(PageMeta, Vec<Change>)> {
    // Der Papierkorb ist privat: nur eigene Seiten, sonst 404 (verrät die Existenz nicht).
    let state = page_state(c, id)?.filter(|s| s.deleted).ok_or_else(ApiError::not_found)?;
    if page_owner(c, id)?.as_deref() != Some(auth.id.as_str()) {
        return Err(ApiError::not_found());
    }
    let batch = state.deleted_root.clone().unwrap_or_else(|| id.to_string());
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
        .prepare_cached("SELECT EXISTS(SELECT 1 FROM pages WHERE parent_id IS ?1 AND sort_key = ?2 AND deleted_at IS NULL)")?
        .query_row(params![parent, state.sort_key], |r| r.get(0))?;
    let key = if parent != state.parent_id || dup {
        position_key(c, parent.as_deref(), None, None, id, &auth.id)?
    } else {
        state.sort_key.clone()
    };
    c.prepare_cached("UPDATE pages SET parent_id = ?2, sort_key = ?3 WHERE id = ?1")?
        .execute(params![id, parent, key])?;
    let mut titles = Vec::with_capacity(ids.len());
    {
        let mut upd =
            c.prepare_cached("UPDATE pages SET deleted_at = NULL, deleted_root = NULL WHERE id = ?1 RETURNING title_norm")?;
        for pid in &ids {
            titles.push(upd.query_row([pid], |r| r.get::<_, String>(0))?);
        }
    }
    titles.sort();
    titles.dedup();
    for t in &titles {
        resolve_title(c, t)?;
    }
    let mut changes: Vec<Change> = ids.iter().map(|pid| Change::Page(pid.clone())).collect();
    if let Some(p) = &parent {
        changes.push(Change::Page(p.clone()));
    }
    changes.push(Change::Restored(ids));
    let meta = load_meta_for(c, &auth.id, id, false)?.ok_or_else(ApiError::not_found)?;
    Ok((meta, changes))
}

pub async fn restore(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<PageMeta>> {
    let (meta, changes) = st.db.write(move |c| restore_in(c, &auth, &id)).await?;
    st.events.emit(&changes, origin(&headers).as_deref());
    Ok(Json(meta))
}

/// Endgültig löschen (nur eigene Seiten aus dem Papierkorb). Liefert die gelöschten IDs und
/// die Benutzer, die dadurch eine Freigabe verlieren (für `deleted`-/`access`-Events).
pub fn purge_in(c: &Connection, auth: &AuthUser, id: &str) -> ApiResult<(Vec<String>, Vec<String>)> {
    let state = page_state(c, id)?.ok_or_else(ApiError::not_found)?;
    if page_owner(c, id)?.as_deref() != Some(auth.id.as_str()) {
        return Err(ApiError::not_found());
    }
    if !state.deleted {
        return Err(ApiError::bad_request("not_in_trash", "Nur Seiten im Papierkorb können endgültig gelöscht werden"));
    }
    let grantees = acl::grantees_of_subtree(c, id)?;
    let ids = subtree_ids(c, id, false)?;
    let mut titles = vec![state.title_norm];
    {
        let mut del_links = c.prepare_cached("DELETE FROM links WHERE src = ?1")?;
        let mut del_page = c.prepare_cached("DELETE FROM pages WHERE id = ?1 RETURNING title_norm")?;
        let mut del_shares = c.prepare_cached("DELETE FROM shares WHERE page_id = ?1")?;
        for pid in &ids {
            del_links.execute([pid])?;
            del_shares.execute([pid])?;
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
    Ok((ids, grantees))
}

pub async fn purge(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<StatusCode> {
    let owner_id = auth.id.clone();
    let (ids, grantees) = st.db.write(move |c| purge_in(c, &auth, &id)).await?;
    let o = origin(&headers);
    // Die Seiten existieren nicht mehr → gezielt an den Besitzer (Papierkorb-Ansicht aktualisieren).
    st.events.deleted_for(&ids, std::slice::from_ref(&owner_id), o.as_deref());
    if !grantees.is_empty() {
        st.events.access(&grantees, o.as_deref());
    }
    if let Err(e) = crate::assets::cleanup(&st, crate::assets::ORPHAN_MIN_AGE_MS).await {
        tracing::warn!(error = %e.message, "asset-aufräumen nach purge fehlgeschlagen");
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_and_icon_limits() {
        assert!(check_title("ok").is_ok());
        assert!(check_title(&"x".repeat(MAX_TITLE + 1)).is_err());
        assert!(check_icon(&Some("📄".into())).is_ok());
        assert!(check_icon(&Some("x".repeat(MAX_ICON + 1))).is_err());
        assert!(check_icon(&None).is_ok());
    }
}
