//! MCP (Model Context Protocol) unter `POST /mcp` – JSON-RPC 2.0 über Streamable HTTP,
//! zustandslos (keine Session-ID). Auth ausschließlich per `Authorization: Bearer kd_…`.

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use rusqlite::OptionalExtension;
use serde_json::{Value, json};

use crate::AppState;
use crate::acl;
use crate::auth::{AuthUser, Scope, bearer_user};
use crate::error::{ApiError, ApiResult};
use crate::model::{load_page_for, newest_accessible_by_title};
use crate::pages::{CreateReq, MoveReq, UpdateReq};
use crate::{pages, search};

/// Unterstützte Protokollversionen; alles andere bekommt die neueste eigene.
const SUPPORTED_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26"];
const LATEST_VERSION: &str = "2025-06-18";

const INSTRUCTIONS: &str = "\
knowdock ist eine Markdown-Notizen-App mit einem Seitenbaum.

- Jede Seite hat eine `id` (UUID), einen `title` und `content` (Markdown). Der Titel steht \
nicht im Markdown, sondern ist ein eigenes Feld.
- Seiten sind beliebig tief verschachtelt (`parentId`). `list_pages` ohne `parentId` liefert \
die obersten Seiten, mit `parentId` die direkten Kinder.
- Verlinkt wird mit Wikilinks: `[[Titel]]` oder `[[Titel|Anzeigetext]]`. Der Zieltitel wird \
case-insensitive aufgelöst; `get_backlinks` zeigt, welche Seiten auf eine Seite verlinken.
- Bilder werden als `![alt](/api/assets/<id>)` eingebettet.
- Suche: `search_pages` durchsucht Titel und Inhalt (Präfixsuche, mehrere Wörter = UND).
- Neue Seiten legst du mit `create_page` an (optional unter einer Elternseite), änderst sie \
mit `update_page` (ohne Revisionsprüfung – die letzte Änderung gewinnt) und verschiebst sie \
mit `move_page`. `delete_page` legt die Seite in den Papierkorb.";

// ---------------------------------------------------------------------------
// Tool-Definitionen
// ---------------------------------------------------------------------------

fn tool(name: &str, description: &str, schema: Value) -> Value {
    json!({ "name": name, "description": description, "inputSchema": schema })
}

fn schema(properties: Value, required: &[&str]) -> Value {
    json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false })
}

