//! Integration tests: MCP at `POST /mcp` (JSON-RPC 2.0, Streamable HTTP, stateless).

mod common;

use axum::body::Body;
use axum::http::{StatusCode, header};
use common::{app, id, mcp, rpc, tool_text};
use serde_json::{Value, json};
use tower::ServiceExt;

async fn token_for(a: &common::App, scope: &str) -> String {
    let r = a.call("POST", "/api/tokens", Some(json!({ "name": format!("mcp-{scope}"), "scope": scope }))).await;
    assert_eq!(r.status, StatusCode::CREATED, "{:?}", r.json());
    r.json()["token"].as_str().unwrap().to_string()
}

fn agent(a: &common::App, token: &str) -> common::App {
    let mut t = a.anon();
    t.token = Some(token.to_string());
    t
}

#[tokio::test]
async fn initialize_tools_and_full_flow() {
    let a = app().await;
    let t = agent(&a, &token_for(&a, "write").await);

    // initialize: version negotiation
    let r = mcp(&t, rpc(1, "initialize", json!({ "protocolVersion": "2025-06-18", "capabilities": {} }))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.headers[header::CONTENT_TYPE], "application/json");
    let res = r.json()["result"].clone();
    assert_eq!(res["protocolVersion"], "2025-06-18");
    assert_eq!(res["serverInfo"]["name"], "knowdock");
    assert!(res["capabilities"]["tools"].is_object());
    let instructions = res["instructions"].as_str().unwrap();
    assert!(instructions.contains("[[Title]]") && instructions.contains("Markdown") && instructions.contains("parentId"));

    let r = mcp(&t, rpc(2, "initialize", json!({ "protocolVersion": "2025-03-26" }))).await;
    assert_eq!(r.json()["result"]["protocolVersion"], "2025-03-26");
    let r = mcp(&t, rpc(3, "initialize", json!({ "protocolVersion": "2024-11-05" }))).await;
    assert_eq!(r.json()["result"]["protocolVersion"], "2025-06-18", "unknown version → our newest one");

    // notification → 202 without body
    let r = mcp(&t, json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await;
    assert_eq!(r.status, StatusCode::ACCEPTED);
    assert!(r.bytes.is_empty());

    // ping
    let r = mcp(&t, rpc(4, "ping", json!({}))).await;
    assert_eq!(r.json()["result"], json!({}));

    // tools/list (write)
    let r = mcp(&t, rpc(5, "tools/list", json!({}))).await;
    let tools = r.json()["result"]["tools"].as_array().unwrap().clone();
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    for n in ["search_pages", "list_pages", "get_page", "get_backlinks", "create_page", "update_page", "move_page", "delete_page"] {
        assert!(names.contains(&n), "{n} is missing");
    }
    for tool in &tools {
        assert_eq!(tool["inputSchema"]["type"], "object");
        assert!(tool["description"].as_str().unwrap().len() > 40);
    }

    // create_page
    let r = mcp(&t, rpc(6, "tools/call", json!({ "name": "create_page", "arguments": { "title": "Note", "content": "# Hello\n\nText with [[Target]]." } }))).await;
    let created: Value = serde_json::from_str(&tool_text(&r.json())).unwrap();
    let pid = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["title"], "Note");
    assert_eq!(r.json()["result"]["isError"], false);

    // list_pages
    let r = mcp(&t, rpc(7, "tools/call", json!({ "name": "list_pages", "arguments": {} }))).await;
    let list: Value = serde_json::from_str(&tool_text(&r.json())).unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["id"], pid.as_str());
    assert_eq!(list[0]["hasChildren"], false);

    // get_page (by id and by title)
    let r = mcp(&t, rpc(8, "tools/call", json!({ "name": "get_page", "arguments": { "id": pid } }))).await;
    let text = tool_text(&r.json());
    assert!(text.contains("id: ") && text.contains(&pid));
    assert!(text.contains("title: Note"));
    assert!(text.contains("path: Note"));
    assert!(text.contains("# Hello"));
    let r = mcp(&t, rpc(9, "tools/call", json!({ "name": "get_page", "arguments": { "title": "note" } }))).await;
    assert!(tool_text(&r.json()).contains("# Hello"));

    // update_page: replace / append / prepend
    let r = mcp(&t, rpc(10, "tools/call", json!({ "name": "update_page", "arguments": { "id": pid, "content": "new", "mode": "replace" } }))).await;
    assert_eq!(r.json()["result"]["isError"], false);
    let r = mcp(&t, rpc(11, "tools/call", json!({ "name": "update_page", "arguments": { "id": pid, "content": " back", "mode": "append" } }))).await;
    assert_eq!(r.json()["result"]["isError"], false);
    let r = mcp(&t, rpc(12, "tools/call", json!({ "name": "update_page", "arguments": { "id": pid, "content": "front ", "mode": "prepend", "title": "Note 2" } }))).await;
    assert_eq!(r.json()["result"]["isError"], false);
    let page = a.call("GET", &format!("/api/pages/{pid}"), None).await.json();
    assert_eq!(page["content"], "front new back");
    assert_eq!(page["title"], "Note 2");

    // search_pages
    let r = mcp(&t, rpc(13, "tools/call", json!({ "name": "search_pages", "arguments": { "query": "front" } }))).await;
    let hits: Value = serde_json::from_str(&tool_text(&r.json())).unwrap();
    assert_eq!(hits["results"].as_array().unwrap().len(), 1);
    assert_eq!(hits["results"][0]["id"], pid.as_str());

    // get_backlinks: the link to the still missing page "Target" stays unresolved
    let r = mcp(&t, rpc(14, "tools/call", json!({ "name": "get_backlinks", "arguments": { "id": pid } }))).await;
    let bl: Value = serde_json::from_str(&tool_text(&r.json())).unwrap();
    assert!(bl["pages"].as_array().unwrap().is_empty());

    // move_page + delete_page
    let child = mcp(&t, rpc(15, "tools/call", json!({ "name": "create_page", "arguments": { "title": "Child" } }))).await;
    let cid = serde_json::from_str::<Value>(&tool_text(&child.json())).unwrap()["id"].as_str().unwrap().to_string();
    let r = mcp(&t, rpc(16, "tools/call", json!({ "name": "move_page", "arguments": { "id": cid, "parentId": pid } }))).await;
    assert_eq!(r.json()["result"]["isError"], false);
    let r = mcp(&t, rpc(17, "tools/call", json!({ "name": "list_pages", "arguments": { "parentId": pid } }))).await;
    let kids: Value = serde_json::from_str(&tool_text(&r.json())).unwrap();
    assert_eq!(kids.as_array().unwrap().len(), 1);
    assert_eq!(kids[0]["id"], cid.as_str());

    let r = mcp(&t, rpc(18, "tools/call", json!({ "name": "delete_page", "arguments": { "id": cid } }))).await;
    assert_eq!(r.json()["result"]["isError"], false);
    assert_eq!(a.call("GET", &format!("/api/pages/{cid}"), None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(a.call("GET", "/api/trash", None).await.json()["pages"].as_array().unwrap().len(), 1);

    // errors: unknown tool, missing parameters, unknown page
    let r = mcp(&t, rpc(19, "tools/call", json!({ "name": "nonexistent", "arguments": {} }))).await;
    assert_eq!(r.json()["error"]["code"], -32602);
    let r = mcp(&t, rpc(20, "tools/call", json!({ "name": "create_page", "arguments": {} }))).await;
    assert_eq!(r.json()["error"]["code"], -32602);
    // move_page without parentId is a parameter error (no silent move to the root)
    let r = mcp(&t, rpc(23, "tools/call", json!({ "name": "move_page", "arguments": { "id": pid } }))).await;
    assert_eq!(r.json()["error"]["code"], -32602);
    let r = mcp(&t, rpc(21, "tools/call", json!({ "name": "get_page", "arguments": { "id": "nonexistent" } }))).await;
    assert_eq!(r.json()["result"]["isError"], true);
    let r = mcp(&t, rpc(22, "nonexistent", json!({}))).await;
    assert_eq!(r.json()["error"]["code"], -32601);
}

#[tokio::test]
async fn read_token_has_no_write_tools() {
    let a = app().await;
    let t = agent(&a, &token_for(&a, "read").await);
    let r = mcp(&t, rpc(1, "tools/list", json!({}))).await;
    let tools = r.json()["result"]["tools"].as_array().unwrap().clone();
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["search_pages", "list_pages", "get_page", "get_backlinks"]);

    // write tool → normal result with isError (no HTTP error)
    let r = mcp(&t, rpc(2, "tools/call", json!({ "name": "create_page", "arguments": { "title": "x" } }))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["result"]["isError"], true);
    let text = tool_text(&r.json());
    assert!(text.contains("read-only"), "{text}");
    assert!(text.contains("write"), "{text}");
    assert!(r.json().get("error").is_none(), "no JSON-RPC error");
    // nothing was created
    assert!(t.tree().await.is_empty());
}

