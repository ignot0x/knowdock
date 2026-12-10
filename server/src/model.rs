//! API-Datentypen und gemeinsame Datenbank-Helfer für Seiten.

use rusqlite::{Connection, OptionalExtension, Row};
use serde::Serialize;
use std::collections::HashSet;

use crate::wikilink;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageMeta {
    pub id: String,
    pub parent_id: Option<String>,
    pub title: String,
    pub icon: Option<String>,
    pub sort_key: String,
    pub rev: i64,
    pub updated: i64,
    pub has_children: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    #[serde(flatten)]
    pub meta: PageMeta,
    pub content: String,
    pub created: i64,
}

/// Spalten für `PageMeta` (Tabellenalias `p`). `hasChildren` zählt bei lebenden Seiten nur
/// lebende Kinder, bei gelöschten Seiten alle Kinder.
macro_rules! meta_cols {
    () => {
        "p.id, p.parent_id, p.title, p.icon, p.sort_key, p.rev, p.updated, \
         EXISTS(SELECT 1 FROM pages c WHERE c.parent_id = p.id \
                AND (c.deleted_at IS NULL OR p.deleted_at IS NOT NULL))"
    };
}
pub(crate) use meta_cols;

pub fn meta_from_row(r: &Row) -> rusqlite::Result<PageMeta> {
    Ok(PageMeta {
        id: r.get(0)?,
        parent_id: r.get(1)?,
        title: r.get(2)?,
        icon: r.get(3)?,
        sort_key: r.get(4)?,
        rev: r.get(5)?,
        updated: r.get(6)?,
        has_children: r.get(7)?,
    })
}

/// Grundzustand einer Seite (beliebiger Lösch-Status).
pub struct PageState {
    pub parent_id: Option<String>,
    pub title_norm: String,
    pub sort_key: String,
    pub deleted: bool,
    pub deleted_root: Option<String>,
}

pub fn page_state(conn: &Connection, id: &str) -> rusqlite::Result<Option<PageState>> {
    conn.prepare_cached(
        "SELECT parent_id, title_norm, sort_key, deleted_at IS NOT NULL, deleted_root FROM pages WHERE id = ?1",
    )?
    .query_row([id], |r| {
        Ok(PageState {
            parent_id: r.get(0)?,
            title_norm: r.get(1)?,
            sort_key: r.get(2)?,
            deleted: r.get(3)?,
            deleted_root: r.get(4)?,
        })
    })
    .optional()
}

pub fn load_meta(conn: &Connection, id: &str) -> rusqlite::Result<Option<PageMeta>> {
    conn.prepare_cached(concat!("SELECT ", meta_cols!(), " FROM pages p WHERE p.id = ?1"))?
        .query_row([id], meta_from_row)
        .optional()
}

/// Lädt eine nicht gelöschte Seite.
pub fn load_page(conn: &Connection, id: &str) -> rusqlite::Result<Option<Page>> {
    conn.prepare_cached(concat!(
        "SELECT ",
        meta_cols!(),
        ", p.content, p.created FROM pages p WHERE p.id = ?1 AND p.deleted_at IS NULL"
    ))?
    .query_row([id], |r| Ok(Page { meta: meta_from_row(r)?, content: r.get(8)?, created: r.get(9)? }))
    .optional()
}

const RESOLVE_SUBQUERY: &str =
    "(SELECT id FROM pages WHERE title_norm = ?1 AND deleted_at IS NULL ORDER BY updated DESC, id DESC LIMIT 1)";

/// Löst alle Links mit diesem (normalisierten) Zieltitel neu auf.
pub fn resolve_title(conn: &Connection, norm: &str) -> rusqlite::Result<()> {
    if norm.is_empty() {
        return Ok(());
    }
    conn.prepare_cached(&format!("UPDATE links SET dst = {RESOLVE_SUBQUERY} WHERE dst_title = ?1"))?.execute([norm])?;
    Ok(())
}

/// Indiziert die Wikilinks einer Seite neu.
pub fn index_links(conn: &Connection, src: &str, content: &str) -> rusqlite::Result<()> {
    conn.prepare_cached("DELETE FROM links WHERE src = ?1")?.execute([src])?;
    let mut insert = conn.prepare_cached(&format!(
        "INSERT OR IGNORE INTO links (src, dst_title, dst) VALUES (?2, ?1, {RESOLVE_SUBQUERY})"
    ))?;
    let mut seen = HashSet::new();
    for link in wikilink::parse(content) {
        let n = wikilink::norm(link.target);
        if seen.insert(n.clone()) {
            insert.execute([n.as_str(), src])?;
        }
    }
    Ok(())
}

/// IDs der Seite und aller Nachfahren. `alive_only`: nur über nicht gelöschte Seiten absteigen.
pub fn subtree_ids(conn: &Connection, id: &str, alive_only: bool) -> rusqlite::Result<Vec<String>> {
    let sql = if alive_only {
        "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT p.id FROM pages p JOIN d ON p.parent_id = d.id \
         WHERE p.deleted_at IS NULL) SELECT id FROM d"
    } else {
        "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT p.id FROM pages p JOIN d ON p.parent_id = d.id) \
         SELECT id FROM d"
    };
    let mut stmt = conn.prepare_cached(sql)?;
    let rows = stmt.query_map([id], |r| r.get::<_, String>(0))?;
    rows.collect()
}