fn read_tools() -> Vec<Value> {
    vec![
        tool(
            "search_pages",
            "Volltextsuche über Titel und Inhalt aller Seiten, auf die du Zugriff hast. \
             Mehrere Wörter werden mit UND verknüpft, jedes Wort wird als Präfix gesucht \
             (z. B. findet \"notiz\" auch \"Notizen\"). Liefert id, Titel und einen Textausschnitt.",
            schema(
                json!({
                    "query": { "type": "string", "description": "Suchbegriff(e), Leerzeichen getrennt" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Max. Treffer (Standard 20)" }
                }),
                &["query"],
            ),
        ),
        tool(
            "list_pages",
            "Listet Seiten im Seitenbaum auf: ohne `parentId` die obersten Seiten (Wurzeln), \
             mit `parentId` die direkten Unterseiten. Liefert je Seite id, Titel und ob sie \
             Unterseiten hat (`hasChildren`). Nutze das, um dich im Baum zu orientieren.",
            schema(
                json!({ "parentId": { "type": "string", "description": "ID der Elternseite; weglassen = oberste Ebene" } }),
                &[],
            ),
        ),
        tool(
            "get_page",
            "Liest eine Seite: liefert Markdown mit Titel, id und Breadcrumb-Pfad. \
             Die Seite wird über `id` oder – falls keine id bekannt ist – über den exakten \
             `title` (case-insensitive) gefunden.",
            schema(
                json!({
                    "id": { "type": "string", "description": "ID der Seite" },
                    "title": { "type": "string", "description": "Exakter Titel der Seite (Alternative zu id)" }
                }),
                &[],
            ),
        ),
        tool(
            "get_backlinks",
            "Liefert alle Seiten, die per [[Wikilink]] auf die angegebene Seite verlinken \
             (id, Titel, Textausschnitt um den Link).",
            schema(json!({ "id": { "type": "string", "description": "ID der Zielseite" } }), &["id"]),
        ),
    ]
}

fn write_tools() -> Vec<Value> {
    vec![
        tool(
            "create_page",
            "Legt eine neue Seite an. Ohne `parentId` entsteht eine Seite auf oberster Ebene, \
             sonst eine Unterseite. `content` ist Markdown (ohne Titel – der Titel ist ein eigenes Feld).",
            schema(
                json!({
                    "title": { "type": "string", "description": "Titel der Seite" },
                    "content": { "type": "string", "description": "Markdown-Inhalt (optional)" },
                    "parentId": { "type": "string", "description": "ID der Elternseite (optional)" }
                }),
                &["title"],
            ),
        ),
        tool(
            "update_page",
            "Ändert Titel und/oder Inhalt einer Seite. Es gibt keine Revisionsprüfung: \
             Die letzte Änderung gewinnt (kein Merge). `mode` steuert, wie `content` angewendet \
             wird: `replace` (Standard) ersetzt den Inhalt, `append` hängt ihn an, `prepend` \
             stellt ihn voran.",
            schema(
                json!({
                    "id": { "type": "string", "description": "ID der Seite" },
                    "title": { "type": "string", "description": "Neuer Titel (optional)" },
                    "content": { "type": "string", "description": "Neuer Inhalt bzw. anzuhängender Text (optional)" },
                    "mode": { "type": "string", "enum": ["replace", "append", "prepend"], "description": "Standard: replace" }
                }),
                &["id"],
            ),
        ),
        tool(
            "move_page",
            "Verschiebt eine Seite unter eine andere Elternseite (`parentId`, `null` = oberste \
             Ebene). Mit `afterId` wird die Seite direkt hinter diesem Geschwister einsortiert, \
             sonst ans Ende.",
            schema(
                json!({
                    "id": { "type": "string", "description": "ID der zu verschiebenden Seite" },
                    "parentId": { "type": ["string", "null"], "description": "Neue Elternseite oder null" },
                    "afterId": { "type": "string", "description": "Geschwister, hinter dem eingefügt wird (optional)" }
                }),
                &["id", "parentId"],
            ),
        ),
        tool(
            "delete_page",
            "Legt eine Seite samt Unterseiten in den Papierkorb (wiederherstellbar).",
            schema(json!({ "id": { "type": "string", "description": "ID der Seite" } }), &["id"]),
        ),
    ]
}

fn tools_for(scope: Scope) -> Vec<Value> {
    let mut tools = read_tools();
    if scope == Scope::Write {
        tools.extend(write_tools());
    }
    tools
}

const WRITE_TOOLS: &[&str] = &["create_page", "update_page", "move_page", "delete_page"];

/// Antwort, wenn ein Schreibtool mit einem reinen Lese-Token aufgerufen wird. Bewusst ein
/// normales Tool-Ergebnis (`isError: true`) statt HTTP 403 – MCP-Clients zeigen Tool-Ergebnisse
/// deutlich besser an als HTTP-Fehler.
const SCOPE_TEXT: &str = "Dieses Token hat nur Leserechte: Schreibende Tools (create_page, update_page, \
     move_page, delete_page) stehen damit nicht zur Verfügung. Bitte ein API-Token mit Scope \"write\" \
     verwenden.";

// ---------------------------------------------------------------------------
// Fehler
// ---------------------------------------------------------------------------

enum ToolErr {
    /// JSON-RPC-Fehler (Protokoll)
    Rpc { code: i64, message: String },
    /// Tool-Fehler → `isError: true`
    Tool(String),
    /// Token hat nur Leserechte → `isError: true` mit Hinweistext (kein HTTP-Fehler)
    Scope,
}

impl From<ApiError> for ToolErr {
    fn from(e: ApiError) -> Self {
        ToolErr::Tool(e.message)
    }
}

fn rpc_invalid_params(msg: impl Into<String>) -> ToolErr {
    ToolErr::Rpc { code: -32602, message: msg.into() }
}

fn arg_str(args: &Value, key: &str) -> Result<String, ToolErr> {
    match args.get(key) {
        Some(Value::String(s)) => Ok(s.clone()),
        Some(_) => Err(rpc_invalid_params(format!("Parameter '{key}' muss ein String sein"))),
        None => Err(rpc_invalid_params(format!("Parameter '{key}' fehlt"))),
    }
}

fn arg_opt_str(args: &Value, key: &str) -> Result<Option<String>, ToolErr> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(rpc_invalid_params(format!("Parameter '{key}' muss ein String sein"))),
    }
}