#[tokio::test]
async fn auth_and_transport_rules() {
    let a = app().await;
    // without bearer: 401 – even with a valid cookie session
    let r = mcp(&a, rpc(1, "ping", json!({}))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    let t = agent(&a, &token_for(&a, "read").await);
    assert_eq!(mcp(&t, rpc(1, "ping", json!({}))).await.status, StatusCode::OK);

    // GET/DELETE /mcp → 405
    for method in ["GET", "DELETE"] {
        let req = t.req(method, "/mcp").body(Body::empty()).unwrap();
        let r = t.send(req).await;
        assert_eq!(r.status, StatusCode::METHOD_NOT_ALLOWED, "{method}");
        assert_eq!(r.headers[header::ALLOW], "POST");
    }

    // origin must match the host
    let req = t
        .req("POST", "/mcp")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::HOST, "notes.example.com")
        .header(header::ORIGIN, "https://evil.example.com")
        .body(Body::from(rpc(1, "ping", json!({})).to_string()))
        .unwrap();
    assert_eq!(t.send(req).await.status, StatusCode::FORBIDDEN);
    let req = t
        .req("POST", "/mcp")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::HOST, "notes.example.com")
        .header(header::ORIGIN, "https://notes.example.com")
        .body(Body::from(rpc(1, "ping", json!({})).to_string()))
        .unwrap();
    assert_eq!(t.send(req).await.status, StatusCode::OK);

    // broken JSON → parse error
    let req = t
        .req("POST", "/mcp")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::HOST, "localhost:8080")
        .body(Body::from("{kaputt"))
        .unwrap();
    let r = t.send(req).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["error"]["code"], -32700);

    // Batch
    let r = mcp(&t, json!([rpc(1, "ping", json!({})), { "jsonrpc": "2.0", "method": "notifications/initialized" }])).await;
    assert_eq!(r.status, StatusCode::OK);
    let arr = r.json();
    assert_eq!(arr.as_array().unwrap().len(), 1);
    assert_eq!(arr[0]["id"], 1);
}

