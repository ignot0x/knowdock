//! API-Datentypen und gemeinsame Datenbank-Helfer für Seiten.

use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension, Row};
use serde::Serialize;

use crate::acl::{ACCESSIBLE, Role, SHARED_CTE};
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
    pub owner_id: String,
    /// Effektive Rolle des aktuellen Benutzers.
    pub role: Role,
    /// Seite (oder ein Vorfahr) ist mit jemandem geteilt.
    pub shared: bool,
    /// Name des letzten Bearbeiters.
    pub updated_by: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    #[serde(flatten)]
    pub meta: PageMeta,
    pub content: String,
    pub created: i64,
}

/// Rohdaten einer Seitenzeile (ohne benutzerabhängige Felder).
#[derive(Debug, Clone)]
pub struct PageRow {
    pub id: String,
    pub parent_id: Option<String>,
    pub title: String,
    pub icon: Option<String>,
    pub sort_key: String,
    pub rev: i64,
    pub updated: i64,
    pub has_children: bool,
    pub owner_id: String,
    pub updated_by: Option<String>,
}

impl PageRow {
    pub fn from_row(r: &Row) -> rusqlite::Result<PageRow> {
        Ok(PageRow {
            id: r.get(0)?,
            parent_id: r.get(1)?,
            title: r.get(2)?,
            icon: r.get(3)?,
            sort_key: r.get(4)?,
            rev: r.get(5)?,
            updated: r.get(6)?,
            has_children: r.get(7)?,
            owner_id: r.get(8)?,
            updated_by: r.get(9)?,
        })
    }

    pub fn into_meta(self, role: Role, shared: bool, parent_id: Option<String>) -> PageMeta {
        PageMeta {
            id: self.id,
            parent_id,
            title: self.title,
            icon: self.icon,
            sort_key: self.sort_key,
            rev: self.rev,
            updated: self.updated,
            has_children: self.has_children,
            owner_id: self.owner_id,
            role,
            shared,
            updated_by: self.updated_by,
        }
    }
}

/// Spalten für `PageMeta` (Tabellenalias `p`). `hasChildren` zählt bei lebenden Seiten nur
/// lebende Kinder, bei gelöschten Seiten alle Kinder.
macro_rules! meta_cols {
    () => {
        "p.id, p.parent_id, p.title, p.icon, p.sort_key, p.rev, p.updated, \
         EXISTS(SELECT 1 FROM pages c WHERE c.parent_id = p.id \
                AND (c.deleted_at IS NULL OR p.deleted_at IS NOT NULL)), \
         p.owner_id, u.name"
    };
}
pub(crate) use meta_cols;

/// FROM-Teil für `meta_cols!()` (liefert den Namen des letzten Bearbeiters mit).
macro_rules! meta_from {
    () => {
        " FROM pages p LEFT JOIN users u ON u.id = p.updated_by"
    };
}
pub(crate) use meta_from;

/// Zusatzspalten für eine einzelne Seite: Rollen-Rang, `shared`, sichtbarer Parent.
/// Der Vorfahren-CTE liegt die Seite `?2` zugrunde, `?1` ist der Benutzer.
macro_rules! page_extra_cols {
    () => {
        "(SELECT MAX(CASE WHEN s.role = 'edit' THEN 2 ELSE 1 END) FROM shares s JOIN anc a ON a.id = s.page_id \
          WHERE s.user_id = ?1), \
         (SELECT EXISTS(SELECT 1 FROM shares s JOIN anc a ON a.id = s.page_id)), \
         CASE WHEN p.parent_id IS NULL THEN NULL \
              WHEN p.owner_id = ?1 THEN p.parent_id \
              WHEN EXISTS(SELECT 1 FROM anc a JOIN shares s ON s.page_id = a.id \
                          WHERE s.user_id = ?1 AND a.id != p.id) THEN p.parent_id \
              ELSE NULL END"
    };
}

const ANC_CTE: &str = "WITH RECURSIVE anc(id, parent_id, owner_id) AS (\
     SELECT id, parent_id, owner_id FROM pages WHERE id = ?2 \
     UNION SELECT p.id, p.parent_id, p.owner_id FROM pages p JOIN anc a ON p.id = a.parent_id) ";

/// Lädt eine Seite aus Sicht von `user_id` (mit Rolle, `shared`, sichtbarem Parent).
/// `None`, wenn die Seite nicht existiert, gelöscht ist (außer `alive_only = false`)
/// oder der Benutzer keinen Zugriff hat.
pub fn load_page_for(
    conn: &Connection,
    user_id: &str,
    page_id: &str,
    alive_only: bool,
) -> rusqlite::Result<Option<Page>> {
    let sql = format!(
        "{ANC_CTE}SELECT {}, {}, p.content, p.created{} WHERE p.id = ?2 AND p.owner_id IS NOT NULL",
        meta_cols!(),
        page_extra_cols!(),
        meta_from!()
    );
    let sql = if alive_only { format!("{sql} AND p.deleted_at IS NULL") } else { sql };
    conn.prepare_cached(&sql)?
        .query_row(rusqlite::params![user_id, page_id], |r| {
            let row = PageRow::from_row(r)?;
            let rank: Option<i64> = r.get(10)?;
            let shared: bool = r.get(11)?;
            let parent: Option<String> = r.get(12)?;
            let role = if row.owner_id == user_id {
                Role::Owner
            } else {
                match rank {
                    Some(2) => Role::Edit,
                    Some(1) => Role::Read,
                    _ => return Ok(None),
                }
            };
            Ok(Some(Page {
                meta: row.into_meta(role, shared, parent),
                content: r.get(13)?,
                created: r.get(14)?,
            }))
        })
        .optional()
        .map(Option::flatten)
}