fn json_text(v: &Value) -> String {
    v.to_string()
}

fn strip_marks(s: &str) -> String {
    s.chars().filter(|c| *c != '\u{1}' && *c != '\u{2}').collect()
}

// ---------------------------------------------------------------------------
// Tool-Ausführung
// ---------------------------------------------------------------------------

async fn call_tool(st: &AppState, auth: &AuthUser, name: &str, args: &Value) -> Result<String, ToolErr> {
    if WRITE_TOOLS.contains(&name) && auth.scope != Scope::Write {
        return Err(ToolErr::Scope);
    }
    let uid = auth.id.clone();
    match name {
        "search_pages" => {
            let query = arg_str(args, "query")?;
            let limit = match args.get("limit") {
                None | Some(Value::Null) => 20,
                Some(v) => v.as_i64().ok_or_else(|| rpc_invalid_params("Parameter 'limit' muss eine Zahl sein"))?.clamp(1, 100),
            };
            let hits = st.db.read(move |c| search::search_in(c, &uid, &query, limit)).await?;
            let out: Vec<Value> = hits
                .into_iter()
                .map(|h| json!({ "id": h.id, "title": h.title, "snippet": strip_marks(&h.snippet) }))
                .collect();
            Ok(json_text(&json!({ "results": out })))
        }
        "list_pages" => {
            let parent = arg_opt_str(args, "parentId")?;
            let parent_for_db = parent.clone();
            let (pages, roots) = st
                .db
                .read(move |c| {
                    if let Some(p) = &parent_for_db {
                        acl::role_or_404(c, &uid, p)?;
                    }
                    pages::tree_in(c, &uid)
                })
                .await?;
            let mut out: Vec<Value> = pages
                .iter()
                .filter(|p| p.parent_id == parent)
                .map(|p| json!({ "id": p.id, "title": p.title, "hasChildren": p.has_children }))
                .collect();
            if parent.is_none() {
                // Reihenfolge: eigene Wurzeln zuerst, dann geteilte Teilbäume.
                let shared: Vec<String> = roots.iter().filter_map(|r| r["id"].as_str().map(str::to_owned)).collect();
                out.sort_by_key(|p| {
                    let id = p["id"].as_str().unwrap_or_default();
                    shared.iter().position(|s| s == id).map_or(0, |i| 1 + i)
                });
            }
            Ok(json_text(&Value::Array(out)))
        }
        "get_page" => {
            let id = arg_opt_str(args, "id")?;
            let title = arg_opt_str(args, "title")?;
            if id.is_none() && title.is_none() {
                return Err(rpc_invalid_params("Parameter 'id' oder 'title' muss angegeben werden"));
            }
            let text = st
                .db
                .read(move |c| -> ApiResult<String> {
                    let page_id = match (&id, &title) {
                        (Some(i), _) => i.clone(),
                        (None, Some(t)) => newest_accessible_by_title(c, &uid, &crate::wikilink::norm(t))?
                            .ok_or_else(ApiError::not_found)?,
                        (None, None) => return Err(ApiError::not_found()),
                    };
                    let page = load_page_for(c, &uid, &page_id, true)?.ok_or_else(ApiError::not_found)?;
                    let path = breadcrumb(c, &uid, &page.meta.id)?;
                    Ok(format!(
                        "---\nid: {}\ntitle: {}\npath: {}\nrev: {}\nrole: {}\n---\n\n{}",
                        page.meta.id,
                        page.meta.title,
                        path,
                        page.meta.rev,
                        page.meta.role.as_str(),
                        page.content
                    ))
                })
                .await?;
            Ok(text)
        }
        "get_backlinks" => {
            let id = arg_str(args, "id")?;
            let hits = st.db.read(move |c| search::backlinks_in(c, &uid, &id)).await?;
            let out: Vec<Value> = hits
                .into_iter()
                .map(|h| json!({ "id": h.id, "title": h.title, "snippet": strip_marks(&h.snippet) }))
                .collect();
            Ok(json_text(&json!({ "pages": out })))
        }
        "create_page" => {
            let title = arg_str(args, "title")?;
            let content = arg_opt_str(args, "content")?;
            let parent_id = arg_opt_str(args, "parentId")?;
            let auth2 = auth.clone();
            let (page, changes) = st
                .db
                .write(move |c| {
                    pages::create_in(
                        c,
                        &auth2,
                        CreateReq { parent_id, title: Some(title), content, after_id: None, icon: None },
                    )
                })
                .await?;
            st.events.emit(&changes, None);
            Ok(json_text(&json!({
                "id": page.meta.id,
                "title": page.meta.title,
                "parentId": page.meta.parent_id,
            })))
        }
        "update_page" => {
            let id = arg_str(args, "id")?;
            let title = arg_opt_str(args, "title")?;
            let content = arg_opt_str(args, "content")?;
            let mode = arg_opt_str(args, "mode")?.unwrap_or_else(|| "replace".into());
            if !matches!(mode.as_str(), "replace" | "append" | "prepend") {
                return Err(rpc_invalid_params("Parameter 'mode' muss replace, append oder prepend sein"));
            }
            let auth2 = auth.clone();
            let (page, changes) = st
                .db
                .write(move |c| {
                    let cur = load_page_for(c, &auth2.id, &id, true)?.ok_or_else(ApiError::not_found)?;
                    let content = match (&content, mode.as_str()) {
                        (None, _) => None,
                        (Some(new), "append") => Some(format!("{}{}", cur.content, new)),
                        (Some(new), "prepend") => Some(format!("{}{}", new, cur.content)),
                        (Some(new), _) => Some(new.clone()),
                    };
                    if title.is_none() && content.is_none() {
                        return Err(ApiError::bad_request("nothing_to_do", "Weder title noch content angegeben"));
                    }
                    pages::update_in(c, &auth2, &id, UpdateReq { rev: cur.meta.rev, title, content, icon: None })
                })
                .await?;
            st.events.emit(&changes, None);
            Ok(json_text(&json!({ "id": page.meta.id, "title": page.meta.title, "rev": page.meta.rev })))
        }
        "move_page" => {
            let id = arg_str(args, "id")?;
            // `parentId` ist laut Schema Pflicht (null = oberste Ebene) – fehlt es, ist das ein
            // Parameterfehler und kein stilles Verschieben auf die Wurzelebene.
            let parent_id = match args.get("parentId") {
                None => return Err(rpc_invalid_params("Parameter 'parentId' fehlt (null = oberste Ebene)")),
                Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.clone()),
                Some(_) => return Err(rpc_invalid_params("Parameter 'parentId' muss ein String oder null sein")),
            };
            let after_id = arg_opt_str(args, "afterId")?;
            let auth2 = auth.clone();
            let (meta, changes) = st
                .db
                .write(move |c| pages::move_in(c, &auth2, &id, MoveReq { parent_id, before_id: None, after_id }))
                .await?;
            st.events.emit(&changes, None);
            Ok(json_text(&json!({ "id": meta.id, "parentId": meta.parent_id })))
        }
        "delete_page" => {
            let id = arg_str(args, "id")?;
            let (id2, auth2) = (id.clone(), auth.clone());
            let changes = st.db.write(move |c| pages::delete_in(c, &auth2, &id2)).await?;
            st.events.emit(&changes, None);
            Ok(json_text(&json!({ "deleted": id, "note": "Seite liegt im Papierkorb" })))
        }
        _ => Err(ToolErr::Rpc { code: -32602, message: format!("Unbekanntes Tool: {name}") }),
    }
}

