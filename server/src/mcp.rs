//! MCP (Model Context Protocol) at `POST /mcp` – JSON-RPC 2.0 over Streamable HTTP,
//! stateless (no session ID). Auth exclusively via `Authorization: Bearer kd_…`.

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

/// Supported protocol versions; anything else gets our newest one.
const SUPPORTED_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26"];
const LATEST_VERSION: &str = "2025-06-18";

const INSTRUCTIONS: &str = "\
knowdock is a Markdown notes app with a page tree.

- Every page has an `id` (UUID), a `title` and `content` (Markdown). The title is not part \
of the Markdown but a separate field.
- Pages can be nested arbitrarily deep (`parentId`). `list_pages` without `parentId` returns \
the top-level pages, with `parentId` the direct children.
- Links use wikilinks: `[[Title]]` or `[[Title|Display text]]`. The target title is \
resolved case-insensitively; `get_backlinks` shows which pages link to a page.
- Images are embedded as `![alt](/api/assets/<id>)`.
- Search: `search_pages` searches title and content (prefix search, multiple words = AND).
- Create new pages with `create_page` (optionally under a parent page), change them \
with `update_page` (no revision check – the last change wins) and move them \
with `move_page`. `delete_page` moves the page to the trash.";

// ---------------------------------------------------------------------------
// Tool definitions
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
            "Full-text search over title and content of all pages you have access to. \
             Multiple words are combined with AND, each word is searched as a prefix \
             (e.g. \"note\" also finds \"notes\"). Returns id, title and a text snippet.",
            schema(
                json!({
                    "query": { "type": "string", "description": "Search term(s), separated by spaces" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Max. results (default 20)" }
                }),
                &["query"],
            ),
        ),
        tool(
            "list_pages",
            "Lists pages in the page tree: without `parentId` the top-level pages (roots), \
             with `parentId` the direct subpages. Returns id, title and whether it has \
             subpages (`hasChildren`) for each page. Use this to find your way around the tree.",
            schema(
                json!({ "parentId": { "type": "string", "description": "ID of the parent page; omit = top level" } }),
                &[],
            ),
        ),
        tool(
            "get_page",
            "Reads a page: returns Markdown with title, id and breadcrumb path. \
             The page is found by `id` or – if no id is known – by the exact \
             `title` (case-insensitive).",
            schema(
                json!({
                    "id": { "type": "string", "description": "ID of the page" },
                    "title": { "type": "string", "description": "Exact title of the page (alternative to id)" }
                }),
                &[],
            ),
        ),
        tool(
            "get_backlinks",
            "Returns all pages that link to the given page via [[Wikilink]] \
             (id, title, text snippet around the link).",
            schema(json!({ "id": { "type": "string", "description": "ID of the target page" } }), &["id"]),
        ),
    ]
}

fn write_tools() -> Vec<Value> {
    vec![
        tool(
            "create_page",
            "Creates a new page. Without `parentId` a top-level page is created, \
             otherwise a subpage. `content` is Markdown (without title – the title is a separate field).",
            schema(
                json!({
                    "title": { "type": "string", "description": "Title of the page" },
                    "content": { "type": "string", "description": "Markdown content (optional)" },
                    "parentId": { "type": "string", "description": "ID of the parent page (optional)" }
                }),
                &["title"],
            ),
        ),
        tool(
            "update_page",
            "Changes the title and/or content of a page. There is no revision check: \
             the last change wins (no merge). `mode` controls how `content` is applied: \
             `replace` (default) replaces the content, `append` appends it, `prepend` \
             prepends it.",
            schema(
                json!({
                    "id": { "type": "string", "description": "ID of the page" },
                    "title": { "type": "string", "description": "New title (optional)" },
                    "content": { "type": "string", "description": "New content or text to append (optional)" },
                    "mode": { "type": "string", "enum": ["replace", "append", "prepend"], "description": "Default: replace" }
                }),
                &["id"],
            ),
        ),
        tool(
            "move_page",
            "Moves a page under another parent page (`parentId`, `null` = top \
             level). With `afterId` the page is placed directly after this sibling, \
             otherwise at the end.",
            schema(
                json!({
                    "id": { "type": "string", "description": "ID of the page to move" },
                    "parentId": { "type": ["string", "null"], "description": "New parent page or null" },
                    "afterId": { "type": "string", "description": "Sibling after which to insert (optional)" }
                }),
                &["id", "parentId"],
            ),
        ),
        tool(
            "delete_page",
            "Moves a page including its subpages to the trash (restorable).",
            schema(json!({ "id": { "type": "string", "description": "ID of the page" } }), &["id"]),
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

/// Response when a write tool is called with a read-only token. Deliberately a
/// normal tool result (`isError: true`) instead of HTTP 403 – MCP clients display tool results
/// much better than HTTP errors.
const SCOPE_TEXT: &str = "This token is read-only: write tools (create_page, update_page, \
     move_page, delete_page) are not available with it. Please use an API token with scope \"write\".";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

enum ToolErr {
    /// JSON-RPC error (protocol)
    Rpc { code: i64, message: String },
    /// Tool error → `isError: true`
    Tool(String),
    /// Token is read-only → `isError: true` with a note text (no HTTP error)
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
        Some(_) => Err(rpc_invalid_params(format!("Parameter '{key}' must be a string"))),
        None => Err(rpc_invalid_params(format!("Parameter '{key}' is missing"))),
    }
}

fn arg_opt_str(args: &Value, key: &str) -> Result<Option<String>, ToolErr> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(rpc_invalid_params(format!("Parameter '{key}' must be a string"))),
    }
}

