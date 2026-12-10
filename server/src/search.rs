//! Volltextsuche (FTS5), Backlinks und Graph.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, Query, State};
use serde::Serialize;
use serde_json::{Value, json};

use crate::AppState;
use crate::error::{ApiError, ApiResult};
use crate::wikilink;

const HL_START: char = '\u{1}';
const HL_END: char = '\u{2}';

#[derive(Serialize)]
pub struct Hit {
    id: String,
    title: String,
    snippet: String,
}

/// Baut eine sichere FTS5-Query: jedes Wort wird als Phrase mit Präfix-Stern gequotet.
pub fn fts_query(q: &str) -> Option<String> {
    let parts: Vec<String> = q
        .split_whitespace()
        .filter(|t| t.chars().any(char::is_alphanumeric))
        .take(16)
        .map(|t| format!("\"{}\"*", t.replace('"', "\"\"")))
        .collect();
    if parts.is_empty() { None } else { Some(parts.join(" ")) }
}

pub async fn search(
    State(st): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> ApiResult<Json<Value>> {
    let q = params.get("q").map(String::as_str).unwrap_or("");
    let limit = params.get("limit").and_then(|l| l.parse::<i64>().ok()).unwrap_or(20).clamp(1, 100);
    let Some(fq) = fts_query(q) else {
        return Ok(Json(json!({ "results": [] })));
    };
    let results = st
        .db
        .read(move |c| {
            let run = || -> rusqlite::Result<Vec<Hit>> {
                let mut stmt = c.prepare_cached(
                    "SELECT p.id, p.title, snippet(pages_fts, 1, char(1), char(2), '…', 16) \
                     FROM pages_fts JOIN pages p ON p.rid = pages_fts.rowid \
                     WHERE pages_fts MATCH ?1 AND p.deleted_at IS NULL \
                     ORDER BY bm25(pages_fts, 10.0, 1.0) LIMIT ?2",
                )?;
                let rows = stmt.query_map(rusqlite::params![fq, limit], |r| {
                    Ok(Hit { id: r.get(0)?, title: r.get(1)?, snippet: r.get(2)? })
                })?;
                rows.collect()
            };
            match run() {
                Ok(v) => Ok(v),
                Err(e) => {
                    // Sollte dank Escaping nicht passieren – lieber leer als 500.
                    tracing::warn!(error = %e, query = %fq, "fts-query fehlgeschlagen");
                    Ok(Vec::new())
                }
            }
        })
        .await?;
    Ok(Json(json!({ "results": results })))
}

fn floor_char(s: &str, mut i: usize) -> usize {
    while !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_char(s: &str, mut i: usize) -> usize {
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i.min(s.len())
}

fn collapse_ws(s: &str, out: &mut String) {
    let mut ws = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            ws = true;
        } else {
            if ws && !out.is_empty() && !out.ends_with([' ', '…']) {
                out.push(' ');
            }
            ws = false;
            out.push(ch);
        }
    }
    if ws && !out.is_empty() {
        out.push(' ');
    }
}

/// Kontext um den ersten Wikilink auf `target_norm`, Link markiert mit \u0001…\u0002.
pub fn link_snippet(content: &str, target_norm: &str) -> String {
    const CTX: usize = 60;
    let Some(link) = wikilink::parse(content).into_iter().find(|l| wikilink::norm(l.target) == target_norm) else {
        return String::new();
    };
    let from = floor_char(content, link.start.saturating_sub(CTX));
    let to = ceil_char(content, link.end + CTX);
    let mut out = String::new();
    if from > 0 {
        out.push('…');
    }
    collapse_ws(&content[from..link.start], &mut out);
    out.push(HL_START);
    out.push_str(&content[link.start..link.end]);
    out.push(HL_END);
    collapse_ws(&content[link.end..to], &mut out);
    while out.ends_with(' ') {
        out.pop();
    }
    if to < content.len() {
        out.push('…');
    }
    out
}

pub async fn backlinks(State(st): State<AppState>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let hits = st
        .db
        .read(move |c| {
            let exists: bool =
                c.prepare_cached("SELECT EXISTS(SELECT 1 FROM pages WHERE id = ?1)")?.query_row([&id], |r| r.get(0))?;
            if !exists {
                return Err(ApiError::not_found());
            }
            let mut stmt = c.prepare_cached(
                "SELECT p.id, p.title, p.content, l.dst_title FROM links l JOIN pages p ON p.id = l.src \
                 WHERE l.dst = ?1 AND p.deleted_at IS NULL AND p.id != ?1 ORDER BY p.updated DESC",
            )?;
            let rows = stmt.query_map([&id], |r| {
                let content: String = r.get(2)?;
                let target: String = r.get(3)?;
                Ok(Hit { id: r.get(0)?, title: r.get(1)?, snippet: link_snippet(&content, &target) })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .await?;
    Ok(Json(json!({ "pages": hits })))
}

pub async fn graph(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let v = st
        .db
        .read(|c| {
            let mut nodes = Vec::new();
            let mut edges = Vec::new();
            {
                let mut stmt = c.prepare_cached(
                    "SELECT p.id, p.title, p.parent_id, \
                     (SELECT q.deleted_at IS NULL FROM pages q WHERE q.id = p.parent_id) \
                     FROM pages p WHERE p.deleted_at IS NULL",
                )?;
                let mut rows = stmt.query([])?;
                while let Some(r) = rows.next()? {
                    let id: String = r.get(0)?;
                    let parent: Option<String> = r.get(2)?;
                    let parent_alive: Option<bool> = r.get(3)?;
                    if let (Some(p), Some(true)) = (&parent, parent_alive) {
                        edges.push(json!({ "src": p, "dst": id, "kind": "child" }));
                    }
                    nodes.push(json!({ "id": id, "title": r.get::<_, String>(1)?, "parentId": parent }));
                }
            }
            {
                let mut stmt = c.prepare_cached(
                    "SELECT DISTINCT l.src, l.dst FROM links l \
                     JOIN pages s ON s.id = l.src AND s.deleted_at IS NULL \
                     JOIN pages d ON d.id = l.dst AND d.deleted_at IS NULL \
                     WHERE l.src != l.dst",
                )?;
                let mut rows = stmt.query([])?;
                while let Some(r) = rows.next()? {
                    edges.push(json!({ "src": r.get::<_, String>(0)?, "dst": r.get::<_, String>(1)?, "kind": "link" }));
                }
            }
            Ok(json!({ "nodes": nodes, "edges": edges }))
        })
        .await?;
    Ok(Json(v))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_escaping() {
        assert_eq!(fts_query("  "), None);
        assert_eq!(fts_query("\"* ( ) - :"), None);
        assert_eq!(fts_query("foo"), Some("\"foo\"*".into()));
        assert_eq!(fts_query("a\"b NEAR(x"), Some("\"a\"\"b\"* \"NEAR(x\"*".into()));
    }

    #[test]
    fn snippet_marks_link() {
        let s = link_snippet("Hallo  \n Welt [[Ziel|x]] und mehr", "ziel");
        assert_eq!(s, "Hallo Welt \u{1}[[Ziel|x]]\u{2} und mehr");
        let long = format!("{}[[ä]]{}", "ö".repeat(100), "ü".repeat(100));
        let s = link_snippet(&long, "ä");
        assert!(s.starts_with('…') && s.ends_with('…') && s.contains("\u{1}[[ä]]\u{2}"));
    }
}