/// Breadcrumb-Pfad einer Seite (nur über zugängliche Vorfahren).
fn breadcrumb(c: &rusqlite::Connection, user_id: &str, page_id: &str) -> ApiResult<String> {
    let mut parts = Vec::new();
    let mut cur = Some(page_id.to_owned());
    for _ in 0..1000 {
        let Some(id) = cur else { break };
        let row: Option<(String, Option<String>)> = c
            .prepare_cached("SELECT title, parent_id FROM pages WHERE id = ?1")?
            .query_row([&id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let Some((title, parent)) = row else { break };
        parts.push(if title.is_empty() { "Ohne Titel".to_owned() } else { title });
        cur = match parent {
            Some(p) if acl::effective_role(c, user_id, &p)?.is_some() => Some(p),
            _ => None,
        };
    }
    parts.reverse();
    Ok(if parts.is_empty() { "Ohne Titel".into() } else { parts.join(" / ") })
}

// ---------------------------------------------------------------------------
// JSON-RPC
// ---------------------------------------------------------------------------

fn negotiate(requested: Option<&str>) -> &'static str {
    match requested {
        Some(v) if SUPPORTED_VERSIONS.contains(&v) => SUPPORTED_VERSIONS
            .iter()
            .find(|s| **s == v)
            .copied()
            .unwrap_or(LATEST_VERSION),
        _ => LATEST_VERSION,
    }
}

fn rpc_result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

fn tool_result(text: String, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": is_error })
}

/// Verarbeitet einen einzelnen JSON-RPC-Request. `None` = Notification (keine Antwort).
async fn dispatch(st: &AppState, auth: &AuthUser, req: &Value) -> Option<Value> {
    let id = req.get("id").cloned();
    let Some(method) = req.get("method").and_then(Value::as_str) else {
        return id.map(|id| rpc_error(id, -32600, "Invalid Request: 'method' fehlt"));
    };
    let params = req.get("params").cloned().unwrap_or(Value::Object(Default::default()));
    // Notifications (ohne id) nie beantworten.
    let id = id?;

    Some(match method {
        "initialize" => {
            let requested = params.get("protocolVersion").and_then(Value::as_str);
            rpc_result(
                id,
                json!({
                    "protocolVersion": negotiate(requested),
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "knowdock", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": INSTRUCTIONS,
                }),
            )
        }
        "ping" => rpc_result(id, json!({})),
        "notifications/initialized" | "initialized" => rpc_result(id, json!({})),
        "tools/list" => rpc_result(id, json!({ "tools": tools_for(auth.scope) })),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return Some(rpc_error(id, -32602, "Parameter 'name' fehlt"));
            };
            let args = match params.get("arguments") {
                None | Some(Value::Null) => json!({}),
                Some(v @ Value::Object(_)) => v.clone(),
                Some(_) => return Some(rpc_error(id, -32602, "Parameter 'arguments' muss ein Objekt sein")),
            };
            match call_tool(st, auth, name, &args).await {
                Ok(text) => rpc_result(id, tool_result(text, false)),
                Err(ToolErr::Tool(msg)) => rpc_result(id, tool_result(msg, true)),
                Err(ToolErr::Rpc { code, message }) => rpc_error(id, code, message),
                // Kein HTTP-Fehler: MCP-Clients zeigen Tool-Ergebnisse besser an als HTTP-Fehler.
                Err(ToolErr::Scope) => rpc_result(id, tool_result(SCOPE_TEXT.to_string(), true)),
            }
        }
        other => rpc_error(id, -32601, format!("Method not found: {other}")),
    })
}

