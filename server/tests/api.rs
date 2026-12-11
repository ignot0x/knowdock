//! Integration tests: pages, tree, search, graph, assets, export, events – with accounts.

mod common;

use std::io::Read;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{StatusCode, header};
use common::{ADMIN_PW, app, id, open, up, upload};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

#[tokio::test]
async fn health_and_unauthenticated() {
    let a = open(Arc::new(tempfile::tempdir().unwrap()), false);
    let r = a.call("GET", "/api/health", None).await;
    assert_eq!(r.json(), json!({ "ok": true }));
    let r = a.call("GET", "/api/me", None).await;
    assert_eq!(r.json(), json!({ "setup": true, "user": null }));
    for uri in ["/api/tree", "/api/pages/x", "/api/search?q=a", "/api/graph", "/api/trash", "/api/export"] {
        let r = a.call("GET", uri, None).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "{uri}");
        assert_eq!(r.json()["error"], "unauthorized");
    }
    let r = a.call("GET", "/api/nope", None).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    assert_eq!(r.json()["error"], "not_found");
}

#[tokio::test]
async fn crud_and_conflict() {
    let a = app().await;
    let p = a.create(json!({ "title": "First", "content": "# Hello", "icon": "📄" })).await;
    assert_eq!(p["title"], "First");
    assert_eq!(p["rev"], 1);
    assert_eq!(p["parentId"], Value::Null);
    assert_eq!(p["hasChildren"], false);
    assert_eq!(p["role"], "owner");
    assert_eq!(p["shared"], false);
    assert_eq!(p["updatedBy"], "Admin");
    assert!(p["ownerId"].as_str().unwrap().len() > 10);
    assert!(p["created"].as_i64().unwrap() > 0);
    let pid = id(&p);

    let r = a.call("GET", &format!("/api/pages/{pid}"), None).await;
    assert_eq!(r.json()["content"], "# Hello");

    let r = a.call("PUT", &format!("/api/pages/{pid}"), Some(json!({ "rev": 1, "content": "new" }))).await;
    assert_eq!(r.status, StatusCode::OK);
    let up = r.json();
    assert_eq!(up["rev"], 2);
    assert_eq!(up["content"], "new");
    assert_eq!(up["title"], "First");
    assert_eq!(up["icon"], "📄");

    // stale rev → 409 with the current page
    let r = a.call("PUT", &format!("/api/pages/{pid}"), Some(json!({ "rev": 1, "title": "x" }))).await;
    assert_eq!(r.status, StatusCode::CONFLICT);
    let body = r.json();
    assert_eq!(body["error"], "conflict");
    assert_eq!(body["page"]["rev"], 2);
    assert_eq!(body["page"]["content"], "new");

    // icon: null removes it
    let r = a.call("PUT", &format!("/api/pages/{pid}"), Some(json!({ "rev": 2, "icon": null }))).await;
    assert_eq!(r.json()["icon"], Value::Null);

    // children + afterId
    let c1 = a.create(json!({ "parentId": pid, "title": "K1" })).await;
    let _c3 = a.create(json!({ "parentId": pid, "title": "K3" })).await;
    a.create(json!({ "parentId": pid, "title": "K2", "afterId": id(&c1) })).await;
    a.create(json!({ "parentId": pid, "title": "K4", "afterId": null })).await;
    assert_eq!(a.children(Some(&pid)).await, ["K1", "K2", "K3", "K4"]);
    let tree = a.tree().await;
    assert!(tree.iter().any(|p| p["id"] == pid.as_str() && p["hasChildren"] == true));

    // error cases
    assert_eq!(a.call("GET", "/api/pages/unknown", None).await.status, StatusCode::NOT_FOUND);
    let r = a.call("POST", "/api/pages", Some(json!({ "parentId": "nonexistent" }))).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    let r = a.call("PUT", &format!("/api/pages/{pid}"), Some(json!({ "title": "without rev" }))).await;
    assert!(r.status.is_client_error());
    assert_eq!(r.json()["error"], "bad_request");
}

