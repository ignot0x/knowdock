//! Zugriffskontrolle: effektive Rolle eines Benutzers für eine Seite.
//!
//! `effective_role` ist die zentrale Funktion, über die **alle** Seiten-, Such-, Backlink-,
//! Graph-, Asset-, Export- und Papierkorb-Endpunkte abgesichert werden:
//! `owner` für eigene Seiten, sonst die höchste Freigabe auf der Seite selbst oder einem
//! Vorfahren, sonst `None` (→ 404, um die Existenz nicht zu verraten).

use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Read,
    Edit,
    Owner,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Read => "read",
            Role::Edit => "edit",
            Role::Owner => "owner",
        }
    }

    /// Rolle aus einer Freigabe (`read` | `edit`); `owner` gibt es nur für eigene Seiten.
    pub fn parse_share(s: &str) -> Option<Role> {
        match s {
            "read" => Some(Role::Read),
            "edit" => Some(Role::Edit),
            _ => None,
        }
    }

    pub fn can_write(self) -> bool {
        matches!(self, Role::Edit | Role::Owner)
    }
}

/// CTE: alle Seiten, die für `?1` über eine Freigabe (inkl. Unterseiten) sichtbar sind.
/// Steigt nur in Seiten desselben Baumbesitzers ab.
pub const SHARED_CTE: &str = "WITH RECURSIVE shared(id, owner_id) AS (\
     SELECT p.id, p.owner_id FROM shares s JOIN pages p ON p.id = s.page_id WHERE s.user_id = ?1 \
     UNION SELECT p.id, p.owner_id FROM pages p JOIN shared s ON p.parent_id = s.id AND p.owner_id = s.owner_id) ";

/// Bedingung (Alias `p`): Seite ist für `?1` zugänglich (eigen oder geteilt).
pub const ACCESSIBLE: &str = "(p.owner_id = ?1 OR p.id IN (SELECT id FROM shared))";

/// Effektive Rolle von `user_id` für `page_id` (rekursive CTE über Vorfahren + Freigaben).
/// `None`, wenn die Seite nicht existiert oder kein Zugriff besteht.
pub fn effective_role(conn: &Connection, user_id: &str, page_id: &str) -> rusqlite::Result<Option<Role>> {
    conn.prepare_cached(
        "WITH RECURSIVE anc(id, parent_id, owner_id) AS (\
             SELECT id, parent_id, owner_id FROM pages WHERE id = ?2 \
             UNION SELECT p.id, p.parent_id, p.owner_id FROM pages p JOIN anc a ON p.id = a.parent_id) \
         SELECT (SELECT owner_id FROM anc WHERE id = ?2), \
                (SELECT MAX(CASE WHEN s.role = 'edit' THEN 2 ELSE 1 END) \
                 FROM shares s JOIN anc a ON a.id = s.page_id WHERE s.user_id = ?1)",
    )?
    .query_row(params![user_id, page_id], |r| {
        let owner: Option<String> = r.get(0)?;
        let rank: Option<i64> = r.get(1)?;
        Ok(match (owner.as_deref() == Some(user_id), rank) {
            (true, _) => Some(Role::Owner),
            (false, Some(2)) => Some(Role::Edit),
            (false, Some(1)) => Some(Role::Read),
            _ => None,
        })
    })
    .optional()
    .map(Option::flatten)
}

/// Rolle oder 404 (fremde/unberechtigte Seiten verraten ihre Existenz nicht).
pub fn role_or_404(conn: &Connection, user_id: &str, page_id: &str) -> ApiResult<Role> {
    effective_role(conn, user_id, page_id)?.ok_or_else(ApiError::not_found)
}

/// Rolle mit Schreibrecht: 404 ohne Zugriff, 403 bei nur `read`.
pub fn require_write(conn: &Connection, user_id: &str, page_id: &str) -> ApiResult<Role> {
    let role = role_or_404(conn, user_id, page_id)?;
    if !role.can_write() {
        return Err(ApiError::forbidden("forbidden", "Keine Berechtigung zum Bearbeiten"));
    }
    Ok(role)
}