fn check_origin(headers: &HeaderMap) -> ApiResult<()> {
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else { return Ok(()) };
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return Err(ApiError::forbidden("forbidden", "Host-Header fehlt"));
    };
    let origin_host = origin.split_once("://").map(|(_, rest)| rest).unwrap_or(origin).trim_end_matches('/');
    if !origin_host.eq_ignore_ascii_case(host.trim()) {
        return Err(ApiError::forbidden("forbidden", "Origin stimmt nicht mit dem Host überein"));
    }
    Ok(())
}

fn json_response(status: StatusCode, body: Option<Value>) -> Response {
    match body {
        Some(v) => (status, [(header::CONTENT_TYPE, "application/json")], v.to_string()).into_response(),
        None => status.into_response(),
    }
}

/// `POST /mcp`
pub async fn handle(State(st): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    if let Err(e) = check_origin(&headers) {
        return e.into_response();
    }
    let auth = match bearer_user(&st, &headers).await {
        Ok(u) => u,
        Err(e) => return e.into_response(),
    };
    let req: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return json_response(StatusCode::OK, Some(rpc_error(Value::Null, -32700, "Parse error"))),
    };
    match req {
        Value::Array(items) => {
            if items.is_empty() {
                return json_response(StatusCode::OK, Some(rpc_error(Value::Null, -32600, "Invalid Request")));
            }
            let mut out = Vec::new();
            for item in &items {
                if let Some(resp) = dispatch(&st, &auth, item).await {
                    out.push(resp);
                }
            }
            if out.is_empty() {
                json_response(StatusCode::ACCEPTED, None)
            } else {
                json_response(StatusCode::OK, Some(Value::Array(out)))
            }
        }
        Value::Object(_) => match dispatch(&st, &auth, &req).await {
            Some(resp) => json_response(StatusCode::OK, Some(resp)),
            None => json_response(StatusCode::ACCEPTED, None),
        },
        _ => json_response(StatusCode::OK, Some(rpc_error(Value::Null, -32600, "Invalid Request"))),
    }
}