#[tokio::test]
async fn move_and_cycles() {
    let a = app().await;
    let pa = id(&a.create(json!({ "title": "A" })).await);
    let pb = id(&a.create(json!({ "title": "B" })).await);
    let pc = id(&a.create(json!({ "title": "C" })).await);
    let a1 = id(&a.create(json!({ "parentId": pa, "title": "A1" })).await);
    let a11 = id(&a.create(json!({ "parentId": a1, "title": "A11" })).await);

    // cycles
    for target in [&pa, &a1, &a11] {
        let r = a.call("POST", &format!("/api/pages/{pa}/move"), Some(json!({ "parentId": target }))).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "move A -> {target}");
    }

    // C before A
    let r = a.call("POST", &format!("/api/pages/{pc}/move"), Some(json!({ "parentId": null, "beforeId": pa }))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["id"], pc.as_str());
    assert!(r.json().get("content").is_none());
    assert_eq!(a.children(None).await, ["C", "A", "B"]);

    // C after A
    a.call("POST", &format!("/api/pages/{pc}/move"), Some(json!({ "parentId": null, "afterId": pa }))).await;
    assert_eq!(a.children(None).await, ["A", "C", "B"]);

    // between afterId and beforeId
    a.call("POST", &format!("/api/pages/{pb}/move"), Some(json!({ "parentId": null, "afterId": pa, "beforeId": pc })))
        .await;
    assert_eq!(a.children(None).await, ["A", "B", "C"]);

    // B into A (at the end), then before A1
    let r = a.call("POST", &format!("/api/pages/{pb}/move"), Some(json!({ "parentId": pa }))).await;
    assert_eq!(r.json()["parentId"], pa.as_str());
    assert_eq!(a.children(Some(&pa)).await, ["A1", "B"]);
    a.call("POST", &format!("/api/pages/{pb}/move"), Some(json!({ "parentId": pa, "beforeId": a1 }))).await;
    assert_eq!(a.children(Some(&pa)).await, ["B", "A1"]);

    // neighbor under the wrong parent → 400
    let r = a.call("POST", &format!("/api/pages/{pc}/move"), Some(json!({ "parentId": null, "afterId": a1 }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    // A11 to root: A1 then has no children anymore
    a.call("POST", &format!("/api/pages/{a11}/move"), Some(json!({ "parentId": null }))).await;
    let tree = a.tree().await;
    assert!(tree.iter().any(|p| p["id"] == a1.as_str() && p["hasChildren"] == false));
    assert_eq!(a.children(None).await, ["A", "C", "A11"]);
}

#[tokio::test]
async fn delete_restore_purge() {
    let a = app().await;
    let pa = id(&a.create(json!({ "title": "A" })).await);
    let a1 = id(&a.create(json!({ "parentId": pa, "title": "A1" })).await);
    let a2 = id(&a.create(json!({ "parentId": pa, "title": "A2" })).await);
    let a21 = id(&a.create(json!({ "parentId": a2, "title": "A21" })).await);

    // delete A2 on its own, then A
    assert_eq!(a.call("DELETE", &format!("/api/pages/{a2}"), None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(a.children(Some(&pa)).await, ["A1"]);
    assert_eq!(a.call("DELETE", &format!("/api/pages/{pa}"), None).await.status, StatusCode::NO_CONTENT);
    assert!(a.tree().await.is_empty());
    assert_eq!(a.call("GET", &format!("/api/pages/{a1}"), None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(a.call("DELETE", &format!("/api/pages/{pa}"), None).await.status, StatusCode::NOT_FOUND);

    let trash = a.call("GET", "/api/trash", None).await.json();
    let mut titles: Vec<&str> =
        trash["pages"].as_array().unwrap().iter().map(|p| p["title"].as_str().unwrap()).collect();
    titles.sort();
    assert_eq!(titles, ["A", "A2"]);
    assert!(trash["pages"][0]["role"] == "owner");

    // restore A2: parent A is deleted → root, A21 comes along
    let r = a.call("POST", &format!("/api/pages/{a2}/restore"), None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["parentId"], Value::Null);
    assert_eq!(a.children(None).await, ["A2"]);
    assert_eq!(a.children(Some(&a2)).await, ["A21"]);

    // restore A: A1 comes along, A2 stays in root
    let r = a.call("POST", &format!("/api/pages/{pa}/restore"), None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(a.children(Some(&pa)).await, ["A1"]);
    assert_eq!(a.call("POST", &format!("/api/pages/{pa}/restore"), None).await.status, StatusCode::NOT_FOUND);

    // purge only from the trash
    assert_eq!(a.call("DELETE", &format!("/api/pages/{a2}/purge"), None).await.status, StatusCode::BAD_REQUEST);
    a.call("DELETE", &format!("/api/pages/{a2}"), None).await;
    assert_eq!(a.call("DELETE", &format!("/api/pages/{a2}/purge"), None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(a.call("POST", &format!("/api/pages/{a21}/restore"), None).await.status, StatusCode::NOT_FOUND);
    assert!(a.call("GET", "/api/trash", None).await.json()["pages"].as_array().unwrap().is_empty());
    assert_eq!(a.children(None).await, ["A"]);
}

#[tokio::test]
async fn search_prefix_and_escaping() {
    let a = app().await;
    a.create(json!({ "title": "Dogs", "content": "The doghouse is empty. More text here." })).await;
    a.create(json!({ "title": "Cats", "content": "Nothing about dogs. The café is closed." })).await;
    let deleted = id(&a.create(json!({ "title": "Deleted", "content": "Dog kennel" })).await);
    a.call("DELETE", &format!("/api/pages/{deleted}"), None).await;

    let r = a.call("GET", "/api/search?q=dogh", None).await;
    let res = r.json()["results"].as_array().unwrap().clone();
    assert_eq!(res.len(), 1);
    assert_eq!(res[0]["title"], "Dogs");
    let snip = res[0]["snippet"].as_str().unwrap();
    assert!(snip.contains("\u{1}doghouse\u{2}"), "{snip:?}");

    let r = a.call("GET", "/api/search?q=dog&limit=1", None).await;
    let res = r.json()["results"].as_array().unwrap().clone();
    assert_eq!(res.len(), 1);
    assert_eq!(res[0]["title"], "Dogs"); // title matches weighted

    // diacritics
    let r = a.call("GET", "/api/search?q=cafe", None).await;
    assert_eq!(r.json()["results"].as_array().unwrap().len(), 1);

    for q in ["%22", "%22(*)%22", "AND", "NEAR(", "-x", "a%22b", "%20", "*", "x:y", "{}^"] {
        let r = a.call("GET", &format!("/api/search?q={q}"), None).await;
        assert_eq!(r.status, StatusCode::OK, "q={q}");
        assert!(r.json()["results"].is_array());
    }
    assert_eq!(a.call("GET", "/api/search", None).await.json(), json!({ "results": [] }));
}

#[tokio::test]
async fn backlinks_and_graph() {
    let a = app().await;
    // link to a page that does not exist yet
    let src = a.create(json!({ "title": "Source", "content": "See [[target|the target]] and `[[Code]]`." })).await;
    let src_id = id(&src);
    let target = id(&a.create(json!({ "title": "Target" })).await);
    let code = id(&a.create(json!({ "title": "Code" })).await);

    let r = a.call("GET", &format!("/api/pages/{target}/backlinks"), None).await;
    let pages = r.json()["pages"].as_array().unwrap().clone();
    assert_eq!(pages.len(), 1);
    assert_eq!(pages[0]["id"], src_id.as_str());
    assert!(pages[0]["snippet"].as_str().unwrap().contains("\u{1}[[target|the target]]\u{2}"));
    let r = a.call("GET", &format!("/api/pages/{code}/backlinks"), None).await;
    assert!(r.json()["pages"].as_array().unwrap().is_empty());

    let g = a.call("GET", "/api/graph", None).await.json();
    assert_eq!(g["nodes"].as_array().unwrap().len(), 3);
    assert!(g["edges"].as_array().unwrap().contains(&json!({ "src": src_id, "dst": target, "kind": "link" })));

    // renaming breaks the link
    let r = a.call("PUT", &format!("/api/pages/{target}"), Some(json!({ "rev": 1, "title": "Other" }))).await;
    assert_eq!(r.status, StatusCode::OK);
    let r = a.call("GET", &format!("/api/pages/{target}/backlinks"), None).await;
    assert!(r.json()["pages"].as_array().unwrap().is_empty());

    // a new page with a matching title takes over; child edge in the graph
    let target2 = id(&a.create(json!({ "title": "TARGET", "parentId": target })).await);
    let r = a.call("GET", &format!("/api/pages/{target2}/backlinks"), None).await;
    assert_eq!(r.json()["pages"].as_array().unwrap().len(), 1);
    let g = a.call("GET", "/api/graph", None).await.json();
    assert!(g["edges"].as_array().unwrap().contains(&json!({ "src": target, "dst": target2, "kind": "child" })));

    // delete the source → no more backlinks
    a.call("DELETE", &format!("/api/pages/{src_id}"), None).await;
    let r = a.call("GET", &format!("/api/pages/{target2}/backlinks"), None).await;
    assert!(r.json()["pages"].as_array().unwrap().is_empty());
    // backlinks of a foreign/unknown page → 404
    assert_eq!(a.call("GET", "/api/pages/nonexistent/backlinks", None).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn asset_upload_and_get() {
    let a = app().await;
    let png = b"\x89PNG\r\n\x1a\nfakebytes";
    let r = upload(&a, "image/png", png).await;
    assert_eq!(r.status, StatusCode::CREATED);
    let v = r.json();
    let aid = v["id"].as_str().unwrap().to_string();
    assert_eq!(v["url"], format!("/api/assets/{aid}"));
    assert_eq!(v["mime"], "image/png");

    let r = a.call("GET", &format!("/api/assets/{aid}"), None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.bytes, png);
    assert_eq!(r.headers[header::CONTENT_TYPE], "image/png");
    assert_eq!(r.headers[header::CACHE_CONTROL], "private, max-age=31536000, immutable");

    let r = upload(&a, "text/html", b"<script>").await;
    assert_eq!(r.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(a.call("GET", "/api/assets/../../etc", None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(
        a.call("GET", "/api/assets/01900000-0000-7000-8000-000000000000", None).await.status,
        StatusCode::NOT_FOUND
    );

    let big = vec![0u8; 20 * 1024 * 1024 + 1];
    let r = upload(&a, "image/png", &big).await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn export_zip_structure() {
    let a = app().await;
    let aid = upload(&a, "image/jpeg", b"jpegdata").await.json()["id"].as_str().unwrap().to_string();
    let p = id(&a.create(json!({ "title": "Project", "content": "root" })).await);
    a.create(json!({ "title": "Project", "content": "dup" })).await;
    a.create(json!({ "title": "a/b", "content": "" })).await;
    a.create(json!({ "title": "", "content": "" })).await;
    let k =
        id(&a.create(json!({ "parentId": p, "title": "Child", "content": format!("![x](/api/assets/{aid})") })).await);
    a.create(json!({ "parentId": k, "title": "Grandchild" })).await;
    let gone = id(&a.create(json!({ "title": "Gone" })).await);
    a.call("DELETE", &format!("/api/pages/{gone}"), None).await;

    let r = a.call("GET", "/api/export", None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.headers[header::CONTENT_TYPE], "application/zip");
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(r.bytes)).unwrap();
    let mut names: Vec<String> = zip.file_names().map(|n| n.unwrap().to_string()).collect();
    names.sort();
    let expected = [
        "Untitled.md",
        "Project (2).md",
        "Project.md",
        "Project/",
        "Project/Child.md",
        "Project/Child/",
        "Project/Child/Grandchild.md",
        "_assets/",
        &format!("_assets/{aid}.jpg"),
        "a_b.md",
    ];
    let mut expected: Vec<String> = expected.iter().map(|s| s.to_string()).collect();
    expected.sort();
    assert_eq!(names, expected);

    let mut s = String::new();
    zip.by_name("Project/Child.md").unwrap().read_to_string(&mut s).unwrap();
    assert_eq!(s, format!("![x](../_assets/{aid}.jpg)"));
    let mut s = String::new();
    zip.by_name("Project.md").unwrap().read_to_string(&mut s).unwrap();
    assert_eq!(s, "root");
}

#[tokio::test]
async fn events_stream_delivers_page_event() {
    let a = app().await;
    let res = a.router.clone().oneshot(a.req("GET", "/api/events").body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_TYPE], "text/event-stream");
    let mut body = res.into_body();

    let req = a
        .req("POST", "/api/pages")
        .header(header::CONTENT_TYPE, "application/json")
        .header("X-Client-Id", "tab-1")
        .body(Body::from(json!({ "title": "Live" }).to_string()))
        .unwrap();
    a.send(req).await;

    let frame = tokio::time::timeout(std::time::Duration::from_secs(5), body.frame()).await.unwrap().unwrap().unwrap();
    let text = String::from_utf8(frame.into_data().unwrap().to_vec()).unwrap();
    let data = text.trim().strip_prefix("data: ").unwrap();
    let ev: Value = serde_json::from_str(data).unwrap();
    assert_eq!(ev["type"], "page");
    assert_eq!(ev["page"]["title"], "Live");
    assert_eq!(ev["page"]["role"], "owner");
    assert_eq!(ev["origin"], "tab-1");
}

#[tokio::test]
async fn seed_on_first_setup_only() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let mut a = open(dir.clone(), false);
    assert_eq!(a.call("GET", "/api/me", None).await.json(), json!({ "setup": true, "user": null }));
    let r = a.setup("admin@test.de", "Admin", ADMIN_PW).await;
    assert_eq!(r.status, StatusCode::CREATED, "{:?}", r.json());
    let user = r.json();
    assert_eq!(user["email"], "admin@test.de");
    assert_eq!(user["isAdmin"], true);
    assert_eq!(user["totpEnabled"], false);

    let tree = a.tree().await;
    assert_eq!(tree.len(), 2);
    assert_eq!(a.children(None).await, ["Welcome to knowdock"]);
    let welcome = tree.iter().find(|p| p["parentId"].is_null()).unwrap();
    let wid = id(welcome);
    assert_eq!(a.children(Some(&wid)).await, ["Keyboard shortcuts"]);
    let content =
        a.call("GET", &format!("/api/pages/{wid}"), None).await.json()["content"].as_str().unwrap().to_string();
    for needle in ["# ", "- [ ]", "| ", "```", "> [!note]", "[[Keyboard shortcuts]]"] {
        assert!(content.contains(needle), "missing: {needle}");
    }
    let sc = tree.iter().find(|p| p["parentId"] == wid.as_str()).unwrap();
    let sc_content =
        a.call("GET", &format!("/api/pages/{}", id(sc)), None).await.json()["content"].as_str().unwrap().to_string();
    for needle in ["Ctrl+K", "`/`", "Ctrl+B", "Ctrl+I", "Ctrl+U", "Ctrl+E", "Ctrl+F", "`[[`", "Select text", "F2"] {
        assert!(sc_content.contains(needle), "missing: {needle}");
    }
    assert!(sc_content.contains("Formatting toolbar"));
    let bl = a.call("GET", &format!("/api/pages/{}/backlinks", id(sc)), None).await.json();
    assert_eq!(bl["pages"][0]["id"], wid.as_str());

    // delete everything → a restart creates nothing new
    a.call("DELETE", &format!("/api/pages/{wid}"), None).await;
    a.call("DELETE", &format!("/api/pages/{wid}/purge"), None).await;
    let mut b = open(dir, false);
    b.cookie = a.cookie.clone();
    assert!(b.tree().await.is_empty());
    // a second setup is no longer possible
    assert_eq!(b.setup("x@y.de", "X", ADMIN_PW).await.status, StatusCode::CONFLICT);
}

#[tokio::test]
async fn v1_data_is_adopted_by_first_admin() {
    let dir = Arc::new(tempfile::tempdir().unwrap());
    let a = open(dir, false);
    // v1 data: pages and assets without an owner
    a.state
        .db
        .blocking_write(|c| {
            c.execute_batch(
                "INSERT INTO pages (id, parent_id, title, title_norm, content, sort_key, rev, created, updated) \
                 VALUES ('p1', NULL, 'Old', 'old', 'old content', 'a0', 1, 1, 1); \
                 INSERT INTO assets (id, mime, size, created) VALUES ('01900000-0000-7000-8000-0000000000a1', 'image/png', 3, 1);",
            )?;
            Ok(())
        })
        .unwrap();
    std::fs::write(a.dir.path().join("assets").join("01900000-0000-7000-8000-0000000000a1"), b"png").unwrap();
    // without an account nothing is visible
    assert_eq!(a.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);
    let mut a = a;
    let r = a.setup("admin@test.de", "Admin", ADMIN_PW).await;
    assert_eq!(r.status, StatusCode::CREATED);
    let tree = a.tree().await;
    assert_eq!(tree.len(), 1, "no additional starter pages when data already exists");
    assert_eq!(tree[0]["title"], "Old");
    assert_eq!(tree[0]["role"], "owner");
    assert_eq!(tree[0]["ownerId"], r.json()["id"]);
    // the asset now belongs to the admin (readable even without a page reference)
    let res = a.call("GET", "/api/assets/01900000-0000-7000-8000-0000000000a1", None).await;
    assert_eq!(res.status, StatusCode::OK);
    assert_eq!(res.bytes, b"png");
}

#[tokio::test]
async fn asset_cleanup() {
    let a = app().await;
    let used = up(&a, b"used").await;
    let unused = up(&a, b"unused").await;
    let in_trash = up(&a, b"trash").await;
    a.create(json!({ "title": "Uses", "content": format!("![](/api/assets/{used})") })).await;
    let t = id(&a.create(json!({ "title": "Junk", "content": format!("![](/api/assets/{in_trash})") })).await);
    a.call("DELETE", &format!("/api/pages/{t}"), None).await;
    // orphaned file without a DB entry
    let stray = a.dir.path().join("assets").join("stray.part");
    std::fs::write(&stray, b"x").unwrap();

    let status = |id: String| {
        let a = &a;
        async move { a.call("GET", &format!("/api/assets/{id}"), None).await.status }
    };

    // younger than 24 h: nothing is deleted
    assert_eq!(knowdock::assets::cleanup(&a.state, knowdock::assets::ORPHAN_MIN_AGE_MS).await.unwrap(), 0);
    assert_eq!(status(unused.clone()).await, StatusCode::OK);
    assert!(stray.exists());

    // without a minimum age: only the unreferenced asset + orphaned file
    assert_eq!(knowdock::assets::cleanup(&a.state, 0).await.unwrap(), 1);
    assert_eq!(status(unused.clone()).await, StatusCode::NOT_FOUND);
    assert!(!a.dir.path().join("assets").join(&unused).exists());
    assert!(!stray.exists());
    assert_eq!(status(used.clone()).await, StatusCode::OK);
    assert_eq!(status(in_trash.clone()).await, StatusCode::OK);

    // purge cleans up old, no longer referenced assets
    a.state
        .db
        .write(|c| {
            c.execute("UPDATE assets SET created = 0", [])?;
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(a.call("DELETE", &format!("/api/pages/{t}/purge"), None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(status(in_trash.clone()).await, StatusCode::NOT_FOUND);
    assert!(!a.dir.path().join("assets").join(&in_trash).exists());
    assert_eq!(status(used).await, StatusCode::OK);
}

#[tokio::test]
async fn body_limit_rejects_huge_json() {
    let a = app().await;
    let big = "x".repeat(5 * 1024 * 1024);
    let r = a.call("POST", "/api/pages", Some(json!({ "title": "T", "content": big }))).await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn shares_require_owner_and_existing_user() {
    let a = app().await;
    let p = id(&a.create(json!({ "title": "A" })).await);
    let b = a.add_user("b@test.de").await;
    let r = a.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["shares"][0]["email"], "b@test.de");
    assert_eq!(r.json()["shares"][0]["role"], "read");

    // change role
    let r = a.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "b@test.de", "role": "edit" }))).await;
    assert_eq!(r.json()["shares"].as_array().unwrap().len(), 1);
    assert_eq!(r.json()["shares"][0]["role"], "edit");

    // unknown email, yourself, invalid role
    let r = a.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "x@y.de", "role": "read" }))).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    assert_eq!(r.json()["error"], "user_not_found");
    let r = a.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "admin@test.de", "role": "read" }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = a.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "b@test.de", "role": "owner" }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    // a non-owner may neither see nor change shares
    let r = b.call("GET", &format!("/api/pages/{p}/shares"), None).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    let r = b.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);

    // remove
    let bu = b.call("GET", "/api/me", None).await.json()["user"]["id"].as_str().unwrap().to_string();
    let r = a.call("DELETE", &format!("/api/pages/{p}/shares/{bu}"), None).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    assert!(a.call("GET", &format!("/api/pages/{p}/shares"), None).await.json()["shares"].as_array().unwrap().is_empty());
    assert_eq!(b.call("GET", &format!("/api/pages/{p}"), None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(a.call("DELETE", &format!("/api/pages/{p}/shares/{bu}"), None).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn me_reports_user_and_setup_state() {
    let mut a = open(Arc::new(tempfile::tempdir().unwrap()), false);
    assert_eq!(a.call("GET", "/api/me", None).await.json(), json!({ "setup": true, "user": null }));
    a.setup("admin@test.de", "Admin", ADMIN_PW).await;
    let me = a.call("GET", "/api/me", None).await.json();
    assert_eq!(me["setup"], false);
    assert_eq!(me["user"]["email"], "admin@test.de");
    assert_eq!(me["user"]["name"], "Admin");
    // without a cookie: no user, but never 401
    let anon = a.anon();
    let r = anon.call("GET", "/api/me", None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json(), json!({ "setup": false, "user": null }));
}