/// Wie `load_page_for`, aber nur die Metadaten.
pub fn load_meta_for(
    conn: &Connection,
    user_id: &str,
    page_id: &str,
    alive_only: bool,
) -> rusqlite::Result<Option<PageMeta>> {
    let sql = format!("{ANC_CTE}SELECT {}, {}{} WHERE p.id = ?2", meta_cols!(), page_extra_cols!(), meta_from!());
    let sql = if alive_only { format!("{sql} AND p.deleted_at IS NULL") } else { sql };
    conn.prepare_cached(&sql)?
        .query_row(rusqlite::params![user_id, page_id], |r| {
            let row = PageRow::from_row(r)?;
            let rank: Option<i64> = r.get(10)?;
            let shared: bool = r.get(11)?;
            let parent: Option<String> = r.get(12)?;
            let role = if row.owner_id == user_id {
                Role::Owner
            } else {
                match rank {
                    Some(2) => Role::Edit,
                    Some(1) => Role::Read,
                    _ => return Ok(None),
                }
            };
            Ok(Some(row.into_meta(role, shared, parent)))
        })
        .optional()
        .map(Option::flatten)
}

/// Besitzer einer Seite (`None`, wenn die Seite fehlt oder noch niemandem gehört).
pub fn page_owner(conn: &Connection, page_id: &str) -> rusqlite::Result<Option<String>> {
    conn.prepare_cached("SELECT owner_id FROM pages WHERE id = ?1")?.query_row([page_id], |r| r.get(0)).optional()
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

/// Neueste lebende Seite mit diesem (normalisierten) Titel, auf die `user_id` zugreifen darf.
pub fn newest_accessible_by_title(
    conn: &Connection,
    user_id: &str,
    norm: &str,
) -> rusqlite::Result<Option<String>> {
    let sql = format!(
        "{SHARED_CTE}SELECT p.id FROM pages p WHERE {ACCESSIBLE} AND p.title_norm = ?2 AND p.deleted_at IS NULL \
         ORDER BY p.updated DESC, p.id DESC LIMIT 1"
    );
    conn.prepare_cached(&sql)?.query_row(rusqlite::params![user_id, norm], |r| r.get(0)).optional()
}

/// Löst alle Links mit diesem (normalisierten) Zieltitel neu auf – jeweils aus Sicht des
/// Besitzers der Quellseite, damit kein Link auf eine fremde, unzugängliche Seite zeigt.
pub fn resolve_title(conn: &Connection, norm: &str) -> rusqlite::Result<()> {
    if norm.is_empty() {
        return Ok(());
    }
    let sources: Vec<(String, Option<String>)> = {
        let mut stmt = conn.prepare_cached(
            "SELECT l.src, p.owner_id FROM links l JOIN pages p ON p.id = l.src WHERE l.dst_title = ?1",
        )?;
        let rows = stmt.query_map([norm], |r| Ok((r.get(0)?, r.get(1)?)))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let mut upd = conn.prepare_cached("UPDATE links SET dst = ?3 WHERE src = ?1 AND dst_title = ?2")?;
    for (src, owner) in sources {
        let dst = match owner {
            Some(owner) => newest_accessible_by_title(conn, &owner, norm)?,
            None => None,
        };
        upd.execute(rusqlite::params![src, norm, dst])?;
    }
    Ok(())
}

/// Indiziert die Wikilinks einer Seite neu. Aufgelöst wird nur über Seiten, auf die der
/// Schreibende (`user_id`) zugreifen darf.
pub fn index_links(conn: &Connection, src: &str, content: &str, user_id: &str) -> rusqlite::Result<()> {
    conn.prepare_cached("DELETE FROM links WHERE src = ?1")?.execute([src])?;
    let sql = format!(
        "{SHARED_CTE}INSERT OR IGNORE INTO links (src, dst_title, dst) VALUES (?3, ?2, \
         (SELECT p.id FROM pages p WHERE {ACCESSIBLE} AND p.title_norm = ?2 AND p.deleted_at IS NULL \
          ORDER BY p.updated DESC, p.id DESC LIMIT 1))"
    );
    let mut insert = conn.prepare_cached(&sql)?;
    let mut seen = HashSet::new();
    for link in wikilink::parse(content) {
        let n = wikilink::norm(link.target);
        if seen.insert(n.clone()) {
            insert.execute(rusqlite::params![user_id, n, src])?;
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