#[tokio::test]
async fn mcp_respects_access_control() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let pa = id(&a.create(json!({ "title": "Secret", "content": "only A" })).await);
    let pb = id(&b.create(json!({ "title": "B page", "content": "only B" })).await);
    let t = agent(&a, &token_for(&a, "write").await);

    // foreign page: tool error instead of data leak
    let r = mcp(&t, rpc(1, "tools/call", json!({ "name": "get_page", "arguments": { "id": pb } }))).await;
    assert_eq!(r.json()["result"]["isError"], true);
    let r = mcp(&t, rpc(2, "tools/call", json!({ "name": "get_page", "arguments": { "title": "B page" } }))).await;
    assert_eq!(r.json()["result"]["isError"], true);
    let r = mcp(&t, rpc(3, "tools/call", json!({ "name": "list_pages", "arguments": {} }))).await;
    let list: Value = serde_json::from_str(&tool_text(&r.json())).unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["id"], pa.as_str());
    let r = mcp(&t, rpc(4, "tools/call", json!({ "name": "search_pages", "arguments": { "query": "only" } }))).await;
    let hits: Value = serde_json::from_str(&tool_text(&r.json())).unwrap();
    assert_eq!(hits["results"].as_array().unwrap().len(), 1);

    // writing to a foreign page fails
    let r = mcp(&t, rpc(5, "tools/call", json!({ "name": "update_page", "arguments": { "id": pb, "content": "x" } }))).await;
    assert_eq!(r.json()["result"]["isError"], true);
    let r = mcp(&t, rpc(6, "tools/call", json!({ "name": "delete_page", "arguments": { "id": pb } }))).await;
    assert_eq!(r.json()["result"]["isError"], true);
    assert_eq!(b.call("GET", &format!("/api/pages/{pb}"), None).await.status, StatusCode::OK);

    // shared page: B may read it, but not write
    a.call("PUT", &format!("/api/pages/{pa}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let tb = agent(&b, &token_for(&b, "write").await);
    let r = mcp(&tb, rpc(7, "tools/call", json!({ "name": "get_page", "arguments": { "id": pa } }))).await;
    let text = tool_text(&r.json());
    assert!(text.contains("role: read"), "{text}");
    let r = mcp(&tb, rpc(8, "tools/call", json!({ "name": "update_page", "arguments": { "id": pa, "content": "x" } }))).await;
    assert_eq!(r.json()["result"]["isError"], true);
}

#[tokio::test]
async fn mcp_write_sends_sse_event() {
    let a = app().await;
    let t = agent(&a, &token_for(&a, "write").await);
    let res = a
        .router
        .clone()
        .oneshot(a.req("GET", "/api/events").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let mut body = res.into_body();
    let r = mcp(&t, rpc(1, "tools/call", json!({ "name": "create_page", "arguments": { "title": "Live" } }))).await;
    assert_eq!(r.json()["result"]["isError"], false);
    let frame = tokio::time::timeout(std::time::Duration::from_secs(5), http_body_util::BodyExt::frame(&mut body))
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let text = String::from_utf8(frame.into_data().unwrap().to_vec()).unwrap();
    let data = text.trim().strip_prefix("data: ").unwrap();
    let ev: Value = serde_json::from_str(data).unwrap();
    assert_eq!(ev["type"], "page");
    assert_eq!(ev["page"]["title"], "Live");
}