/// Nur der Owner darf teilen, in den Papierkorb legen, wiederherstellen und endgültig löschen.
pub fn require_owner(conn: &Connection, user_id: &str, page_id: &str) -> ApiResult<Role> {
    let role = role_or_404(conn, user_id, page_id)?;
    if role != Role::Owner {
        return Err(ApiError::forbidden("forbidden", "Nur der Besitzer darf das"));
    }
    Ok(role)
}

/// Höchste Vorfahren-Seite (inkl. der Seite selbst), die direkt mit `user_id` geteilt ist.
/// Das ist die Wurzel des geteilten Teilbaums, in dem sich ein Nicht-Owner bewegen darf.
pub fn top_share_root(conn: &Connection, user_id: &str, page_id: &str) -> rusqlite::Result<Option<String>> {
    // `UNION ALL` + Tiefenzähler; die Obergrenze schützt vor einer (eigentlich unmöglichen) Zyklus-Kette.
    conn.prepare_cached(
        "WITH RECURSIVE anc(id, parent_id, depth) AS (\
             SELECT id, parent_id, 0 FROM pages WHERE id = ?2 \
             UNION ALL SELECT p.id, p.parent_id, a.depth + 1 FROM pages p JOIN anc a ON p.id = a.parent_id \
             WHERE a.depth < 10000) \
         SELECT a.id FROM anc a JOIN shares s ON s.page_id = a.id AND s.user_id = ?1 \
         ORDER BY a.depth DESC LIMIT 1",
    )?
    .query_row(params![user_id, page_id], |r| r.get::<_, String>(0))
    .optional()
}

/// Existiert eine direkte Freigabe dieser Seite an `user_id`?
pub fn has_direct_share(conn: &Connection, user_id: &str, page_id: &str) -> rusqlite::Result<bool> {
    conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM shares WHERE page_id = ?2 AND user_id = ?1)")?
        .query_row(params![user_id, page_id], |r| r.get(0))
}

/// Gibt es im Teilbaum (inkl. Wurzel) irgendeine Freigabe? Dann darf ein Nicht-Owner
/// den Teilbaum nicht in den Papierkorb legen (niemand verliert unbemerkt Zugriff).
pub fn subtree_has_shares(conn: &Connection, page_id: &str) -> rusqlite::Result<bool> {
    conn.prepare_cached(
        "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT p.id FROM pages p JOIN d ON p.parent_id = d.id) \
         SELECT EXISTS(SELECT 1 FROM shares s JOIN d ON d.id = s.page_id)",
    )?
    .query_row([page_id], |r| r.get(0))
}

/// Alle Benutzer, die eine Freigabe auf einer Seite im Teilbaum haben (für `access`-Events).
pub fn grantees_of_subtree(conn: &Connection, page_id: &str) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare_cached(
        "WITH RECURSIVE d(id) AS (SELECT ?1 UNION SELECT p.id FROM pages p JOIN d ON p.parent_id = d.id) \
         SELECT DISTINCT s.user_id FROM shares s JOIN d ON d.id = s.page_id",
    )?;
    let rows = stmt.query_map([page_id], |r| r.get::<_, String>(0))?;
    rows.collect()
}

/// Filtert eine ID-Liste auf die für `user_id` zugänglichen Seiten (Reihenfolge bleibt erhalten).
pub fn filter_accessible(conn: &Connection, user_id: &str, ids: &[String]) -> rusqlite::Result<Vec<String>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let json = serde_json::to_string(ids).unwrap_or_else(|_| "[]".into());
    let sql = format!(
        "{SHARED_CTE}SELECT p.id FROM pages p WHERE {ACCESSIBLE} AND p.id IN (SELECT value FROM json_each(?2))"
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(params![user_id, json], |r| r.get::<_, String>(0))?;
    let ok: HashSet<String> = rows.collect::<rusqlite::Result<_>>()?;
    Ok(ids.iter().filter(|id| ok.contains(*id)).cloned().collect())
}