/// `GET /mcp` und `DELETE /mcp`: zustandslos → keine SSE-Verbindung, keine Session.
pub async fn method_not_allowed() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST")],
        json!({ "error": "method_not_allowed", "message": "Nur POST /mcp wird unterstützt" }).to_string(),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_negotiation() {
        assert_eq!(negotiate(Some("2025-06-18")), "2025-06-18");
        assert_eq!(negotiate(Some("2025-03-26")), "2025-03-26");
        assert_eq!(negotiate(Some("2024-11-05")), LATEST_VERSION);
        assert_eq!(negotiate(None), LATEST_VERSION);
    }

    #[test]
    fn tool_schemas_are_valid() {
        for scope in [Scope::Read, Scope::Write] {
            let tools = tools_for(scope);
            let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
            assert!(names.contains(&"search_pages") && names.contains(&"get_page"));
            assert_eq!(names.contains(&"create_page"), scope == Scope::Write);
            for t in &tools {
                assert!(t["description"].as_str().is_some_and(|d| d.len() > 40), "{t}");
                assert_eq!(t["inputSchema"]["type"], "object");
                assert!(t["inputSchema"]["properties"].is_object());
                assert!(t["inputSchema"]["required"].is_array());
            }
        }
        assert_eq!(tools_for(Scope::Write).len(), 8);
        assert_eq!(tools_for(Scope::Read).len(), 4);
    }

    #[test]
    fn strip_highlight_marks() {
        assert_eq!(strip_marks("a\u{1}b\u{2}c"), "abc");
    }
}