fn json_text(v: &Value) -> String {
    v.to_string()
}

fn strip_marks(s: &str) -> String {
    s.chars().filter(|c| *c != '\u{1}' && *c != '\u{2}').collect()
}

// ---------------------------------------------------------------------------
// Tool execution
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
                Some(v) => v.as_i64().ok_or_else(|| rpc_invalid_params("Parameter 'limit' must be a number"))?.clamp(1, 100),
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
                // Order: own roots first, then shared subtrees.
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
                return Err(rpc_invalid_params("Parameter 'id' or 'title' must be given"));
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
                return Err(rpc_invalid_params("Parameter 'mode' must be replace, append or prepend"));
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
                        return Err(ApiError::bad_request("nothing_to_do", "Neither title nor content given"));
                    }
                    pages::update_in(c, &auth2, &id, UpdateReq { rev: cur.meta.rev, title, content, icon: None })
                })
                .await?;
            st.events.emit(&changes, None);
            Ok(json_text(&json!({ "id": page.meta.id, "title": page.meta.title, "rev": page.meta.rev })))
        }
        "move_page" => {
            let id = arg_str(args, "id")?;
            // `parentId` is required by the schema (null = top level) – if it is missing, that is a
            // parameter error and not a silent move to the root level.
            let parent_id = match args.get("parentId") {
                None => return Err(rpc_invalid_params("Parameter 'parentId' is missing (null = top level)")),
                Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.clone()),
                Some(_) => return Err(rpc_invalid_params("Parameter 'parentId' must be a string or null")),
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
            Ok(json_text(&json!({ "deleted": id, "note": "Page is in the trash" })))
        }
        _ => Err(ToolErr::Rpc { code: -32602, message: format!("Unknown tool: {name}") }),
    }
}

/// Breadcrumb path of a page (only via accessible ancestors).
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
        parts.push(if title.is_empty() { "Untitled".to_owned() } else { title });
        cur = match parent {
            Some(p) if acl::effective_role(c, user_id, &p)?.is_some() => Some(p),
            _ => None,
        };
    }
    parts.reverse();
    Ok(if parts.is_empty() { "Untitled".into() } else { parts.join(" / ") })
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

/// Processes a single JSON-RPC request. `None` = notification (no response).
async fn dispatch(st: &AppState, auth: &AuthUser, req: &Value) -> Option<Value> {
    let id = req.get("id").cloned();
    let Some(method) = req.get("method").and_then(Value::as_str) else {
        return id.map(|id| rpc_error(id, -32600, "Invalid Request: 'method' is missing"));
    };
    let params = req.get("params").cloned().unwrap_or(Value::Object(Default::default()));
    // Never answer notifications (without id).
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
                return Some(rpc_error(id, -32602, "Parameter 'name' is missing"));
            };
            let args = match params.get("arguments") {
                None | Some(Value::Null) => json!({}),
                Some(v @ Value::Object(_)) => v.clone(),
                Some(_) => return Some(rpc_error(id, -32602, "Parameter 'arguments' must be an object")),
            };
            match call_tool(st, auth, name, &args).await {
                Ok(text) => rpc_result(id, tool_result(text, false)),
                Err(ToolErr::Tool(msg)) => rpc_result(id, tool_result(msg, true)),
                Err(ToolErr::Rpc { code, message }) => rpc_error(id, code, message),
                // No HTTP error: MCP clients display tool results better than HTTP errors.
                Err(ToolErr::Scope) => rpc_result(id, tool_result(SCOPE_TEXT.to_string(), true)),
            }
        }
        other => rpc_error(id, -32601, format!("Method not found: {other}")),
    })
}

fn check_origin(headers: &HeaderMap) -> ApiResult<()> {
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else { return Ok(()) };
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return Err(ApiError::forbidden("forbidden", "Host header is missing"));
    };
    let origin_host = origin.split_once("://").map(|(_, rest)| rest).unwrap_or(origin).trim_end_matches('/');
    if !origin_host.eq_ignore_ascii_case(host.trim()) {
        return Err(ApiError::forbidden("forbidden", "Origin does not match the host"));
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

/// `GET /mcp` and `DELETE /mcp`: stateless → no SSE connection, no session.
pub async fn method_not_allowed() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST")],
        json!({ "error": "method_not_allowed", "message": "Only POST /mcp is supported" }).to_string(),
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