/// Freigaben für Massen-Abfragen (Baum, Graph): `any` = Seiten mit irgendeiner Freigabe,
/// `mine` = direkte Freigaben des Benutzers.
pub struct Shares {
    pub any: HashSet<String>,
    pub mine: HashMap<String, Role>,
}

impl Shares {
    pub fn load(conn: &Connection, user_id: &str) -> rusqlite::Result<Self> {
        let mut any = HashSet::new();
        let mut mine = HashMap::new();
        let mut stmt = conn.prepare_cached("SELECT page_id, user_id, role FROM shares")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        })?;
        for row in rows {
            let (page, user, role) = row?;
            any.insert(page.clone());
            if user == user_id {
                mine.insert(page, Role::parse_share(&role).unwrap_or(Role::Read));
            }
        }
        Ok(Self { any, mine })
    }

    /// Effektive Rolle und `shared`-Flag einer Seite. `parents` bildet Seiten-ID → Parent-ID
    /// für alle Seiten ab, die der Benutzer sehen darf (Vorfahren außerhalb enden den Aufstieg).
    pub fn eval(
        &self,
        user_id: &str,
        owner_id: &str,
        page_id: &str,
        parents: &HashMap<String, Option<String>>,
    ) -> (Option<Role>, bool) {
        let mut role: Option<Role> = None;
        let mut shared = false;
        let mut cur = Some(page_id.to_owned());
        for _ in 0..10_000 {
            let Some(id) = cur else { break };
            if self.any.contains(&id) {
                shared = true;
            }
            if let Some(r) = self.mine.get(&id) {
                role = Some(role.map_or(*r, |x| x.max(*r)));
            }
            cur = parents.get(&id).cloned().flatten();
        }
        if owner_id == user_id {
            return (Some(Role::Owner), shared);
        }
        (role, shared)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_order_and_parsing() {
        assert!(Role::Owner > Role::Edit && Role::Edit > Role::Read);
        assert_eq!(Role::parse_share("read"), Some(Role::Read));
        assert_eq!(Role::parse_share("edit"), Some(Role::Edit));
        assert_eq!(Role::parse_share("owner"), None);
        assert!(Role::Edit.can_write() && Role::Owner.can_write() && !Role::Read.can_write());
        assert_eq!(serde_json::to_string(&Role::Edit).unwrap(), "\"edit\"");
    }

    #[test]
    fn shares_eval_walks_ancestors() {
        let mut any = HashSet::new();
        let mut mine = HashMap::new();
        any.insert("root".to_string());
        any.insert("child".to_string());
        mine.insert("root".to_string(), Role::Read);
        mine.insert("child".to_string(), Role::Edit);
        let s = Shares { any, mine };
        let mut parents = HashMap::new();
        parents.insert("root".to_string(), None);
        parents.insert("child".to_string(), Some("root".to_string()));
        parents.insert("leaf".to_string(), Some("child".to_string()));
        parents.insert("foreign".to_string(), Some("invisible".to_string()));

        assert_eq!(s.eval("u1", "u2", "root", &parents), (Some(Role::Read), true));
        assert_eq!(s.eval("u1", "u2", "child", &parents), (Some(Role::Edit), true));
        assert_eq!(s.eval("u1", "u2", "leaf", &parents), (Some(Role::Edit), true));
        // Eigene Seite gewinnt immer
        assert_eq!(s.eval("u2", "u2", "leaf", &parents), (Some(Role::Owner), true));
        // Vorfahre außerhalb der sichtbaren Menge: Aufstieg endet
        assert_eq!(s.eval("u1", "u2", "foreign", &parents), (None, false));
    }
}
